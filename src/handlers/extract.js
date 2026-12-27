// api/extract.js - API Multi-Provedores com RELAY GLOBAL em todas as fontes
// VERSÃO RÁPIDA v3: Otimização extrema de subrequests para respeitar o limite de 50 do Cloudflare Free.
// (o grupo devolve assim que tem fonte, sem esperar o provedor mais lento), relay mais curto,
// cache curto nos grupos rápidos, TMDB opcional, timings por provedor e arrival_ms por fonte.

export const config = { maxDuration: 30 };

import { AsyncLocalStorage } from 'node:async_hooks';

// ============ ORÇAMENTO GLOBAL DE SUBREQUESTS ============
// Plano grátis do Workers: 50 subrequests por invocação. Sem orçamento,
// os provedores/addons consomem tudo e a sonda de iniciabilidade estoura
// ("Too many subrequests"). Aqui cada fetch real (provedor, addon, resolve,
// TMDB, relay) reivindica 1 crédito ANTES de sair; a fase de provedores
// tem teto próprio e uma reserva fica intocada para a sonda. Quem chega
// depois do teto recebe erro de orçamento na hora, sem gastar subrequest.
// Margem abaixo de 50 cobre redirects seguidos pelo fetch.
const SUBREQUEST_BUDGET = Math.max(10, Number(process.env.SUBREQUEST_BUDGET || 46));
const PROBE_RESERVE = Math.max(1, Math.min(16, Number(process.env.PROBE_SUBREQUEST_RESERVE || 8)));
const subreqALS = new AsyncLocalStorage();

function createSubrequestBudget() {
  return {
    budget: SUBREQUEST_BUDGET,
    reserve: PROBE_RESERVE,
    providerCap: Math.max(1, SUBREQUEST_BUDGET - PROBE_RESERVE),
    used: 0,
    probeUsed: 0,
    denied: 0,
  };
}

// kind: 'provider' (descoberta essencial: provedores/addons/TMDB),
// 'optional' (resolve de addon e relay de reserva: só gasta se sobrar
// folga para a descoberta essencial de quem ainda não chegou) ou
// 'probe' (sonda, usa a reserva).
// Retorna false sem gastar nada quando o teto da fase já foi atingido.
function claimSubrequest(kind = 'provider', probeAllowance = null) {
  const ctx = subreqALS.getStore();
  if (!ctx) return true; // fora do handler (teste local): sem orçamento
  if (kind === 'probe') {
    const allowance = probeAllowance == null ? ctx.reserve : probeAllowance;
    if (ctx.probeUsed >= allowance || ctx.used >= ctx.budget) { ctx.denied++; return false; }
    ctx.probeUsed++;
    ctx.used++;
    return true;
  }
  const cap = kind === 'optional' ? Math.max(1, ctx.providerCap - 12) : ctx.providerCap;
  if (ctx.used >= cap) { ctx.denied++; return false; }
  ctx.used++;
  return true;
}

function subrequestDiag() {
  const ctx = subreqALS.getStore();
  if (!ctx) return null;
  return {
    used: ctx.used, budget: ctx.budget, provider_cap: ctx.providerCap,
    probe_used: ctx.probeUsed, probe_reserve: ctx.reserve, denied: ctx.denied,
  };
}
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const STREMIO_UA = 'Stremio/4.4.168';
const STREMIO_HEADERS = {
  'User-Agent': STREMIO_UA,
  'X-Stremio-Version': '4.4.168',
  'X-Stremio-Platform': 'web',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
};
const PROXY_BASE = (process.env.PROXY_BASE_URL || '').replace(/\/$/, '');

// ============ ORQUESTRAÇÃO ============
const PROVIDER_DEADLINE_MS = Number(process.env.PROVIDER_DEADLINE_MS || 12000);
const GLOBAL_DEADLINE_MS = Number(process.env.GLOBAL_DEADLINE_MS || 15000);

const PROVIDER_DEADLINE_DEFAULTS = {
  oneplayer: 3000, painel: 3000, watchplay: 5000, saimo: 5000, pobreflixofc: 8000,
  redeflix: 8000, redecanais: 8000, dioney: 8000, x2k: 9000,
  nixplay: 9000, hypetv: 9000, novelas: 9000, brflix: 9000,
  cineveo: 10000, veyra: 10000, vaiquecol: 12000, pobreflix: 12000, famousfilme: 12000, stremio: 12000,
};

function parseDeadlineOverrides(raw) {
  const out = {};
  for (const part of String(raw || '').split(',')) {
    const [k, v] = part.split(':').map((s) => (s || '').trim());
    const ms = Number(v);
    if (k && Number.isFinite(ms) && ms > 0) out[k.toLowerCase()] = ms;
  }
  return out;
}
const PROVIDER_DEADLINES = { ...PROVIDER_DEADLINE_DEFAULTS, ...parseDeadlineOverrides(process.env.PROVIDER_DEADLINES) };

const EARLY_MS_BY_GROUP = { a: 3500, b: 4500, c: 12000, d: 4500, e: 4500, f: 4500, g: 7000, h: 4500 };
const EARLY_DEFAULT_MS = Number(process.env.EARLY_DEFAULT_MS || 5000);
const EARLY_SETTLE_MS = Number(process.env.EARLY_SETTLE_MS || 1500);

const SHORT_CACHE_TTL_MS = Number(process.env.SHORT_CACHE_TTL_MS || 45000);
const CACHEABLE = new Set(['oneplayer', 'saimo', 'watchplay', 'painel', 'redeflix', 'redecanais', 'dioney', 'x2k', 'nixplay', 'hypetv', 'pobreflixofc']);

const GROUPS = {
  a: ['saimo', 'watchplay', 'painel'], b: ['redeflix', 'dioney'], c: ['vaiquecol', 'pobreflix', 'pobreflixofc', 'famousfilme'],
  d: ['cineveo', 'veyra'], e: ['novelas', 'brflix'], f: ['x2k', 'nixplay', 'hypetv'],
  g: ['stremio'], h: ['redecanais'],
};
const ALL_PROVIDERS = Object.values(GROUPS).flat();
const PROVIDER_GROUP = {};
for (const [g, list] of Object.entries(GROUPS)) for (const p of list) PROVIDER_GROUP[p] = g;

function parseWantedProviders(query) {
  const raw = String(query.providers || query.group || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!raw.length || raw.includes('all')) return new Set(ALL_PROVIDERS);
  const wanted = new Set();
  for (const token of raw) {
    if (GROUPS[token]) GROUPS[token].forEach((p) => wanted.add(p));
    else if (ALL_PROVIDERS.includes(token)) wanted.add(token);
  }
  return wanted.size ? wanted : new Set(ALL_PROVIDERS);
}

function withDeadline(name, fn, ms, timings, fallback) {
  const started = Date.now();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (!timings[name]) timings[name] = { ms: Date.now() - started, status: 'deadline' };
      resolve(fallback);
    }, Math.max(500, ms));
  });
  const work = Promise.resolve().then(fn).then((r) => {
    if (!timings[name]) {
      timings[name] = { ms: Date.now() - started, status: 'ok', count: Array.isArray(r) ? r.length : (r ? 1 : 0) };
    }
    return r;
  }).catch((e) => {
    if (!timings[name]) timings[name] = { ms: Date.now() - started, status: 'error', error: String(e?.message || e).slice(0, 120) };
    return fallback;
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const shortCache = new Map();
async function cachedRun(key, ttl, fn) {
  const hit = shortCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  const value = await fn();
  if (Array.isArray(value) && value.length) {
    if (shortCache.size > 400) {
      const now = Date.now();
      for (const [k, v] of shortCache) if (v.exp <= now) shortCache.delete(k);
      if (shortCache.size > 400) shortCache.clear();
    }
    shortCache.set(key, { value, exp: Date.now() + ttl });
  }
  return value;
}

const tmdbCache = new Map();

// ============ RELAY (global) ============
const RELAY_URL = (process.env.RELAY_URL || '').replace(/\/$/, '');
const RELAY_KEY = process.env.RELAY_KEY || '';
const RELAY_TIMEOUT_MS = Number(process.env.RELAY_TIMEOUT_MS || 10000);
const RELAY_DIRECT_TIMEOUT_MS = Number(process.env.RELAY_DIRECT_TIMEOUT_MS || 7000);
const DIRECT_MAX_MS = Number(process.env.DIRECT_MAX_MS || 9000);
const RELAY_MAX_MS = Number(process.env.RELAY_MAX_MS || 10000);
const RELAY_RETRY_STATUS = new Set([0, 401, 403, 407, 429, 451, 500, 502, 503, 504]);

function buildRelayTarget(url) {
  return `${RELAY_URL}${RELAY_URL.includes('?') ? '&' : '?'}url=${encodeURIComponent(url)}`;
}

async function rfetchTracked(url, init = {}, opts = {}) {
  const { relay = true, forceRelay = false, probeOverflow = false } = opts;
  const directTimeoutMs = Math.min(opts.directTimeoutMs ?? RELAY_DIRECT_TIMEOUT_MS, DIRECT_MAX_MS);
  const relayTimeoutMs = Math.min(opts.relayTimeoutMs ?? RELAY_TIMEOUT_MS, RELAY_MAX_MS);
  const runFetch = async (target, timeoutMs, extraHeaders = {}, kind = 'provider') => {
    // probeOverflow: fluxo crítico e curto (ex.: Pobreflix) pode usar a reserva
    // da sonda quando o teto dos provedores já estourou.
    if (!claimSubrequest(kind) && !(probeOverflow && claimSubrequest('probe'))) return { ok: false, error: 'subrequest_budget', budget: true };
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), timeoutMs);
    try {
      const r = await fetch(target, { ...init, signal: c.signal, headers: { ...(init.headers || {}), ...extraHeaders } });
      return { ok: true, res: r };
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? 'timeout' : String(e?.message || e) };
    } finally {
      clearTimeout(t);
    }
  };
  const canRelay = !!(relay && RELAY_URL);
  const relayFirst = forceRelay && canRelay;
  let direct = null;
  if (!relayFirst) {
    direct = await runFetch(url, directTimeoutMs);
    if (direct.ok) {
      if (direct.res.ok || !canRelay || !RELAY_RETRY_STATUS.has(direct.res.status)) return { res: direct.res, via: 'direct' };
    } else if (!canRelay || direct.budget) {
      // Orçamento estourado: tentar o relay só gastaria outro crédito negado.
      throw new Error(direct.error || 'network');
    }
  }
  const rr = await runFetch(buildRelayTarget(url), relayTimeoutMs, RELAY_KEY ? { 'x-relay-key': RELAY_KEY } : {}, relayFirst ? 'provider' : 'optional');
  if (rr.ok) {
    if (direct?.ok) direct.res.body?.cancel?.().catch(() => {});
    return { res: rr.res, via: 'relay' };
  }
  if (direct?.ok) return { res: direct.res, via: 'direct' };
  if (relayFirst) {
    const d = await runFetch(url, directTimeoutMs, {}, 'optional');
    if (d.ok) return { res: d.res, via: 'direct' };
  }
  throw new Error(rr.error || 'relay-error');
}

async function rfetch(url, init = {}, opts = {}) {
  const { res } = await rfetchTracked(url, init, opts);
  return res;
}

async function rjson(url, init = {}, ms = 8000, opts = {}) {
  try {
    const r = await rfetch(url, init, { ...opts, directTimeoutMs: ms });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  } catch (e) {
    return { status: 0, data: null, error: String(e?.message || e) };
  }
}

// ============ HELPERS BASE ============
function getEffectiveProxyBase(req) {
  if (process.env.PROXY_BASE_URL) return process.env.PROXY_BASE_URL.replace(/\/$/, '');
  if (PROXY_BASE) return PROXY_BASE;
  if (req) {
    const host = req.headers?.['x-forwarded-host'] || req.headers?.host;
    const proto = req.headers?.['x-forwarded-proto'] || (req.connection?.encrypted ? 'https' : 'http');
    if (host) return `${proto}://${host}`.replace(/\/$/, '');
  }
  return '';
}

function buildProxiedUrl(fonte, proxyBase = PROXY_BASE) {
  if (!fonte?.url) return '';
  const base = (proxyBase || PROXY_BASE || '').replace(/\/$/, '');
  if (!base) return fonte.url;
  if (fonte.url.startsWith(base)) return fonte.url;
  const cleanUrl = String(fonte.url).replace(/\\u0026/g, '&').replace(/\\u003d/g, '=');
  const p = new URLSearchParams();
  p.set('url', cleanUrl);
  if (fonte.referer) p.set('ref', String(fonte.referer).replace(/\\u0026/g, '&'));
  if (fonte.origin) p.set('origin', String(fonte.origin).replace(/\\u0026/g, '&'));
  if (fonte.userAgent) p.set('ua', String(fonte.userAgent).replace(/\\u0026/g, '&'));
  if (fonte.forceRelay) p.set('relay', '1');
  if (fonte.resolvePage) p.set('resolvePage', '1');
  return `${base}/api/proxy?${p.toString()}`;
}

function finalizeFonte(fonte, proxyBase = PROXY_BASE) {
  if (!fonte) return fonte;
  const original = fonte.url;
  const proxied = fonte.noProxy ? original : buildProxiedUrl(fonte, proxyBase);
  const needsHeaders = !!(fonte.referer || fonte.origin || fonte.userAgent || fonte.forceRelay);
  return {
    name: fonte.name, provider: fonte.provider, url: proxied, originalUrl: original,
    quality: fonte.quality, dub: fonte.dub, kind: fonte.kind, proxied: proxied !== original, needsHeaders,
    ...(fonte.group ? { group: fonte.group } : {}),
    ...(fonte.arrival_ms != null ? { arrival_ms: fonte.arrival_ms } : {}),
    ...(fonte.provider_rank != null ? { provider_rank: fonte.provider_rank } : {}),
    ...(fonte.referer ? { referer: fonte.referer } : {}),
    ...(fonte.origin ? { origin: fonte.origin } : {}),
    ...(fonte.forceRelay ? { forceRelay: true } : {}),
    ...(fonte.resolvePage ? { resolvePage: true } : {}),
    ...(fonte.trusted ? { trusted: true } : {}),
    ...(fonte._penalty != null ? { _penalty: fonte._penalty } : {}),
    ...(fonte._probeReason ? { _probeReason: fonte._probeReason } : {}),
    ...(fonte._fingerprint ? { _fingerprint: fonte._fingerprint } : {}),
    ...(fonte._segProbe ? { _segProbe: fonte._segProbe } : {}),
    ...(fonte._durationSec ? { _durationSec: fonte._durationSec, _durationPartial: !!fonte._durationPartial } : {}),
    ...(fonte.noProxy ? { noProxy: true } : {}),
    ...(fonte.subtitles ? { subtitles: fonte.subtitles } : {}),
  };
}

// ============ VALIDAÇÃO DE INICIABILIDADE (OTIMIZADA) ============
const probeCache = new Map();
const PROBE_TTL_MS = 5 * 60 * 1000;
const START_PROBE_TIMEOUT_MS = 1600;
const PROBE_RACE_DEADLINE_MS = 2200;
const PROBE_CONCURRENCY = 4;
const PROBE_MAX_CANDIDATES = 8;

async function readCapped(res, cap) {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) { chunks.push(value); total += value.length; }
    }
  } catch { /* corpo cortado: usa o que veio */ }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(Math.min(total, cap));
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.length, out.length - off);
    if (take <= 0) break;
    out.set(c.subarray(0, take), off);
    off += take;
  }
  return out;
}

async function probeFetch(url, fonte, cap, probeAllowance = null, timeoutMs = START_PROBE_TIMEOUT_MS) {
  // Um único fetch por sonda = um único crédito do orçamento. Sem a
  // tentativa direta+relay do rfetchTracked, que dobrava o gasto e
  // estourava o limite. Fonte que exige relay vai direto pelo relay.
  if (!claimSubrequest('probe', probeAllowance)) {
    const e = new Error('subrequest_budget');
    e.budget = true;
    throw e;
  }
  const headers = { 'User-Agent': BROWSER_UA, Accept: '*/*', Range: `bytes=0-${cap - 1}` };
  try {
    const proxied = new URL(fonte.url);
    const ua = proxied.searchParams.get('ua');
    if (ua) headers['User-Agent'] = ua;
  } catch { /* url direta */ }
  if (fonte.referer) headers.Referer = fonte.referer;
  if (fonte.origin) headers.Origin = fonte.origin;
  const useRelay = !!(fonte.forceRelay && RELAY_URL);
  const target = useRelay ? buildRelayTarget(url) : url;
  if (useRelay && RELAY_KEY) headers['x-relay-key'] = RELAY_KEY;
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), Math.max(300, timeoutMs));
  let res;
  try {
    res = await fetch(target, { headers, redirect: 'follow', signal: c.signal });
  } finally {
    clearTimeout(t);
  }
  const bytes = res.status < 400 ? await readCapped(res, cap) : new Uint8Array(0);
  if (res.status >= 400) res.body?.cancel?.().catch(() => {});
  return { status: res.status, ct: (res.headers.get('content-type') || '').toLowerCase(), headers: res.headers, bytes };
}

function tsVideoStreamType(b) {
  let pmtPid = null;
  for (let o = 0; o + 188 <= b.length; o += 188) {
    if (b[o] !== 0x47) continue;
    const pid = ((b[o + 1] & 0x1f) << 8) | b[o + 2];
    const pusi = !!(b[o + 1] & 0x40);
    const afc = (b[o + 3] >> 4) & 3;
    let off = o + 4;
    if (afc === 2 || afc === 3) off += 1 + b[off];
    if (afc === 0 || off >= o + 188 || !pusi) continue;
    const p = off + 1 + b[off];
    if (p + 12 >= o + 188) continue;
    if (pid === 0 && b[p] === 0x00) {
      const secLen = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
      const end = Math.min(p + 3 + secLen - 4, o + 188);
      for (let q = p + 8; q + 4 <= end; q += 4) {
        const prog = (b[q] << 8) | b[q + 1];
        if (prog) { pmtPid = ((b[q + 2] & 0x1f) << 8) | b[q + 3]; break; }
      }
    } else if (pmtPid != null && pid === pmtPid && b[p] === 0x02) {
      const secLen = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
      const progInfo = ((b[p + 10] & 0x0f) << 8) | b[p + 11];
      let q = p + 12 + progInfo;
      const end = Math.min(p + 3 + secLen - 4, o + 188);
      while (q + 5 <= end) {
        const type = b[q];
        if (type === 0x24 || type === 0x1b) return type;
        const esInfo = ((b[q + 3] & 0x0f) << 8) | b[q + 4];
        q += 5 + esInfo;
      }
    }
  }
  return null;
}

function mp4Boxes(b) {
  const boxes = [];
  let o = 0;
  while (o + 8 <= b.length && boxes.length < 8) {
    let size = (b[o] * 2 ** 24) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
    const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
    if (size === 1 && o + 16 <= b.length) {
      size = Number(BigInt('0x' + [...b.subarray(o + 8, o + 16)].map((x) => x.toString(16).padStart(2, '0')).join('')));
    }
    if (!/^[a-zA-Z0-9 ]{4}$/.test(type) || size < 8) break;
    boxes.push({ type, size, at: o });
    o += size;
  }
  return boxes;
}

function analyzeStartBytes(bytes, ct, headers, baseUrl) {
  const result = { penalty: 0, reason: null, kind: null, fingerprint: null, segProbe: null, durationSec: null, durationPartial: false };
  const head = new TextDecoder().decode(bytes.subarray(0, 512)).replace(/^\uFEFF/, '').trimStart();
  if (/^<(?:!doctype|html)/i.test(head) || String(ct || '').includes('text/html')) {
    result.penalty = 80; result.reason = 'html_no_lugar_do_video';
    return result;
  }
  if (head.startsWith('#EXTM3U')) {
    result.kind = 'hls';
    const text = new TextDecoder().decode(bytes);
    const codecs = [...text.matchAll(/CODECS="([^"]+)"/gi)].map((m) => m[1].toLowerCase());
    const segs = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const segNames = segs.slice(0, 3).map((l) => {
      try { return new URL(l, baseUrl).pathname.split('/').pop(); } catch { return l.split('?')[0].split('/').pop(); }
    });
    const totalSize = (headers.get('content-range') || '').split('/')[1] || headers.get('content-length') || '';
    if (segNames.length) result.fingerprint = `hls:${totalSize}:${segNames.join('|')}`;
    // Identidade por duração sem fetch extra: soma os EXTINF da playlist
    // já baixada. Sem ENDLIST a soma é só piso (playlist truncada no cap).
    const extinf = [...text.matchAll(/#EXTINF:([0-9.]+)/gi)].map((m) => Number(m[1]) || 0);
    if (extinf.length >= 3) {
      const soma = extinf.reduce((a, b) => a + b, 0);
      // Playlist menor que o cap da sonda veio inteira, mesmo sem ENDLIST.
      result.durationPartial = !/#EXT-X-ENDLIST/i.test(text) && bytes.length >= 60000;
      result.durationSec = Math.round(soma);
      if (result.durationPartial) {
        // Playlist truncada no cap: estima o total pelo tamanho real do
        // arquivo (linhas de segmento são uniformes). Sem tamanho total,
        // fica parcial e só reprova se o piso já passou de 110%.
        const totalPl = Number((headers.get('content-range') || '').split('/')[1] || headers.get('content-length') || 0);
        if (totalPl > bytes.length) {
          result.durationSec = Math.round(soma * totalPl / bytes.length);
          result.durationPartial = false;
        }
      }
    }
    if (codecs.some((c) => /hvc1|hev1/.test(c))) {
      result.penalty = 90; result.reason = 'hevc';
    } else if (!codecs.length && segs.length) {
      const initLine = text.match(/#EXT-X-MAP:URI="([^"]+)"/i);
      try { result.segProbe = new URL(initLine ? initLine[1] : segs[0], baseUrl).toString(); } catch { /* segmento ilegível */ }
    }
    return result;
  }
  if (bytes.length > 8 && String.fromCharCode(...bytes.subarray(4, 8)) === 'ftyp') {
    result.kind = 'video';
    const boxes = mp4Boxes(bytes);
    const moov = boxes.find((x) => x.type === 'moov');
    const mdat = boxes.find((x) => x.type === 'mdat');
    const totalSize = Number((headers.get('content-range') || '').split('/')[1] || headers.get('content-length') || 0);
    if (totalSize && moov) result.fingerprint = `mp4:${totalSize}:${moov.size}`;
    // Duração do MP4 pelo mvhd dentro do moov já baixado (sem fetch extra).
    if (moov) {
      const end = Math.min(bytes.length, moov.at + moov.size);
      for (let o = moov.at + 8; o + 8 <= end;) {
        const sz = (bytes[o] * 2 ** 24) + (bytes[o + 1] << 16) + (bytes[o + 2] << 8) + bytes[o + 3];
        const tp = String.fromCharCode(bytes[o + 4], bytes[o + 5], bytes[o + 6], bytes[o + 7]);
        if (sz < 8) break;
        if (tp === 'mvhd' && o + 32 <= end) {
          const ver = bytes[o + 8];
          const u32 = (q) => (bytes[q] * 2 ** 24) + (bytes[q + 1] << 16) + (bytes[q + 2] << 8) + bytes[q + 3];
          const timescale = ver === 1 ? u32(o + 28) : u32(o + 20);
          const dur = ver === 1
            ? Number((BigInt(u32(o + 32)) << 32n) + BigInt(u32(o + 36)))
            : u32(o + 24);
          if (timescale > 0 && dur > 0) result.durationSec = Math.round(dur / timescale);
          break;
        }
        o += sz;
      }
    }
    if (moov && (!mdat || moov.at < mdat.at) && moov.size > 2 * 1024 * 1024) {
      result.penalty = 70 + Math.min(30, Math.round(moov.size / (1024 * 1024)));
      result.reason = `moov_${Math.round(moov.size / (1024 * 1024))}mb`;
    } else if (mdat && !moov) {
      result.penalty = 55; result.reason = 'moov_no_fim';
    }
  }
  return result;
}

function cachedProbe(fonte) {
  const hit = probeCache.get(fonte.originalUrl || fonte.url);
  return hit && hit.exp > Date.now() ? hit.value : null;
}

async function probeFonte(fonte, probeAllowance = null, timeoutMs = START_PROBE_TIMEOUT_MS) {
  const cacheKey = fonte.originalUrl || fonte.url;
  const hit = cachedProbe(fonte);
  if (hit) return hit;
  let result = { penalty: 0, reason: null, kind: null, fingerprint: null, segProbe: null, durationSec: null, durationPartial: false };
  try {
    const r = await probeFetch(cacheKey, fonte, 65536, probeAllowance, timeoutMs);
    if (r.status >= 400) {
      result.penalty = 80; result.reason = `http_${r.status}`;
    } else {
      result = analyzeStartBytes(r.bytes, r.ct, r.headers, cacheKey);
      const totalSize = Number((r.headers.get('content-range') || '').split('/')[1] || r.headers.get('content-length') || 0);
      if (result.kind === 'video' && r.status === 200 && totalSize > 50 * 1024 * 1024) {
        result.penalty = Math.max(result.penalty, 60);
        result.reason = result.reason || 'sem_range';
      }
    }
  } catch {
    // Erro de sonda (timeout, orçamento, rede, limite do Worker) nunca é
    // exposto ao cliente: a fonte fica simplesmente não verificada.
    return { penalty: 25, reason: 'nao_verificada', kind: null, fingerprint: null, segProbe: null, unverified: true };
  }
  if (probeCache.size > 400) probeCache.clear();
  probeCache.set(cacheKey, { exp: Date.now() + PROBE_TTL_MS, value: result });
  return result;
}

// ==========================================================
// SONDA EM CORRIDA: vale para quem responder primeiro.
// Candidatas são as não verificadas em melhor posição atual (a lista já
// vem ordenada por dublagem/qualidade), com diversidade de provedor na
// frente para não gastar a reserva sondando o mesmo provedor repetido.
// Um pool pequeno dispara sondas em paralelo; cada uma custa 1 crédito
// da reserva e tem timeout curto. Quem responde dentro do prazo ganha
// veredito (e sobe ou desce no ranking); quem não responde, ou nem chega
// a ser sondado por falta de crédito, fica como não verificado.
// ==========================================================
async function validateStartability(list, { complete = false } = {}) {
  if (list.length < 2) return list;

  const applyProbe = (fonte, probe) => {
    fonte._penalty = probe.penalty;
    if (probe.reason) fonte._probeReason = probe.reason;
    if (probe.kind && fonte.kind !== probe.kind) fonte.kind = probe.kind;
    fonte._fingerprint = probe.fingerprint;
    if (probe.segProbe) fonte._segProbe = probe.segProbe;
    if (probe.durationSec) { fonte._durationSec = probe.durationSec; fonte._durationPartial = !!probe.durationPartial; }
  };

  // Cache é grátis: aplica em todas as não verificadas sem gastar crédito
  // nem vaga na corrida.
  for (const fonte of list) {
    if (fonte._penalty != null) continue;
    const hit = cachedProbe(fonte);
    if (hit) applyProbe(fonte, hit);
  }

  const ctx = subreqALS.getStore();
  // Com provedores ainda rodando em background, a sonda só pode usar a
  // reserva intocada. Com tudo encerrado, pode usar o que sobrou do teto.
  const probeAllowance = !ctx
    ? PROBE_MAX_CANDIDATES
    : complete
      ? Math.max(0, ctx.budget - ctx.used)
      : ctx.reserve;

  // Só sonda quem pode disputar o topo: se já há fonte verificada boa,
  // candidata que nem verificada alcançaria a nota dela (com folga de um
  // degrau de qualidade) não gasta crédito nem segura a resposta.
  const qScore = (q) => (q === '4K' ? 40 : q === '1080p' ? 30 : q === '720p' ? 20 : 10);
  const potential = (f) => (f.dub ? 100 : 0) + qScore(f.quality);
  const verifiedScores = list
    .filter((f) => f._penalty != null && f._penalty < 30)
    .map((f) => potential(f) - f._penalty);
  const bestVerified = verifiedScores.length ? Math.max(...verifiedScores) : null;
  const unverified = list.filter((f) => f._penalty == null
    && (bestVerified == null || potential(f) >= bestVerified - 10));
  const seenProvider = new Set();
  const firstOfProvider = [];
  const repeats = [];
  for (const fonte of unverified) {
    const key = String(fonte.provider || fonte.name || '');
    if (seenProvider.has(key)) repeats.push(fonte);
    else { seenProvider.add(key); firstOfProvider.push(fonte); }
  }
  const queue = [...firstOfProvider, ...repeats].slice(0, PROBE_MAX_CANDIDATES);

  if (probeAllowance > 0 && queue.length) {
    const deadline = Date.now() + PROBE_RACE_DEADLINE_MS;
    let next = 0;
    const worker = async () => {
      while (next < queue.length) {
        const remaining = deadline - Date.now();
        if (remaining <= 250) return;
        const fonte = queue[next++];
        const probe = await probeFonte(
          fonte,
          probeAllowance,
          Math.min(START_PROBE_TIMEOUT_MS, remaining),
        );
        // Só aplica se respondeu dentro do prazo da corrida; sonda lenta
        // que estourou o deadline não segura a resposta nem ganha veredito.
        if (Date.now() <= deadline + 250) applyProbe(fonte, probe);
      }
    };
    const lanes = Math.max(1, Math.min(PROBE_CONCURRENCY, probeAllowance, queue.length));
    await Promise.race([
      Promise.all(Array.from({ length: lanes }, () => worker())),
      new Promise((resolve) => setTimeout(resolve, PROBE_RACE_DEADLINE_MS + 300)),
    ]);
  }

  // Fonte que não deu pra verificar não pode furar a fila na frente de
  // fonte verificada: penalidade padrão de não verificada.
  for (const fonte of list) {
    if (fonte._penalty == null) {
      fonte._penalty = 25;
      fonte._probeReason = 'nao_verificada';
    }
  }

  // Identidade por duração (filme): fonte medida fora de ±10% do runtime
  // TMDB é outro filme/trailer/corte — sai da resposta e não conta como
  // fonte válida pra entrada no catálogo. Playlist parcial só reprova se
  // o piso já passou de 110%. Sem medição, não reprova (não inventa).
  const runtimeMin = subreqALS.getStore()?.runtimeMin || 0;
  let identityChecked = list;
  if (runtimeMin > 0) {
    identityChecked = list.filter((fonte) => {
      if (!fonte._durationSec) return true;
      const ratio = fonte._durationSec / (runtimeMin * 60);
      const divergente = fonte._durationPartial ? ratio > 1.1 : (ratio < 0.9 || ratio > 1.1);
      if (divergente) fonte._identityFail = true;
      return !divergente;
    });
  }

  // Playlist/arquivo idêntico de outro provedor não ganha nova chance no player:
  // mantém só a primeira ocorrência (a lista já vem ordenada por qualidade).
  const seenFp = new Set();
  return identityChecked.filter((fonte) => {
    if (!fonte._fingerprint) return true;
    if (seenFp.has(fonte._fingerprint)) return false;
    seenFp.add(fonte._fingerprint);
    return true;
  });
}

// ============ REDEFLIX ============
async function getRedeFlixSources(tmdb, type, season, episode, diag = {}) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return []; }
  const isTv = type === 'tv' || type === 'series';
  const pageUrl = isTv ? `https://redeflixapi.click/serie/${tmdb}/${season}/${episode}` : `https://redeflixapi.click/filme/${tmdb}`;
  try {
    const pageRes = await rfetch(pageUrl, { headers: { 'User-Agent': BROWSER_UA, 'Referer': 'https://redeflixapi.click/' } }, { directTimeoutMs: 8000 });
    if (!pageRes.ok) { diag.status = `falha_pagina_${pageRes.status}`; return []; }
    const html = await pageRes.text();
    const match = html.match(/fastLaunchTickets\s*=\s*(\{.*?\});/);
    if (!match) { diag.status = 'sem_tickets'; return []; }
    const tickets = JSON.parse(match[1]);
    const audioKeys = Object.keys(tickets).filter((k) => typeof tickets[k] === 'string' && tickets[k].trim());
    if (!audioKeys.length) { diag.status = 'tickets_vazios'; return []; }
    const fetchTicket = async (key) => {
      const ticketVal = tickets[key];
      if (!ticketVal) return null;
      try {
        const sourceRes = await rfetch('https://redeflixapi.click/playerkys/source.php', {
          method: 'POST',
          headers: { 'User-Agent': BROWSER_UA, 'Referer': pageUrl, 'Origin': 'https://redeflixapi.click', 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-Requested-With': 'RedeFlixPlayer' },
          body: JSON.stringify({ ticket: ticketVal }),
        }, { directTimeoutMs: 8000 });
        if (!sourceRes.ok) return null;
        const data = await sourceRes.json();
        if (!data?.url) return null;
        const isLeg = key.toLowerCase().includes('leg');
        return { name: `RedeFlix 1080p MP4 ${isLeg ? 'LEG' : 'DUB'}`, provider: 'RedeFlix', url: data.url, quality: '1080p', dub: !isLeg, kind: 'video', trusted: true, noProxy: true };
      } catch { return null; }
    };
    const list = (await Promise.all(audioKeys.map(fetchTicket))).filter(Boolean);
    diag.status = list.length ? 'sucesso' : 'sem_video';
    diag.total = list.length;
    return list;
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.cause?.code || err?.message || err);
    return [];
  }
}

// ============ REDECANAIS ============
// A página do filme/episódio tem 2 players: /tv/... (RedeMuvi) e /sb.php (StreamBetter).
// O /sb.php resolve pelo TMDB e devolve MP4 direto (URL assinada no Cloudflare R2):
//   séries: /sb.php?serie={tmdb}&t={temporada}&e={episodio}&json=1
//   filmes: /sb.php?filme={tmdb}&json=1
// Legenda (quando a fonte tem): /sb.php?...&leg={índice da fonte} -> VTT.
// O /api/resolve antigo foi desativado (410).
const REDECANAIS_BASE = (process.env.REDECANAIS_BASE || 'https://redecanaisbr4.com').replace(/\/$/, '');
// Qualidade real do MP4: lê o box tkhd (largura x altura) com Range, sem baixar o arquivo.
const MP4_Q_HEIGHT = [[2160, '2160p'], [1440, '1440p'], [1080, '1080p'], [720, '720p'], [480, '480p'], [360, '360p'], [240, '240p']];
const MP4_Q_WIDTH = [[3840, '2160p'], [2560, '1440p'], [1920, '1080p'], [1280, '720p'], [854, '480p'], [640, '360p'], [426, '240p']];
function mp4QualityFromDims(w, h) {
  // Cinema cortado (mais largo que 16:9): usa a largura como referência; senão, a altura.
  const useWidth = h <= w && w / h > 16 / 9 + 0.02;
  const steps = useWidth ? MP4_Q_WIDTH : MP4_Q_HEIGHT;
  const basis = Math.round(useWidth ? w : h);
  for (const [min, label] of steps) if (basis >= min) return label;
  return `${basis}p`;
}
function mp4DimsFromBuffer(buf, base = 0) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const fourcc = (r) => String.fromCharCode(buf[r], buf[r + 1], buf[r + 2], buf[r + 3]);
  const tracks = [];
  const walk = (start, end, trak) => {
    let off = start;
    while (off + 8 <= end) {
      const rel = off - base;
      if (rel + 8 > buf.byteLength) break;
      let size = dv.getUint32(rel);
      const type = fourcc(rel + 4);
      let hdr = 8;
      if (size === 1) {
        if (rel + 16 > buf.byteLength) break;
        size = Number(dv.getBigUint64(rel + 8));
        hdr = 16;
      }
      if (size === 0) size = end - off;
      if (size < hdr) break;
      const boxEnd = Math.min(off + size, end);
      if (type === 'moov' || type === 'mdia') walk(off + hdr, boxEnd, trak);
      else if (type === 'trak') { const t = { w: 0, h: 0, video: false }; tracks.push(t); walk(off + hdr, boxEnd, t); }
      else if (trak && type === 'tkhd' && off + size <= end && rel + size <= buf.byteLength) {
        const w = dv.getUint32(rel + size - 8) / 65536;
        const h = dv.getUint32(rel + size - 4) / 65536;
        if (w > 0 && h > 0) { trak.w = w; trak.h = h; }
      } else if (trak && type === 'hdlr' && rel + 20 <= buf.byteLength) {
        if (fourcc(rel + 16) === 'vide') trak.video = true;
      }
      off += size;
    }
  };
  walk(base, base + buf.byteLength, null);
  const sized = tracks.filter((t) => t.w > 0 && t.h > 0);
  const pool = sized.filter((t) => t.video).length ? sized.filter((t) => t.video) : sized;
  if (!pool.length) return null;
  pool.sort((a, b) => b.w * b.h - a.w * a.h);
  const { w, h } = pool[0];
  return { width: Math.round(w), height: Math.round(h), quality: mp4QualityFromDims(w, h) };
}
async function readMp4Quality(url, headers, ms = 5000) {
  const CHUNK = 131072;
  const readRange = async (range) => {
    const res = await rfetch(url, { redirect: 'follow', headers: { ...headers, Range: range } }, { directTimeoutMs: ms });
    if (res.status !== 206) {
      const len = Number(res.headers.get('content-length') || 0);
      if (!res.ok || len > 512 * 1024) { await res.body?.cancel?.().catch(() => {}); return null; }
    }
    return { res, buf: new Uint8Array(await res.arrayBuffer()) };
  };
  let first = null;
  try { first = await readRange(`bytes=0-${CHUNK - 1}`); } catch { first = null; }
  if (!first) return null;
  const d1 = mp4DimsFromBuffer(first.buf, 0);
  if (d1) return d1;
  const cr = first.res.headers.get('content-range') || '';
  const total = Number((/\/(\d+)\s*$/.exec(cr) || [])[1] || 0);
  // moov fora do começo (depois de um mdat grande): calcula o offset pelo tamanho do box anterior.
  let moovOff = 0;
  const dv = new DataView(first.buf.buffer, first.buf.byteOffset, first.buf.byteLength);
  for (let off = 0; off + 8 <= first.buf.byteLength;) {
    let size = dv.getUint32(off);
    const type = String.fromCharCode(first.buf[off + 4], first.buf[off + 5], first.buf[off + 6], first.buf[off + 7]);
    if (size === 1 && off + 16 <= first.buf.byteLength) size = Number(dv.getBigUint64(off + 8));
    if (size < 8) break;
    if (type === 'moov') { if (off + size > first.buf.byteLength) moovOff = off; break; }
    if (off + size > first.buf.byteLength) { moovOff = off + size; break; }
    off += size;
  }
  let range = '';
  let base = 0;
  if (moovOff > 0 && (!total || moovOff < total)) {
    base = moovOff;
    range = `bytes=${moovOff}-${Math.min(moovOff + CHUNK - 1, (total || moovOff + CHUNK) - 1)}`;
  } else if (total > CHUNK) {
    base = total - CHUNK;
    range = `bytes=-${CHUNK}`;
  } else return null;
  try {
    const second = await readRange(range);
    return second ? mp4DimsFromBuffer(second.buf, base) : null;
  } catch { return null; }
}
async function getRedeCanaisSources(tmdb, type, season, episode, diag = {}, proxyBase = '') {
  if (!tmdb) { diag.status = 'sem_tmdb'; return []; }
  diag.base = REDECANAIS_BASE;
  const isTv = type === 'tv' || type === 'series';
  const s = Math.max(1, Number(season || 1) | 0);
  const e = Math.max(1, Number(episode || 1) | 0);
  const query = isTv ? `serie=${encodeURIComponent(tmdb)}&t=${s}&e=${e}` : `filme=${encodeURIComponent(tmdb)}`;
  const sbUrl = `${REDECANAIS_BASE}/sb.php?${query}`;
  diag.sb_url = sbUrl;
  try {
    const r = await rjson(`${sbUrl}&json=1`, { headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json, text/javascript, */*; q=0.01', Referer: sbUrl } }, 8000);
    const data = r.data;
    if (!data || data.ok !== true || !Array.isArray(data.fontes)) {
      diag.status = 'nao_encontrado';
      diag.error = r.error ? String(r.error).slice(0, 120) : `http_${r.status}`;
      return [];
    }
    const base = (proxyBase || PROXY_BASE || '').replace(/\/$/, '');
    const probeHeaders = { 'User-Agent': BROWSER_UA, Referer: sbUrl, Origin: REDECANAIS_BASE };
    const list = await Promise.all(data.fontes.map(async (f, idx) => {
      if (!f || !f.url || !/^https?:\/\//i.test(f.url)) return null;
      const isD = f.audio === 'dublado';
      const isLeg = f.audio === 'legendado';
      const tag = isD ? 'DUB' : isLeg ? 'LEG' : 'VR';
      const subtitles = [];
      if (f.leg) {
        const legUrl = `${sbUrl}&leg=${idx}`;
        subtitles.push({ label: f.legnom || 'Português', lang: f.leglng || 'pt', url: base ? `${base}/api/proxy?url=${encodeURIComponent(legUrl)}&ref=${encodeURIComponent(sbUrl)}` : legUrl });
      }
      let info = null;
      try { info = await readMp4Quality(f.url, probeHeaders); } catch { info = null; }
      const quality = info?.quality || null;
      if (info) (diag.dimensoes ||= {})[`${isTv ? `${s}x${e} ` : ''}${tag}`] = `${info.width}x${info.height}`;
      return {
        name: `RedeCanais ${isTv ? `${s}x${e} ` : ''}MP4 ${quality ? `${quality} ` : ''}${tag}`,
        provider: 'RedeCanais',
        url: f.url,
        quality,
        dub: isD,
        kind: 'video',
        trusted: true,
        referer: sbUrl,
        origin: REDECANAIS_BASE,
        userAgent: BROWSER_UA,
        ...(subtitles.length ? { subtitles } : {}),
      };
    }));
    const out = list.filter(Boolean);
    diag.status = out.length ? 'sucesso' : 'nao_encontrado';
    diag.total = out.length;
    diag.title = data.titulo || null;
    diag.qualidade = out.map((o) => o.quality || '?').join(',');
    return out;
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err).slice(0, 120);
    return [];
  }
}

// ============ NOVELASFLIX ============
const NOVELASFLIX_BASE = (process.env.NOVELASFLIX_BASE || 'https://novelasflix.lol').replace(/\/$/, '');
const NOVELASCDN_BASE = 'https://novelascdn.link';
const NOVELAS_VIDEO_BASE = 'https://112234152.xyz';
function novelasSlugify(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
async function getNovelasFlixSources({ tmdb, title, season, episode, diag = {} }) {
  if (!title) { diag.status = 'sem_title'; return []; }
  const s = Math.max(1, Number(season || 1) | 0);
  const e = Math.max(1, Number(episode || 1) | 0);
  const finalSlug = `${novelasSlugify(title)}-${s}x${e}`;
  diag.slug_inferido = finalSlug;
  try {
    const pageUrl = `${NOVELASFLIX_BASE}/episodio/${finalSlug}`;
    const pageRes = await rfetch(pageUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Referer': `${NOVELASFLIX_BASE}/` } }, { directTimeoutMs: 12000 });
    if (!pageRes.ok) { diag.status = `pagina_${pageRes.status}`; return []; }
    const episodeHtml = await pageRes.text();
    const serieMatch = /novelascdn\.link\/serie\/(\d+)\/(\d+)\/(\d+)/.exec(episodeHtml);
    if (!serieMatch) { diag.status = 'sem_iframe_serie'; return []; }
    const serieId = serieMatch[1];
    const ss = serieMatch[2];
    const ep = serieMatch[3];
    diag.serieId = serieId;
    const serieUrl = `${NOVELASCDN_BASE}/serie/${serieId}/${ss}/${ep}`;
    const serieRes = await rfetch(serieUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Referer': `${NOVELASFLIX_BASE}/` } }, { directTimeoutMs: 12000 });
    if (!serieRes.ok) { diag.status = `serie_${serieRes.status}`; return []; }
    const serieHtml = await serieRes.text();
    let videoId = null;
    const activeMatch = /class="episodeOption active"[^>]*data-contentid="(\d+)"/.exec(serieHtml) || /data-contentid="(\d+)"[^>]*class="episodeOption active"/.exec(serieHtml);
    if (activeMatch) videoId = activeMatch[1];
    if (!videoId) {
      const firstMatch = /data-contentid="(\d+)"/.exec(serieHtml);
      if (firstMatch) videoId = firstMatch[1];
    }
    if (!videoId) { diag.status = 'sem_video_id'; return []; }
    diag.video_id = videoId;
    const playersPayload = { content_info: Number(videoId), content_type: '2', video_id: Number(videoId) };
    const playersRes = await rfetch(`${NOVELASCDN_BASE}/api/players`, { method: 'POST', headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/json', 'Accept': 'application/json, text/plain, */*', 'Origin': NOVELASCDN_BASE, 'Referer': `${NOVELASCDN_BASE}/` }, body: JSON.stringify(playersPayload) }, { directTimeoutMs: 12000 });
    if (!playersRes.ok) { diag.status = `players_${playersRes.status}`; return []; }
    const playersJson = await playersRes.json().catch(() => null);
    const videoUrl = playersJson?.video_url;
    if (!videoUrl) { diag.status = 'sem_video_url'; return []; }
    diag.video_url = videoUrl;
    const videoRes = await rfetch(videoUrl, { redirect: 'manual', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Referer': `${NOVELASCDN_BASE}/` } }, { directTimeoutMs: 12000 });
    const location = videoRes.headers.get('location');
    let vhash = null;
    if (location) {
      const finalUrl = location.startsWith('http') ? location : new URL(location, videoUrl).toString();
      diag.final_url = finalUrl;
      const mUrl = /[?&]data=([a-f0-9]{32})/i.exec(finalUrl);
      if (mUrl) vhash = mUrl[1];
      if (!vhash) {
        try {
          const playerRes = await rfetch(finalUrl, { headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Referer': `${NOVELASCDN_BASE}/` } }, { directTimeoutMs: 12000 });
          const playerHtml = await playerRes.text();
          const patterns = [/var\s+vhash\s*=\s*["']([a-f0-9]{32})["']/i, /vhash\s*[:=]\s*["']([a-f0-9]{32})["']/i, /[?&]data=([a-f0-9]{32})/i, /\/a\/([a-f0-9]{32})\//i];
          for (const re of patterns) { const m = re.exec(playerHtml); if (m) { vhash = m[1]; break; } }
        } catch {}
      }
    } else if (videoRes.status >= 200 && videoRes.status < 300) {
      const html = await videoRes.text();
      const patterns = [/var\s+vhash\s*=\s*["']([a-f0-9]{32})["']/i, /vhash\s*[:=]\s*["']([a-f0-9]{32})["']/i, /[?&]data=([a-f0-9]{32})/i];
      for (const re of patterns) { const m = re.exec(html); if (m) { vhash = m[1]; break; } }
    }
    if (!vhash) { diag.status = 'sem_vhash'; return []; }
    diag.vhash = vhash;
    const masterUrl = `${NOVELAS_VIDEO_BASE}/hls/${vhash}/master.txt`;
    diag.master = masterUrl;
    diag.status = 'sucesso';
    return [{ name: `NovelasFlix ${ss}x${ep} HLS DUB`, provider: 'NovelasFlix', url: masterUrl, quality: '1080p', dub: true, kind: 'hls', trusted: true, noProxy: false, referer: `${NOVELAS_VIDEO_BASE}/`, origin: NOVELAS_VIDEO_BASE, userAgent: BROWSER_UA }];
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err);
    return [];
  }
}

// ============ DIONEY ============
let session = null;
let loggingIn = null;
let loginBlockedUntil = 0;
function getDioneyCreds() {
  const email = process.env.DIONEY_EMAIL || process.env.DIONEY_USER || '';
  const password = process.env.DIONEY_PASSWORD || process.env.DIONEY_PASS || '';
  return { email: String(email).trim(), password: String(password).trim() };
}
async function getDioneyToken(creds, diag) {
  if (session && session.exp > Date.now()) return session.token;
  if (!creds.email || !creds.password) { diag.status = 'credenciais_ausentes'; return null; }
  if (Date.now() < loginBlockedUntil) { diag.status = 'login_em_pausa'; return null; }
  if (loggingIn) return loggingIn;
  loggingIn = (async () => {
    try {
      const r = await rjson('https://dioneyflix.notiffly.com.br/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: creds.email, password: creds.password }) });
      const token = r.data?.token || r.data?.data?.token;
      if (token && typeof token === 'string') {
        const ttl = Number(r.data?.expiresIn) || 900;
        session = { token, exp: Date.now() + Math.max(ttl - 120, 30) * 1000 };
        loginBlockedUntil = 0;
        return token;
      }
      loginBlockedUntil = Date.now() + 20000;
      diag.status = r.status === 0 || r.status >= 500 ? 'fonte_indisponivel' : 'login_falhou';
      diag.login_http = r.status;
      if (r.data?.error) diag.login_error = String(r.data.error).slice(0, 120);
      return null;
    } finally { loggingIn = null; }
  })();
  return loggingIn;
}
async function getDioneyUrl(tmdb, type, season, episode, diag) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return null; }
  const creds = getDioneyCreds();
  diag.creds_found = !!(creds.email && creds.password);
  const path = type === 'movie' ? `/player/movie/${tmdb}` : `/player/tv/${tmdb}/${season}/${episode}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getDioneyToken(creds, diag);
    if (!token) return null;
    const r = await rjson(`https://dioneyflix.notiffly.com.br/api${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 401 || r.status === 403) { session = null; continue; }
    const url = r.data?.videoUrl || r.data?.embedUrl || r.data?.originalUrl;
    if (typeof url === 'string' && /^https?:\/\//.test(url)) { diag.status = 'stream_encontrado'; return url; }
    diag.status = 'sem_video_no_catalogo';
    return null;
  }
  return null;
}

// ============ WATCHPLAY ============
function extractHls(html) {
  const text = String(html || '').replace(/\\\//g, '/');
  const patterns = [/(?:file|url|src|source)\s*[:=]\s*["'](https?:\/\/[^"']+?\.m3u8[^"']*)["']/i, /["'](https?:\/\/[^"'\s]+?\.m3u8[^"'\s]*)["']/i];
  for (const re of patterns) { const m = text.match(re); if (m && m[1]) return m[1]; }
  return null;
}
async function getWatchPlaySource(tmdb, type, season, episode, diag = {}) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return null; }
  const isMovie = type === 'movie';
  // REDUZIDO de 3 para 2 tentativas em paralelo para economizar subrequests
  const attempts = isMovie
    ? [['https://v1.watchplay.shop', `/movie/${tmdb}`], ['https://v2.watchplay.shop', `/filme/${tmdb}`]]
    : [['https://v1.watchplay.shop', `/tvshow/${tmdb}/${season}/${episode}`], ['https://v2.watchplay.shop', `/serie/${tmdb}/${season}/${episode}`]];

  const results = await Promise.all(attempts.map(async ([base, path]) => {
    try {
      const r = await rfetch(`${base}${path}`, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*;q=0.8', Referer: 'https://seuseriado.pages.dev/' } }, { directTimeoutMs: 7000 });
      if (!r.ok) return null;
      return extractHls(await r.text());
    } catch { return null; }
  }));
  const url = results.find(Boolean) || null;
  diag.status = url ? 'stream_encontrado' : 'sem_video';
  if (!url) return null;
  return { name: `WatchPlay ${isMovie ? '1080p ' : `${season}x${episode} `}DUB`, provider: 'WatchPlay', url, quality: '1080p', dub: true, kind: 'hls', referer: 'https://v2.watchplay.shop/', origin: 'https://v2.watchplay.shop', userAgent: BROWSER_UA };
}

// ============ XTREAM (2K / NIX / HYPETV) ============
const safeDecode = (v) => { if (typeof v !== 'string') return ''; try { return decodeURIComponent(v); } catch { return v; } };
const XTREAM = {
  x2k: () => ({ label: '2K Fonte', host: (process.env.X2K_HOST || 'https://2kbrfonte.space').replace(/\/+$/, ''), user: safeDecode(process.env.X2K_USER || '').trim(), pass: safeDecode(process.env.X2K_PASS || '').trim() }),
  nix: () => ({ label: 'NixPlay', host: (process.env.NIXPLAY_HOST || 'https://nixplay.lat').replace(/\/+$/, ''), user: safeDecode(process.env.NIXPLAY_USER || '').trim(), pass: safeDecode(process.env.NIXPLAY_PASS || '').trim() }),
  hypetv: () => ({ label: 'HypeTV', host: (process.env.HYPETV_HOST || 'https://hypetvbr.com/api/x/1').replace(/\/+$/, ''), user: safeDecode(process.env.HYPETV_USER || '-').trim(), pass: safeDecode(process.env.HYPETV_PASS || '-').trim(), confirmVodInfo: true }),
};
const enc = (v) => (/%[0-9a-f]{2}/i.test(String(v)) ? String(v) : encodeURIComponent(String(v)));
const xApi = (c, action, extra = '') => `${c.host}/player_api.php?username=${enc(c.user)}&password=${enc(c.pass)}${action ? `&action=${action}` : ''}${extra}`;
const xCache = new Map();
async function xCached(key, ttl, loader) {
  const hit = xCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  const value = await loader();
  if (value != null) xCache.set(key, { value, exp: Date.now() + ttl });
  return value;
}
const STOP = new Set(['de','da','do','das','dos','a','o','as','os','e','em','um','uma','the','of','and','in','on','at','to','for','com','por']);
const cleanTitle = (s) => String(s || '').replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' ').replace(/\b(1080p|720p|480p|4k|fhd|hd|uhd|dublado|legendado|dub|leg|dual\s*audio|nacional|bluray|web-dl|webrip|hdtv|cam|ts)\b/gi, ' ').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
const words = (c) => c.split(' ').filter((w) => w.length > 1 && !STOP.has(w));
const yearOf = (s) => { const m = String(s || '').match(/\b(19\d\d|20\d\d)\b/); return m ? Number(m[1]) : null; };
// Match fuzzy ESTRITO (2026-12-24): título normalizado + ano iguais,
// incluindo número de sequência. Antes, substring/token parcial casava
// "Duna: Parte Três"->"As Três", "Artificial"->"A Garota Artificial" e
// "Angry Birds 3"->"Angry Birds" (o dígito era descartado pelo filtro de
// palavras curtas). Agora: todos os tokens do pedido presentes, números
// de sequência idênticos, ano igual quando conhecido, e token extra do
// candidato só em título longo (>=3 tokens, até 2 extras: subtítulo).
const NUM_WORDS = { dois: '2', duas: '2', tres: '3', quatro: '4', cinco: '5', seis: '6', sete: '7', oito: '8', nove: '9', dez: '10', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', ii: '2', iii: '3', iv: '4', vi: '6', vii: '7', viii: '8', ix: '9', xi: '11', xii: '12' };
const TITLE_DROP = new Set([...STOP, 'parte', 'part', 'filme', 'movie', 'capitulo', 'chapter']);
function titleTokens(raw) {
  return cleanTitle(raw).split(' ')
    .map((w) => NUM_WORDS[w] || w)
    .filter((w) => w && !TITLE_DROP.has(w) && (w.length > 1 || /^\d+$/.test(w)));
}
function strictTitleScore(candidateRaw, candidateYear, media) {
  const candYear = candidateYear || yearOf(candidateRaw);
  if (media.year && candYear && Number(media.year) !== Number(candYear)) return 0;
  const cand = titleTokens(candidateRaw);
  if (!cand.length) return 0;
  const candNums = cand.filter((w) => /^\d+$/.test(w)).sort().join(',');
  let best = 0;
  for (const target of [media.title, media.originalTitle].filter(Boolean)) {
    const tt = titleTokens(target);
    if (!tt.length) continue;
    if (tt.filter((w) => /^\d+$/.test(w)).sort().join(',') !== candNums) continue;
    if (!tt.every((w) => cand.includes(w))) continue;
    const extras = cand.filter((w) => !tt.includes(w));
    let score = 0;
    if (!extras.length) score = 100;
    else if (tt.length >= 3 && extras.length <= 2) score = 90 - extras.length * 5;
    if (score > best) best = score;
  }
  return best;
}
function pickMatch(list, idKey, media) {
  const sT = media.tmdb ? String(media.tmdb) : '';
  const sI = media.imdb || '';
  const byId = list.find((v) => {
    const tmdbId = String(v?.tmdb_id || v?.tmdb || '');
    const imdbId = String(v?.custom_sid || v?.imdb_id || v?.imdb || '').toLowerCase();
    if (sT && tmdbId && tmdbId === sT) return true;
    if (sI && imdbId && imdbId === sI) return true;
    return false;
  });
  if (byId) return byId;
  let best = null, bestScore = 0;
  for (const item of list) {
    const raw = String(item?.name || item?.title || '');
    const score = strictTitleScore(raw, item?.year ? Number(item.year) : null, media);
    if (score > bestScore) { best = item; bestScore = score; }
  }
  return bestScore >= 80 ? best : null;
}
async function getXtreamUrl(cfg, media, season, episode, diag) {
  if (!cfg.user || !cfg.pass) { diag.reason = 'credenciais_ausentes'; return null; }
  const isMovie = media.type === 'movie';
  const list = await xCached(`${cfg.label}:${isMovie ? 'm' : 's'}`, 10 * 60 * 1000, async () => {
    const r = await rjson(xApi(cfg, isMovie ? 'get_vod_streams' : 'get_series'), {}, 12000);
    diag.http_status = r.status;
    if (r.status === 0) { diag.reason = 'timeout_ou_dns'; return null; }
    if (r.status >= 500) { diag.reason = `fonte_indisponivel_${r.status}`; return null; }
    if (r.status === 401 || r.status === 403) {
      const txt = JSON.stringify(r.data || '');
      diag.reason = /expir/i.test(txt) ? 'conta_expirada' : 'credenciais_invalidas';
      return null;
    }
    if (!Array.isArray(r.data)) { diag.reason = 'resposta_nao_array'; return null; }
    diag.total_no_catalogo = r.data.length;
    return r.data;
  });
  if (!list) { diag.reason = diag.reason || 'fonte_indisponivel'; return null; }
  const u = enc(cfg.user), p = enc(cfg.pass);
  const safeExt = (e) => (/^[a-z0-9]{2,5}$/i.test(String(e || '')) ? String(e).toLowerCase() : 'mp4');
  if (isMovie) {
    const m = pickMatch(list, 'stream_id', media);
    if (!m) { diag.reason = 'sem_correspondencia'; return null; }
    diag.match = { id: m.stream_id, name: m.name };
    let ext = m.container_extension;
    if (cfg.confirmVodInfo || !ext) {
      const vodInfo = await xCached(`${cfg.label}:v:${m.stream_id}`, 10 * 60 * 1000, async () => {
        const r = await rjson(xApi(cfg, 'get_vod_info', `&vod_id=${encodeURIComponent(m.stream_id)}`), {}, 8000);
        return r.data?.movie_data || r.data || null;
      });
      if (vodInfo?.container_extension) ext = vodInfo.container_extension;
    }
    return `${cfg.host}/movie/${u}/${p}/${m.stream_id}.${safeExt(ext)}`;
  }
  const sm = pickMatch(list, 'series_id', media);
  if (!sm) { diag.reason = 'sem_correspondencia'; return null; }
  const info = await xCached(`${cfg.label}:i:${sm.series_id}`, 10 * 60 * 1000, async () => {
    const r = await rjson(xApi(cfg, 'get_series_info', `&series_id=${encodeURIComponent(sm.series_id)}`), {}, 10000);
    return r.data?.episodes || null;
  });
  if (!info) { diag.reason = 'sem_episodios'; return null; }
  let seasonList = Array.isArray(info) ? (info[season - 1] || info[season]) : (info[String(season)] || info[season]);
  if (seasonList && !Array.isArray(seasonList)) seasonList = Object.values(seasonList);
  const ep = Array.isArray(seasonList) ? seasonList.find((e) => Number(e?.episode_num) === Number(episode)) : null;
  if (!ep?.id) { diag.reason = 'episodio_nao_encontrado'; return null; }
  return `${cfg.host}/series/${u}/${p}/${ep.id}.${safeExt(ep.container_extension)}`;
}

// ============ ONEPLAYER ============
function getOnePlayerUrls(imdb, tmdb, type, season, episode) {
  if (type === 'movie' && imdb) return [`http://fhd4.oneplayer.site/343rt342wtg34wetg34retg4rgh5kh4/FHD4/${imdb}.mp4`];
  if (type === 'tv' && tmdb) return [`http://shd2.oneplayer.site/5yu456y45tge4rtfg4w3ertf34t43retg54y65uj65npw/SHD2/${tmdb}/${season}x${episode}.mp4`];
  return [];
}

// ============ PAINEL ============
function fillPattern(p, v) {
  if (typeof p !== 'string' || !p) return null;
  if (/\{tmdb\}/.test(p) && !v.tmdb) return null;
  if (/\{imdb\}/.test(p) && !v.imdb) return null;
  const pad = (n, w) => String(n).padStart(w, '0');
  return p.replace(/\{imdb\}/g, v.imdb || '').replace(/\{tmdb\}/g, String(v.tmdb || '')).replace(/\{s3\}/g, pad(v.s, 3)).replace(/\{e3\}/g, pad(v.e, 3)).replace(/\{s2\}/g, pad(v.s, 2)).replace(/\{e2\}/g, pad(v.e, 2)).replace(/\{s\}/g, String(v.s)).replace(/\{e\}/g, String(v.e));
}
let panelCache = { at: 0, rows: [] };
async function loadPanelSources() {
  if (Date.now() - panelCache.at < 60000) return panelCache.rows;
  const url = process.env.BACKEND_URL;
  const key = process.env.BACKEND_KEY;
  if (!url || !key) return [];
  const r = await rjson(`${url.replace(/\/$/, '')}/rest/v1/extraction_sources?is_active=eq.true&order=priority.asc`, { headers: { apikey: key, Authorization: `Bearer ${key}` } }, 4000);
  if (Array.isArray(r.data)) panelCache = { at: Date.now(), rows: r.data };
  return panelCache.rows;
}

// ============ STREMIO ADDONS ============
const BAD_STREAM_RE = /koyeb\.(app|dev)|bloqueado|hubcloud\.|discord\.(gg|com)/i;
const HTTPS_HOSTS_RE = /fenixhub\.online|cloutteam\.com|baby-beamup\.club|bscine\.(alwaysdata\.net|bsweb\.kdns\.fr)|postclub\.me|hayd\.uk|thevolecitor\.qzz\.io|cinelivre\.space|cinerebr\.dpdns\.org/i;
const FENIX_BASE = (process.env.FENIX_BASE || 'https://fenixflix.fenixhub.online').replace(/\/$/, '');
const FROST_BASE = (process.env.FROST_BASE || 'https://froststream.cloutteam.com/usr_392e946ce89f1dafd881').replace(/\/$/, '');
const CINELIVRE_BASE = (process.env.CINELIVRE_BASE || 'https://cinelivre.space/k/gk_07KOUs7MW7e4J6tQqUqlVMUMA1bZMwMwhs_FVeD7Yho').replace(/\/$/, '');
const BSCINE_BASE = (process.env.BSCINE_BASE || 'https://bscine.bsweb.kdns.fr/TvapqLT6Tqu5HVzv0sLHWg').replace(/\/$/, '');
const VETELA_BASE = (process.env.VETELA_BASE || 'https://addon.vetela.cc/vtl_14a027d5ef31089e38f0396b97495f4c').replace(/\/$/, '');
const PLEIADES_BASE = (process.env.PLEIADES_BASE || 'https://pleiadesstream.duckdns.org/addon/pleiades').replace(/\/manifest\.json$/i, '').replace(/\/$/, '');
const STREMIO_PROVIDERS = [
  { name: 'BestCine', base: 'https://bestcine.dpdns.org', timeout: 10000, anyId: false, max: 5 },
  { name: 'Flix-Streams', base: 'https://flixnest.app/flix-streams', timeout: 9000, anyId: true, max: 4 },
  { name: 'FenixFlix', base: FENIX_BASE, timeout: 12000, anyId: true, max: 10 },
  { name: 'Inova Play', base: 'https://inova-play-addon.squareweb.app', timeout: 12000, anyId: false, max: 5 },
  { name: 'Zeus (Veyra)', base: 'https://zeus-br.shardweb.app', timeout: 12000, anyId: false, max: 5 },
  { name: 'King Vod', base: 'https://da5f663b4690-kingvod.baby-beamup.club', timeout: 9000, anyId: true, max: 4 },
  { name: 'Mico-Leão Dublado', base: 'https://27a5b2bfe3c0-stremio-brazilian-addon.baby-beamup.club', timeout: 10000, anyId: false, max: 8 },
  { name: 'CNCVerse Bridge', base: 'https://cncverse.dpdns.org', timeout: 15000, anyId: true, max: 12 },
  { name: 'TokyAddon', base: 'https://tokyaddon.vercel.app', timeout: 10000, anyId: false, max: 4 },
  { name: 'King Cine', base: 'https://109-111-47-75.sslip.io', timeout: 13000, anyId: false, max: 8 },
  { name: 'Kydra Web', base: 'https://kydra-addon.vercel.app', timeout: 12000, anyId: false, max: 6 },
  { name: 'Nika', base: 'https://b4b91c1c2864-nika.baby-beamup.club', timeout: 12000, anyId: true, max: 6 },
  { name: 'PleiadesStream', base: PLEIADES_BASE, timeout: 12000, anyId: true, supportsAnime: true, supportsKitsu: true, max: 8 },
];
const SHIELD_HTML_RE = /abra\s+no\s+(stremio|nuveio)|open\s+in\s+stremio|stremio\s+only|use\s+stremio|shield/i;
const PROBE_TIMEOUT_MS = 3500;
const PROBE_HTML_RE = /^\s*<(?:!doctype\s+html|html\b|head\b|body\b)/i;
const FENIX_RESOLVE_HOST_RE = /(?:^|\.)fenixhub\.online$/i;

async function resolveStreamMedia(s) {
  if (!s || !s.url || !/^https?:\/\//i.test(s.url)) return { ok: false };
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), PROBE_TIMEOUT_MS);
  try {
    const headers = { 'User-Agent': s.userAgent || STREMIO_UA, Accept: '*/*', 'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7', 'Accept-Encoding': 'identity', Range: 'bytes=0-65535' };
    if (/stremio/i.test(headers['User-Agent'])) { headers['X-Stremio-Version'] = '4.4.168'; headers['X-Stremio-Platform'] = 'web'; }
    if (s.referer) headers.Referer = s.referer;
    if (s.origin) headers.Origin = s.origin;
    if (!claimSubrequest('optional')) return { ok: false, soft: true };
    const r = await fetch(s.url, { method: 'GET', redirect: 'follow', headers, signal: c.signal });
    if (!r.ok) { await r.body?.cancel?.().catch(() => {}); return { ok: false }; }
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/json')) { await r.body?.cancel?.().catch(() => {}); return { ok: false }; }
    const reader = r.body?.getReader?.();
    if (!reader) return { ok: false };
    let chunks = [];
    let total = 0;
    while (total < 65536) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) { chunks.push(Buffer.from(value)); total += value.length; }
    }
    reader.cancel().catch(() => {});
    if (!total) return { ok: false };
    const allBytes = new Uint8Array(Buffer.concat(chunks).subarray(0, 65536));
    const head = Buffer.from(allBytes.subarray(0, 512)).toString('utf8').replace(/^\uFEFF/, '');
    if (PROBE_HTML_RE.test(head) || /<html[\s>]/i.test(head) || SHIELD_HTML_RE.test(head)) return { ok: false };
    const finalUrl = r.url || s.url;
    const isHls = ct.includes('mpegurl') || head.trimStart().startsWith('#EXTM3U') || /\.m3u8(?:$|[?#])/i.test(finalUrl);
    const isVideo = ct.includes('video/') || ct.includes('audio/') || ct.includes('matroska') || /\.(?:mp4|mkv|webm|mov)(?:$|[?#])/i.test(finalUrl);
    const len = Number(r.headers.get('content-length') || 0);
    if (!isHls && len > 0 && len < 1024) return { ok: false };
    if (!isHls && !isVideo) return { ok: false };
    let shouldResolveUrl = false;
    try { shouldResolveUrl = FENIX_RESOLVE_HOST_RE.test(new URL(s.url).hostname); } catch {}
    const probe = analyzeStartBytes(allBytes, ct, r.headers, finalUrl);
    return { ok: true, url: shouldResolveUrl ? finalUrl : s.url, kind: probe.kind || (isHls ? 'hls' : 'video'), resolved: shouldResolveUrl && finalUrl !== s.url, _penalty: probe.penalty, ...(probe.reason ? { _probeReason: probe.reason } : {}), ...(probe.fingerprint ? { _fingerprint: probe.fingerprint } : {}), ...(probe.segProbe ? { _segProbe: probe.segProbe } : {}), ...(probe.durationSec ? { _durationSec: probe.durationSec, _durationPartial: !!probe.durationPartial } : {}) };
  } catch {
    return { ok: false, soft: true };
  } finally { clearTimeout(t); }
}

async function getAddonJson(url, ua = STREMIO_UA, ms = 8000, headersExtra, options = {}) {
  const started = Date.now();
  const headers = { ...STREMIO_HEADERS, ...(ua && ua !== STREMIO_UA ? { 'User-Agent': ua } : {}), ...(headersExtra || {}) };
  try {
    const r = await rfetchTracked(url, { redirect: 'follow', headers }, { directTimeoutMs: ms, forceRelay: !!options.forceRelay });
    const contentType = r.res.headers.get('content-type') || '';
    const text = await r.res.text();
    const base = { status: r.res.status, via: r.via, took_ms: Date.now() - started };
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json && Array.isArray(json.streams)) return { ...base, streams: json.streams, shield: false };
    if (SHIELD_HTML_RE.test(text) || /<html\b/i.test(text) || /text\/html/i.test(contentType)) return { ...base, streams: null, shield: true, snippet: text.slice(0, 120) };
    if (!r.res.ok) return { ...base, streams: null, error: `http_${r.res.status}` };
    return { ...base, streams: null, error: json ? 'json_sem_streams' : 'resposta_nao_json' };
  } catch (e) {
    return { status: 0, error: e.name === 'AbortError' ? 'timeout' : 'erro', took_ms: Date.now() - started };
  }
}

async function fetchAddon(url, ms) {
  const r = await getAddonJson(url, STREMIO_UA, ms);
  if (r.streams) return { ok: true, status: r.status, streams: r.streams, tried: [], via: r.via };
  return { ok: false, status: r.status || 0, streams: [], tried: [`${r.shield ? 'shield' : 'direct'}@${r.via || 'unknown'}`], via: r.via, shield: !!r.shield, error: r.error };
}

function mapStream(s, providerName) {
  if (!s || typeof s !== 'object') return null;
  if (s.infoHash) return null;
  let url = typeof s.url === 'string' ? s.url.trim() : '';
  if (!/^https?:\/\//i.test(url) || BAD_STREAM_RE.test(url)) return null;
  if (HTTPS_HOSTS_RE.test(url)) url = url.replace(/^http:\/\//i, 'https://');
  const text = `${s.title || ''} ${s.name || ''} ${s.description || ''}`;
  const dub = /dublad|pt-?br|portugu|dual|\bdub\b/i.test(text);
  const isLeg = !dub && /\b(leg|legendad[oa]|subtitled|eng|english)\b/i.test(text);
  const is4k = /4k|2160p/i.test(text);
  const is1080 = /1080p?/i.test(text);
  const is720 = /720p?/i.test(text);
  const quality = is4k ? '4K' : is1080 ? '1080p' : is720 ? '720p' : null;
  const isBestCine = providerName === 'BestCine' || /bestcine\.dpdns\.org/i.test(url);
  const reqHeaders = s.headers || s.behaviorHints?.proxyHeaders?.request || null;
  const customReferer = reqHeaders?.Referer || reqHeaders?.referer;
  const customOrigin = reqHeaders?.Origin || reqHeaders?.origin;
  const customUa = reqHeaders?.['User-Agent'] || reqHeaders?.['user-agent'];
  const isStremioSource = Boolean(providerName);
  const effectiveUa = customUa || (isStremioSource ? STREMIO_UA : undefined);
  return {
    name: `${providerName}${quality ? ' ' + quality : ''}${dub ? ' DUB' : (isLeg ? ' LEG' : '')}`,
    provider: providerName, url, quality, dub,
    kind: /m3u8|hls\.php/i.test(url) ? 'hls' : 'video',
    ...(customReferer ? { referer: customReferer } : (isBestCine ? { referer: 'https://bestcine.dpdns.org/' } : {})),
    ...(customOrigin ? { origin: customOrigin } : (isBestCine ? { origin: 'https://bestcine.dpdns.org' } : {})),
    ...(effectiveUa ? { userAgent: effectiveUa } : {}),
    ...(isBestCine ? { followRedirect: true } : {}),
  };
}

async function runStremio(p, imdb, tmdb, type, season, episode, diag, { isAnime = false, kitsu = '' } = {}) {
  const started = Date.now();
  try {
    const candidateIds = [];
    if (imdb) candidateIds.push(isAnime && p.supportsAnime ? `${imdb}:${season}:${episode}` : imdb);
    if (p.anyId && tmdb) candidateIds.push(isAnime && p.supportsAnime ? `tmdb:${tmdb}:${season}:${episode}` : `tmdb:${tmdb}`);
    if (isAnime && p.supportsKitsu && kitsu) candidateIds.push(`${kitsu}:${episode}`);
    if (!candidateIds.length) { diag[p.name] = { ok: false, reason: 'sem_id' }; return []; }
    let lastResult = null;
    let mapped = [];
    const addonType = isAnime && p.supportsAnime ? 'anime' : (type === 'movie' ? 'movie' : 'series');
    let usedId = candidateIds[0];
    for (const id of candidateIds) {
      usedId = id;
      const path = addonType === 'movie' ? `movie/${id}` : addonType === 'anime' ? `anime/${id}` : `series/${id}:${season}:${episode}`;
      const r = await fetchAddon(`${p.base}/stream/${path}.json`, p.timeout);
      lastResult = r;
      if (r.ok && r.streams.length) {
        mapped = r.streams.map((s) => mapStream(s, p.name)).filter(Boolean);
        if (mapped.length) break;
      }
    }
    if (!lastResult?.ok && !mapped.length) {
      diag[p.name] = { ok: false, status: lastResult?.status || 0, shield: !!lastResult?.shield, via: lastResult?.via, tried: lastResult?.tried || [], took_ms: Date.now() - started };
      return [];
    }
    const candidates = mapped.slice(0, p.max || 10);
    // REDUZIDO de 3 para 2: Resolve/sonda só os 2 primeiros de cada addon para economizar subrequests.
    const checks = await Promise.all(candidates.map((s, i) => (
      i < 2 ? resolveStreamMedia(s) : Promise.resolve({ ok: false, soft: true })
    )));
    const out = [];
    let dropped = 0;
    let resolvedCount = 0;
    let unverified = 0;
    candidates.forEach((s, i) => {
      const r = checks[i];
      if (r?.ok) {
        if (r.resolved) resolvedCount++;
        out.push({ ...s, url: r.url || s.url, ...(r.kind ? { kind: r.kind } : {}), ...(r._penalty != null ? { _penalty: r._penalty } : {}), ...(r._probeReason ? { _probeReason: r._probeReason } : {}), ...(r._fingerprint ? { _fingerprint: r._fingerprint } : {}), ...(r._segProbe ? { _segProbe: r._segProbe } : {}), ...(r._durationSec ? { _durationSec: r._durationSec, _durationPartial: !!r._durationPartial } : {}) });
        return;
      }
      if (r?.soft) { unverified++; out.push(s); return; }
      dropped++;
    });
    const totalRaw = lastResult?.streams?.length || 0;
    diag[p.name] = {
      ok: true, id_used: usedId, count: out.length, total_raw: totalRaw,
      ...(resolvedCount > 0 ? { resolved_urls: resolvedCount } : {}),
      ...(unverified > 0 ? { unverified } : {}),
      ...(totalRaw > mapped.length ? { filtered: totalRaw - mapped.length } : {}),
      ...(dropped > 0 ? { probe_dropped: dropped, reason: out.length ? 'fontes_mortas_removidas' : 'fontes_mortas_ou_protegidas' } : {}),
      ...(totalRaw > 0 && mapped.length === 0 ? { reason: 'streams_filtrados' } : {}),
      via: lastResult?.via || 'direct-or-relay', took_ms: Date.now() - started,
    };
    return out;
  } catch (e) {
    diag[p.name] = { ok: false, reason: 'erro_interno', error: String(e?.message || e) };
    return [];
  }
}

async function getPanelSources(imdb, tmdb, type, season, episode) {
  try {
    const rows = await loadPanelSources();
    const parts = await Promise.all(rows.map(async (c) => {
      const out = [];
      if (c?.kind === 'stremio' && c.base_url) {
        const base = String(c.base_url).replace(/\/manifest\.json$|\/$/, '');
        if (!/^https:\/\//i.test(base)) return out;
        const id = imdb || (tmdb ? `tmdb:${tmdb}` : '');
        if (!id) return out;
        const path = type === 'movie' ? `movie/${id}` : `series/${id}:${season}:${episode}`;
        const r = await fetchAddon(`${base}/stream/${path}.json`, 8000);
        const name = String(c.name || 'Painel').slice(0, 40);
        out.push(...(r.streams || []).map((s) => mapStream(s, name)).filter(Boolean).slice(0, 5));
      } else {
        const pattern = type === 'movie' ? c?.movie_pattern : c?.tv_pattern;
        const url = fillPattern(pattern, { imdb, tmdb, s: season, e: episode });
        if (url && /^https?:\/\//i.test(url)) {
          out.push({ name: String(c.name || 'Painel').slice(0, 40), provider: String(c.name || 'Painel').slice(0, 40), url, quality: '1080p', dub: true, kind: /m3u8/i.test(url) ? 'hls' : 'video' });
        }
      }
      return out;
    }));
    return parts.flat();
  } catch { return []; }
}

// ============ SAIMO ============
const SAIMO_BASE = (process.env.SAIMO_BASE || 'https://filmes-saimo.pages.dev').replace(/\/$/, '');
const saimoCache = new Map();
async function saimoCached(key, ttl, loader) {
  const hit = saimoCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  const value = await loader();
  if (value != null) saimoCache.set(key, { value, exp: Date.now() + ttl });
  return value;
}
async function saimoFetchText(path, ttl = 30 * 60 * 1000) {
  const url = /^https?:\/\//i.test(path) ? path : `${SAIMO_BASE}/${String(path).replace(/^\/+/, '')}`;
  return saimoCached(`txt:${url}`, ttl, async () => {
    try {
      const r = await rfetch(url, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, Accept: 'text/plain,*/*;q=0.8', Referer: 'https://saimo-tv.com.br/', Origin: 'https://saimo-tv.com.br' } }, { directTimeoutMs: 12000 });
      if (!r.ok) return null;
      return await r.text();
    } catch { return null; }
  });
}
async function saimoLoadBases() {
  return saimoCached('bases', 60 * 60 * 1000, async () => {
    const text = await saimoFetchText('indice.txt', 60 * 60 * 1000);
    if (!text) return null;
    const bases = {};
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('base:')) continue;
      const m = /^base:([^\s]+)\s+(.+)$/.exec(line);
      if (m) bases[m[1].trim()] = m[2].trim();
    }
    return bases;
  });
}
function saimoResolveUrl(ref, bases = {}) {
  const clean = String(ref || '').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  const colonIdx = clean.indexOf(':');
  if (colonIdx <= 0) return '';
  const baseKey = clean.slice(0, colonIdx).trim();
  const rest = clean.slice(colonIdx + 1).trim();
  const base = bases[baseKey];
  if (!base || !rest) return '';
  if (rest.includes('.')) return `${base}${rest}`;
  return `${base}${rest}.mp4`;
}
function saimoEncodeLetter(l) {
  const s = String(l || '').trim();
  return s === '#' ? '%23' : encodeURIComponent(s);
}
function decodeHtml(s) {
  return String(s || '').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&apos;/gi, "'").replace(/&nbsp;/gi, ' ');
}
function saimoNorm(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '').trim(); }
const SAIMO_STOP_WORDS = /\b(e|de|da|do|das|dos|a|o|as|os|em|um|uma|the|of|and|in|on|at|to|for|com|por|y|la|el)\b/gi;
function saimoNormAggressive(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(SAIMO_STOP_WORDS, ' ').replace(/[^a-z0-9]/g, '').trim(); }
function saimoNormKeepSpaces(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function saimoTitleMatches(titulo, n, a) {
  const norm = saimoNorm(decodeHtml(titulo));
  const agg = saimoNormAggressive(decodeHtml(titulo));
  return norm === n || norm.includes(n) || n.includes(norm) || agg === a || agg.includes(a) || a.includes(agg);
}
function saimoScoreTitle(candidateTitle, candidateYear, media) {
  return strictTitleScore(decodeHtml(candidateTitle), candidateYear, media);
}
function saimoSourcesFromVersions(fontes, providerLabel = 'Saimo') {
  const out = [];
  if (!fontes || typeof fontes !== 'object') return out;
  for (const [versao, urls] of Object.entries(fontes)) {
    if (!Array.isArray(urls)) continue;
    const isLeg = versao.toLowerCase() === 'leg' || versao.toLowerCase().includes('leg');
    for (const url of urls) {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
      out.push({ name: `${providerLabel} ${isLeg ? 'LEG' : 'DUB'}`, provider: 'Saimo', url, quality: null, dub: !isLeg, kind: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'video' });
    }
  }
  return out;
}
function saimoExtractMovieFromText(text, hitTitle, media, bases) {
  if (!text) return null;
  const hitNorm = saimoNorm(decodeHtml(hitTitle));
  let fallback = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const cols = line.split('\t');
    const rowTitle = cols[0]?.trim();
    if (!rowTitle) continue;
    const rowNorm = saimoNorm(decodeHtml(rowTitle));
    const exact = hitNorm && rowNorm === hitNorm;
    const fuzzy = !exact && saimoScoreTitle(rowTitle, null, media) >= 65;
    if (!exact && !fuzzy) continue;
    const fontes = {};
    for (const part of cols.slice(1)) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const versao = part.slice(0, eq).trim().toLowerCase();
      const refs = part.slice(eq + 1).split(',').map((r) => r.trim()).filter(Boolean);
      const urls = refs.map((r) => saimoResolveUrl(r, bases)).filter(Boolean);
      if (urls.length) fontes[versao] = (fontes[versao] || []).concat(urls);
    }
    if (Object.keys(fontes).length) {
      if (exact) return { title: rowTitle, fontes };
      if (!fallback) fallback = { title: rowTitle, fontes };
    }
  }
  return fallback;
}
function saimoExtractSeriesEpisodeFromText(text, hitTitle, hitYear, media, season, episode, bases) {
  if (!text) return null;
  const hitNorm = saimoNorm(decodeHtml(hitTitle || ''));
  const fontes = {};
  let inBlock = false;
  let matchedTitle = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('@')) {
      const hdr = line.slice(1).split('\t');
      const blkTitle = hdr[0]?.trim() || '';
      const blkYear = yearOf(hdr[1]);
      const blkTmdb = hdr[2] ? Number(hdr[2]) : null;
      const blkNorm = saimoNorm(decodeHtml(blkTitle));
      const byTmdb = media.tmdb && blkTmdb && Number(blkTmdb) === Number(media.tmdb);
      const byExactTitle = hitNorm && blkNorm === hitNorm && (!hitYear || !blkYear || Number(hitYear) === blkYear);
      const byScore = !byExactTitle && (media.title || media.originalTitle) && saimoScoreTitle(blkTitle, blkYear, media) >= 75;
      inBlock = Boolean(byTmdb || byExactTitle || byScore);
      if (inBlock) matchedTitle = blkTitle;
      continue;
    }
    if (!inBlock) continue;
    const cols = line.split('\t');
    if (cols.length < 4) continue;
    if (Number(cols[0]) !== Number(season) || Number(cols[1]) !== Number(episode)) continue;
    const versao = (cols[2] || 'dub').trim().toLowerCase();
    const refs = cols.slice(3).join(',').split(',').map((r) => r.trim()).filter(Boolean);
    const urls = refs.map((r) => saimoResolveUrl(r, bases)).filter(Boolean);
    if (urls.length) fontes[versao] = (fontes[versao] || []).concat(urls);
  }
  return Object.keys(fontes).length ? { title: matchedTitle, fontes } : null;
}
async function fetchSaimoSources(media, season, episode, diag) {
  try {
    const isTv = media.type === 'tv';
    const queryTitle = media.title || media.originalTitle;
    diag.base = SAIMO_BASE;
    const bases = await saimoLoadBases();
    if (!bases) { diag.status = 'indice_indisponivel'; return []; }
    if (queryTitle) {
      const buscaText = await saimoFetchText('busca.txt', 30 * 60 * 1000);
      if (buscaText) {
        const candidates = [];
        for (const rawLine of buscaText.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const cols = line.split('\t');
          if (cols.length < 3) continue;
          const rowIsSeries = cols[1].trim() === 's';
          if (rowIsSeries !== isTv) continue;
          const titulo = cols[0].trim();
          const letra = cols[2].trim();
          const ano = yearOf(cols[3]);
          if (!titulo || !letra) continue;
          const score = saimoScoreTitle(titulo, ano, media);
          if (score >= 55) candidates.push({ titulo, letra, ano, score });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const hit of candidates.slice(0, 3)) {
          diag.letra = hit.letra;
          if (isTv) {
            const seriesIndexText = await saimoFetchText(`series-${saimoEncodeLetter(hit.letra)}.txt`);
            if (!seriesIndexText) continue;
            const hitNorm = saimoNorm(decodeHtml(hit.titulo));
            let chosen = null;
            for (const rawLine of seriesIndexText.split(/\r?\n/)) {
              const cols = rawLine.trim().split('\t');
              if (cols.length < 3) continue;
              const sTitle = cols[0].trim();
              const sYear = yearOf(cols[1]);
              const sPedaco = cols[2].trim();
              if (!sPedaco) continue;
              const exact = hitNorm && saimoNorm(decodeHtml(sTitle)) === hitNorm;
              if (exact && (!hit.ano || !sYear || hit.ano === sYear)) { chosen = { title: sTitle, year: sYear, pedaco: sPedaco }; break; }
              if (!chosen && saimoScoreTitle(sTitle, sYear, media) >= 70) { chosen = { title: sTitle, year: sYear, pedaco: sPedaco }; }
            }
            if (!chosen) continue;
            diag.pedaco = chosen.pedaco;
            const epText = await saimoFetchText(`series-${saimoEncodeLetter(hit.letra)}-${encodeURIComponent(chosen.pedaco)}.txt`);
            const found = saimoExtractSeriesEpisodeFromText(epText, chosen.title, chosen.year, media, season, episode, bases);
            if (found) {
              const res = saimoSourcesFromVersions(found.fontes, 'Saimo');
              if (res.length) { diag.status = 'sucesso'; diag.matched_title = found.title || hit.titulo; diag.total = res.length; return res; }
            }
          } else {
            const encodedLetter = saimoEncodeLetter(hit.letra);
            for (const prefix of ['filmes', 'reservado']) {
              const txt = await saimoFetchText(`${prefix}-${encodedLetter}.txt`);
              const found = saimoExtractMovieFromText(txt, hit.titulo, media, bases);
              if (found) {
                const res = saimoSourcesFromVersions(found.fontes, 'Saimo');
                if (res.length) { diag.status = 'sucesso'; diag.source_file = `${prefix}-${hit.letra}.txt`; diag.matched_title = found.title; diag.total = res.length; return res; }
              }
            }
          }
        }
      }
    }
    if (isTv && (media.tmdb || queryTitle)) {
      for (const file of ['redeflix/links-animes.txt', 'redeflix/links-doramas.txt']) {
        const txt = await saimoFetchText(file);
        const found = saimoExtractSeriesEpisodeFromText(txt, queryTitle || '', media.year, media, season, episode, bases);
        if (found) {
          const res = saimoSourcesFromVersions(found.fontes, 'Saimo');
          if (res.length) { diag.status = 'sucesso'; diag.source_file = file; diag.matched_title = found.title; diag.total = res.length; return res; }
        }
      }
    }
    diag.status = queryTitle ? 'nao_encontrado_no_catalogo' : 'sem_titulo';
    return [];
  } catch (e) {
    diag.status = 'erro_interno';
    diag.error = String(e?.message || e);
    return [];
  }
}

// ============ BRFLIX ============
const BRFLIX_BASE = (process.env.BRFLIX_BASE || 'https://brflix.lat').replace(/\/$/, '');
const BRFLIX_KEY_HEX = (process.env.BRFLIX_KEY_HEX || '4f9c2d1e8a7b3c5f6e0d2c4b8a1f7e3d5c9b0a2f4e6d8c1b3a5f7e9d0c2b4a6f').trim();
const RESOLVER_KEY = (process.env.RESOLVER_KEY || '').trim();
const BRFLIX_RESOLVERS = (process.env.BRFLIX_RESOLVERS || 'zeus,best-stream,fenixflix,froststream,webstreamr,embedmovies,megaembed,youtube').split(',').map((s) => s.trim()).filter(Boolean);
const RESOLVERS = {
  zeus: { label: 'Zeus', endpoint: '/api/v1/stream/zeus' },
  'best-stream': { label: 'Best-Stream', endpoint: '/api/v1/stream/best-stream' },
  fenixflix: { label: 'FenixFlix', endpoint: '/api/v1/stream/fenixflix' },
  froststream: { label: 'FrostStream', endpoint: '/api/v1/stream/froststream' },
  webstreamr: { label: 'WebStreamr', endpoint: '/api/v1/stream/webstreamr' },
  embedmovies: { label: 'EmbedMovies', endpoint: '/api/v1/stream/embedmovies' },
  megaembed: { label: 'MegaEmbed', endpoint: '/api/v1/stream/megaembed' },
  youtube: { label: 'YouTube', endpoint: '/api/v1/stream/youtube' },
};
let cachedCryptoKey = null;
async function getBrflixCryptoKey() {
  if (cachedCryptoKey) return cachedCryptoKey;
  if (!BRFLIX_KEY_HEX || BRFLIX_KEY_HEX.length !== 64) return null;
  const raw = new Uint8Array(BRFLIX_KEY_HEX.match(/.{1,2}/g).map((byte) => parseInt(byte, 16)));
  cachedCryptoKey = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
  return cachedCryptoKey;
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
async function decryptBrflixPayload(ivB64, ciphertextB64) {
  const key = await getBrflixCryptoKey();
  if (!key) return null;
  const iv = b64ToBytes(ivB64);
  const ciphertext = b64ToBytes(ciphertextB64);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  const text = new TextDecoder().decode(decrypted);
  return JSON.parse(text);
}
function normalizeBrflixResult(data, label) {
  const out = [];
  if (!data) return out;
  const rawList = Array.isArray(data) ? data : (Array.isArray(data.streams) ? data.streams : [data]);
  for (const item of rawList) {
    if (!item) continue;
    const url = item.url || item.file || item.stream || item.link;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
    const dub = item.dub !== undefined ? Boolean(item.dub) : /dub/i.test(item.name || item.title || '');
    const isHls = /\.m3u8/i.test(url) || item.kind === 'hls';
    out.push({ name: `${label} ${item.quality || '1080p'}${dub ? ' DUB' : ''}`, provider: label, url, quality: item.quality || '1080p', dub, kind: isHls ? 'hls' : 'video', ...(item.headers ? { referer: item.headers.referer || item.headers.Referer, userAgent: item.headers['user-agent'] || item.headers['User-Agent'] } : {}) });
  }
  return out;
}
async function callBrflixResolver(slug, media, season, episode, diag) {
  const meta = RESOLVERS[slug];
  if (!meta) return [];
  const label = meta.label;
  const targetUrl = `${BRFLIX_BASE}${meta.endpoint}`;
  const payload = { type: media.type, tmdb: media.tmdb, imdb: media.imdb, title: media.title, season: media.type === 'tv' ? season : undefined, episode: media.type === 'tv' ? episode : undefined };
  const headers = { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA };
  if (RESOLVER_KEY) headers['x-resolver-key'] = RESOLVER_KEY;
  const res = await rjson(targetUrl, { method: 'POST', body: JSON.stringify(payload), headers }, 10000);
  diag.http_status = res.status;
  if (res.status === 200 && res.data) {
    let plain = res.data;
    if (res.data.encrypted && res.data.iv && res.data.ciphertext) {
      try { plain = await decryptBrflixPayload(res.data.iv, res.data.ciphertext); } catch (e) { diag.decrypt_error = String(e?.message || e); return []; }
    }
    const streams = normalizeBrflixResult(plain, `BrFlix · ${label}`);
    diag.status = streams.length ? 'sucesso' : 'sem_streams';
    diag.total = streams.length;
    return streams;
  }
  diag.status = res.status === 0 ? 'timeout_ou_bloqueio' : `erro_${res.status}`;
  return [];
}
async function getAllBrflixResolvers(media, season, episode, diag) {
  // REDUZIDO: Limitado a 3 resolvers no máximo para não estourar o limite de 50 subrequests do plano Free
  const activeSlugs = BRFLIX_RESOLVERS.filter((s) => RESOLVERS[s]).slice(0, 3);
  if (!activeSlugs.length) { diag._status = 'nenhum_resolver_ativo'; return []; }
  const results = await Promise.all(activeSlugs.map(async (slug) => {
    const d = {};
    const servers = await callBrflixResolver(slug, media, season, episode, d).catch(() => []);
    return { slug, name: RESOLVERS[slug]?.label || slug, servers, diag: d };
  }));
  const out = [];
  for (const r of results) {
    diag[r.name] = r.diag;
    if (r.servers.length) out.push(...r.servers);
  }
  return out;
}

// ============ VAQUECOL ============
const PLENOFLU_BASE = (process.env.PLENOFLU_BASE || 'https://plenoflu.com').replace(/\/$/, '');
const VAQUECOL_REFERER = (process.env.VAQUECOL_REFERER || 'https://www.hypeflixpro.com/').trim();
const VAQUECOL_MAX_HASHES = Number(process.env.VAQUECOL_MAX_HASHES || 2);
const VAQUECOL_MAX_REFS = Number(process.env.VAQUECOL_MAX_REFS || 2);
function extractCookieHeader(res) {
  try {
    if (typeof res?.headers?.getSetCookie === 'function') {
      const list = res.headers.getSetCookie();
      if (Array.isArray(list) && list.length) return list.map((c) => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
    }
    const raw = res?.headers?.get?.('set-cookie');
    if (!raw) return '';
    return raw.split(/,(?=\s*[^;=]+=[^;]+)/g).map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
  } catch { return ''; }
}
function mergeCookies(a, b) {
  const map = new Map();
  for (const src of [a, b]) {
    if (!src) continue;
    for (const part of String(src).split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) map.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
  }
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}
function collectVaiquecolHashes(html, finalUrl) {
  const candidates = [];
  const seen = new Set();
  let primarySource = null;
  const add = (val, source) => {
    const h = String(val || '').toLowerCase();
    if (/^[a-f0-9]{32}$/.test(h) && !seen.has(h)) { seen.add(h); candidates.push(h); if (!primarySource) primarySource = source; }
  };
  if (finalUrl) { const m = /[?&]data=([a-f0-9]{32})/i.exec(finalUrl); if (m) add(m[1], 'url_data'); }
  const fpPatterns = [['fireplayer_call', /FirePlayer\s*\(\s*["']([a-f0-9]{32})["']/gi], ['getVideo_url', /getVideo[^"'\n]*?[?&]data=([a-f0-9]{32})/gi], ['index_php_data', /index\.php\?data=([a-f0-9]{32})/gi], ['js_hash_var', /(?:hash|videoHash|fileHash|vhash)\s*[:=]\s*["']([a-f0-9]{32})["']/gi], ['cdn_hls_path', /\/cdn\/hls\/([a-f0-9]{32})\//gi], ['any_hex32', /\b([a-f0-9]{32})\b/gi]];
  for (const [label, re] of fpPatterns) {
    let m;
    while ((m = re.exec(html)) !== null) { add(m[1], label); if (candidates.length >= 6) break; }
    if (candidates.length >= 6) break;
  }
  return { candidates, primarySource };
}
async function getVaiquecolSources(tmdb, type, season, episode, diag = {}) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return []; }
  const isTv = type === 'tv' || type === 'series';
  const pageUrl = isTv ? `${PLENOFLU_BASE}/tvshow/${tmdb}/${season}/${episode}` : `${PLENOFLU_BASE}/movie/${tmdb}`;
  try {
    const pageRes = await rfetch(pageUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'Referer': VAQUECOL_REFERER } }, { directTimeoutMs: 12000 });
    diag.plenoflu_status = pageRes.status;
    if (!pageRes.ok) { diag.status = `plenoflu_${pageRes.status}`; return []; }
    const pageHtml = await pageRes.text();
    let contentId = null;
    const contentIdPatterns = [/DIRECT_EPISODE_ID\s*=\s*["'](\d+)["']/, /DIRECT_MOVIE_ID\s*=\s*["'](\d+)["']/, /DIRECT_CONTENT_ID\s*=\s*["'](\d+)["']/, /episode_id["']?\s*[:=]\s*["']?(\d+)/i, /movie_id["']?\s*[:=]\s*["']?(\d+)/i, /content_?id["']?\s*[:=]\s*["']?(\d+)/i, /data-contentid=["'](\d+)["']/i];
    for (const re of contentIdPatterns) { const m = re.exec(pageHtml); if (m) { contentId = m[1]; break; } }
    if (!contentId && !isTv && tmdb) contentId = String(tmdb);
    if (!contentId) { diag.status = 'sem_content_id'; return []; }
    const episodeId = contentId;
    diag.content_id = contentId;
    const homeMatch = /HOME_URL\s*=\s*["'](https?:\/\/[^"']+)["']/.exec(pageHtml);
    const homeUrl = (homeMatch ? homeMatch[1] : PLENOFLU_BASE).replace(/\/$/, '');
    const homeOrigin = new URL(homeUrl).origin;
    const apiHeaders = { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'application/json, text/javascript, */*; q=0.01', 'Origin': homeOrigin, 'Referer': pageUrl, 'X-Requested-With': 'XMLHttpRequest' };
    const optRes = await rfetch(`${homeUrl}/api`, { method: 'POST', headers: apiHeaders, body: `action=getOptions&contentid=${encodeURIComponent(episodeId)}` }, { directTimeoutMs: 12000 });
    if (!optRes.ok) { diag.status = `getOptions_${optRes.status}`; return []; }
    const optData = await optRes.json().catch(() => null);
    const rawOpts = optData?.data?.options || optData?.options || [];
    const options = Array.isArray(rawOpts) ? rawOpts : [];
    diag.options = options.map((o) => { if (typeof o === 'string') return o.split(':').pop(); if (o && typeof o === 'object') return o; return String(o); });
    const optText = (o) => (typeof o === 'string' ? o : JSON.stringify(o || {}));
    const vaiQueOpt = options.find((o) => /:vaiquecol\b/i.test(optText(o))) || options.find((o) => /vaiquecol/i.test(optText(o))) || options.find((o) => /pobre\s*play|pobreflix/i.test(optText(o)));
    if (!vaiQueOpt) { diag.status = 'vaiquecol_indisponivel'; return []; }
    let rawVideoUrl = '';
    if (typeof vaiQueOpt === 'string') {
      const plRes = await rfetch(`${homeUrl}/api`, { method: 'POST', headers: apiHeaders, body: `action=getPlayer&video_id=${encodeURIComponent(vaiQueOpt)}` }, { directTimeoutMs: 12000 });
      if (!plRes.ok) { diag.status = `getPlayer_${plRes.status}`; return []; }
      const plData = await plRes.json().catch(() => null);
      rawVideoUrl = plData?.data?.video_url || plData?.video_url || '';
    } else if (vaiQueOpt && typeof vaiQueOpt === 'object') {
      const candidateId = vaiQueOpt.video_id ?? vaiQueOpt.videoId ?? vaiQueOpt.id ?? vaiQueOpt.key ?? vaiQueOpt.value ?? vaiQueOpt.slug ?? vaiQueOpt.code ?? vaiQueOpt.player_id;
      const directOptUrl = vaiQueOpt.video_url || vaiQueOpt.embed_url || vaiQueOpt.embedUrl || vaiQueOpt.url || vaiQueOpt.link || '';
      if (candidateId !== undefined && candidateId !== null && String(candidateId).trim() !== '') {
        diag.vaiquecol_opt_id = String(candidateId);
        const plRes = await rfetch(`${homeUrl}/api`, { method: 'POST', headers: apiHeaders, body: `action=getPlayer&video_id=${encodeURIComponent(String(candidateId))}` }, { directTimeoutMs: 12000 });
        if (plRes.ok) { const plData = await plRes.json().catch(() => null); rawVideoUrl = plData?.data?.video_url || plData?.video_url || ''; if (!rawVideoUrl && plData) diag.getPlayer_preview = JSON.stringify(plData).slice(0, 200); } else { diag.getPlayer_status = plRes.status; }
      }
      if (!rawVideoUrl && directOptUrl) rawVideoUrl = directOptUrl;
    }
    if (!rawVideoUrl) { diag.status = 'sem_video_url'; return []; }
    let embedUrl = String(rawVideoUrl).trim();
    if (!/^https?:\/\//i.test(embedUrl)) { try { embedUrl = Buffer.from(embedUrl, 'base64').toString('utf8').trim(); } catch {} }
    if (!/^https?:\/\//i.test(embedUrl)) { diag.status = 'embed_url_invalida'; return []; }
    diag.embed_url = embedUrl;
    const preferRelay = !!RELAY_URL;
    let cookies = '';
    const fetchEmbed = async (targetUrl, ref, forceRelayFlag) => {
      const tracked = await rfetchTracked(targetUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'Referer': ref, ...(cookies ? { 'Cookie': cookies } : {}) } }, { directTimeoutMs: 12000, forceRelay: forceRelayFlag });
      cookies = mergeCookies(cookies, extractCookieHeader(tracked.res));
      return tracked;
    };
    let embedTracked = await fetchEmbed(embedUrl, `${homeOrigin}/`, preferRelay);
    if (!embedTracked.res.ok && preferRelay) { cookies = ''; embedTracked = await fetchEmbed(embedUrl, `${homeOrigin}/`, false); }
    diag.embed_via = embedTracked.via;
    if (!embedTracked.res.ok) { diag.status = `embed_${embedTracked.res.status}`; return []; }
    let embedHtml = await embedTracked.res.text();
    let finalEmbedUrl = embedTracked.res.url && !embedTracked.res.url.startsWith(RELAY_URL || '___') ? embedTracked.res.url : embedUrl;
    const titleMatch = /<title>([^<]+)<\/title>/i.exec(embedHtml);
    diag.embed_final_url = finalEmbedUrl;
    if (titleMatch) diag.embed_title = titleMatch[1].trim();
    diag.embed_has_fireplayer = /FirePlayer|getVideo|\/player\/index\.php/i.test(embedHtml);
    let { candidates, primarySource } = collectVaiquecolHashes(embedHtml, finalEmbedUrl);
    if (!candidates.length) {
      const iframeMatch = /<iframe[^>]+src=["']([^"']+)["']/i.exec(embedHtml);
      if (iframeMatch?.[1]) {
        const innerUrl = iframeMatch[1].startsWith('http') ? iframeMatch[1] : new URL(iframeMatch[1], finalEmbedUrl).toString();
        diag.inner_iframe = innerUrl;
        const innerTracked = await fetchEmbed(innerUrl, finalEmbedUrl, embedTracked.via === 'relay');
        if (innerTracked.res.ok) {
          embedHtml = await innerTracked.res.text();
          finalEmbedUrl = innerTracked.res.url && !innerTracked.res.url.startsWith(RELAY_URL || '___') ? innerTracked.res.url : innerUrl;
          const res2 = collectVaiquecolHashes(embedHtml, finalEmbedUrl);
          candidates = res2.candidates;
          primarySource = res2.primarySource;
        }
      }
    }
    diag.hash_source = primarySource;
    diag.hex32_candidates = candidates;
    if (!candidates.length) { diag.status = 'sem_hash'; return []; }
    const hashList = candidates.slice(0, VAQUECOL_MAX_HASHES);
    const embedOrigin = new URL(finalEmbedUrl).origin;
    const rAttempts = [`${homeOrigin}/`, '', VAQUECOL_REFERER, `${embedOrigin}/`].filter((v, i, a) => a.indexOf(v) === i).slice(0, VAQUECOL_MAX_REFS);
    let masterUrl = null;
    let getVideoVia = null;
    let lastPreview = '';
    const tryGetVideo = async (useForceRelay) => {
      for (const hash of hashList) {
        const videoApi = `${embedOrigin}/player/index.php?data=${hash}&do=getVideo`;
        for (const rVal of rAttempts) {
          const vTracked = await rfetchTracked(videoApi, { method: 'POST', headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'application/json, text/javascript, */*; q=0.01', 'Origin': embedOrigin, 'Referer': finalEmbedUrl, 'X-Requested-With': 'XMLHttpRequest', ...(cookies ? { 'Cookie': cookies } : {}) }, body: `hash=${encodeURIComponent(hash)}&r=${encodeURIComponent(rVal)}` }, { directTimeoutMs: 12000, forceRelay: useForceRelay });
          if (!vTracked.res.ok) { lastPreview = `http_${vTracked.res.status}(${vTracked.via})`; continue; }
          const rawText = await vTracked.res.text();
          let vData = null;
          try { vData = JSON.parse(rawText); } catch {}
          if (vData && (vData.securedLink || vData.videoSource)) {
            masterUrl = vData.securedLink || vData.videoSource;
            getVideoVia = vTracked.via;
            diag.hash = hash;
            diag.r_used = rVal;
            diag.getVideo_via = getVideoVia;
            if (vData.securedLink) diag.securedLink = vData.securedLink;
            if (vData.videoSource) diag.videoSource = vData.videoSource;
            if (vData.videoImage) diag.videoImage = vData.videoImage;
            return true;
          }
          lastPreview = rawText.slice(0, 140);
        }
      }
      return false;
    };
    let ok = await tryGetVideo(preferRelay);
    if (!ok && preferRelay) ok = await tryGetVideo(false);
    if (!ok || !masterUrl) { diag.status = 'getVideo_sem_securedLink'; if (lastPreview) diag.raw_preview = lastPreview; return []; }
    diag.status = 'sucesso';
    return [{ name: `Vaiquecol ${isTv ? `${season}x${episode} ` : ''}1080p DUB [HLS]`, provider: 'Vaiquecol', url: masterUrl, quality: '1080p', dub: true, kind: 'hls', trusted: true, referer: `${embedOrigin}/`, userAgent: BROWSER_UA, forceRelay: getVideoVia === 'relay' }];
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err);
    return [];
  }
}

// ============ POBREFLIX ============
// Pobreflix (pobreflixtv.productions) -> plenoflu -> vaiquecol -> HLS.
// O embed do vaiquecol é resolvido até o arquivo final (m3u8), com legenda quando existe.
// Caminho rápido (economiza subrequests):
//   séries: https://vaiquecol.com/embed2/{tmdb}-{temporada}-{episodio}
//   filmes: https://vaiquecol.com/embed2/{imdb}
// Fallback: descobre o embed na página do plenoflu (getOptions/getPlayer ou data-id do HTML).
const POBREFLIX_VAIQUECOL_BASE = (process.env.POBREFLIX_VAIQUECOL_BASE || 'https://vaiquecol.com').replace(/\/$/, '');
function plenofluSubtitles(html) {
  const m = /playerjsSubtitle\s*=\s*["']([\s\S]*?)["']\s*;/.exec(String(html || ''));
  if (!m) return [];
  const raw = m[1].replace(/\\\//g, '/').replace(/\\"/g, '"');
  const out = [];
  const seen = new Set();
  for (const part of raw.split(',')) {
    const mm = /^\[([^\]]+)\](https?:\/\/\S+)/.exec(part.trim());
    if (!mm) continue;
    const url = mm[2].replace(/,$/, '');
    if (seen.has(url)) continue;
    seen.add(url);
    const f = /subtitle_([a-z]{2,3})\.vtt/i.exec(url);
    out.push({ label: mm[1].trim(), lang: f ? f[1].toLowerCase() : '', url });
  }
  return out.sort((a, b) => Number(b.lang === 'por') - Number(a.lang === 'por'));
}
async function resolveVaiquecolEmbed(embedUrl, diag = {}, opts = {}) {
  const maxHashes = Math.max(1, Number(opts.maxHashes || VAQUECOL_MAX_HASHES || 2));
  const directTimeoutMs = Number(opts.directTimeoutMs || 8000);
  const preferRelay = false; // direto primeiro; o rfetchTracked já cai no relay quando precisa
  const homeOrigin = (() => { try { return new URL(PLENOFLU_BASE).origin; } catch { return 'https://plenoflu.com'; } })();
  let cookies = '';
  const fetchEmbed = async (targetUrl, ref, forceRelayFlag) => {
    const tracked = await rfetchTracked(targetUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'Referer': ref, ...(cookies ? { 'Cookie': cookies } : {}) } }, { directTimeoutMs, forceRelay: forceRelayFlag, probeOverflow: true });
    cookies = mergeCookies(cookies, extractCookieHeader(tracked.res));
    return tracked;
  };
  let embedTracked = await fetchEmbed(embedUrl, `${homeOrigin}/`, preferRelay);
  if (!embedTracked.res.ok && RELAY_URL) { cookies = ''; embedTracked = await fetchEmbed(embedUrl, `${homeOrigin}/`, true); }
  diag.embed_via = embedTracked.via;
  if (!embedTracked.res.ok) { diag.embed_status = embedTracked.res.status; return null; }
  let embedHtml = await embedTracked.res.text();
  let finalEmbedUrl = embedTracked.res.url && !embedTracked.res.url.startsWith(RELAY_URL || '___') ? embedTracked.res.url : embedUrl;
  diag.embed_final_url = finalEmbedUrl;
  const subtitles = plenofluSubtitles(embedHtml);
  let { candidates, primarySource } = collectVaiquecolHashes(embedHtml, finalEmbedUrl);
  if (!candidates.length) {
    const iframeMatch = /<iframe[^>]+src=["']([^"']+)["']/i.exec(embedHtml);
    if (iframeMatch?.[1]) {
      const innerUrl = iframeMatch[1].startsWith('http') ? iframeMatch[1] : new URL(iframeMatch[1], finalEmbedUrl).toString();
      diag.inner_iframe = innerUrl;
      const innerTracked = await fetchEmbed(innerUrl, finalEmbedUrl, embedTracked.via === 'relay');
      if (innerTracked.res.ok) {
        embedHtml = await innerTracked.res.text();
        finalEmbedUrl = innerTracked.res.url && !innerTracked.res.url.startsWith(RELAY_URL || '___') ? innerTracked.res.url : innerUrl;
        const res2 = collectVaiquecolHashes(embedHtml, finalEmbedUrl);
        candidates = res2.candidates;
        primarySource = res2.primarySource;
      }
    }
  }
  diag.hash_source = primarySource;
  diag.hex32_candidates = candidates;
  if (!candidates.length) return null;
  const hashList = candidates.slice(0, maxHashes);
  const embedOrigin = new URL(finalEmbedUrl).origin;
  const rAttempts = [finalEmbedUrl, `${embedOrigin}/`, '', `${homeOrigin}/`].filter((v, i, a) => a.indexOf(v) === i).slice(0, Math.max(1, VAQUECOL_MAX_REFS || 2));
  let securedLink = null;
  let videoSource = null;
  let getVideoVia = null;
  let lastPreview = '';
  const tryGetVideo = async (useForceRelay) => {
    for (const hash of hashList) {
      const videoApi = `${embedOrigin}/player/index.php?data=${hash}&do=getVideo`;
      for (const rVal of rAttempts) {
        let vTracked;
        try {
          vTracked = await rfetchTracked(videoApi, { method: 'POST', headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'application/json, text/javascript, */*; q=0.01', 'Origin': embedOrigin, 'Referer': finalEmbedUrl, 'X-Requested-With': 'XMLHttpRequest', ...(cookies ? { 'Cookie': cookies } : {}) }, body: `hash=${encodeURIComponent(hash)}&r=${encodeURIComponent(rVal)}` }, { directTimeoutMs, forceRelay: useForceRelay, probeOverflow: true });
        } catch (e) {
          lastPreview = String(e?.message || e).slice(0, 140);
          if (/budget/i.test(lastPreview)) return false;
          continue;
        }
        if (!vTracked.res.ok) { lastPreview = `http_${vTracked.res.status}(${vTracked.via})`; continue; }
        const rawText = await vTracked.res.text();
        let vData = null;
        try { vData = JSON.parse(rawText); } catch {}
        if (vData && (vData.securedLink || vData.videoSource)) {
          securedLink = vData.securedLink || null;
          videoSource = vData.videoSource || null;
          getVideoVia = vTracked.via;
          diag.hash = hash;
          diag.r_used = rVal;
          diag.getVideo_via = getVideoVia;
          return true;
        }
        lastPreview = rawText.slice(0, 140);
      }
    }
    return false;
  };
  let ok = await tryGetVideo(false);
  if (!ok && RELAY_URL && !/budget/i.test(lastPreview)) ok = await tryGetVideo(true);
  const masterUrl = securedLink || videoSource;
  if (!ok || !masterUrl) { diag.getVideo_error = lastPreview || 'sem_securedLink'; return null; }
  let quality = 'HD';
  try {
    const mTracked = await rfetchTracked(masterUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Referer': `${embedOrigin}/` } }, { directTimeoutMs, forceRelay: getVideoVia === 'relay' });
    if (mTracked.res.ok) {
      const mText = await mTracked.res.text();
      const rm = /RESOLUTION=(\d+)x(\d+)/i.exec(mText);
      const nm = /NAME="(\d{3,4}p)"/i.exec(mText);
      if (rm) quality = `${rm[2]}p`;
      else if (nm) quality = nm[1];
    } else {
      await mTracked.res.body?.cancel?.().catch(() => {});
    }
  } catch { /* mantém HD */ }
  diag.qualidade = quality;
  return { url: masterUrl, securedLink, videoSource, getVideoVia, subtitles, embedOrigin, referer: `${embedOrigin}/`, quality, forceRelay: getVideoVia === 'relay' };
}
async function plenofluVaiquecolEmbed(pageUrl, isTv, diag = {}) {
  const pageRes = await rfetch(pageUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'Referer': `${PLENOFLU_BASE}/` } }, { directTimeoutMs: 8000 });
  diag.plenoflu_status = pageRes.status;
  if (!pageRes.ok) return null;
  const html = await pageRes.text();
  const homeMatch = /HOME_URL\s*=\s*["'](https?:\/\/[^"']+)["']/.exec(html);
  const homeUrl = (homeMatch ? homeMatch[1] : PLENOFLU_BASE).replace(/\/$/, '');
  const homeOrigin = new URL(homeUrl).origin;
  const token = (/TVSHOW_TOKEN\s*=\s*["']([^"']+)["']/.exec(html) || /player_token\s*:\s*["']([^"']+)["']/.exec(html) || [])[1] || '';
  const episodeId = (/DIRECT_EPISODE_ID\s*=\s*["']?(\d+)/.exec(html) || [])[1] || null;
  const items = plenofluPlayerItems(html);
  const apiHeaders = { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'application/json, text/javascript, */*; q=0.01', 'Origin': homeOrigin, 'Referer': pageUrl, 'X-Requested-With': 'XMLHttpRequest' };
  const apiPost = async (body) => {
    const r = await rfetch(`${homeUrl}/api`, { method: 'POST', headers: apiHeaders, body }, { directTimeoutMs: 7000 });
    let data = null;
    try { data = JSON.parse(await r.text()); } catch { /* resposta não-JSON */ }
    return { status: r.status, ok: r.ok, data };
  };
  let options = [];
  if (isTv && episodeId) {
    const opt = await apiPost(`action=getOptions&contentid=${encodeURIComponent(episodeId)}${token ? `&player_token=${encodeURIComponent(token)}` : ''}`);
    diag.getOptions_status = opt.status;
    const list = opt.data?.data?.options || opt.data?.options || [];
    if (opt.ok && Array.isArray(list) && list.length) {
      options = list.map((o) => ({ id: String(o.ID || ''), audio: Number(o.type) === 2 ? 'legendado' : 'dublado', hint: typeof o.url === 'string' && /^https?:\/\//i.test(o.url) ? o.url : null }));
    }
  }
  if (!options.length && items.length) options = items.map((it) => ({ ...it, hint: null }));
  const vq = options.find((o) => /:vaiquecol\b/i.test(o.id)) || options.find((o) => /vaiquecol/i.test(o.id));
  diag.vaiquecol_opt = vq ? vq.id : null;
  if (!vq || !token) return null;
  let raw = vq.hint || '';
  const pr = await apiPost(`action=getPlayer&video_id=${encodeURIComponent(vq.id)}&player_token=${encodeURIComponent(token)}`);
  diag.getPlayer_status = pr.status;
  let val = pr.data?.data?.video_url || pr.data?.video_url || '';
  if (typeof val === 'string' && val && !/^https?:\/\//i.test(val)) {
    const b64 = val;
    try { val = Buffer.from(b64, 'base64').toString('utf8').trim(); } catch { val = ''; }
    if (!/^https?:\/\//i.test(val)) { try { val = atob(b64).trim(); } catch { val = ''; } }
  }
  if (/^https?:\/\//i.test(val)) raw = val;
  if (!/^https?:\/\//i.test(raw)) return null;
  return { embed_url: raw, audio: vq.audio || 'dublado' };
}
function plenofluPlayerItems(html) {
  const groups = [];
  for (const m of String(html).matchAll(/<div\b[^>]*class=["'][^"']*\bplayers_select_items\b[^"']*["'][^>]*>/gi)) {
    const target = /data-target=["'](\d+)["']/i.exec(m[0]);
    groups.push({ idx: m.index, target: target ? target[1] : '' });
  }
  const items = [];
  for (const m of String(html).matchAll(/<div\b[^>]*class=["'][^"']*\bplayer_select_item\b[^"']*["'][^>]*>/gi)) {
    const id = /data-id=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (!id) continue;
    const g = groups.filter((x) => x.idx < m.index).pop();
    items.push({ id, audio: g?.target === '2' ? 'legendado' : 'dublado' });
  }
  return items;
}
async function getPobreflixSources(imdb, tmdb, type, season, episode, diag = {}) {
  const isTv = type === 'tv' || type === 'series';
  diag.base = POBREFLIX_VAIQUECOL_BASE;
  diag.tipo = isTv ? 'serie' : 'filme';
  if (isTv && !tmdb) { diag.status = 'sem_tmdb'; return []; }
  if (!isTv && !imdb && !tmdb) { diag.status = 'sem_id'; return []; }
  const s = Math.max(1, Number(season || 1) | 0);
  const e = Math.max(1, Number(episode || 1) | 0);
  // Séries: o plenoflu expõe a versão 1080p em /embed2/{tmdb}-{s}-{e}-1080p; se não existir, o embed devolve a página "Vídeo indisponível" (sem hash) e cai no padrão.
  const directUrls = isTv
    ? [`${POBREFLIX_VAIQUECOL_BASE}/embed2/${tmdb}-${s}-${e}-1080p`, `${POBREFLIX_VAIQUECOL_BASE}/embed2/${tmdb}-${s}-${e}`]
    : (imdb ? [`${POBREFLIX_VAIQUECOL_BASE}/embed2/${imdb}`] : []);
  diag.candidatos_diretos = directUrls;
  const buildSource = (src, audio) => {
    const isLeg = audio === 'legendado';
    return {
      name: `Pobreflix ${isTv ? `${s}x${e} ` : ''}Vaiquecol ${src.quality || 'HD'} ${isLeg ? 'LEG' : 'DUB'} [HLS]`,
      provider: 'Pobreflix',
      url: src.url,
      quality: src.quality || 'HD',
      dub: !isLeg,
      kind: 'hls',
      trusted: true,
      referer: src.referer,
      userAgent: BROWSER_UA,
      forceRelay: src.forceRelay,
      ...(src.subtitles?.length ? { subtitles: src.subtitles } : {}),
    };
  };
  try {
    for (const embedUrl of directUrls) {
      diag.embed_url = embedUrl;
      const src = await resolveVaiquecolEmbed(embedUrl, diag);
      if (src) {
        diag.origem_embed = 'direto';
        diag.status = 'sucesso';
        diag.total = 1;
        return [buildSource(src, 'dublado')];
      }
    }
    const pageUrl = isTv ? `${PLENOFLU_BASE}/tvshow/${tmdb}/${s}/${e}` : `${PLENOFLU_BASE}/movie/${imdb || tmdb}`;
    diag.page_url = pageUrl;
    const pl = await plenofluVaiquecolEmbed(pageUrl, isTv, diag);
    if (pl?.embed_url) {
      diag.embed_url = pl.embed_url;
      diag.origem_embed = 'plenoflu';
      const src = await resolveVaiquecolEmbed(pl.embed_url, diag);
      if (src) {
        diag.status = 'sucesso';
        diag.total = 1;
        return [buildSource(src, pl.audio || 'dublado')];
      }
    }
    diag.status = 'sem_hls';
    diag.total = 0;
    return [];
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err).slice(0, 200);
    return [];
  }
}

// ============ POBREFLIXOFC (XTRAM / REDEMUVI) ============
// pobreflixofc.loan/xtream/resolve resolve por TMDB e devolve MP4 direto (CDN RedeMuvi, CORS *, Range OK):
//   filmes: /xtream/resolve?type=movie&audio={dublado|legendado}&tmdbId={tmdb}
//   séries: /xtream/resolve?type=show&audio={dublado|legendado}&tmdbId={tmdb}&season={s}&episode={e}
// Resposta: { success, streamUrl, quality, qualities: { "4k": url, "1080": url, "720": url } }.
const POBREFLIXOFC_BASE = (process.env.POBREFLIXOFC_BASE || 'https://pobreflixofc.loan').replace(/\/$/, '');
const POBREFLIXOFC_QUALITIES = [['4k', '4K'], ['1080', '1080p'], ['720', '720p'], ['480', '480p'], ['360', '360p']];
async function getPobreflixOfcSources(tmdb, type, season, episode, diag = {}) {
  const isTv = type === 'tv' || type === 'series';
  diag.base = POBREFLIXOFC_BASE;
  diag.tipo = isTv ? 'serie' : 'filme';
  if (!tmdb) { diag.status = 'sem_tmdb'; return []; }
  const s = Math.max(1, Number(season || 1) | 0);
  const e = Math.max(1, Number(episode || 1) | 0);
  const call = async (audio) => {
    const idQs = isTv
      ? `type=show&audio=${audio}&tmdbId=${encodeURIComponent(tmdb)}&season=${s}&episode=${e}`
      : `type=movie&audio=${audio}&tmdbId=${encodeURIComponent(tmdb)}`;
    try {
      const r = await rjson(`${POBREFLIXOFC_BASE}/xtream/resolve?${idQs}`, { headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json, */*', Referer: `${POBREFLIXOFC_BASE}/` } }, 8000);
      const d = r.data;
      if (r.status !== 200 || !d || d.success !== true || !d.streamUrl) return { audio, status: r.status, error: d?.statusMessage || d?.message || null };
      return { audio, data: d };
    } catch (err) {
      return { audio, status: 0, error: String(err?.message || err).slice(0, 120) };
    }
  };
  try {
    const results = await Promise.all(['dublado', 'legendado'].map(call));
    const out = [];
    const seen = new Set();
    const detail = {};
    for (const res of results) {
      if (!res.data) { detail[res.audio] = res.error ? `erro_${res.status || 'rede'}: ${res.error}` : 'sem_fonte'; continue; }
      const d = res.data;
      const isLeg = res.audio === 'legendado';
      const qmap = d.qualities && typeof d.qualities === 'object' ? d.qualities : {};
      const entries = [];
      for (const [key, label] of POBREFLIXOFC_QUALITIES) {
        const u = qmap[key];
        if (typeof u === 'string' && /^https?:\/\//i.test(u) && !seen.has(u)) { seen.add(u); entries.push([label, u]); }
      }
      if (typeof d.streamUrl === 'string' && /^https?:\/\//i.test(d.streamUrl) && !seen.has(d.streamUrl)) {
        seen.add(d.streamUrl);
        const qk = String(d.quality || '').toLowerCase();
        const label = POBREFLIXOFC_QUALITIES.find(([k]) => k === qk)?.[1] || (qk ? `${qk}p` : 'HD');
        entries.push([label, d.streamUrl]);
      }
      if (!entries.length) { detail[res.audio] = 'sem_url'; continue; }
      detail[res.audio] = entries.map(([l]) => l).join(',');
      for (const [label, u] of entries) {
        out.push({
          name: `PobreflixOFC ${isTv ? `${s}x${e} ` : ''}${label} ${isLeg ? 'LEG' : 'DUB'} [MP4]`,
          provider: 'PobreflixOFC',
          url: u,
          quality: label,
          dub: !isLeg,
          kind: 'video',
          trusted: true,
          noProxy: true,
        });
      }
    }
    diag.audios = detail;
    diag.status = out.length ? 'sucesso' : 'nao_encontrado';
    diag.total = out.length;
    if (out.length) diag.qualidade = [...new Set(out.map((o) => o.quality))].join(',');
    return out;
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err).slice(0, 200);
    return [];
  }
}

// ============ FAMOUSFILME ============
// famousfilme.com -> embed.embedplayer.site -> POST /stream -> embedplayer2.xyz/video/{id}
// -> POST /player/index.php?data={id}&do=getVideo -> HLS (FirePlayer) com legenda.
// Caminho direto (o famousfilme em si tem Cloudflare; não precisa raspá-lo):
//   séries: https://embed.embedplayer.site/tv/{tmdb}/{temporada}/{episodio}/dub
//   filmes: https://embed.embedplayer.site/{imdb}
// No embedplayer.site cada servidor é um idS (muda a cada request); o /stream devolve
// o iframe do embedplayer2, que entrega o master HLS no getVideo (mesma API do vaiquecol).
const FAMOUSFILME_EMBED_BASE = (process.env.FAMOUSFILME_EMBED_BASE || 'https://embed.embedplayer.site').replace(/\/$/, '');
const FAMOUSFILME_REFERER = 'https://famousfilme.com/';
function famousfilmeEmbedItems(html) {
  const src = String(html || '');
  const groups = [];
  for (const m of src.matchAll(/<div\b[^>]*class=["'][^"']*\bplayers_select_items\b[^"']*["'][^>]*>/gi)) {
    const lang = /lang=["']([a-z]+)["']/i.exec(m[0])?.[1]?.toLowerCase() || '';
    groups.push({ idx: m.index, audio: lang === 'leg' ? 'legendado' : (lang ? 'dublado' : null) });
  }
  const items = [];
  const seen = new Set();
  for (const m of src.matchAll(/<div\b[^>]*\bidS=["']([^"']+)["'][^>]*>/gi)) {
    const idS = m[1];
    if (seen.has(idS)) continue;
    seen.add(idS);
    const g = groups.filter((x) => x.idx < m.index).pop();
    items.push({ idS, audio: g?.audio || null });
  }
  return items;
}
function hlsBestQuality(text) {
  let maxH = 0;
  for (const m of String(text || '').matchAll(/RESOLUTION=\d+x(\d+)/gi)) {
    const h = Number(m[1]);
    if (h > maxH) maxH = h;
  }
  return maxH ? `${maxH}p` : '';
}
function subtitleLang(label, url) {
  const raw = `${label || ''} ${url || ''}`.toLowerCase();
  if (/portug|\bpt\b|\bpor\b/.test(raw)) return 'pt';
  if (/ingl|english|\ben\b|\beng\b/.test(raw)) return 'en';
  if (/espanh|spanish|\bes\b|\bspa\b/.test(raw)) return 'es';
  return '';
}
async function resolveFamousfilmeVideo(videoUrl, diag = {}) {
  const origin = new URL(videoUrl).origin;
  const videoId = videoUrl.split('?')[0].split('/').filter(Boolean).pop() || '';
  if (!videoId) return null;
  const pageTracked = await rfetchTracked(videoUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'Referer': `${FAMOUSFILME_EMBED_BASE}/` } }, { directTimeoutMs: 8000 });
  if (!pageTracked.res.ok) { diag.page_status = pageTracked.res.status; return null; }
  const html = await pageTracked.res.text();
  if (!/<(?:!doctype|html)/i.test(html)) { diag.page_vazia = true; return null; }
  const subtitles = plenofluSubtitles(html).filter((s) => /\.(vtt|srt|jpg)(\?|$)/i.test(s.url));
  const gvTracked = await rfetchTracked(`${origin}/player/index.php?data=${encodeURIComponent(videoId)}&do=getVideo`, { method: 'POST', headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'application/json, text/javascript, */*; q=0.01', 'Origin': origin, 'Referer': videoUrl, 'X-Requested-With': 'XMLHttpRequest' }, body: `hash=${encodeURIComponent(videoId)}&r=${encodeURIComponent(videoUrl)}` }, { directTimeoutMs: 8000 });
  if (!gvTracked.res.ok) { diag.getVideo_status = gvTracked.res.status; return null; }
  let vData = null;
  try { vData = JSON.parse(await gvTracked.res.text()); } catch { /* resposta não-JSON */ }
  const masterCandidates = [vData?.securedLink, vData?.videoSource, vData?.videoUrl].filter((v, i, a) => typeof v === 'string' && /^https?:\/\//i.test(v) && a.indexOf(v) === i);
  if (!masterCandidates.length) { diag.getVideo_sem_link = true; return null; }
  let masterUrl = '';
  let quality = '';
  for (const candidate of masterCandidates) {
    try {
      const mTracked = await rfetchTracked(candidate, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Referer': `${origin}/` } }, { directTimeoutMs: 6000, forceRelay: gvTracked.via === 'relay' });
      if (!mTracked.res.ok) { diag.master_status = mTracked.res.status; await mTracked.res.body?.cancel?.().catch(() => {}); continue; }
      const mText = await mTracked.res.text();
      if (!/#EXTM3U/i.test(mText)) { diag.master_sem_m3u8 = true; continue; }
      masterUrl = candidate;
      quality = hlsBestQuality(mText);
      break;
    } catch { /* tenta o próximo */ }
  }
  if (!masterUrl) return null;
  if (quality) diag.qualidade = quality;
  diag.referer = `${origin}/`;
  return { url: masterUrl, quality, referer: `${origin}/`, subtitles, forceRelay: pageTracked.via === 'relay' || gvTracked.via === 'relay' };
}
async function getFamousFilmeSources(imdb, tmdb, type, season, episode, diag = {}, proxyBase = '') {
  const isTv = type === 'tv' || type === 'series';
  diag.base = FAMOUSFILME_EMBED_BASE;
  diag.tipo = isTv ? 'serie' : 'filme';
  const s = Math.max(1, Number(season || 1) | 0);
  const e = Math.max(1, Number(episode || 1) | 0);
  const id = isTv ? tmdb : (imdb || tmdb);
  if (!id) { diag.status = isTv ? 'sem_tmdb' : 'sem_id'; return []; }
  const embedUrl = isTv ? `${FAMOUSFILME_EMBED_BASE}/tv/${id}/${s}/${e}/dub` : `${FAMOUSFILME_EMBED_BASE}/${id}`;
  diag.embed_url = embedUrl;
  try {
    const pageRes = await rfetch(embedUrl, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'Referer': FAMOUSFILME_REFERER } }, { directTimeoutMs: 8000 });
    diag.embed_status = pageRes.status;
    if (!pageRes.ok) { diag.status = `embed_${pageRes.status}`; return []; }
    const items = famousfilmeEmbedItems(await pageRes.text()).slice(0, 2);
    diag.servidores = items.length;
    if (!items.length) { diag.status = 'sem_servidor'; return []; }
    const base = (proxyBase || PROXY_BASE || '').replace(/\/$/, '');
    const out = [];
    const seenUrls = new Set();
    for (const it of items) {
      let stTracked;
      try {
        stTracked = await rfetchTracked(`${FAMOUSFILME_EMBED_BASE}/stream`, { method: 'POST', headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'application/json, text/javascript, */*; q=0.01', 'Origin': FAMOUSFILME_EMBED_BASE, 'Referer': embedUrl, 'X-Requested-With': 'XMLHttpRequest' }, body: `idS=${encodeURIComponent(it.idS)}` }, { directTimeoutMs: 8000 });
      } catch (err) {
        if (/budget/i.test(String(err?.message || err))) break;
        continue;
      }
      if (!stTracked.res.ok) continue;
      let data = null;
      try { data = JSON.parse(await stTracked.res.text()); } catch { /* resposta não-JSON */ }
      const file = data?.resources?.sources?.[0]?.file || '';
      if (!/^https?:\/\//i.test(file)) continue;
      let src = null;
      if (/\.m3u8(\?|$)|master\.txt/i.test(file)) {
        let quality = '';
        try {
          const mq = await rfetch(file, { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Referer': FAMOUSFILME_REFERER } }, { directTimeoutMs: 5000 });
          if (mq.ok) quality = hlsBestQuality(await mq.text());
          else await mq.body?.cancel?.().catch(() => {});
        } catch { /* mantém qualidade vazia */ }
        src = { url: file, quality, referer: FAMOUSFILME_REFERER, subtitles: [], forceRelay: stTracked.via === 'relay' };
      } else {
        src = await resolveFamousfilmeVideo(file, diag);
      }
      if (!src || seenUrls.has(src.url)) continue;
      seenUrls.add(src.url);
      const isLeg = it.audio === 'legendado';
      const subtitles = (src.subtitles || []).map((sub) => ({
        label: sub.label || 'Português',
        lang: subtitleLang(sub.label, sub.url),
        url: base ? `${base}/api/proxy?url=${encodeURIComponent(sub.url)}&ref=${encodeURIComponent(src.referer || '')}` : sub.url,
      }));
      out.push({
        name: `FamousFilme ${isTv ? `${s}x${e} ` : ''}Embedplayer ${src.quality || 'HD'} ${isLeg ? 'LEG' : 'DUB'} [HLS]`,
        provider: 'FamousFilme',
        url: src.url,
        quality: src.quality || 'HD',
        dub: !isLeg,
        kind: 'hls',
        trusted: true,
        referer: src.referer,
        userAgent: BROWSER_UA,
        forceRelay: !!src.forceRelay,
        ...(subtitles.length ? { subtitles } : {}),
      });
    }
    diag.status = out.length ? 'sucesso' : 'sem_hls';
    diag.total = out.length;
    if (out.length) diag.qualidade = out.map((o) => o.quality).join(',');
    return out;
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err).slice(0, 200);
    return [];
  }
}

// ============ CINEVEO ============
const CINEVEO_BASE = (process.env.CINEVEO_BASE || 'https://cineveo.cfd').replace(/\/$/, '');
const CINEVEO_REFERER = (process.env.CINEVEO_REFERER || 'https://cineveo.cfd/').trim();
const CINEVEO_ORIGIN = (() => { try { return new URL(CINEVEO_REFERER).origin; } catch { return 'https://cineveo.cfd'; } })();
const cineveoSafeExt = (e) => (/^(mp4|mkv|m3u8|webm)$/i.test(String(e || '').trim()) ? String(e).trim().toLowerCase() : 'mp4');
function pickCineveoMatches(items, media) {
  if (!Array.isArray(items) || !items.length) return [];
  const sTmdb = media.tmdb ? String(media.tmdb) : '';
  if (sTmdb) { const byTmdb = items.filter((it) => it?.tmdb_id != null && String(it.tmdb_id) === sTmdb); if (byTmdb.length) return byTmdb.slice(0, 2); }
  const scored = [];
  for (const item of items) {
    const raw = String(item?.name || item?.title || '');
    const iy = item?.year ? Number(item.year) : yearOf(raw);
    const score = strictTitleScore(raw, iy, media);
    if (score >= 80) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 2).map((s) => s.item);
}
async function cineveoApiJson(queryString, ms = 10000) {
  const url = `${CINEVEO_BASE}/api?${queryString}`;
  return rjson(url, { headers: { 'User-Agent': BROWSER_UA, 'Accept': 'application/json, */*', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'Referer': CINEVEO_REFERER, 'Origin': CINEVEO_ORIGIN } }, ms);
}
async function resolveCineveoStream(cineveoType, streamId, ext, diagEntry) {
  const safeExtension = cineveoSafeExt(ext);
  const streamApiUrl = `${CINEVEO_BASE}/api?action=stream&type=${encodeURIComponent(cineveoType)}&id=${encodeURIComponent(String(streamId))}&ext=${encodeURIComponent(safeExtension)}`;
  diagEntry.stream_api = streamApiUrl;
  try {
    const tracked = await rfetchTracked(streamApiUrl, { method: 'GET', redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, 'Accept': '*/*', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', 'Referer': CINEVEO_REFERER, 'Range': 'bytes=0-0' } }, { directTimeoutMs: 12000 });
    diagEntry.stream_status = tracked.res.status;
    diagEntry.stream_via = tracked.via;
    await tracked.res.body?.cancel?.().catch(() => {});
    if (!tracked.res.ok && tracked.res.status !== 416) return null;
    let finalUrl = '';
    if (tracked.via === 'direct' && tracked.res.url && !tracked.res.url.startsWith(RELAY_URL || '___')) finalUrl = tracked.res.url;
    else finalUrl = tracked.res.headers.get('x-final-url') || tracked.res.headers.get('location') || streamApiUrl;
    if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) return null;
    diagEntry.final_url_host = (() => { try { return new URL(finalUrl).host; } catch { return null; } })();
    return { url: finalUrl, ext: safeExtension, via: tracked.via };
  } catch (e) {
    diagEntry.stream_error = String(e?.message || e);
    return null;
  }
}
async function getCineveoSources(media, season, episode, diag = {}) {
  const isTv = media.type === 'tv';
  const cineveoType = isTv ? 'series' : 'movie';
  diag.base = CINEVEO_BASE;
  diag.referer = CINEVEO_REFERER;
  diag.type = cineveoType;
  const rawTerms = [media.title, media.originalTitle].filter(Boolean);
  if (media.title && /[:\-–]/.test(media.title)) { const shortTitle = media.title.replace(/\s*[:\-–].*$/, '').trim(); if (shortTitle.length >= 4) rawTerms.push(shortTitle); }
  const searchTerms = Array.from(new Set(rawTerms.map((t) => String(t).trim()).filter(Boolean)));
  if (!searchTerms.length) { diag.status = 'sem_titulo'; return []; }
  try {
    let matchedItems = [];
    const searchDiags = [];
    let lastSearchStatus = 0;
    for (const term of searchTerms) {
      const r = await cineveoApiJson(`type=${cineveoType}&search=${encodeURIComponent(term)}&page=1`, 10000);
      const items = Array.isArray(r.data?.items) ? r.data.items : [];
      lastSearchStatus = r.status;
      searchDiags.push({ term, status: r.status, total: items.length });
      if (r.status === 200 && items.length) { const picked = pickCineveoMatches(items, media); if (picked.length) { matchedItems = picked; break; } }
    }
    diag.searches = searchDiags;
    diag.matches = matchedItems.map((it) => ({ id: it.id, name: it.name || it.title, year: it.year || null, tmdb_id: it.tmdb_id || null, extension: it.extension || null }));
    if (!matchedItems.length) { diag.status = lastSearchStatus === 200 ? 'nao_encontrado' : `busca_${lastSearchStatus || 'falhou'}`; return []; }
    const attemptDiags = [];
    const buildSource = (resolved, label, isLeg) => {
      const isHls = resolved.ext === 'm3u8' || /\.m3u8(\?|$)/i.test(resolved.url);
      return { name: `Cineveo ${label}1080p ${isHls ? 'HLS' : resolved.ext.toUpperCase()} ${isLeg ? 'LEG' : 'DUB'}`, provider: 'Cineveo', url: resolved.url, quality: '1080p', dub: !isLeg, kind: isHls ? 'hls' : 'video', trusted: true, referer: CINEVEO_REFERER, origin: CINEVEO_ORIGIN, userAgent: BROWSER_UA, followRedirect: true, forceRelay: resolved.via === 'relay' };
    };
    const results = await Promise.all(matchedItems.map(async (item) => {
      const itemTitle = String(item.name || item.title || media.title || '');
      const isLeg = /\bleg(?:endado)?\b/i.test(itemTitle) && !/\bdub(?:lado)?\b|\bdual\b|\bnacional\b/i.test(itemTitle);
      const d = { id: item.id, name: itemTitle };
      attemptDiags.push(d);
      if (!isTv) {
        const ext = cineveoSafeExt(item.extension || 'mp4');
        const resolved = await resolveCineveoStream('movie', item.id, ext, d);
        return resolved?.url ? buildSource(resolved, '', isLeg) : null;
      }
      const detRes = await cineveoApiJson(`action=details&type=series&id=${encodeURIComponent(String(item.id))}`, 10000);
      d.details_status = detRes.status;
      const episodes = detRes.data?.episodes || detRes.data?.data?.episodes || [];
      d.episodes_count = Array.isArray(episodes) ? episodes.length : 0;
      if (!Array.isArray(episodes) || !episodes.length) { d.reason = 'sem_episodios'; return null; }
      const ep = episodes.find((e) => Number(e?.season ?? e?.season_number) === Number(season) && Number(e?.episode ?? e?.episode_number) === Number(episode));
      if (!ep?.id) { d.reason = 'episodio_nao_encontrado'; return null; }
      d.episode_id = ep.id;
      const ext = cineveoSafeExt(ep.extension || item.extension || 'mp4');
      const resolved = await resolveCineveoStream('series', ep.id, ext, d);
      return resolved?.url ? buildSource(resolved, `${season}x${episode} `, isLeg) : null;
    }));
    const out = results.filter(Boolean);
    diag.attempts = attemptDiags;
    diag.total = out.length;
    diag.status = out.length ? 'sucesso' : 'sem_stream';
    return out;
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err);
    return [];
  }
}

// ============ VEYRA ============
const VEYRA_BASE = (process.env.VEYRA_BASE || 'https://veyra.shardweb.app/usr_u57adecf071105ec5-1-KVqJITHozkeXV1Y6De3IdnFu').replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
const VEYRA_TOKEN = (process.env.VEYRA_TOKEN || '').trim();
async function resolveVeyraRedirect(signedUrl, diagEntry) {
  const step2Headers = { 'User-Agent': STREMIO_UA, 'Referer': 'https://app.stremio.com/', 'Origin': 'https://app.stremio.com' };
  const tryMethod = async (method) => {
    const tracked = await rfetchTracked(signedUrl, { method, redirect: 'manual', headers: step2Headers }, { directTimeoutMs: 10000 });
    const { res, via } = tracked;
    diagEntry.redirect_status = res.status;
    diagEntry.redirect_via = via;
    let location = res.headers.get('location') || res.headers.get('x-final-url') || '';
    if (!location && via === 'direct' && res.url && res.url !== signedUrl) location = res.url;
    if (method === 'GET') await res.body?.cancel?.().catch(() => {});
    if (location && location !== signedUrl) { const resolved = /^https?:\/\//i.test(location) ? location : new URL(location, signedUrl).toString(); return { url: resolved, status: res.status, via }; }
    return { url: null, status: res.status, via };
  };
  let r = await tryMethod('HEAD');
  if (!r.url && (r.status === 405 || r.status === 501 || r.status === 400 || r.status === 403 || r.status === 200)) r = await tryMethod('GET');
  return r.url;
}
async function getVeyraSources(tmdb, imdb, type, season, episode, tokenOverride, diag = {}) {
  const token = String(tokenOverride || VEYRA_TOKEN || '').trim();
  const hasTokenInBase = /\/(?:auto~[^/]+|usr_[^/]+)/i.test(VEYRA_BASE);
  if (!hasTokenInBase && !token) { diag.status = 'token_ausente'; return []; }
  const baseWithToken = hasTokenInBase ? VEYRA_BASE : `${VEYRA_BASE}/auto~${enc(token)}`;
  const isTv = type === 'tv' || type === 'series';
  const candidateIds = [];
  if (tmdb) candidateIds.push(`tmdb:${tmdb}`);
  if (imdb) candidateIds.push(imdb);
  if (!candidateIds.length) { diag.status = 'sem_id'; return []; }
  try {
    let streams = [];
    let usedId = null;
    let lastStatus = 0;
    for (const id of candidateIds) {
      usedId = id;
      const streamPath = isTv ? `series/${id}:${season}:${episode}` : `movie/${id}`;
      const jsonUrl = `${baseWithToken}/stream/${streamPath}.json`;
      const r = await rfetch(jsonUrl, { redirect: 'follow', headers: { 'User-Agent': STREMIO_UA, 'Accept': 'application/json' } }, { directTimeoutMs: 10000 });
      lastStatus = r.status;
      if (!r.ok) continue;
      const data = await r.json().catch(() => null);
      if (Array.isArray(data?.streams) && data.streams.length) { streams = data.streams; break; }
    }
    diag.http_status = lastStatus;
    diag.id_used = usedId;
    if (!streams.length) { diag.status = lastStatus && lastStatus !== 200 ? `erro_${lastStatus}` : 'sem_streams'; return []; }
    diag.total_raw = streams.length;
    diag.stream_fields = Object.keys(streams[0] || {}).slice(0, 12);

    // REDUZIDO de 6 para 3: resolver o redirect (302) logo após o passo 1 (token expira rápido)
    const attempts = [];
    const resolvedList = await Promise.all(
      streams.slice(0, 3).map(async (s, idx) => {
        const dEntry = { idx, fields: Object.keys(s || {}).slice(0, 10) };
        attempts.push(dEntry);
        const signedUrl = [s?.url, s?.file, s?.link].find((v) => typeof v === 'string' && /^https?:\/\//i.test(v.trim()))?.trim() || '';
        if (!signedUrl) { dEntry.reason = s?.externalUrl ? 'external_url' : 'sem_url'; if (s?.externalUrl) dEntry.external_url = String(s.externalUrl).slice(0, 160); return null; }
        try {
          const finalUrl = await resolveVeyraRedirect(signedUrl, dEntry);
          if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) { dEntry.reason = 'sem_location'; return null; }
          try { dEntry.final_host = new URL(finalUrl).host; } catch {}
          const text = `${s.description || ''} ${s.title || ''} ${s.name || ''}`;
          const dub = /dublad|pt-?br|portugu|dual|\bdub\b/i.test(text);
          const isLeg = !dub && /\b(leg|legendad[oa]|subtitled|eng|english)\b/i.test(text);
          const is4k = /4k|2160p/i.test(text);
          const is1080 = /1080p?/i.test(text);
          const is720 = /720p?/i.test(text);
          const quality = is4k ? '4K' : is1080 ? '1080p' : is720 ? '720p' : '1080p';
          const isHls = /\.m3u8(\?|$)/i.test(finalUrl);
          return { name: `Veyra ${isTv ? `${season}x${episode} ` : ''}${quality}${dub ? ' DUB' : (isLeg ? ' LEG' : '')}`, provider: 'Veyra', url: finalUrl, quality, dub, kind: isHls ? 'hls' : 'video', trusted: true, noProxy: true };
        } catch (err) { dEntry.error = String(err?.message || err); return null; }
      })
    );
    const out = resolvedList.filter(Boolean);
    diag.attempts = attempts;
    diag.total = out.length;
    if (out.length) {
      diag.status = 'sucesso';
    } else {
      const notice = streams.find((s) => s?.externalUrl || /mudou|entre com o discord|instale de novo/i.test(`${s?.name || ''} ${s?.description || ''}`));
      if (notice) {
        diag.status = 'token_invalido';
        diag.external_url = String(notice.externalUrl || 'https://veyra.shardweb.app/entrar').slice(0, 160);
        diag.hint = 'Veyra exige login pelo Discord; gere um endereco pessoal novo.';
      } else {
        diag.status = 'falha_redirect';
      }
    }
    return out;
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err);
    return [];
  }
}

// ============ TMDB ============
async function resolveMediaFromTmdb({ tmdbKey, media, kind, imdbRef }) {
  if (!tmdbKey) return;
  const headers = tmdbKey.startsWith('eyJ') ? { Authorization: `Bearer ${tmdbKey}` } : {};
  const keyQ = tmdbKey.startsWith('eyJ') ? '' : `&api_key=${encodeURIComponent(tmdbKey)}`;
  if (!media.tmdb && media.imdb) {
    const f = await rjson(`https://api.themoviedb.org/3/find/${media.imdb}?external_source=imdb_id${keyQ}`, { headers }, 4000);
    const hit = (media.type === 'movie' ? f.data?.movie_results : f.data?.tv_results)?.[0];
    if (hit?.id) media.tmdb = Number(hit.id);
  }
  if (media.tmdb) {
    const cacheKey = `${kind}:${media.tmdb}`;
    let meta = tmdbCache.get(cacheKey);
    if (!meta || meta.exp < Date.now()) {
      const urlTMDB = `https://api.themoviedb.org/3/${kind}/${media.tmdb}?language=pt-BR&append_to_response=external_ids${keyQ}`;
      const d = await rjson(urlTMDB, { headers }, 4000);
      if (d.status === 200 && d.data) {
        meta = { title: d.data.title || d.data.name || null, originalTitle: d.data.original_title || d.data.original_name || null, year: yearOf(d.data.release_date || d.data.first_air_date), releaseDate: d.data.release_date || d.data.first_air_date || null, runtime: d.data.runtime || (Array.isArray(d.data.episode_run_time) ? d.data.episode_run_time[0] : null) || null, imdb: d.data.external_ids?.imdb_id || d.data.imdb_id || '', exp: Date.now() + 10 * 60 * 1000 };
        tmdbCache.set(cacheKey, meta);
      }
    }
    if (meta) {
      media.title = meta.title || media.title;
      media.originalTitle = meta.originalTitle || media.originalTitle;
      media.year = meta.year || media.year;
      media.releaseDate = meta.releaseDate || media.releaseDate || null;
      media.runtime = meta.runtime || media.runtime || null;
      if (!media.imdb && meta.imdb) media.imdb = String(meta.imdb).toLowerCase();
    }
  }
}

// ============ HANDLER PRINCIPAL ============
function parseQuery(req) {
  if (req.query && typeof req.query === 'object' && Object.keys(req.query).length) return req.query;
  try { const u = new URL(req.url || '/', 'http://localhost'); return Object.fromEntries(u.searchParams.entries()); } catch { return {}; }
}

export default async function handler(req, res) {
  // Orçamento de subrequests por invocação, isolado por AsyncLocalStorage
  // (o mesmo isolate atende invocações concorrentes).
  if (subreqALS.getStore()) return handlerInner(req, res);
  return subreqALS.run(createSubrequestBudget(), () => handlerInner(req, res));
}

async function handlerInner(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, apikey, x-client-info, x-brflix-enc, x-resolver-key');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  const t0 = Date.now();
  const query = parseQuery(req);
  const requestedType = String(query.type || '').toLowerCase();
  const isAnimeRequest = requestedType === 'anime';
  const type = /^(tv|series|serie|anime)$/i.test(requestedType) ? 'tv' : 'movie';
  const responseType = isAnimeRequest ? 'anime' : type;
  const tmdbIn = query.tmdb ? Number(query.tmdb) : undefined;
  const imdbIn = /^tt\d+$/i.test(String(query.imdb || '')) ? String(query.imdb).toLowerCase() : '';
  const kitsuMatch = /^(?:kitsu:)?(\d+)$/i.exec(String(query.kitsu || '').trim());
  const kitsu = kitsuMatch ? `kitsu:${kitsuMatch[1]}` : '';
  const season = Math.max(1, Number(query.season || 1) | 0);
  const episode = Math.max(1, Number(query.episode || 1) | 0);
  const tmdbKeyFromQuery = String(query.tmdb_key || query.api_key || '').trim();
  const tmdbKey = tmdbKeyFromQuery || process.env.TMDB_API_KEY || '';
  if (!tmdbIn && !imdbIn && !(isAnimeRequest && kitsu)) return res.status(400).json({ error: 'Informe tmdb ou imdb; para anime, também é possível informar kitsu' });
  try {
    const wanted = parseWantedProviders(query);
    const media = { type, tmdb: tmdbIn, imdb: imdbIn, title: query.title ? String(query.title).trim() : null, originalTitle: query.original_title ? String(query.original_title).trim() : null, year: query.year ? yearOf(query.year) : null, runtime: Number(query.runtime_min) > 0 ? Number(query.runtime_min) : null };
    const kind = type === 'movie' ? 'movie' : 'tv';
    const tmdbSkipped = !!(media.tmdb && media.title && media.year && media.imdb);
    const tmdbStarted = Date.now();
    if (!tmdbSkipped) await resolveMediaFromTmdb({ tmdbKey, media, kind });
    const tmdbMs = Date.now() - tmdbStarted;
    const tmdb = media.tmdb;
    // Duração-identidade só pra filme (episódio varia demais).
    const ctxBudget = subreqALS.getStore();
    if (ctxBudget) ctxBudget.runtimeMin = type === 'movie' ? (media.runtime || 0) : 0;
    const imdb = media.imdb || '';
    media.imdb = imdb || null;
    const proxyBase = getEffectiveProxyBase(req);
    const redeFlixDiag = {}, novelasDiag = {}, dioneyDiag = {}, watchDiag = {}, x2kDiag = {}, nixDiag = {}, hypeTvDiag = {};
    const stremioDiag = {}, saimoDiag = {}, brflixDiag = {}, vaiquecolDiag = {}, pobreflixDiag = {}, pobreflixOfcDiag = {}, famousfilmeDiag = {}, cineveoDiag = {}, veyraDiag = {}, redecanaisDiag = {};
    const timings = {};
    const budget = () => Math.max(1500, GLOBAL_DEADLINE_MS - (Date.now() - t0));
    const deadlineOverride = Number(query.deadline) > 0 ? Number(query.deadline) : 0;
    const msFor = (name) => Math.min(deadlineOverride || PROVIDER_DEADLINES[name] || PROVIDER_DEADLINE_MS, budget());
    const ck = (name) => `${name}|${type}|${tmdb || ''}|${imdb || ''}|${season}|${episode}`;

    const runners = {
      oneplayer: async () => getOnePlayerUrls(imdb, tmdb, type, season, episode).map((url) => ({ name: 'OnePlayer MP4 DUB', provider: 'OnePlayer', url, quality: '1080p', dub: true, kind: 'video' })),
      saimo: () => fetchSaimoSources(media, season, episode, saimoDiag),
      watchplay: async () => { const source = await getWatchPlaySource(tmdb, type, season, episode, watchDiag); return source ? [source] : []; },
      painel: () => getPanelSources(imdb, tmdb, type, season, episode),
      redeflix: () => getRedeFlixSources(tmdb, type, season, episode, redeFlixDiag),
      dioney: async () => { const url = await getDioneyUrl(tmdb, type, season, episode, dioneyDiag); if (!url) return []; const hls = /\.m3u8(\?|$)|\/m3u8\/|\.txt(\?|$)/i.test(url); return [{ name: `Dioney 1080p DUB${hls ? ' [HLS]' : ''}`, provider: 'Dioney', url, quality: '1080p', dub: true, kind: hls ? 'hls' : 'video', trusted: true, noProxy: true }]; },
      vaiquecol: () => getVaiquecolSources(tmdb, type, season, episode, vaiquecolDiag),
      pobreflix: () => getPobreflixSources(imdb, tmdb, type, season, episode, pobreflixDiag),
      pobreflixofc: () => getPobreflixOfcSources(tmdb, type, season, episode, pobreflixOfcDiag),
      famousfilme: () => getFamousFilmeSources(imdb, tmdb, type, season, episode, famousfilmeDiag, proxyBase),
      cineveo: () => getCineveoSources(media, season, episode, cineveoDiag),
      redecanais: () => getRedeCanaisSources(tmdb, type, season, episode, redecanaisDiag, proxyBase),
      veyra: () => getVeyraSources(tmdb, imdb, type, season, episode, query.veyra_token, veyraDiag),
      novelas: () => { if (type !== 'tv') { novelasDiag.status = 'so_serie'; return []; } return getNovelasFlixSources({ tmdb, title: media.title, season, episode, diag: novelasDiag }); },
      brflix: () => getAllBrflixResolvers(media, season, episode, brflixDiag),
      x2k: async () => { const url = await getXtreamUrl(XTREAM.x2k(), media, season, episode, x2kDiag); return url ? [{ name: '2K Fonte 1080p DUB', provider: '2K Fonte', url, quality: '1080p', dub: true, kind: /\.m3u8?$/i.test(url) ? 'hls' : 'video' }] : []; },
      nixplay: async () => { const url = await getXtreamUrl(XTREAM.nix(), media, season, episode, nixDiag); return url ? [{ name: 'NixPlay 1080p DUB', provider: 'NixPlay', url, quality: '1080p', dub: true, kind: 'video' }] : []; },
      hypetv: async () => { const url = await getXtreamUrl(XTREAM.hypetv(), media, season, episode, hypeTvDiag); return url ? [{ name: 'HypeTV 1080p DUB', provider: 'HypeTV', url, quality: '1080p', dub: true, kind: /\.m3u8?$/i.test(url) ? 'hls' : 'video' }] : []; },
      stremio: async () => {
        const lists = await Promise.all(STREMIO_PROVIDERS.map((p) =>
          withDeadline(`stremio:${p.name}`, () => runStremio(p, imdb, tmdb, type, season, episode, stremioDiag, { isAnime: isAnimeRequest, kitsu }), Math.min(p.timeout + 500, msFor('stremio'), budget()), timings, [])
        ));
        return lists.flat();
      },
    };

    const active = ALL_PROVIDERS.filter((name) => wanted.has(name));
    const groupsAsked = new Set([...wanted].map((p) => PROVIDER_GROUP[p]).filter(Boolean));
    let earlyCap = Infinity;
    for (const g of groupsAsked) earlyCap = Math.min(earlyCap, EARLY_MS_BY_GROUP[g] ?? EARLY_DEFAULT_MS);
    if (!(query.providers || query.group)) earlyCap = 0;
    if (query.early_ms != null && String(query.early_ms).trim() !== '' && Number.isFinite(Number(query.early_ms))) earlyCap = Math.max(0, Number(query.early_ms));
    if (!Number.isFinite(earlyCap)) earlyCap = EARLY_DEFAULT_MS;
    const settleWindow = query.settle_ms != null && String(query.settle_ms).trim() !== '' && Number.isFinite(Number(query.settle_ms)) ? Math.max(0, Number(query.settle_ms)) : EARLY_SETTLE_MS;
    const byProvider = {};
    const settledAt = {};
    const pending = new Set(active);
    let sourcesSeen = 0;
    let firstSourceAt = null;
    let earlyReason = null;
    let capTimer = null;
    let settleTimer = null;
    let resolveEarly;
    const earlyGate = new Promise((resolve) => { resolveEarly = resolve; });
    const finishEarly = (reason) => {
      if (earlyReason) return;
      if (sourcesSeen <= 0 || pending.size === 0) return;
      earlyReason = reason;
      resolveEarly(reason);
    };
    const onFirstSource = () => {
      if (firstSourceAt != null) return;
      firstSourceAt = Date.now() - t0;
      if (earlyCap <= 0) return;
      const elapsed = Date.now() - t0;
      const delay = elapsed >= earlyCap ? settleWindow : Math.max(0, earlyCap - elapsed);
      settleTimer = setTimeout(() => finishEarly('settle'), delay);
    };
    if (earlyCap > 0) capTimer = setTimeout(() => finishEarly('early_cap'), earlyCap);

    const runAll = Promise.all(active.map(async (name) => {
      const run = () => (CACHEABLE.has(name) ? cachedRun(ck(name), SHORT_CACHE_TTL_MS, runners[name]) : runners[name]());
      const deadline = name === 'stremio' ? budget() : msFor(name);
      const list = await withDeadline(name, run, deadline, timings, []);
      const arr = Array.isArray(list) ? list : [];
      byProvider[name] = arr;
      settledAt[name] = Date.now() - t0;
      sourcesSeen += arr.length;
      pending.delete(name);
      if (arr.length) onFirstSource();
      if (pending.size === 0) resolveEarly('all');
    }));

    await Promise.race([runAll, earlyGate]);
    runAll.catch(() => {});
    if (capTimer) clearTimeout(capTimer);
    if (settleTimer) clearTimeout(settleTimer);

    const complete = pending.size === 0;
    for (const name of pending) {
      if (!timings[name]) timings[name] = { ms: null, status: 'running', count: 0 };
    }

    const ORDER = ['veyra', 'vaiquecol', 'pobreflix', 'pobreflixofc', 'famousfilme', 'cineveo', 'redecanais', 'novelas', 'redeflix', 'dioney', 'watchplay', 'x2k', 'nixplay', 'hypetv', 'saimo', 'brflix', 'painel', 'oneplayer'];
    const directServers = [];
    for (const name of ORDER) {
      const list = byProvider[name];
      if (!list?.length) continue;
      list.forEach((s, i) => directServers.push({ ...s, group: PROVIDER_GROUP[name], arrival_ms: settledAt[name] ?? null, provider_rank: i }));
    }
    (byProvider.stremio || []).forEach((item, i) => {
      const tagged = { ...item, group: 'g', arrival_ms: settledAt.stremio ?? null, provider_rank: i };
      directServers.push(tagged);
    });

    const finalDirect = directServers.map((s) => finalizeFonte(s, proxyBase));
    const seen = new Set();
    const filterUnique = (list) => list.filter((s) => { if (!s.url || seen.has(s.url)) return false; seen.add(s.url); return true; });
    const uniqueDirect = filterUnique(finalDirect);

    const sortByQuality = (list) => {
      list.sort((a, b) => {
        const qScore = (q) => (q === '4K' ? 40 : q === '1080p' ? 30 : q === '720p' ? 20 : 10);
        const scoreA = (a.dub ? 100 : 0) + qScore(a.quality);
        const scoreB = (b.dub ? 100 : 0) + qScore(b.quality);
        return scoreB - scoreA;
      });
    };
    sortByQuality(uniqueDirect);

    const validated = await validateStartability(uniqueDirect, { complete });
    validated.sort((a, b) => {
      const qScore = (q) => (q === '4K' ? 40 : q === '1080p' ? 30 : q === '720p' ? 20 : 10);
      const scoreA = (a.dub ? 100 : 0) + qScore(a.quality) - (a._penalty || 0);
      const scoreB = (b.dub ? 100 : 0) + qScore(b.quality) - (b._penalty || 0);
      return scoreB - scoreA;
    });
    for (const fonte of validated) {
      // Nunca expor erro interno de sonda ao cliente.
      if (fonte._probeReason && !String(fonte._probeReason).startsWith('sonda_erro')) fonte.probe = fonte._probeReason;
      else if (fonte._probeReason) fonte.probe = 'nao_verificada';
      if (fonte._durationSec) fonte.duration_min = Math.round(fonte._durationSec / 60);
      delete fonte._durationSec;
      delete fonte._durationPartial;
      delete fonte._identityFail;
      delete fonte._penalty;
      delete fonte._probeReason;
      delete fonte._fingerprint;
      delete fonte._segProbe;
    }

    const orderMode = String(query.order || '').toLowerCase() === 'arrival' ? 'arrival' : 'quality';
    if (orderMode === 'arrival') {
      const byArrival = (a, b) => ((a.arrival_ms ?? 1e9) - (b.arrival_ms ?? 1e9)) || ((a.provider_rank ?? 0) - (b.provider_rank ?? 0));
      validated.sort(byArrival);
    }

    const allServers = validated;
    return res.status(200).json({
      success: true, tmdb: tmdb || null, imdb: imdb || null, type: responseType,
      ...(type === 'tv' ? { season, episode } : {}),
      count: allServers.length, partial: wanted.size < ALL_PROVIDERS.length, providers: active,
      elapsed_ms: Date.now() - t0, complete, early: !complete, early_reason: earlyReason,
      first_source_ms: firstSourceAt, pending: [...pending], order: orderMode,
      media: { title: media.title, original_title: media.originalTitle, type: responseType, tmdb: tmdb || null, imdb: imdb || null, release_year: media.year, release_date: media.releaseDate || null, runtime_min: media.runtime || null, season: type === 'tv' ? season : undefined, episode: type === 'tv' ? episode : undefined },
      diagnostics: {
        elapsed_ms: Date.now() - t0, tmdb_ms: tmdbMs, tmdb_skipped: tmdbSkipped, timings,
        deadlines: { provider_ms: PROVIDER_DEADLINE_MS, global_ms: GLOBAL_DEADLINE_MS, override_ms: deadlineOverride || null, by_provider: Object.fromEntries(active.map((n) => [n, msFor(n)])) },
        early: { cap_ms: earlyCap, settle_ms: settleWindow, reason: earlyReason },
        relay_configured: !!RELAY_URL, proxy_base: proxyBase, resolvers_ativos: BRFLIX_RESOLVERS,
        subrequests: subrequestDiag(),
        tmdb_key_source: tmdbKeyFromQuery ? 'query' : (process.env.TMDB_API_KEY ? 'env' : 'nenhuma'),
        redeflix: redeFlixDiag, novelasflix: novelasDiag, dioney: dioneyDiag,
        native: { watchplay: watchDiag, x2k: x2kDiag, nixplay: nixDiag, hypetv: hypeTvDiag, saimo: saimoDiag, vaiquecol: vaiquecolDiag, pobreflix: pobreflixDiag, pobreflixofc: pobreflixOfcDiag, famousfilme: famousfilmeDiag, cineveo: cineveoDiag, veyra: veyraDiag, redecanais: redecanaisDiag },
        brflix: brflixDiag, stremio: stremioDiag,
      },
      servers: allServers, streams: allServers,
    });
  } catch (e) {
    console.error('[extract] ERRO FATAL:', e);
    return res.status(500).json({ success: false, error: 'Erro interno ao extrair fontes' });
  }
}
