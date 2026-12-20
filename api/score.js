// Placar ao vivo Cybershoke — Vercel Serverless Function.
// GET  -> busca a partida configurada na API do Cybershoke e retorna
//         { live, finished, score:[a,b], map, teams:[[...],[...]], url, ts }
// POST {url}   + x-admin-pin -> troca a partida acompanhada
// POST {clear} + x-admin-pin -> para de acompanhar
// POST {manual:{score:[a,b],map,label}} + x-admin-pin -> placar manual (plano B)
// POST {manual:null} + x-admin-pin -> limpa o placar manual
// A página do Cybershoke é SPA; os dados vêm de
// POST https://cybershoke.net/api/v1/custom-matches/lobbys/info {id_lobby}

const crypto = require("crypto");

const KEY = "cs2-bracket-score-url-v1";
const MANUAL_KEY = "cs2-bracket-score-manual-v1";
const FAIL_PREFIX = "cs2-bracket-pinfail:";
const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;
const MAX_BYTES = 4 * 1024;
const DEFAULT_URL = "https://cybershoke.net/pt/match/14925837";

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

function send(res, status, obj, cache) {
  res.setHeader(
    "Cache-Control",
    cache ? "public, s-maxage=30, stale-while-revalidate=60" : "no-store"
  );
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
  if (!process.env.ADMIN_PIN) {
    send(res, 403, { error: "Trocar a partida está desabilitado." });
    return false;
  }
  const failKey = FAIL_PREFIX + clientIp(req);
  const fails = Number((await redisCommand(cfg, ["GET", failKey])) || 0);
  if (fails >= MAX_FAILS) {
    send(res, 429, { error: "Muitas tentativas de PIN. Tente de novo em alguns minutos." });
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

// Só aceita cybershoke.net[/<lang>]/match/<id>; retorna {id,url} canônico.
function parseMatchUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "https:") return null;
    if (!/(^|\.)cybershoke\.net$/.test(u.hostname)) return null;
    const m = u.pathname.match(/^(?:\/[a-z]{2})?\/match\/(\d+)\/?$/);
    if (!m) return null;
    return { id: m[1], url: `https://cybershoke.net/pt/match/${m[1]}` };
  } catch (e) {
    return null;
  }
}

function mapLabel(raw) {
  let name = "";
  if (typeof raw === "string") name = raw;
  else if (raw && typeof raw === "object") name = raw.name || raw.map_name || "";
  name = String(name || "").replace(/^de_/i, "");
  if (!name) return null;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function playerName(p) {
  if (!p || typeof p !== "object") return null;
  const name =
    p.name || p.nickname || p.username || p.personaname || p.steam_name || p.login;
  return name ? String(name).slice(0, 40) : null;
}

// Extrai placar/mapa/times da resposta de lobbys/info (defensivo: os
// campos variam entre lobby aguardando, partida ao vivo e finalizada).
// Slots: T=3, CT=2. Status: 13/16 ao vivo, 15/3 finalizada, 14 cancelada.
function parseLobby(data, url) {
  const d = data && typeof data === "object" ? data : {};
  const status = Number(d.status ?? d.match_status ?? d.id_status);
  const stats = d.match_stats || {};
  let cur = stats.base || stats;
  if (stats.bo && typeof stats.bo === "object") {
    const keys = Object.keys(stats.bo).sort((a, b) => Number(a) - Number(b));
    if (keys.length) cur = stats.bo[keys[keys.length - 1]] || cur;
  }
  const scoreOf = (slot) => {
    const v =
      cur?.[`team_${slot}`]?.score ??
      stats?.[`team_${slot}`]?.score ??
      cur?.[`score_team_${slot}`];
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const settings = d.match_settings || {};
  const map =
    mapLabel(settings.map_name) ||
    mapLabel(Array.isArray(settings.maps) ? settings.maps[0] : null) ||
    mapLabel(d.map_name) ||
    mapLabel(d.map);
  const players = d.players ? Object.values(d.players) : [];
  const team = (slot) =>
    players
      .filter((p) => Number(p?.id_slot) === slot)
      .map(playerName)
      .filter(Boolean)
      .slice(0, 5);
  const endTs = Number(d.dates?.unixtime_match_end || d.unixtime_match_end);
  return {
    live: status === 13 || status === 16,
    finished: status === 15 || status === 3,
    canceled: status === 14,
    status: Number.isFinite(status) ? status : null,
    score: [scoreOf(3), scoreOf(2)],
    map,
    teams: [team(3), team(2)],
    url,
    finishedAt: endTs > 0 ? endTs * 1000 : null,
    ts: Date.now(),
  };
}

async function fetchScore(match) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(
      "https://cybershoke.net/api/v1/custom-matches/lobbys/info",
      {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "Accept-Language": "pt-BR,pt;q=0.9",
          Origin: "https://cybershoke.net",
          Referer: match.url,
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        },
        body: JSON.stringify({
          id_lobby: Number(match.id),
          players_waiting_all: false,
        }),
      }
    );
    if (!res.ok) throw new Error(`Cybershoke respondeu ${res.status}`);
    const json = await res.json();
    if (!json || json.result === "error" || !json.data) {
      throw new Error("Cybershoke sem dados da partida");
    }
    return parseLobby(json.data, match.url);
  } finally {
    clearTimeout(timer);
  }
}

function parseManual(raw) {
  if (!raw || typeof raw !== "object") return null;
  const sc = Array.isArray(raw.score) ? raw.score : [];
  const a = Number(sc[0]), b = Number(sc[1]);
  if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
  if (a < 0 || a > 99 || b < 0 || b > 99) return null;
  const clean = (v, max) =>
    String(v || "").replace(/[<>]/g, "").trim().slice(0, max) || null;
  return { score: [a, b], map: clean(raw.map, 30), label: clean(raw.label, 120) };
}

const handler = async (req, res) => {
  const cfg = redisConfig();
  try {
    if (req.method === "GET") {
      let stored = null;
      if (cfg) {
        const manualRaw = await redisCommand(cfg, ["GET", MANUAL_KEY]);
        if (manualRaw) {
          try {
            const manual = parseManual(JSON.parse(manualRaw));
            if (manual) {
              stored = await redisCommand(cfg, ["GET", KEY]);
              const m = stored === "none" ? null : parseMatchUrl(stored || DEFAULT_URL);
              return send(res, 200, {
                live: true, finished: false, manual: true,
                score: manual.score, map: manual.map, label: manual.label,
                teams: [[], []], url: m ? m.url : null, ts: Date.now(),
              });
            }
          } catch (e) { /* manual corrompido: cai pro automático */ }
        }
        stored = await redisCommand(cfg, ["GET", KEY]);
      }
      if (stored === "none") {
        return send(res, 200, { live: false, finished: false, url: null, ts: Date.now() }, true);
      }
      const match = parseMatchUrl(stored || DEFAULT_URL);
      if (!match) {
        return send(res, 200, { live: false, finished: false, url: null, ts: Date.now() }, true);
      }
      try {
        return send(res, 200, await fetchScore(match), true);
      } catch (e) {
        return send(
          res,
          200,
          { live: false, finished: false, error: true, url: match.url, ts: Date.now() },
          true
        );
      }
    }

    if (req.method === "POST") {
      if (!cfg) {
        return send(res, 503, { error: "Placar indisponível (banco não configurado)." });
      }
      if (!(await checkPin(cfg, req, res))) return;
      const body = await readBody(req);
      if (body && "manual" in body) {
        if (body.manual === null) {
          await redisCommand(cfg, ["DEL", MANUAL_KEY]);
          return send(res, 200, { ok: true, manual: null });
        }
        const manual = parseManual(body.manual);
        if (!manual) {
          return send(res, 400, { error: "Placar manual inválido (score 0-99)." });
        }
        await redisCommand(cfg, ["SET", MANUAL_KEY, JSON.stringify(manual)]);
        return send(res, 200, { ok: true, manual });
      }
      if (body && body.clear === true) {
        await redisCommand(cfg, ["SET", KEY, "none"]);
        await redisCommand(cfg, ["DEL", MANUAL_KEY]);
        return send(res, 200, { ok: true, url: null });
      }
      const match = parseMatchUrl(body && body.url);
      if (!match) {
        return send(res, 400, {
          error: "Link inválido. Cole um link cybershoke.net/pt/match/<id>.",
        });
      }
      await redisCommand(cfg, ["SET", KEY, match.url]);
      await redisCommand(cfg, ["DEL", MANUAL_KEY]);
      return send(res, 200, { ok: true, url: match.url });
    }

    res.setHeader("Allow", "GET, POST");
    return send(res, 405, { error: "Método não permitido." });
  } catch (err) {
    const status = err.status || 500;
    return send(res, status, {
      error: status === 500 ? "Erro interno." : err.message,
    });
  }
};

module.exports = handler;
module.exports.parseLobby = parseLobby;
module.exports.parseMatchUrl = parseMatchUrl;
module.exports.parseManual = parseManual;
