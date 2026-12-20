// Chat da live do TikTok — Vercel Serverless Function.
// O relay (VM) escuta o WebSocket da live e faz POST aqui autenticado
// com o mesmo ADMIN_PIN do bracket (header x-admin-pin), sem env nova;
// o front lê via GET e mistura com o chat próprio (selo TikTok).
// Persistência: Upstash Redis (REST), sem dependências npm.
// Variáveis: KV_REST_API_URL/KV_REST_API_TOKEN (ou UPSTASH_REDIS_REST_*)
//            ADMIN_PIN (já existente no projeto)
// GET  -> últimas mensagens em ordem cronológica
// POST {nick, text, ts?} + header x-admin-pin -> grava mensagem

const KEY = "cs2-bracket-tiktok-chat-v1";
const MAX_BYTES = 8 * 1024;
const KEEP = 200;
const RETURN = 80;
const RATE_KEY = "cs2-bracket-tiktok-chat-rate";
const MAX_PER_MINUTE = 600; // sanity: live movimentada, mas não flood infinito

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
  if (!res.ok) throw new Error(`Upstash respondeu ${res.status}`);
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

function secretMatches(given, expected) {
  const crypto = require("crypto");
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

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
        .reverse();
      return send(res, 200, { configured: true, messages });
    }

    if (req.method === "POST") {
      if (!process.env.ADMIN_PIN) {
        return send(res, 403, { error: "Relay não configurado." });
      }
      if (!secretMatches(req.headers["x-admin-pin"] || "", process.env.ADMIN_PIN)) {
        return send(res, 401, { error: "PIN inválido." });
      }
      if (!cfg) return send(res, 503, { error: "Banco não configurado." });

      const body = await readBody(req);
      const nick = cleanText(body && body.nick, 40);
      const text = cleanText(body && body.text, 280);
      if (!nick || !text) return send(res, 400, { error: "nick/text inválidos." });

      const count = await redisCommand(cfg, ["INCR", RATE_KEY]);
      if (count === 1) await redisCommand(cfg, ["EXPIRE", RATE_KEY, 60]);
      if (count > MAX_PER_MINUTE) return send(res, 429, { error: "Rate limit." });

      const ts = Number(body.ts) > 0 ? Number(body.ts) : Date.now();
      const msg = {
        id: "tt-" + ts.toString(36) + "-" + Math.random().toString(36).slice(2, 9),
        nick,
        text,
        ts,
        source: "tiktok",
      };
      await redisCommand(cfg, ["LPUSH", KEY, JSON.stringify(msg)]);
      await redisCommand(cfg, ["LTRIM", KEY, 0, KEEP - 1]);
      return send(res, 200, { ok: true });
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
