// Link da live (YouTube ou TikTok) — Vercel Serverless Function.
// Persistência: Upstash Redis (REST), sem dependências npm.
// Mesmas variáveis do api/state.js / api/chat.js.
// GET  -> { configured, url } (url null se nenhuma live configurada)
// GET ?stream=1 -> se TikTok: { live, title, flv, user } via api-live pública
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

// TikTok: tiktok.com/@usuario/live (ou /@usuario) -> usuario; link curto -> {short}
function tiktokUser(raw) {
  if (typeof raw !== "string") return null;
  let u;
  try { u = new URL(raw.trim()); } catch (e) { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  if (host === "vt.tiktok.com" || host === "vm.tiktok.com") return { short: u.href };
  if (host === "tiktok.com" || host === "www.tiktok.com" || host === "m.tiktok.com") {
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length >= 1 && parts[0].startsWith("@")) {
      const user = parts[0].slice(1);
      if (/^[A-Za-z0-9._]{2,30}$/.test(user)) return { user };
    }
  }
  return null;
}

async function resolveTikTokShort(shortUrl) {
  let url = shortUrl;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    });
    const loc = res.headers.get("location");
    if (!loc) return null;
    const next = new URL(loc, url).href;
    const t = tiktokUser(next);
    if (t && t.user) return t.user;
    url = next;
  }
  return null;
}

// FLV direto do CDN do TikTok (contorna bloqueio da api-live no servidor):
// https://*.tiktokcdn-us.com/.../stream-....flv?expire=...&sign=...
function flvUrl(raw) {
  if (typeof raw !== "string") return null;
  let u;
  try { u = new URL(raw.trim()); } catch (e) { return null; }
  if (u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (!host.endsWith(".tiktokcdn-us.com") && !host.endsWith(".tiktokcdn.com")) return null;
  if (!u.pathname.toLowerCase().endsWith(".flv")) return null;
  return u.href;
}

// Retorna URL canônica pra salvar, ou null se inválida.
async function canonicalLiveUrl(raw) {
  const flv = flvUrl(raw);
  if (flv) return flv;
  if (youtubeId(raw)) return raw.trim();
  const t = tiktokUser(raw);
  if (!t) return null;
  const user = t.user || (await resolveTikTokShort(t.short).catch(() => null));
  if (!user) return null;
  return `https://www.tiktok.com/@${user}/live`;
}

function extractFlv(liveRoom) {
  const pick = (sd, keys) => {
    try {
      const inner = JSON.parse(sd.pull_data.stream_data);
      const data = inner.data || {};
      for (const k of keys) {
        const flv = data[k]?.main?.flv;
        if (flv) return flv;
      }
      return null;
    } catch (e) { return null; }
  };
  // Maior qualidade h264 primeiro: hevcStreamData.origin é 1080p h264;
  // depois streamData.hd (720p). Variantes hevc/h265 (uhd_60, hd_60,
  // sd/ld com sufixo 5/560) ficam de fora — navegador pode não decodificar.
  return (
    pick(liveRoom.hevcStreamData || {}, ["origin"]) ||
    pick(liveRoom.streamData || {}, ["origin", "hd", "sd"])
  );
}

async function tiktokRoom(user, sourceType) {
  const api =
    `https://www.tiktok.com/api-live/user/room/?aid=1988&sourceType=${sourceType}&uniqueId=` +
    encodeURIComponent(user);
  const webid = String(Math.floor(1e18 + Math.random() * 9e18));
  const res = await fetch(api, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
      Referer: `https://www.tiktok.com/@${user}/live`,
      "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
      Cookie: `tt_webid=${webid}; tt_webid_v2=${webid}`,
    },
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.data?.liveRoom || null;
}

async function tiktokStream(user) {
  // 1ª tentativa normal; se voltar sem streamData (bloqueio de IP datacenter),
  // retry curto com outro sourceType antes de desistir pro fallback do front.
  let room = await tiktokRoom(user, 54).catch(() => null);
  if (!room || !extractFlv(room)) {
    await sleep(400);
    const retry = await tiktokRoom(user, 52).catch(() => null);
    if (retry && extractFlv(retry)) room = retry;
    else if (!room) room = retry;
  }
  if (!room || (room.status !== 2 && room.status !== 4)) return { live: false, user, title: room?.title || null, roomStatus: room?.status ?? null, hasStream: !!room?.streamData };
  const flv = extractFlv(room);
  if (!flv) return { live: false, user, title: room.title || null, roomStatus: room.status, hasStream: !!room.streamData, noFlv: true };
  return { live: true, user, title: room.title || null, flv };
}

function sendCached(res, status, obj) {
  res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.status(status).json(obj);
}

module.exports = async (req, res) => {
  const cfg = redisConfig();

  try {
    if (req.method === "GET") {
      const wantStream = /[?&]stream=1(&|$)/.test(req.url || "");
      if (!cfg) {
        return wantStream
          ? sendCached(res, 200, { live: false })
          : send(res, 200, { configured: false, url: null });
      }
      const url = (await redisCommand(cfg, ["GET", KEY])) || null;
      if (!wantStream) return send(res, 200, { configured: true, url });
      if (url && flvUrl(url)) {
        return sendCached(res, 200, { live: true, flv: url, user: "laam_official", title: null, url });
      }
      const t = url ? tiktokUser(url) : null;
      if (!t || !t.user) return sendCached(res, 200, { live: false, url });
      const info = await tiktokStream(t.user).catch(() => ({ live: false, user: t.user }));
      return sendCached(res, 200, { ...info, url });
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
      const canonical = await canonicalLiveUrl(url);
      if (!canonical) {
        return send(res, 400, {
          error: "URL inválida — cole o link da live do YouTube, do TikTok ou o FLV direto do CDN.",
        });
      }
      await redisCommand(cfg, ["SET", KEY, canonical]);
      return send(res, 200, { ok: true, url: canonical });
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
