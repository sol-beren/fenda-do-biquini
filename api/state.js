// Estado compartilhado do bracket — Vercel Serverless Function.
// Persistência: Upstash Redis (REST), sem dependências npm.
// Aceita os dois pares de variáveis que a integração do Vercel pode gerar:
//   KV_REST_API_URL / KV_REST_API_TOKEN
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
// Se ADMIN_PIN estiver definida, POST exige o header x-admin-pin com esse valor.

const KEY = "cs2-bracket-state-v1";
const FAIL_PREFIX = "cs2-bracket-pinfail:";
const MAX_FAILS = 5;          // tentativas erradas antes do bloqueio
const LOCK_SECONDS = 15 * 60; // duração do bloqueio por IP
const MATCH_IDS = ["U1","U2","U3","US1","US2","UF","L1","L2","L3","LS","LF","GF"];
const TEAM_IDS = ["t1","t2","t3","t4","t5","t6","t7"];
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
  if (!s || !Array.isArray(s.teams) || !Array.isArray(s.seeds)) return false;
  if (s.teams.length !== 7 || s.seeds.length !== 7) return false;
  // times: ids fixos t1..t7, nome curto em texto
  const ids = new Set();
  for (const t of s.teams) {
    if (!t || !TEAM_IDS.includes(t.id) || ids.has(t.id)) return false;
    if (typeof t.name !== "string" || t.name.length < 1 || t.name.length > 60) return false;
    if (!Number.isInteger(t.num) || t.num < 1 || t.num > 7) return false;
    ids.add(t.id);
  }
  // seeds: permutação dos ids, Cabana (t7) sempre por último
  if (new Set(s.seeds).size !== 7) return false;
  if (!s.seeds.every((id) => TEAM_IDS.includes(id))) return false;
  if (s.seeds[6] !== "t7") return false;
  // resultados: só jogos conhecidos, vencedor válido, placar 0..99
  if (!s.results || typeof s.results !== "object" || Array.isArray(s.results)) return false;
  for (const [matchId, r] of Object.entries(s.results)) {
    if (!MATCH_IDS.includes(matchId)) return false;
    if (!r || typeof r !== "object") return false;
    if (r.winner !== null && r.winner !== undefined && !TEAM_IDS.includes(r.winner)) return false;
    if (r.score !== undefined) {
      if (!Array.isArray(r.score) || r.score.length !== 2) return false;
      for (const v of r.score) {
        if (v === "" || v === null) continue;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 99) return false;
      }
    }
  }
  return true;
}

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"] || "";
  return String(fwd).split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
}

function pinMatches(given, expected) {
  const crypto = require("crypto");
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
        const failKey = FAIL_PREFIX + clientIp(req);
        const fails = Number((await redisCommand(cfg, ["GET", failKey])) || 0);
        if (fails >= MAX_FAILS) {
          return send(res, 429, {
            error: "Muitas tentativas de PIN. Tente de novo em alguns minutos.",
          });
        }
        const pin = req.headers["x-admin-pin"] || "";
        if (!pinMatches(pin, process.env.ADMIN_PIN)) {
          const n = await redisCommand(cfg, ["INCR", failKey]);
          if (n === 1) await redisCommand(cfg, ["EXPIRE", failKey, LOCK_SECONDS]);
          await sleep(600); // atrasa força bruta
          return send(res, 401, { error: "PIN incorreto." });
        }
        await redisCommand(cfg, ["DEL", failKey]);
      }
      const body = await readBody(req);
      // validação de PIN sem alterar o estado (botão Admin do site)
      if (body && body.check === true) {
        return send(res, 200, { ok: true, pinRequired });
      }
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
