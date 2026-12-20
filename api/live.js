// Link da live do YouTube — Vercel Serverless Function.
// Persistência: Upstash Redis (REST), sem dependências npm.
// Mesmas variáveis do api/state.js / api/chat.js.
// GET  -> { configured, url } (url null se nenhuma live configurada)
// POST {url} + header x-admin-pin -> admin salva o link (exige ADMIN_PIN)
// POST {url:""} + PIN -> limpa o link

const KEY = "cs2-bracket-live-v1";
const FAIL_PREFIX = "cs2-bracket-pinfail:"; // mesmo bloqueio do state.js/chat.js
const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const MAX_BYTES = 4 * 1024;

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

async function checkPin(cfg, req, res) {
  // retorna true se liberado; se não, já respondeu o erro
  if (!process.env.ADMIN_PIN) {
    send(res, 403, { error: "Configurar a live está desabilitado." });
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

// Só aceita URL do YouTube com ID de vídeo extraível.
// Retorna o ID ou null.
function youtubeId(raw) {
  if (typeof raw !== "string") return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch (e) {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  const idOk = (id) => (/^[A-Za-z0-9_-]{6,}$/.test(id || "") ? id : null);
  if (host === "youtu.be") {
    return idOk(u.pathname.split("/").filter(Boolean)[0]);
  }
  if (
    host === "youtube.com" ||
    host === "www.youtube.com" ||
    host === "m.youtube.com" ||
    host === "www.youtube-nocookie.com" ||
    host === "youtube-nocookie.com"
  ) {
    if (u.pathname === "/watch") return idOk(u.searchParams.get("v"));
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length === 2 && (parts[0] === "live" || parts[0] === "embed" || parts[0] === "shorts")) {
      return idOk(parts[1]);
    }
    return null;
  }
  return null;
}

module.exports = async (req, res) => {
  const cfg = redisConfig();

  try {
    if (req.method === "GET") {
      if (!cfg) return send(res, 200, { configured: false, url: null });
      const url = (await redisCommand(cfg, ["GET", KEY])) || null;
      return send(res, 200, { configured: true, url });
    }

    if (req.method === "POST") {
      if (!cfg) {
        return send(res, 503, {
          error: "Live indisponível no momento (banco não configurado).",
        });
      }
      if (!(await checkPin(cfg, req, res))) return;
      const body = await readBody(req);
      const url = body && typeof body.url === "string" ? body.url.trim() : null;
      if (url === null) {
        return send(res, 400, { error: "Informe a URL da live." });
      }
      if (url === "") {
        await redisCommand(cfg, ["DEL", KEY]);
        return send(res, 200, { ok: true, url: null });
      }
      if (!youtubeId(url)) {
        return send(res, 400, {
          error: "URL inválida — cole o link do vídeo/live do YouTube.",
        });
      }
      await redisCommand(cfg, ["SET", KEY, url]);
      return send(res, 200, { ok: true, url });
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
