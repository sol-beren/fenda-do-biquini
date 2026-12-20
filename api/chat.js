// Chat dos visitantes — Vercel Serverless Function.
// Persistência: Upstash Redis (REST), sem dependências npm.
// Mesmas variáveis do api/state.js:
//   KV_REST_API_URL / KV_REST_API_TOKEN
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
// GET  -> últimas mensagens em ordem cronológica
// POST {nick, text} -> envia mensagem (rate limit por IP)
// POST {delete: id} + header x-admin-pin -> admin apaga (exige ADMIN_PIN)

const KEY = "cs2-bracket-chat-v1";
const FAIL_PREFIX = "cs2-bracket-pinfail:"; // mesmo bloqueio do state.js
const RATE_PREFIX = "cs2-bracket-chatrate:";
const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const MAX_BYTES = 8 * 1024;
const KEEP = 200;          // mensagens guardadas na lista
const RETURN = 80;         // mensagens devolvidas no GET
const MIN_INTERVAL_MS = 2000; // 1 mensagem a cada 2s por IP
const MAX_PER_MINUTE = 20;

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
  const crypto = require("crypto");
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// texto puro: sem tags, sem caracteres de controle, espaços normalizados
function cleanText(v, max) {
  if (typeof v !== "string") return null;
  const s = v
    .replace(/<[^>]*>/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length < 1 || s.length > max) return null;
  return s;
}

async function checkPin(cfg, req, res) {
  // retorna true se liberado; se não, já respondeu o erro
  if (!process.env.ADMIN_PIN) {
    send(res, 403, { error: "Apagar mensagens está desabilitado." });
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

module.exports = async (req, res) => {
  const cfg = redisConfig();

  try {
    if (req.method === "GET") {
      if (!cfg) return send(res, 200, { configured: false, messages: [] });
      const raw = (await redisCommand(cfg, ["LRANGE", KEY, 0, RETURN - 1])) || [];
      const messages = raw
        .map((r) => {
          try { return JSON.parse(r); } catch (e) { return null; }
        })
        .filter((m) => m && m.id && m.nick && m.text)
        .reverse(); // lista é do mais novo pro mais velho
      return send(res, 200, { configured: true, messages });
    }

    if (req.method === "POST") {
      if (!cfg) {
        return send(res, 503, {
          error: "Chat indisponível no momento (banco não configurado).",
        });
      }
      const body = await readBody(req);

      // apagar mensagem (admin)
      if (body && typeof body.delete === "string" && body.delete) {
        if (!(await checkPin(cfg, req, res))) return;
        const raw = (await redisCommand(cfg, ["LRANGE", KEY, 0, KEEP - 1])) || [];
        const target = raw.find((r) => {
          try { return JSON.parse(r).id === body.delete; } catch (e) { return false; }
        });
        if (!target) return send(res, 404, { error: "Mensagem não encontrada." });
        await redisCommand(cfg, ["LREM", KEY, 1, target]);
        return send(res, 200, { ok: true });
      }

      const nick = cleanText(body && body.nick, 24);
      const text = cleanText(body && body.text, 280);
      if (!nick) return send(res, 400, { error: "Nick inválido (1 a 24 caracteres)." });
      if (!text) return send(res, 400, { error: "Mensagem inválida (1 a 280 caracteres)." });

      // rate limit: intervalo mínimo + teto por minuto, por IP
      const ip = clientIp(req);
      const lastKey = RATE_PREFIX + "last:" + ip;
      const got = await redisCommand(cfg, ["SET", lastKey, "1", "NX", "PX", MIN_INTERVAL_MS]);
      if (!got) {
        return send(res, 429, { error: "Calma aí — espera 2 segundos entre mensagens." });
      }
      const minKey = RATE_PREFIX + "min:" + ip;
      const count = await redisCommand(cfg, ["INCR", minKey]);
      if (count === 1) await redisCommand(cfg, ["EXPIRE", minKey, 60]);
      if (count > MAX_PER_MINUTE) {
        return send(res, 429, { error: "Muitas mensagens. Espera um pouquinho." });
      }

      const msg = {
        id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 9),
        nick,
        text,
        ts: Date.now(),
      };
      await redisCommand(cfg, ["LPUSH", KEY, JSON.stringify(msg)]);
      await redisCommand(cfg, ["LTRIM", KEY, 0, KEEP - 1]);
      return send(res, 200, { ok: true, message: msg });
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
