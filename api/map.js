// Roleta de mapas — Vercel Serverless Function.
// Persistência: Upstash Redis (REST), sem dependências npm.
// Mesmas variáveis do api/state.js / api/chat.js / api/live.js.
// GET  -> { configured, result: { map, ts, spinId } | null }
// POST {spin:true}  + header x-admin-pin -> servidor sorteia 1 dos 4 mapas,
//        salva e retorna { ok:true, result } (só o organizador gira)
// POST {clear:true} + PIN -> limpa o resultado pra próxima partida

const crypto = require("crypto");

const KEY = "cs2-bracket-map-v1";
const FAIL_PREFIX = "cs2-bracket-pinfail:"; // mesmo bloqueio do state.js/chat.js
const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const MAX_BYTES = 4 * 1024;
const MAPS = ["Dust2", "Mirage", "Inferno", "Overpass"];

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

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"] || "";
  return String(fwd).split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
}

function pinMatches(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function checkPin(cfg, req, res) {
  // retorna true se liberado; se não, já respondeu o erro
  if (!process.env.ADMIN_PIN) {
    send(res, 403, { error: "Girar a roleta está desabilitado." });
    return false;
  }
  const failKey = FAIL_PREFIX + clientIp(req);
  const fails = Number((await redisCommand(cfg, ["GET", failKey])) || 0);
  if (fails >= MAX_FAILS) {
    send(res, 429, {
      error: "Muitas tentativas de PIN. Tente de novo em alguns minutos.",
    });
    return false;
  }
  const pin = req.headers["x-admin-pin"] || "";
  if (!pinMatches(pin, process.env.ADMIN_PIN)) {
    const n = await redisCommand(cfg, ["INCR", failKey]);
    if (n === 1) await redisCommand(cfg, ["EXPIRE", failKey, LOCK_SECONDS]);
    await sleep(600);
    send(res, 401, { error: "PIN incorreto." });
    return false;
  }
  await redisCommand(cfg, ["DEL", failKey]);
  return true;
}

function parseResult(raw) {
  if (!raw) return null;
  try {
    const r = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (r && MAPS.includes(r.map) && r.spinId) {
      return { map: r.map, ts: Number(r.ts) || 0, spinId: String(r.spinId) };
    }
  } catch (e) { /* resultado corrompido vira null */ }
  return null;
}

module.exports = async (req, res) => {
  const cfg = redisConfig();

  try {
    if (req.method === "GET") {
      if (!cfg) return send(res, 200, { configured: false, result: null });
      const result = parseResult(await redisCommand(cfg, ["GET", KEY]));
      return send(res, 200, { configured: true, result });
    }

    if (req.method === "POST") {
      if (!cfg) {
        return send(res, 503, {
          error: "Roleta indisponível no momento (banco não configurado).",
        });
      }
      if (!(await checkPin(cfg, req, res))) return;
      const body = await readBody(req);

      if (body && body.clear === true) {
        await redisCommand(cfg, ["DEL", KEY]);
        return send(res, 200, { ok: true, result: null });
      }

      if (body && body.spin === true) {
        const result = {
          map: MAPS[crypto.randomInt(MAPS.length)],
          ts: Date.now(),
          spinId: crypto.randomBytes(8).toString("hex"),
        };
        await redisCommand(cfg, ["SET", KEY, JSON.stringify(result)]);
        return send(res, 200, { ok: true, result });
      }

      return send(res, 400, { error: "Ação inválida." });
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
