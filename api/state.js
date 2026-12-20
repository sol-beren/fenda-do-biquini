// Estado compartilhado do bracket — Vercel Serverless Function.
// Persistência: Upstash Redis (REST), sem dependências npm.
// Aceita os dois pares de variáveis que a integração do Vercel pode gerar:
//   KV_REST_API_URL / KV_REST_API_TOKEN
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
// Se ADMIN_PIN estiver definida, POST exige o header x-admin-pin com esse valor.

const KEY = "cs2-bracket-state-v1";
const MAX_BYTES = 64 * 1024;

function redisConfig() {
  const url =
    process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
  const token =
    process.env.KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    "";
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

async function redisCommand(cfg, command) {
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  if (!res.ok) {
    throw new Error(`Upstash respondeu ${res.status}`);
  }
  const data = await res.json();
  return data.result;
}

function send(res, status, obj) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.status(status).json(obj);
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== "") {
    return typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return null;
  if (Buffer.byteLength(raw) > MAX_BYTES) {
    const err = new Error("payload grande demais");
    err.status = 413;
    throw err;
  }
  return JSON.parse(raw);
}

function validState(s) {
  return Boolean(
    s &&
      Array.isArray(s.teams) &&
      s.teams.length === 7 &&
      Array.isArray(s.seeds) &&
      s.seeds.length === 7 &&
      s.results &&
      typeof s.results === "object" &&
      !Array.isArray(s.results)
  );
}

module.exports = async (req, res) => {
  const cfg = redisConfig();
  const pinRequired = Boolean(process.env.ADMIN_PIN);

  try {
    if (req.method === "GET") {
      if (!cfg) {
        return send(res, 200, {
          configured: false,
          state: null,
          updatedAt: null,
          pinRequired,
          warning:
            "Banco não configurado: conecte a integração Upstash Redis no Vercel e faça redeploy.",
        });
      }
      const raw = await redisCommand(cfg, ["GET", KEY]);
      if (!raw) {
        return send(res, 200, {
          configured: true,
          state: null,
          updatedAt: null,
          pinRequired,
        });
      }
      const saved = JSON.parse(raw);
      return send(res, 200, {
        configured: true,
        state: saved.state || null,
        updatedAt: saved.updatedAt || null,
        pinRequired,
      });
    }

    if (req.method === "POST") {
      if (!cfg) {
        return send(res, 503, {
          error:
            "Banco não configurado: conecte a integração Upstash Redis no Vercel e faça redeploy.",
        });
      }
      if (pinRequired) {
        const pin = req.headers["x-admin-pin"] || "";
        if (pin !== process.env.ADMIN_PIN) {
          return send(res, 401, { error: "PIN incorreto." });
        }
      }
      const body = await readBody(req);
      const state = body && body.state;
      if (!validState(state)) {
        return send(res, 400, { error: "Estado inválido." });
      }
      const updatedAt = Date.now();
      await redisCommand(cfg, [
        "SET",
        KEY,
        JSON.stringify({ state, updatedAt }),
      ]);
      return send(res, 200, { ok: true, updatedAt });
    }

    res.setHeader("Allow", "GET, POST");
    return send(res, 405, { error: "Método não permitido." });
  } catch (err) {
    const status = err.status || 500;
    return send(res, status, {
      error: status === 500 ? "Erro interno ao acessar o banco." : err.message,
    });
  }
};
