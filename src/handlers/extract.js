// api/extract.js - API Multi-Provedores com RELAY GLOBAL em todas as fontes
// VERSÃO RÁPIDA v2: grupos de provedores (?providers=), prazo por provedor, RESPOSTA ANTECIPADA
// (o grupo devolve assim que tem fonte, sem esperar o provedor mais lento), relay mais curto,
// cache curto nos grupos rápidos, TMDB opcional, timings por provedor e arrival_ms por fonte.
//
// Parâmetros novos:
//   providers=a,b,c  (ou nomes soltos: providers=veyra,cineveo)
//   early_ms=4000    teto para responder antecipado com pelo menos 1 fonte (0 = nunca)
//   deadline=8000    teto para TODOS os provedores desta chamada (limitado ao global)
//   settle_ms=1500   janela de espera depois da 1a fonte, antes de responder antecipado
//   order=arrival    devolve as fontes na ordem de chegada (padrao: quality, como antes)
export const config = { maxDuration: 30 };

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

// ============ ORQUESTRAÇÃO (novo) ============
// Prazo base de cada provedor e da resposta inteira.
const PROVIDER_DEADLINE_MS = Number(process.env.PROVIDER_DEADLINE_MS || 12000);
const GLOBAL_DEADLINE_MS = Number(process.env.GLOBAL_DEADLINE_MS || 15000);
// Prazo por provedor (ms). Calibrado pelos tempos observados: os rápidos não precisam de 12 s.
// Ajuste sem mexer no código com PROVIDER_DEADLINES="vaiquecol:14000".
const PROVIDER_DEADLINE_DEFAULTS = {
  oneplayer: 3000,
  painel: 3000,
  watchplay: 5000,
  saimo: 5000,
  redeflix: 8000,
  redecanais: 8000,
  dioney: 8000,
  x2k: 9000,
  nixplay: 9000,
  hypetv: 9000,
  novelas: 9000,
  brflix: 9000,
  cineveo: 10000,
  veyra: 10000,
  vaiquecol: 12000,
  pobreflix: 12000,
  stremio: 12000,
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
// Resposta antecipada: se já existe fonte, o grupo responde neste teto em vez de esperar o lento.
const EARLY_MS_BY_GROUP = { a: 3500, b: 4500, c: 12000, d: 4500, e: 4500, f: 4500, g: 7000, h: 4500 };
const EARLY_DEFAULT_MS = Number(process.env.EARLY_DEFAULT_MS || 5000);
// Depois da 1ª fonte, espera esta janela curta para os outros provedores do mesmo grupo entrarem.
const EARLY_SETTLE_MS = Number(process.env.EARLY_SETTLE_MS || 1500);
// Cache curto (em memória da instância) só para provedores sem token que expira rápido.
const SHORT_CACHE_TTL_MS = Number(process.env.SHORT_CACHE_TTL_MS || 45000);
const CACHEABLE = new Set(['oneplayer', 'saimo', 'watchplay', 'painel', 'redeflix', 'redecanais', 'dioney', 'x2k', 'nixplay', 'hypetv']);

// Grupos para o parâmetro ?providers=a,b,c  (ou nomes de provedores)
const GROUPS = {
  a: ['saimo', 'watchplay', 'painel'],
  b: ['redeflix', 'dioney'],
  c: ['vaiquecol', 'pobreflix'],
  d: ['cineveo', 'veyra'],
  e: ['novelas', 'brflix'],
  f: ['x2k', 'nixplay', 'hypetv'],
  g: ['stremio'],
  h: ['redecanais'],
};
const ALL_PROVIDERS = Object.values(GROUPS).flat();
const PROVIDER_GROUP = {};
for (const [g, list] of Object.entries(GROUPS)) for (const p of list) PROVIDER_GROUP[p] = g;

function parseWantedProviders(query) {
  const raw = String(query.providers || query.group || '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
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
  const work = Promise.resolve()
    .then(fn)
    .then((r) => {
      if (!timings[name]) {
        timings[name] = { ms: Date.now() - started, status: 'ok', count: Array.isArray(r) ? r.length : (r ? 1 : 0) };
      }
      return r;
    })
    .catch((e) => {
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
// Tetos: mesmo que o chamador peça mais, nunca passa disto.
const DIRECT_MAX_MS = Number(process.env.DIRECT_MAX_MS || 9000);
const RELAY_MAX_MS = Number(process.env.RELAY_MAX_MS || 10000);

// Status que valem a pena tentar via relay (bloqueio/limite/rede)
const RELAY_RETRY_STATUS = new Set([0, 401, 403, 407, 429, 451, 500, 502, 503, 504]);

function buildRelayTarget(url) {
  return `${RELAY_URL}${RELAY_URL.includes('?') ? '&' : '?'}url=${encodeURIComponent(url)}`;
}

/**
 * rfetchTracked: direto -> relay (no máximo 2 tentativas; a terceira foi removida).
 * Informa se respondeu via 'direct' ou 'relay'.
 */
async function rfetchTracked(url, init = {}, opts = {}) {
  const { relay = true, forceRelay = false } = opts;
  const directTimeoutMs = Math.min(opts.directTimeoutMs ?? RELAY_DIRECT_TIMEOUT_MS, DIRECT_MAX_MS);
  const relayTimeoutMs = Math.min(opts.relayTimeoutMs ?? RELAY_TIMEOUT_MS, RELAY_MAX_MS);

  const runFetch = async (target, timeoutMs, extraHeaders = {}) => {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), timeoutMs);
    try {
      const r = await fetch(target, {
        ...init,
        signal: c.signal,
        headers: { ...(init.headers || {}), ...extraHeaders },
      });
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
      if (direct.res.ok || !canRelay || !RELAY_RETRY_STATUS.has(direct.res.status)) {
        return { res: direct.res, via: 'direct' };
      }
    } else if (!canRelay) {
      throw new Error(direct.error || 'network');
    }
  }

  const rr = await runFetch(buildRelayTarget(url), relayTimeoutMs, RELAY_KEY ? { 'x-relay-key': RELAY_KEY } : {});
  if (rr.ok) {
    if (direct?.ok) direct.res.body?.cancel?.().catch(() => {});
    return { res: rr.res, via: 'relay' };
  }

  // relay falhou: devolve a resposta direta que já tínhamos (mesmo com status ruim)
  if (direct?.ok) return { res: direct.res, via: 'direct' };

  // relay era a primeira escolha e falhou: uma única tentativa direta
  if (relayFirst) {
    const d = await runFetch(url, directTimeoutMs);
    if (d.ok) return { res: d.res, via: 'direct' };
  }

  throw new Error(rr.error || 'relay-error');
}

async function rfetch(url, init = {}, opts = {}) {
  const { res } = await rfetchTracked(url, init, opts);
  return res;
}

// Atalho para JSON (com relay)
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
    name: fonte.name,
    provider: fonte.provider,
    url: proxied,
    originalUrl: original,
    quality: fonte.quality,
    dub: fonte.dub,
    kind: fonte.kind,
    // campos novos (aditivos): ajudam o frontend a decidir transporte sem adivinhar
    proxied: proxied !== original,
    needsHeaders,
    ...(fonte.group ? { group: fonte.group } : {}),
    ...(fonte.arrival_ms != null ? { arrival_ms: fonte.arrival_ms } : {}),
    ...(fonte.provider_rank != null ? { provider_rank: fonte.provider_rank } : {}),
    ...(fonte.referer ? { referer: fonte.referer } : {}),
    ...(fonte.origin ? { origin: fonte.origin } : {}),
    ...(fonte.forceRelay ? { forceRelay: true } : {}),
    ...(fonte.resolvePage ? { resolvePage: true } : {}),
    ...(fonte.trusted ? { trusted: true } : {}),
    ...(fonte.noProxy ? { noProxy: true } : {}),
    ...(fonte.subtitles ? { subtitles: fonte.subtitles } : {}),
  };
}


// ============ VALIDAÇÃO DE INICIABILIDADE ============
// A fila era ordenada só por qualidade/dub: MP4 com moov gigante, HEVC,
// kind trocado e playlist duplicada ocupavam a frente e o player gastava
// o timeout de troca em cada uma sem nunca iniciar. Aqui cada fonte recebe
// uma sonda barata (Range pequeno, timeout curto, cache de 5 min) e uma
// penalidade de ranking. Nada é removido: fonte ruim só desce na fila.
const probeCache = new Map();
const PROBE_TTL_MS = 5 * 60 * 1000;
const START_PROBE_TIMEOUT_MS = 2500;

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

async function probeFetch(url, fonte, cap) {
  const headers = { 'User-Agent': BROWSER_UA, Accept: '*/*', Range: `bytes=0-${cap - 1}` };
  try {
    const proxied = new URL(fonte.url);
    const ua = proxied.searchParams.get('ua');
    if (ua) headers['User-Agent'] = ua;
  } catch { /* url direta */ }
  if (fonte.referer) headers.Referer = fonte.referer;
  if (fonte.origin) headers.Origin = fonte.origin;
  const { res } = await rfetchTracked(url, { headers }, {
    directTimeoutMs: START_PROBE_TIMEOUT_MS,
    relayTimeoutMs: START_PROBE_TIMEOUT_MS,
    forceRelay: !!fonte.forceRelay,
  });
  const bytes = res.status < 400 ? await readCapped(res, cap) : new Uint8Array(0);
  if (res.status >= 400) res.body?.cancel?.().catch(() => {});
  return { status: res.status, ct: (res.headers.get('content-type') || '').toLowerCase(), headers: res.headers, bytes };
}

// Tipo de stream de vídeo num segmento TS via PAT/PMT: 0x24 = HEVC, 0x1b = AVC.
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

async function probeFonte(fonte) {
  const cacheKey = fonte.originalUrl || fonte.url;
  const hit = probeCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.value;
  const result = { penalty: 0, reason: null, kind: null, fingerprint: null };
  try {
    const r = await probeFetch(cacheKey, fonte, 65536);
    if (r.status >= 400) {
      result.penalty = 80; result.reason = `http_${r.status}`;
    } else {
      const head = new TextDecoder().decode(r.bytes.subarray(0, 512)).replace(/^﻿/, '').trimStart();
      if (/^<(?:!doctype|html)/i.test(head) || r.ct.includes('text/html')) {
        result.penalty = 80; result.reason = 'html_no_lugar_do_video';
      } else if (head.startsWith('#EXTM3U')) {
        result.kind = 'hls';
        const text = new TextDecoder().decode(r.bytes);
        const codecs = [...text.matchAll(/CODECS="([^"]+)"/gi)].map((m) => m[1].toLowerCase());
        const segs = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
        const segNames = segs.slice(0, 3).map((l) => {
          try { return new URL(l, cacheKey).pathname.split('/').pop(); } catch { return l.split('?')[0].split('/').pop(); }
        });
        const totalSize = (r.headers.get('content-range') || '').split('/')[1] || r.headers.get('content-length') || '';
        result.fingerprint = `hls:${totalSize}:${segNames.join('|')}`;
        if (codecs.some((c) => /hvc1|hev1/.test(c))) {
          result.penalty = 90; result.reason = 'hevc';
        } else if (!codecs.length && segs.length) {
          // Playlist de mídia sem CODECS: sonda o 1º segmento/init.
          const segUrl = new URL(segs[0], cacheKey).toString();
          const initLine = text.match(/#EXT-X-MAP:URI="([^"]+)"/i);
          const target = initLine ? new URL(initLine[1], cacheKey).toString() : segUrl;
          const sr = await probeFetch(target, fonte, 131072);
          if (sr.status < 400) {
            const asText = new TextDecoder('latin1').decode(sr.bytes);
            if (/hvc1|hev1/.test(asText)) { result.penalty = 90; result.reason = 'hevc'; }
            else if (sr.bytes[0] === 0x47 && tsVideoStreamType(sr.bytes) === 0x24) {
              result.penalty = 90; result.reason = 'hevc';
            }
          }
        }
      } else if (r.bytes.length > 8 && String.fromCharCode(...r.bytes.subarray(4, 8)) === 'ftyp') {
        result.kind = 'video';
        const boxes = mp4Boxes(r.bytes);
        const moov = boxes.find((x) => x.type === 'moov');
        const mdat = boxes.find((x) => x.type === 'mdat');
        const totalSize = Number((r.headers.get('content-range') || '').split('/')[1] || r.headers.get('content-length') || 0);
        if (totalSize && moov) result.fingerprint = `mp4:${totalSize}:${moov.size}`;
        if (moov && (!mdat || moov.at < mdat.at) && moov.size > 2 * 1024 * 1024) {
          // Índice gigante antes do vídeo: o player baixa tudo isso antes do 1º frame.
          result.penalty = 70 + Math.min(30, Math.round(moov.size / (1024 * 1024)));
          result.reason = `moov_${Math.round(moov.size / (1024 * 1024))}mb`;
        } else if (mdat && !moov) {
          result.penalty = 55; result.reason = 'moov_no_fim';
        }
        if (r.status === 200 && totalSize > 50 * 1024 * 1024) {
          result.penalty = Math.max(result.penalty, 60);
          result.reason = result.reason || 'sem_range';
        }
      }
    }
  } catch (e) {
    result.penalty = 15; result.reason = `sonda_erro:${String(e?.message || e).slice(0, 80)}`;
  }
  if (probeCache.size > 400) probeCache.clear();
  probeCache.set(cacheKey, { exp: Date.now() + PROBE_TTL_MS, value: result });
  return result;
}

async function validateStartability(list, selfFetch) {
  if (list.length < 2) return list;
  // A invocação do extract já gastou quase todo o orçamento de 50
  // subrequests do plano grátis com os provedores. A sonda roda numa
  // invocação separada do próprio Worker (service binding SELF), com
  // orçamento próprio; sem SELF, sonda local mesmo.
  if (selfFetch) {
    try {
      const payload = list.map((f) => ({
        url: f.url, originalUrl: f.originalUrl, kind: f.kind,
        referer: f.referer, origin: f.origin, forceRelay: f.forceRelay,
      }));
      const r = await selfFetch.fetch('https://internal/api/probe-sources', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.CRON_SECRET || ''}`,
        },
        body: JSON.stringify({ sources: payload }),
      });
      if (r.ok) {
        const data = await r.json();
        if (Array.isArray(data.probes) && data.probes.length === list.length) {
          list.forEach((fonte, i) => {
            const probe = data.probes[i] || {};
            fonte._penalty = probe.penalty || 0;
            if (probe.reason) fonte._probeReason = probe.reason;
            if (probe.kind && fonte.kind !== probe.kind) fonte.kind = probe.kind;
            fonte._fingerprint = probe.fingerprint || null;
          });
          const seenFp = new Set();
          return list.filter((fonte) => {
            if (!fonte._fingerprint) return true;
            if (seenFp.has(fonte._fingerprint)) return false;
            seenFp.add(fonte._fingerprint);
            return true;
          });
        }
      } else {
        await r.body?.cancel?.().catch(() => {});
      }
    } catch { /* cai pra sonda local */ }
  }
  const queue = [...list];
  const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length) {
      const fonte = queue.shift();
      const probe = await probeFonte(fonte);
      fonte._penalty = probe.penalty;
      if (probe.reason) fonte._probeReason = probe.reason;
      if (probe.kind && fonte.kind !== probe.kind) fonte.kind = probe.kind;
      fonte._fingerprint = probe.fingerprint;
    }
  });
  await Promise.all(workers);
  // Playlist/arquivo idêntico de outro provedor não ganha nova chance no player:
  // mantém só a primeira ocorrência (a lista já vem ordenada por qualidade).
  const seenFp = new Set();
  return list.filter((fonte) => {
    if (!fonte._fingerprint) return true;
    if (seenFp.has(fonte._fingerprint)) return false;
    seenFp.add(fonte._fingerprint);
    return true;
  });
}


// Rota interna da sonda (invocação separada via SELF). Exige o mesmo
// segredo do cron: sem ele, não vira sonda aberta pra terceiros.
export async function probeSourcesHandler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const secret = process.env.CRON_SECRET || '';
  const auth = String(req.headers?.authorization || '');
  if (!secret || auth !== `Bearer ${secret}`) return res.status(403).json({ error: 'Forbidden' });
  const sources = Array.isArray(req.body?.sources) ? req.body.sources.slice(0, 30) : [];
  const copies = sources.map((f) => ({ ...f }));
  await validateStartability(copies, null);
  return res.status(200).json({
    probes: copies.map((f) => ({
      penalty: f._penalty || 0,
      reason: f._probeReason || null,
      kind: f.kind || null,
      fingerprint: f._fingerprint || null,
    })),
  });
}

// ============ REDEFLIX ============
async function getRedeFlixSources(tmdb, type, season, episode, diag = {}) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return []; }
  const isTv = type === 'tv' || type === 'series';
  const pageUrl = isTv
    ? `https://redeflixapi.click/serie/${tmdb}/${season}/${episode}`
    : `https://redeflixapi.click/filme/${tmdb}`;

  try {
    const pageRes = await rfetch(pageUrl, {
      headers: { 'User-Agent': BROWSER_UA, 'Referer': 'https://redeflixapi.click/' },
    }, { directTimeoutMs: 8000 });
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
          headers: {
            'User-Agent': BROWSER_UA,
            'Referer': pageUrl,
            'Origin': 'https://redeflixapi.click',
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'X-Requested-With': 'RedeFlixPlayer'
          },
          body: JSON.stringify({ ticket: ticketVal }),
        }, { directTimeoutMs: 8000 });
        if (!sourceRes.ok) return null;
        const data = await sourceRes.json();
        if (!data?.url) return null;
        const isLeg = key.toLowerCase().includes('leg');
        return {
          name: `RedeFlix 1080p MP4 ${isLeg ? 'LEG' : 'DUB'}`,
          provider: 'RedeFlix',
          url: data.url,
          quality: '1080p',
          dub: !isLeg,
          kind: 'video',
          trusted: true,
          noProxy: true,
        };
      } catch {
        return null;
      }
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
// Resolve: GET redecanaisbr.com/api/resolve/movie/{tmdb} | /tv/{tmdb}/{s}/{e}
// Play:    redecanaisbr.com/api/play/movie/{tmdb}?audio={versao} | /tv/{tmdb}/{s}/{e}?audio={versao}
// A URL guardada é SEMPRE a do /api/play, nunca a do MP4 final: o play responde 302
// para um MP4 assinado com expiração (exp+sig), que morre antes de tocar se for guardado.
// Por isso a fonte passa pelo /api/proxy (sem noProxy): o proxy resolve o 302 na hora
// de tocar (assinatura fresca) e, se o CDN final devolver 403, tenta de novo via relay
// (403 está em RELAY_RETRY_STATUS). Verificado 06/12/2026: o host do filme (792bet.pro)
// devolve 403 "Your request was blocked." do Cloudflare para IP de datacenter, com e sem
// Referer, com e sem Range e com headers completos de navegador — não é o Range nem o
// Referer, é o WAF do host; o host da série aceita Range e devolve 206 video/mp4.
// O resolve não informa qualidade — quality fica null, sem inventar 1080p.
const REDECANAIS_BASE = 'https://redecanaisbr.com';
const REDECANAIS_VERSIONS = ['dublado', 'legendado', 'default'];

async function getRedeCanaisSources(tmdb, type, season, episode, diag = {}) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return []; }
  const isTv = type === 'tv' || type === 'series';
  const s = Math.max(1, Number(season || 1) | 0);
  const e = Math.max(1, Number(episode || 1) | 0);
  const resolveUrl = isTv
    ? `${REDECANAIS_BASE}/api/resolve/tv/${tmdb}/${s}/${e}`
    : `${REDECANAIS_BASE}/api/resolve/movie/${tmdb}`;
  try {
    const r = await rjson(resolveUrl, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
    }, 8000);
    const data = r.data;
    if (!data || data.error || data.available !== true) {
      diag.status = 'nao_encontrado';
      if (data?.error) diag.error = String(data.error).slice(0, 120);
      return [];
    }
    const versions = data.versions || {};
    const out = [];
    for (const v of REDECANAIS_VERSIONS) {
      if (!versions[v]?.available) continue;
      const playUrl = isTv
        ? `${REDECANAIS_BASE}/api/play/tv/${tmdb}/${s}/${e}?audio=${v}`
        : `${REDECANAIS_BASE}/api/play/movie/${tmdb}?audio=${v}`;
      out.push({
        name: v === 'dublado' ? 'RedeCanais MP4 DUB' : v === 'legendado' ? 'RedeCanais MP4 LEG' : 'RedeCanais MP4',
        provider: 'RedeCanais',
        url: playUrl,
        quality: null,
        dub: v === 'dublado',
        kind: 'video',
        trusted: true,
        referer: 'https://redecanaisbr.com/',
        origin: 'https://redecanaisbr.com',
        userAgent: BROWSER_UA,
      });
    }
    diag.status = out.length ? 'sucesso' : 'nao_encontrado';
    diag.total = out.length;
    diag.title = data.title || null;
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
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function getNovelasFlixSources({ tmdb, title, season, episode, diag = {} }) {
  if (!title) { diag.status = 'sem_title'; return []; }

  const s = Math.max(1, Number(season || 1) | 0);
  const e = Math.max(1, Number(episode || 1) | 0);
  const finalSlug = `${novelasSlugify(title)}-${s}x${e}`;
  diag.slug_inferido = finalSlug;

  try {
    const pageUrl = `${NOVELASFLIX_BASE}/episodio/${finalSlug}`;
    const pageRes = await rfetch(pageUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': `${NOVELASFLIX_BASE}/`,
      },
    }, { directTimeoutMs: 12000 });
    if (!pageRes.ok) { diag.status = `pagina_${pageRes.status}`; return []; }
    const episodeHtml = await pageRes.text();

    const serieMatch = /novelascdn\.link\/serie\/(\d+)\/(\d+)\/(\d+)/.exec(episodeHtml);
    if (!serieMatch) { diag.status = 'sem_iframe_serie'; return []; }
    const serieId = serieMatch[1];
    const ss = serieMatch[2];
    const ep = serieMatch[3];
    diag.serieId = serieId;

    const serieUrl = `${NOVELASCDN_BASE}/serie/${serieId}/${ss}/${ep}`;
    const serieRes = await rfetch(serieUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': `${NOVELASFLIX_BASE}/`,
      },
    }, { directTimeoutMs: 12000 });
    if (!serieRes.ok) { diag.status = `serie_${serieRes.status}`; return []; }
    const serieHtml = await serieRes.text();

    let videoId = null;
    const activeMatch = /class="episodeOption active"[^>]*data-contentid="(\d+)"/.exec(serieHtml)
      || /data-contentid="(\d+)"[^>]*class="episodeOption active"/.exec(serieHtml);
    if (activeMatch) videoId = activeMatch[1];
    if (!videoId) {
      const firstMatch = /data-contentid="(\d+)"/.exec(serieHtml);
      if (firstMatch) videoId = firstMatch[1];
    }
    if (!videoId) { diag.status = 'sem_video_id'; return []; }
    diag.video_id = videoId;

    const playersPayload = { content_info: Number(videoId), content_type: '2', video_id: Number(videoId) };
    const playersRes = await rfetch(`${NOVELASCDN_BASE}/api/players`, {
      method: 'POST',
      headers: {
        'User-Agent': BROWSER_UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/plain, */*',
        'Origin': NOVELASCDN_BASE,
        'Referer': `${NOVELASCDN_BASE}/`,
      },
      body: JSON.stringify(playersPayload),
    }, { directTimeoutMs: 12000 });
    if (!playersRes.ok) { diag.status = `players_${playersRes.status}`; return []; }
    const playersJson = await playersRes.json().catch(() => null);
    const videoUrl = playersJson?.video_url;
    if (!videoUrl) { diag.status = 'sem_video_url'; return []; }
    diag.video_url = videoUrl;

    const videoRes = await rfetch(videoUrl, {
      redirect: 'manual',
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': `${NOVELASCDN_BASE}/`,
      },
    }, { directTimeoutMs: 12000 });
    const location = videoRes.headers.get('location');
    let vhash = null;

    if (location) {
      const finalUrl = location.startsWith('http') ? location : new URL(location, videoUrl).toString();
      diag.final_url = finalUrl;
      const mUrl = /[?&]data=([a-f0-9]{32})/i.exec(finalUrl);
      if (mUrl) vhash = mUrl[1];
      if (!vhash) {
        try {
          const playerRes = await rfetch(finalUrl, {
            headers: {
              'User-Agent': BROWSER_UA,
              'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Referer': `${NOVELASCDN_BASE}/`,
            },
          }, { directTimeoutMs: 12000 });
          const playerHtml = await playerRes.text();
          const patterns = [
            /var\s+vhash\s*=\s*["']([a-f0-9]{32})["']/i,
            /vhash\s*[:=]\s*["']([a-f0-9]{32})["']/i,
            /[?&]data=([a-f0-9]{32})/i,
            /\/a\/([a-f0-9]{32})\//i,
          ];
          for (const re of patterns) {
            const m = re.exec(playerHtml);
            if (m) { vhash = m[1]; break; }
          }
        } catch {}
      }
    } else if (videoRes.status >= 200 && videoRes.status < 300) {
      const html = await videoRes.text();
      const patterns = [
        /var\s+vhash\s*=\s*["']([a-f0-9]{32})["']/i,
        /vhash\s*[:=]\s*["']([a-f0-9]{32})["']/i,
        /[?&]data=([a-f0-9]{32})/i,
      ];
      for (const re of patterns) {
        const m = re.exec(html);
        if (m) { vhash = m[1]; break; }
      }
    }

    if (!vhash) { diag.status = 'sem_vhash'; return []; }
    diag.vhash = vhash;

    const masterUrl = `${NOVELAS_VIDEO_BASE}/hls/${vhash}/master.txt`;
    diag.master = masterUrl;
    diag.status = 'sucesso';

    return [{
      name: `NovelasFlix ${ss}x${ep} HLS DUB`,
      provider: 'NovelasFlix',
      url: masterUrl,
      quality: '1080p',
      dub: true,
      kind: 'hls',
      trusted: true,
      noProxy: false,
      referer: `${NOVELAS_VIDEO_BASE}/`,
      origin: NOVELAS_VIDEO_BASE,
      userAgent: BROWSER_UA,
    }];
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
      const r = await rjson('https://dioneyflix.notiffly.com.br/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: creds.email, password: creds.password }),
      });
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
    } finally {
      loggingIn = null;
    }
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
  const patterns = [
    /(?:file|url|src|source)\s*[:=]\s*["'](https?:\/\/[^"']+?\.m3u8[^"']*)["']/i,
    /["'](https?:\/\/[^"'\s]+?\.m3u8[^"'\s]*)["']/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

async function getWatchPlaySource(tmdb, type, season, episode, diag = {}) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return null; }
  const isMovie = type === 'movie';
  const attempts = isMovie
    ? [['https://v1.watchplay.shop', `/movie/${tmdb}`], ['https://v2.watchplay.shop', `/filme/${tmdb}`], ['https://v1.watchplay.shop', `/filme/${tmdb}`]]
    : [['https://v1.watchplay.shop', `/tvshow/${tmdb}/${season}/${episode}`], ['https://v2.watchplay.shop', `/serie/${tmdb}/${season}/${episode}`], ['https://v1.watchplay.shop', `/serie/${tmdb}/${season}/${episode}`]];

  // Paralelo: primeira pagina que responder com HLS valido vence.
  // Sequencial + exigir .m3u8 no HTML descartava fonte e queimava subrequests.
  const results = await Promise.all(attempts.map(async ([base, path]) => {
    try {
      const r = await rfetch(`${base}${path}`, {
        redirect: 'follow',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*;q=0.8', Referer: 'https://seuseriado.pages.dev/' },
      }, { directTimeoutMs: 7000 });
      if (!r.ok) return null;
      return extractHls(await r.text());
    } catch {
      return null;
    }
  }));

  const url = results.find(Boolean) || null;
  diag.status = url ? 'stream_encontrado' : 'sem_video';
  if (!url) return null;
  return {
    name: `WatchPlay ${isMovie ? '1080p ' : `${season}x${episode} `}DUB`,
    provider: 'WatchPlay',
    url,
    quality: '1080p',
    dub: true,
    kind: 'hls',
    // O CDN (hclod.qzz.io) devolve 403 sem Referer; so o v2.watchplay.shop libera.
    // Verificado no relay de producao: com ref v2 o playlist vem 200; sem ref, 403.
    referer: 'https://v2.watchplay.shop/',
    origin: 'https://v2.watchplay.shop',
    userAgent: BROWSER_UA,
  };
}

// ============ XTREAM (2K / NIX / HYPETV) ============
const safeDecode = (v) => {
  if (typeof v !== 'string') return '';
  try { return decodeURIComponent(v); } catch { return v; }
};

const XTREAM = {
  x2k: () => ({
    label: '2K Fonte',
    host: (process.env.X2K_HOST || 'https://2kbrfonte.space').replace(/\/+$/, ''),
    user: safeDecode(process.env.X2K_USER || '').trim(),
    pass: safeDecode(process.env.X2K_PASS || '').trim(),
  }),
  nix: () => ({
    label: 'NixPlay',
    host: (process.env.NIXPLAY_HOST || 'https://nixplay.lat').replace(/\/+$/, ''),
    user: safeDecode(process.env.NIXPLAY_USER || '').trim(),
    pass: safeDecode(process.env.NIXPLAY_PASS || '').trim(),
  }),
  hypetv: () => ({
    label: 'HypeTV',
    host: (process.env.HYPETV_HOST || 'https://hypetvbr.com/api/x/1').replace(/\/+$/, ''),
    user: safeDecode(process.env.HYPETV_USER || '-').trim(),
    pass: safeDecode(process.env.HYPETV_PASS || '-').trim(),
    confirmVodInfo: true,
  }),
};

const enc = (v) => (/%[0-9a-f]{2}/i.test(String(v)) ? String(v) : encodeURIComponent(String(v)));
const xApi = (c, action, extra = '') =>
  `${c.host}/player_api.php?username=${enc(c.user)}&password=${enc(c.pass)}${action ? `&action=${action}` : ''}${extra}`;

const xCache = new Map();
async function xCached(key, ttl, loader) {
  const hit = xCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  const value = await loader();
  if (value != null) xCache.set(key, { value, exp: Date.now() + ttl });
  return value;
}

const STOP = new Set(['de','da','do','das','dos','a','o','as','os','e','em','um','uma','the','of','and','in','on','at','to','for','com','por']);

const cleanTitle = (s) => String(s || '')
  .replace(/\[[^\]]*\]/g, ' ')
  .replace(/\([^)]*\)/g, ' ')
  .replace(/\b(1080p|720p|480p|4k|fhd|hd|uhd|dublado|legendado|dub|leg|dual\s*audio|nacional|bluray|web-dl|webrip|hdtv|cam|ts)\b/gi, ' ')
  .toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const words = (c) => c.split(' ').filter((w) => w.length > 1 && !STOP.has(w));
const yearOf = (s) => {
  const m = String(s || '').match(/\b(19\d\d|20\d\d)\b/);
  return m ? Number(m[1]) : null;
};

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

  const t = cleanTitle(media.title || '');
  const o = cleanTitle(media.originalTitle || '');
  if (!t && !o) return null;

  let best = null, bestScore = 0;
  for (const item of list) {
    const raw = String(item?.name || item?.title || '');
    const clean = cleanTitle(raw);
    const iy = yearOf(raw);
    for (const target of [t, o]) {
      if (!target) continue;
      let score = 0;
      if (clean === target) score = 90;
      else {
        const tw = words(target), iw = words(clean);
        if (tw.length && iw.length && tw.every((w) => iw.includes(w)) && iw.length - tw.length <= 2)
          score = 75 - (iw.length - tw.length) * 10;
      }
      if (score && media.year && iy) {
        const d = Math.abs(Number(media.year) - iy);
        if (d > 1) continue;
        score += d === 0 ? 15 : 5;
      }
      if (score > bestScore) { best = item; bestScore = score; }
    }
  }
  return bestScore >= 40 ? best : null;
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
  return p
    .replace(/\{imdb\}/g, v.imdb || '')
    .replace(/\{tmdb\}/g, String(v.tmdb || ''))
    .replace(/\{s3\}/g, pad(v.s, 3)).replace(/\{e3\}/g, pad(v.e, 3))
    .replace(/\{s2\}/g, pad(v.s, 2)).replace(/\{e2\}/g, pad(v.e, 2))
    .replace(/\{s\}/g, String(v.s)).replace(/\{e\}/g, String(v.e));
}

let panelCache = { at: 0, rows: [] };
async function loadPanelSources() {
  if (Date.now() - panelCache.at < 60000) return panelCache.rows;
  const url = process.env.BACKEND_URL;
  const key = process.env.BACKEND_KEY;
  if (!url || !key) return [];
  const r = await rjson(`${url.replace(/\/$/, '')}/rest/v1/extraction_sources?is_active=eq.true&order=priority.asc`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  }, 4000);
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

const STREMIO_PROVIDERS = [
  { name: 'BestCine', base: 'https://bestcine.dpdns.org', timeout: 10000, anyId: false, max: 5 },
  { name: 'Flix-Streams', base: 'https://flixnest.app/flix-streams', timeout: 9000, anyId: true, max: 4 },
  // Addons comprovados na auditoria de 27/11/2026.
  { name: 'FenixFlix', base: FENIX_BASE, timeout: 12000, anyId: true, max: 10 },
  { name: 'Inova Play', base: 'https://inova-play-addon.squareweb.app', timeout: 12000, anyId: false, max: 5 },
  { name: 'Zeus (Veyra)', base: 'https://zeus-br.shardweb.app', timeout: 12000, anyId: false, max: 5 },
  { name: 'King Vod', base: 'https://da5f663b4690-kingvod.baby-beamup.club', timeout: 9000, anyId: true, max: 4 },
  { name: 'Mico-Leão Dublado', base: 'https://27a5b2bfe3c0-stremio-brazilian-addon.baby-beamup.club', timeout: 10000, anyId: false, max: 8 },
  { name: 'CNCVerse Bridge', base: 'https://cncverse.dpdns.org', timeout: 15000, anyId: true, max: 12 },
  { name: 'TokyAddon', base: 'https://tokyaddon.vercel.app', timeout: 10000, anyId: false, max: 4 },
  // Addons PT-BR testados em 21/12/2026.
  { name: 'King Cine', base: 'https://109-111-47-75.sslip.io', timeout: 13000, anyId: true, max: 8 },
  { name: 'Kydra Web', base: 'https://kydra-web-addon-ljv0.onrender.com', timeout: 12000, anyId: true, max: 6 },
];

const SHIELD_HTML_RE = /abra\s+no\s+(stremio|nuveio)|open\s+in\s+stremio|stremio\s+only|use\s+stremio|shield/i;

// Antes de entregar um stream de addon, resolve o link e confere se ele entrega mídia.
// O FenixFlix (stream.fenixhub.online) responde com um 302 para o arquivo real (MP4/HLS)
// quando a chamada usa os headers do Stremio. Se a chamada parece navegador, ele devolve
// uma página "Transmissão Protegida". Por isso o link é resolvido aqui e o stream sai
// já apontando para o arquivo de vídeo final, sem passar pela página de proteção.
const PROBE_TIMEOUT_MS = 3500;
const PROBE_HTML_RE = /^\s*<(?:!doctype\s+html|html\b|head\b|body\b)/i;
const FENIX_RESOLVE_HOST_RE = /(?:^|\.)fenixhub\.online$/i;

async function resolveStreamMedia(s) {
  if (!s || !s.url || !/^https?:\/\//i.test(s.url)) return { ok: false };
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), PROBE_TIMEOUT_MS);
  try {
    const headers = {
      'User-Agent': s.userAgent || STREMIO_UA,
      Accept: '*/*',
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      'Accept-Encoding': 'identity',
      Range: 'bytes=0-2047',
    };
    if (/stremio/i.test(headers['User-Agent'])) {
      headers['X-Stremio-Version'] = '4.4.168';
      headers['X-Stremio-Platform'] = 'web';
    }
    if (s.referer) headers.Referer = s.referer;
    if (s.origin) headers.Origin = s.origin;

    // redirect:'follow' faz o 302 do fenixhub ser seguido até o MP4/HLS real.
    const r = await fetch(s.url, { method: 'GET', redirect: 'follow', headers, signal: c.signal });
    if (!r.ok) {
      await r.body?.cancel?.().catch(() => {});
      return { ok: false };
    }
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/json')) {
      await r.body?.cancel?.().catch(() => {});
      return { ok: false };
    }
    const reader = r.body?.getReader?.();
    if (!reader) return { ok: false };
    let chunks = [];
    let total = 0;
    while (total < 512) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) {
        chunks.push(Buffer.from(value));
        total += value.length;
      }
    }
    reader.cancel().catch(() => {});
    if (!total) return { ok: false };
    const head = Buffer.concat(chunks).subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '');
    if (PROBE_HTML_RE.test(head) || /<html[\s>]/i.test(head) || SHIELD_HTML_RE.test(head)) return { ok: false };
    const finalUrl = r.url || s.url;
    const isHls = ct.includes('mpegurl') || head.trimStart().startsWith('#EXTM3U') || /\.m3u8(?:$|[?#])/i.test(finalUrl);
    const isVideo = ct.includes('video/') || ct.includes('audio/') || ct.includes('matroska') || /\.(?:mp4|mkv|webm|mov)(?:$|[?#])/i.test(finalUrl);
    const len = Number(r.headers.get('content-length') || 0);
    if (!isHls && len > 0 && len < 1024) return { ok: false };
    if (!isHls && !isVideo) return { ok: false };

    let shouldResolveUrl = false;
    try {
      shouldResolveUrl = FENIX_RESOLVE_HOST_RE.test(new URL(s.url).hostname);
    } catch {}
    return {
      ok: true,
      url: shouldResolveUrl ? finalUrl : s.url,
      kind: isHls ? 'hls' : 'video',
      resolved: shouldResolveUrl && finalUrl !== s.url,
    };
  } catch {
    // Timeout/rede: não dá para confirmar. Mantém o stream com a URL original;
    // o proxy resolve o 302 com os headers do Stremio na hora de tocar.
    return { ok: false, soft: true };
  } finally {
    clearTimeout(t);
  }
}

async function getAddonJson(url, ua = STREMIO_UA, ms = 8000, headersExtra, options = {}) {
  const started = Date.now();
  const headers = {
    ...STREMIO_HEADERS,
    ...(ua && ua !== STREMIO_UA ? { 'User-Agent': ua } : {}),
    ...(headersExtra || {}),
  };

  try {
    const r = await rfetchTracked(url, { redirect: 'follow', headers }, {
      directTimeoutMs: ms,
      forceRelay: !!options.forceRelay,
    });
    const contentType = r.res.headers.get('content-type') || '';
    const text = await r.res.text();
    const base = { status: r.res.status, via: r.via, took_ms: Date.now() - started };

    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json && Array.isArray(json.streams)) {
      return { ...base, streams: json.streams, shield: false };
    }

    if (SHIELD_HTML_RE.test(text) || /<html\b/i.test(text) || /text\/html/i.test(contentType)) {
      return { ...base, streams: null, shield: true, snippet: text.slice(0, 120) };
    }
    if (!r.res.ok) return { ...base, streams: null, error: `http_${r.res.status}` };
    return { ...base, streams: null, error: json ? 'json_sem_streams' : 'resposta_nao_json' };
  } catch (e) {
    return {
      status: 0,
      error: e.name === 'AbortError' ? 'timeout' : 'erro',
      took_ms: Date.now() - started,
    };
  }
}

async function fetchAddon(url, ms) {
  // Chamada unica. A cascata de retry (relay/UA alternativo) estourava o
  // teto de subrequests do Worker e derrubava os outros provedores.
  const r = await getAddonJson(url, STREMIO_UA, ms);
  if (r.streams) return { ok: true, status: r.status, streams: r.streams, tried: [], via: r.via };
  return {
    ok: false,
    status: r.status || 0,
    streams: [],
    tried: [`${r.shield ? 'shield' : 'direct'}@${r.via || 'unknown'}`],
    via: r.via,
    shield: !!r.shield,
    error: r.error,
  };
}
function mapStream(s, providerName) {
  if (!s || typeof s !== 'object') return null;

  // Fontes torrent (infoHash) são intencionalmente excluídas.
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
    provider: providerName,
    url,
    quality,
    dub,
    kind: /m3u8|hls\.php/i.test(url) ? 'hls' : 'video',
    ...(customReferer ? { referer: customReferer } : (isBestCine ? { referer: 'https://bestcine.dpdns.org/' } : {})),
    ...(customOrigin ? { origin: customOrigin } : (isBestCine ? { origin: 'https://bestcine.dpdns.org' } : {})),
    ...(effectiveUa ? { userAgent: effectiveUa } : {}),
    ...(isBestCine ? { followRedirect: true } : {}),
  };
}

async function runStremio(p, imdb, tmdb, type, season, episode, diag) {
  const started = Date.now();
  try {
    const candidateIds = [];
    if (imdb) candidateIds.push(imdb);
    if (p.anyId && tmdb) candidateIds.push(`tmdb:${tmdb}`);
    if (!candidateIds.length) { diag[p.name] = { ok: false, reason: 'sem_id' }; return []; }

    let lastResult = null;
    let mapped = [];
    let usedId = candidateIds[0];

    for (const id of candidateIds) {
      usedId = id;
      const path = type === 'movie' ? `movie/${id}` : `series/${id}:${season}:${episode}`;
      const r = await fetchAddon(`${p.base}/stream/${path}.json`, p.timeout);
      lastResult = r;
      if (r.ok && r.streams.length) {
        mapped = r.streams.map((s) => mapStream(s, p.name)).filter(Boolean);
        if (mapped.length) break;
      }
    }

    if (!lastResult?.ok && !mapped.length) {
      diag[p.name] = {
        ok: false,
        status: lastResult?.status || 0,
        shield: !!lastResult?.shield,
        via: lastResult?.via,
        tried: lastResult?.tried || [],
        took_ms: Date.now() - started,
      };
      return [];
    }

    const candidates = mapped.slice(0, p.max || 10);
    const checks = await Promise.all(candidates.map((s) => resolveStreamMedia(s)));
    const out = [];
    let dropped = 0;
    let resolvedCount = 0;
    let unverified = 0;
    candidates.forEach((s, i) => {
      const r = checks[i];
      if (r?.ok) {
        if (r.resolved) resolvedCount++;
        out.push({
          ...s,
          url: r.url || s.url,
          ...(r.kind ? { kind: r.kind } : {}),
        });
        return;
      }
      // Sem confirmação (timeout/rede): mantém o stream. O proxy busca o 302
      // do FenixFlix com headers do Stremio e entrega o vídeo.
      if (r?.soft) { unverified++; out.push(s); return; }
      dropped++;
    });
    const totalRaw = lastResult?.streams?.length || 0;
    diag[p.name] = {
      ok: true,
      id_used: usedId,
      count: out.length,
      total_raw: totalRaw,
      ...(resolvedCount > 0 ? { resolved_urls: resolvedCount } : {}),
      ...(unverified > 0 ? { unverified } : {}),
      ...(totalRaw > mapped.length ? { filtered: totalRaw - mapped.length } : {}),
      ...(dropped > 0 ? { probe_dropped: dropped, reason: out.length ? 'fontes_mortas_removidas' : 'fontes_mortas_ou_protegidas' } : {}),
      ...(totalRaw > 0 && mapped.length === 0 ? { reason: 'streams_filtrados' } : {}),
      via: lastResult?.via || 'direct-or-relay',
      took_ms: Date.now() - started,
    };
    return out;
  } catch (e) {
    diag[p.name] = { ok: false, reason: 'erro_interno', error: String(e?.message || e) };
    return [];
  }
}

// Painel (extraction_sources): addons stremio e padrões de URL cadastrados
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
          out.push({
            name: String(c.name || 'Painel').slice(0, 40),
            provider: String(c.name || 'Painel').slice(0, 40),
            url,
            quality: '1080p',
            dub: true,
            kind: /m3u8/i.test(url) ? 'hls' : 'video',
          });
        }
      }
      return out;
    }));
    return parts.flat();
  } catch {
    return [];
  }
}

// ============ SAIMO (Direto via filmes-saimo.pages.dev) ============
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
      const r = await rfetch(url, {
        redirect: 'follow',
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/plain,*/*;q=0.8',
          Referer: 'https://saimo-tv.com.br/',
          Origin: 'https://saimo-tv.com.br',
        },
      }, { directTimeoutMs: 12000 });
      if (!r.ok) return null;
      return await r.text();
    } catch {
      return null;
    }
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
  return String(s || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function saimoNorm(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '').trim();
}

const SAIMO_STOP_WORDS = /\b(e|de|da|do|das|dos|a|o|as|os|em|um|uma|the|of|and|in|on|at|to|for|com|por|y|la|el)\b/gi;
function saimoNormAggressive(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(SAIMO_STOP_WORDS, ' ').replace(/[^a-z0-9]/g, '').trim();
}

function saimoNormKeepSpaces(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function saimoTitleMatches(titulo, n, a) {
  const norm = saimoNorm(decodeHtml(titulo));
  const agg = saimoNormAggressive(decodeHtml(titulo));
  return norm === n || norm.includes(n) || n.includes(norm) || agg === a || agg.includes(a) || a.includes(agg);
}

function saimoScoreTitle(candidateTitle, candidateYear, media) {
  const cleanCandidate = decodeHtml(candidateTitle);
  const cNorm = saimoNorm(cleanCandidate);
  const cAgg = saimoNormAggressive(cleanCandidate);
  const cTokens = saimoNormKeepSpaces(cleanCandidate).split(' ').filter((t) => t.length >= 3);
  if (!cNorm) return 0;

  const targets = [media.title, media.originalTitle].filter(Boolean);
  let best = 0;

  for (const target of targets) {
    const cleanTarget = decodeHtml(target);
    const tNorm = saimoNorm(cleanTarget);
    const tAgg = saimoNormAggressive(cleanTarget);
    const tTokens = saimoNormKeepSpaces(cleanTarget).split(' ').filter((t) => t.length >= 3);

    let score = 0;
    if (tNorm && cNorm === tNorm) score = 100;
    else if (tAgg && cAgg === tAgg) score = 90;
    else if (tNorm.length >= 4 && cNorm.length >= 4 && (cNorm.includes(tNorm) || tNorm.includes(cNorm))) score = 70;
    else if (tAgg.length >= 4 && cAgg.length >= 4 && (cAgg.includes(tAgg) || tAgg.includes(cAgg))) score = 65;
    else if (tTokens.length && cTokens.length && tTokens.every((t) => cTokens.includes(t))) {
      score = Math.max(45, 62 - Math.max(0, cTokens.length - tTokens.length) * 5);
    }

    if (score > 0 && media.year && candidateYear) {
      const diff = Math.abs(Number(media.year) - Number(candidateYear));
      if (diff === 0) score += 20;
      else if (diff === 1) score += 10;
      else score -= 45;
    }

    if (score > best) best = score;
  }

  return best;
}

function saimoSourcesFromVersions(fontes, providerLabel = 'Saimo') {
  const out = [];
  if (!fontes || typeof fontes !== 'object') return out;
  for (const [versao, urls] of Object.entries(fontes)) {
    if (!Array.isArray(urls)) continue;
    const isLeg = versao.toLowerCase() === 'leg' || versao.toLowerCase().includes('leg');
    for (const url of urls) {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
      out.push({
        name: `${providerLabel} ${isLeg ? 'LEG' : 'DUB'}`,
        provider: 'Saimo',
        url,
        quality: null,
        dub: !isLeg,
        kind: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'video',
      });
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
      if (urls.length) {
        fontes[versao] = (fontes[versao] || []).concat(urls);
      }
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
      const byExactTitle = hitNorm && blkNorm === hitNorm && (!hitYear || !blkYear || Math.abs(Number(hitYear) - blkYear) <= 1);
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
    if (urls.length) {
      fontes[versao] = (fontes[versao] || []).concat(urls);
    }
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
              if (exact && (!hit.ano || !sYear || Math.abs(hit.ano - sYear) <= 1)) {
                chosen = { title: sTitle, year: sYear, pedaco: sPedaco };
                break;
              }
              if (!chosen && saimoScoreTitle(sTitle, sYear, media) >= 70) {
                chosen = { title: sTitle, year: sYear, pedaco: sPedaco };
              }
            }

            if (!chosen) continue;
            diag.pedaco = chosen.pedaco;
            const epText = await saimoFetchText(`series-${saimoEncodeLetter(hit.letra)}-${encodeURIComponent(chosen.pedaco)}.txt`);
            const found = saimoExtractSeriesEpisodeFromText(epText, chosen.title, chosen.year, media, season, episode, bases);
            if (found) {
              const res = saimoSourcesFromVersions(found.fontes, 'Saimo');
              if (res.length) {
                diag.status = 'sucesso';
                diag.matched_title = found.title || hit.titulo;
                diag.total = res.length;
                return res;
              }
            }
          } else {
            const encodedLetter = saimoEncodeLetter(hit.letra);
            for (const prefix of ['filmes', 'reservado']) {
              const txt = await saimoFetchText(`${prefix}-${encodedLetter}.txt`);
              const found = saimoExtractMovieFromText(txt, hit.titulo, media, bases);
              if (found) {
                const res = saimoSourcesFromVersions(found.fontes, 'Saimo');
                if (res.length) {
                  diag.status = 'sucesso';
                  diag.source_file = `${prefix}-${hit.letra}.txt`;
                  diag.matched_title = found.title;
                  diag.total = res.length;
                  return res;
                }
              }
            }
          }
        }
      }
    }

    // Fallback direto para animes e doramas (aceita busca por TMDB ID ou título)
    if (isTv && (media.tmdb || queryTitle)) {
      for (const file of ['redeflix/links-animes.txt', 'redeflix/links-doramas.txt']) {
        const txt = await saimoFetchText(file);
        const found = saimoExtractSeriesEpisodeFromText(txt, queryTitle || '', media.year, media, season, episode, bases);
        if (found) {
          const res = saimoSourcesFromVersions(found.fontes, 'Saimo');
          if (res.length) {
            diag.status = 'sucesso';
            diag.source_file = file;
            diag.matched_title = found.title;
            diag.total = res.length;
            return res;
          }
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

const BRFLIX_RESOLVERS = (process.env.BRFLIX_RESOLVERS || 'zeus,best-stream,fenixflix,froststream,webstreamr,embedmovies,megaembed,youtube')
  .split(',').map((s) => s.trim()).filter(Boolean);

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
    out.push({
      name: `${label} ${item.quality || '1080p'}${dub ? ' DUB' : ''}`,
      provider: label,
      url,
      quality: item.quality || '1080p',
      dub,
      kind: isHls ? 'hls' : 'video',
      ...(item.headers ? { referer: item.headers.referer || item.headers.Referer, userAgent: item.headers['user-agent'] || item.headers['User-Agent'] } : {}),
    });
  }
  return out;
}

async function callBrflixResolver(slug, media, season, episode, diag) {
  const meta = RESOLVERS[slug];
  if (!meta) return [];
  const label = meta.label;
  const targetUrl = `${BRFLIX_BASE}${meta.endpoint}`;

  const payload = {
    type: media.type,
    tmdb: media.tmdb,
    imdb: media.imdb,
    title: media.title,
    season: media.type === 'tv' ? season : undefined,
    episode: media.type === 'tv' ? episode : undefined,
  };

  const headers = { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA };
  if (RESOLVER_KEY) headers['x-resolver-key'] = RESOLVER_KEY;

  const res = await rjson(targetUrl, { method: 'POST', body: JSON.stringify(payload), headers }, 10000);
  diag.http_status = res.status;

  if (res.status === 200 && res.data) {
    let plain = res.data;
    if (res.data.encrypted && res.data.iv && res.data.ciphertext) {
      try {
        plain = await decryptBrflixPayload(res.data.iv, res.data.ciphertext);
      } catch (e) {
        diag.decrypt_error = String(e?.message || e);
        return [];
      }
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
  const activeSlugs = BRFLIX_RESOLVERS.filter((s) => RESOLVERS[s]);
  if (!activeSlugs.length) { diag._status = 'nenhum_resolver_ativo'; return []; }

  const results = await Promise.all(
    activeSlugs.map(async (slug) => {
      const d = {};
      const servers = await callBrflixResolver(slug, media, season, episode, d).catch(() => []);
      return { slug, name: RESOLVERS[slug]?.label || slug, servers, diag: d };
    })
  );

  const out = [];
  for (const r of results) {
    diag[r.name] = r.diag;
    if (r.servers.length) out.push(...r.servers);
  }
  return out;
}

// ============ VAQUECOL (plenoflu -> vaiquecol) ============
const PLENOFLU_BASE = (process.env.PLENOFLU_BASE || 'https://plenoflu.com').replace(/\/$/, '');
const VAQUECOL_REFERER = (process.env.VAQUECOL_REFERER || 'https://www.hypeflixpro.com/').trim();
// Laços limitados (antes: até 6 hashes x 4 referers)
const VAQUECOL_MAX_HASHES = Number(process.env.VAQUECOL_MAX_HASHES || 2);
const VAQUECOL_MAX_REFS = Number(process.env.VAQUECOL_MAX_REFS || 2);

function extractCookieHeader(res) {
  try {
    if (typeof res?.headers?.getSetCookie === 'function') {
      const list = res.headers.getSetCookie();
      if (Array.isArray(list) && list.length) {
        return list.map((c) => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
      }
    }
    const raw = res?.headers?.get?.('set-cookie');
    if (!raw) return '';
    return raw.split(/,(?=\s*[^;=]+=[^;]+)/g).map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
  } catch {
    return '';
  }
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
    if (/^[a-f0-9]{32}$/.test(h) && !seen.has(h)) {
      seen.add(h);
      candidates.push(h);
      if (!primarySource) primarySource = source;
    }
  };

  if (finalUrl) {
    const m = /[?&]data=([a-f0-9]{32})/i.exec(finalUrl);
    if (m) add(m[1], 'url_data');
  }

  const fpPatterns = [
    ['fireplayer_call', /FirePlayer\s*\(\s*["']([a-f0-9]{32})["']/gi],
    ['getVideo_url', /getVideo[^"'\n]*?[?&]data=([a-f0-9]{32})/gi],
    ['index_php_data', /index\.php\?data=([a-f0-9]{32})/gi],
    ['js_hash_var', /(?:hash|videoHash|fileHash|vhash)\s*[:=]\s*["']([a-f0-9]{32})["']/gi],
    ['cdn_hls_path', /\/cdn\/hls\/([a-f0-9]{32})\//gi],
    ['any_hex32', /\b([a-f0-9]{32})\b/gi],
  ];

  for (const [label, re] of fpPatterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      add(m[1], label);
      if (candidates.length >= 6) break;
    }
    if (candidates.length >= 6) break;
  }

  return { candidates, primarySource };
}

async function getVaiquecolSources(tmdb, type, season, episode, diag = {}) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return []; }
  const isTv = type === 'tv' || type === 'series';
  const pageUrl = isTv
    ? `${PLENOFLU_BASE}/tvshow/${tmdb}/${season}/${episode}`
    : `${PLENOFLU_BASE}/movie/${tmdb}`;

  try {
    // [1] GET página do plenoflu
    const pageRes = await rfetch(pageUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        'Referer': VAQUECOL_REFERER,
      },
    }, { directTimeoutMs: 12000 });
    diag.plenoflu_status = pageRes.status;
    if (!pageRes.ok) { diag.status = `plenoflu_${pageRes.status}`; return []; }
    const pageHtml = await pageRes.text();

    // Extrai content id: cobre série (episódio) e filme (movie/content id genérico)
    let contentId = null;
    const contentIdPatterns = [
      /DIRECT_EPISODE_ID\s*=\s*["'](\d+)["']/,
      /DIRECT_MOVIE_ID\s*=\s*["'](\d+)["']/,
      /DIRECT_CONTENT_ID\s*=\s*["'](\d+)["']/,
      /episode_id["']?\s*[:=]\s*["']?(\d+)/i,
      /movie_id["']?\s*[:=]\s*["']?(\d+)/i,
      /content_?id["']?\s*[:=]\s*["']?(\d+)/i,
      /data-contentid=["'](\d+)["']/i,
    ];
    for (const re of contentIdPatterns) {
      const m = re.exec(pageHtml);
      if (m) { contentId = m[1]; break; }
    }
    // Fallback: para filme, o próprio tmdb costuma ser o contentid no getOptions
    if (!contentId && !isTv && tmdb) contentId = String(tmdb);

    if (!contentId) {
      diag.status = 'sem_content_id';
      diag.html_len = pageHtml.length;
      diag.has_direct_episode = /DIRECT_EPISODE_ID/.test(pageHtml);
      diag.has_direct_movie = /DIRECT_MOVIE_ID/.test(pageHtml);
      diag.has_direct_content = /DIRECT_CONTENT_ID/.test(pageHtml);
      diag.has_data_contentid = /data-contentid/.test(pageHtml);
      diag.has_contentid = /content_?id/i.test(pageHtml);
      diag.page_title = (/<title>([^<]+)<\/title>/i.exec(pageHtml) || [])[1] || null;
      return [];
    }
    const episodeId = contentId;
    diag.content_id = contentId;

    const homeMatch = /HOME_URL\s*=\s*["'](https?:\/\/[^"']+)["']/.exec(pageHtml);
    const homeUrl = (homeMatch ? homeMatch[1] : PLENOFLU_BASE).replace(/\/$/, '');
    const homeOrigin = new URL(homeUrl).origin;

    const apiHeaders = {
      'User-Agent': BROWSER_UA,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Origin': homeOrigin,
      'Referer': pageUrl,
      'X-Requested-With': 'XMLHttpRequest',
    };

    // [2] POST getOptions
    const optRes = await rfetch(`${homeUrl}/api`, {
      method: 'POST',
      headers: apiHeaders,
      body: `action=getOptions&contentid=${encodeURIComponent(episodeId)}`,
    }, { directTimeoutMs: 12000 });
    if (!optRes.ok) { diag.status = `getOptions_${optRes.status}`; return []; }
    const optData = await optRes.json().catch(() => null);
    const rawOpts = optData?.data?.options || optData?.options || [];
    const options = Array.isArray(rawOpts) ? rawOpts : [];
    diag.options = options.map((o) => {
      if (typeof o === 'string') return o.split(':').pop();
      if (o && typeof o === 'object') return o;
      return String(o);
    });

    const optText = (o) => (typeof o === 'string' ? o : JSON.stringify(o || {}));
    const vaiQueOpt = options.find((o) => /:vaiquecol\b/i.test(optText(o)))
      || options.find((o) => /vaiquecol/i.test(optText(o)))
      || options.find((o) => /pobre\s*play|pobreflix/i.test(optText(o)));
    if (!vaiQueOpt) { diag.status = 'vaiquecol_indisponivel'; return []; }

    // [3] POST getPlayer (aceita string ou objeto)
    let rawVideoUrl = '';
    if (typeof vaiQueOpt === 'string') {
      const plRes = await rfetch(`${homeUrl}/api`, {
        method: 'POST',
        headers: apiHeaders,
        body: `action=getPlayer&video_id=${encodeURIComponent(vaiQueOpt)}`,
      }, { directTimeoutMs: 12000 });
      if (!plRes.ok) { diag.status = `getPlayer_${plRes.status}`; return []; }
      const plData = await plRes.json().catch(() => null);
      rawVideoUrl = plData?.data?.video_url || plData?.video_url || '';
    } else if (vaiQueOpt && typeof vaiQueOpt === 'object') {
      const candidateId = vaiQueOpt.video_id ?? vaiQueOpt.videoId ?? vaiQueOpt.id
        ?? vaiQueOpt.key ?? vaiQueOpt.value ?? vaiQueOpt.slug ?? vaiQueOpt.code ?? vaiQueOpt.player_id;
      const directOptUrl = vaiQueOpt.video_url || vaiQueOpt.embed_url || vaiQueOpt.embedUrl || vaiQueOpt.url || vaiQueOpt.link || '';

      if (candidateId !== undefined && candidateId !== null && String(candidateId).trim() !== '') {
        diag.vaiquecol_opt_id = String(candidateId);
        const plRes = await rfetch(`${homeUrl}/api`, {
          method: 'POST',
          headers: apiHeaders,
          body: `action=getPlayer&video_id=${encodeURIComponent(String(candidateId))}`,
        }, { directTimeoutMs: 12000 });
        if (plRes.ok) {
          const plData = await plRes.json().catch(() => null);
          rawVideoUrl = plData?.data?.video_url || plData?.video_url || '';
          if (!rawVideoUrl && plData) diag.getPlayer_preview = JSON.stringify(plData).slice(0, 200);
        } else {
          diag.getPlayer_status = plRes.status;
        }
      }
      if (!rawVideoUrl && directOptUrl) {
        rawVideoUrl = directOptUrl;
      }
    }

    if (!rawVideoUrl) { diag.status = 'sem_video_url'; return []; }

    let embedUrl = String(rawVideoUrl).trim();
    if (!/^https?:\/\//i.test(embedUrl)) {
      try {
        embedUrl = Buffer.from(embedUrl, 'base64').toString('utf8').trim();
      } catch {}
    }
    if (!/^https?:\/\//i.test(embedUrl)) { diag.status = 'embed_url_invalida'; return []; }
    diag.embed_url = embedUrl;

    // [4] GET embed (força relay quando configurado para manter o mesmo IP até o proxy)
    const preferRelay = !!RELAY_URL;
    let cookies = '';
    const fetchEmbed = async (targetUrl, ref, forceRelayFlag) => {
      const tracked = await rfetchTracked(targetUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent': BROWSER_UA,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
          'Referer': ref,
          ...(cookies ? { 'Cookie': cookies } : {}),
        },
      }, { directTimeoutMs: 12000, forceRelay: forceRelayFlag });
      cookies = mergeCookies(cookies, extractCookieHeader(tracked.res));
      return tracked;
    };

    let embedTracked = await fetchEmbed(embedUrl, `${homeOrigin}/`, preferRelay);
    if (!embedTracked.res.ok && preferRelay) {
      cookies = '';
      embedTracked = await fetchEmbed(embedUrl, `${homeOrigin}/`, false);
    }
    diag.embed_via = embedTracked.via;
    if (!embedTracked.res.ok) { diag.status = `embed_${embedTracked.res.status}`; return []; }

    let embedHtml = await embedTracked.res.text();
    let finalEmbedUrl = embedTracked.res.url && !embedTracked.res.url.startsWith(RELAY_URL || '___')
      ? embedTracked.res.url
      : embedUrl;

    const titleMatch = /<title>([^<]+)<\/title>/i.exec(embedHtml);
    diag.embed_final_url = finalEmbedUrl;
    if (titleMatch) diag.embed_title = titleMatch[1].trim();
    diag.embed_has_fireplayer = /FirePlayer|getVideo|\/player\/index\.php/i.test(embedHtml);

    let { candidates, primarySource } = collectVaiquecolHashes(embedHtml, finalEmbedUrl);

    if (!candidates.length) {
      const iframeMatch = /<iframe[^>]+src=["']([^"']+)["']/i.exec(embedHtml);
      if (iframeMatch?.[1]) {
        const innerUrl = iframeMatch[1].startsWith('http')
          ? iframeMatch[1]
          : new URL(iframeMatch[1], finalEmbedUrl).toString();
        diag.inner_iframe = innerUrl;
        const innerTracked = await fetchEmbed(innerUrl, finalEmbedUrl, embedTracked.via === 'relay');
        if (innerTracked.res.ok) {
          embedHtml = await innerTracked.res.text();
          finalEmbedUrl = innerTracked.res.url && !innerTracked.res.url.startsWith(RELAY_URL || '___')
            ? innerTracked.res.url
            : innerUrl;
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
    const rAttempts = [`${homeOrigin}/`, '', VAQUECOL_REFERER, `${embedOrigin}/`]
      .filter((v, i, a) => a.indexOf(v) === i)
      .slice(0, VAQUECOL_MAX_REFS);

    let masterUrl = null;
    let getVideoVia = null;
    let lastPreview = '';

    const tryGetVideo = async (useForceRelay) => {
      for (const hash of hashList) {
        const videoApi = `${embedOrigin}/player/index.php?data=${hash}&do=getVideo`;
        for (const rVal of rAttempts) {
          const vTracked = await rfetchTracked(videoApi, {
            method: 'POST',
            headers: {
              'User-Agent': BROWSER_UA,
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              'Accept': 'application/json, text/javascript, */*; q=0.01',
              'Origin': embedOrigin,
              'Referer': finalEmbedUrl,
              'X-Requested-With': 'XMLHttpRequest',
              ...(cookies ? { 'Cookie': cookies } : {}),
            },
            body: `hash=${encodeURIComponent(hash)}&r=${encodeURIComponent(rVal)}`,
          }, { directTimeoutMs: 12000, forceRelay: useForceRelay });

          if (!vTracked.res.ok) {
            lastPreview = `http_${vTracked.res.status}(${vTracked.via})`;
            continue;
          }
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
    if (!ok && preferRelay) {
      ok = await tryGetVideo(false);
    }

    if (!ok || !masterUrl) {
      diag.status = 'getVideo_sem_securedLink';
      if (lastPreview) diag.raw_preview = lastPreview;
      return [];
    }

    // [6] REMOVIDO: validação do master.m3u8 (só preenchia diag e podia custar até 10s)

    diag.status = 'sucesso';
    return [{
      name: `Vaiquecol ${isTv ? `${season}x${episode} ` : ''}1080p DUB [HLS]`,
      provider: 'Vaiquecol',
      url: masterUrl,
      quality: '1080p',
      dub: true,
      kind: 'hls',
      trusted: true,
      referer: `${embedOrigin}/`,
      userAgent: BROWSER_UA,
      forceRelay: getVideoVia === 'relay',
    }];
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err);
    return [];
  }
}

// ============ POBREFLIX (pobreflixtv.now -> plenoflu -> vaiquecol) ============
// Fluxo (otimizado): monta o embed do vaiquecol direto (embed2/{tmdb}-{T}-{E})
// -> token `data` -> POST /player/index.php?data={token}&do=getVideo -> master HLS + legendas.
// A pagina /tvshow/ do plenoflu e o /api dao 404 em praticamente todos os titulos,
// e o GET do getVideo devolve HTML (nao JSON) — por isso esses passos foram cortados:
// eles custavam 2-3 requisicoes sequenciais e o provedor nao cabia na janela early (6s)
// quando rodava junto com todos os provedores, entao o Rauls nao aparecia no admin.
// Retorna subtitles (legenda) junto com a fonte; finalizeFonte repassa o campo.
const POBREFLIX_VAIQUECOL_BASE = (process.env.POBREFLIX_VAIQUECOL_BASE || 'https://vaiquecol.com').replace(/\/$/, '');

async function getPobreflixSources(tmdb, type, season, episode, diag = {}) {
  if (!tmdb) { diag.status = 'sem_tmdb'; return []; }
  const isTv = type === 'tv' || type === 'series';
  if (!isTv) { diag.status = 'so_serie'; return []; }
  if (!season || !episode) { diag.status = 'sem_temporada_episodio'; return []; }

  // OTIMIZADO p/ caber na janela early (6s) quando roda junto com todos os provedores:
  // a pagina /tvshow/ do plenoflu e o /api dao 404 em praticamente todos os titulos
  // (o vaiquecol existente morre ai), e o GET do getVideo devolve HTML, nao JSON.
  // O que funciona e montar o embed direto (padrao embed2/{tmdb}-{T}-{E}) e ir
  // direto pro POST do getVideo. Isso corta 2-3 requisicoes sequenciais.
  const embedUrl = `${POBREFLIX_VAIQUECOL_BASE}/embed2/${tmdb}-${season}-${episode}`;
  diag.embed_url = embedUrl;
  diag.embed_montado = true;
  let cookies = '';

  try {
    // [1] GET embed do vaiquecol -> extrai o token `data` (hash 32 hex)
    // Nao forca relay: o direto funciona p/ vaiquecol e e mais rapido; o rfetchTracked
    // cai pro relay sozinho se o direto der 403/5xx. Forcar relay deixava o provedor
    // lento quando rodava junto com todos os outros (o Rauls nao aparecia no admin).
    const fetchEmbed = async (targetUrl, ref, forceRelayFlag) => {
      const tracked = await rfetchTracked(targetUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent': BROWSER_UA,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
          'Referer': ref,
          ...(cookies ? { 'Cookie': cookies } : {}),
        },
      }, { directTimeoutMs: 5000, forceRelay: forceRelayFlag });
      cookies = mergeCookies(cookies, extractCookieHeader(tracked.res));
      return tracked;
    };

    let embedTracked = await fetchEmbed(embedUrl, `${PLENOFLU_BASE}/`, false);
    if (!embedTracked.res.ok) {
      cookies = '';
      embedTracked = await fetchEmbed(embedUrl, `${PLENOFLU_BASE}/`, true);
    }
    diag.embed_via = embedTracked.via;
    if (!embedTracked.res.ok) { diag.status = `embed_${embedTracked.res.status}`; return []; }
    let embedHtml = await embedTracked.res.text();
    let finalEmbedUrl = embedTracked.res.url && !embedTracked.res.url.startsWith(RELAY_URL || '___')
      ? embedTracked.res.url
      : embedUrl;
    diag.embed_final_url = finalEmbedUrl;

    let { candidates } = collectVaiquecolHashes(embedHtml, finalEmbedUrl);
    if (!candidates.length) {
      const iframeMatch = /<iframe[^>]+src=["']([^"']+)["']/i.exec(embedHtml);
      if (iframeMatch?.[1]) {
        const innerUrl = iframeMatch[1].startsWith('http') ? iframeMatch[1] : new URL(iframeMatch[1], finalEmbedUrl).toString();
        diag.inner_iframe = innerUrl;
        const innerTracked = await fetchEmbed(innerUrl, finalEmbedUrl, embedTracked.via === 'relay');
        if (innerTracked.res.ok) {
          embedHtml = await innerTracked.res.text();
          finalEmbedUrl = innerTracked.res.url && !innerTracked.res.url.startsWith(RELAY_URL || '___') ? innerTracked.res.url : innerUrl;
          candidates = collectVaiquecolHashes(embedHtml, finalEmbedUrl).candidates;
        }
      }
    }
    if (!candidates.length) { diag.status = 'sem_token'; return []; }
    // A pagina pode trazer varios hashes (sessao, imagem, video); tenta os 2 primeiros.
    const hashList = candidates.slice(0, VAQUECOL_MAX_HASHES);
    diag.tokens = hashList;

    // [2] getVideo (POST — o GET devolve HTML, o POST devolve o JSON) -> master HLS + legendas
    const embedOrigin = new URL(finalEmbedUrl).origin;
    let lastPreview = '';

    // parseGetVideo e puro: devolve { masterUrl, subtitles } ou null (sem escrever em variavel compartilhada,
    // porque os hashes sao tentados em paralelo e dois sucessos nao podem se sobrescrever).
    const parseGetVideo = (vData) => {
      if (!vData || typeof vData !== 'object') return null;
      let src = null;
      const s = vData.sources ?? vData.source ?? vData.securedLink ?? vData.videoSource ?? null;
      if (typeof s === 'string' && /^https?:\/\//i.test(s)) src = s;
      else if (Array.isArray(s)) {
        for (const it of s) {
          const u = typeof it === 'string' ? it : (it?.file || it?.url || it?.src || '');
          if (/^https?:\/\//i.test(u)) { src = u; break; }
        }
      } else if (s && typeof s === 'object') {
        const u = s.file || s.url || s.src || '';
        if (/^https?:\/\//i.test(u)) src = u;
      }
      if (!src) return null;
      let subtitles = [];
      const tr = vData.tracks ?? vData.subtitles ?? vData.captions ?? [];
      if (Array.isArray(tr)) {
        const LANG_LABEL_MAP = { 'português': 'por', 'portugues': 'por', 'pt-br': 'por', 'pt': 'por', 'english': 'eng', 'inglês': 'eng', 'ingles': 'eng', 'español': 'spa', 'espanhol': 'spa', 'spanish': 'spa', 'français': 'fra', 'frances': 'fra', 'french': 'fra' };
        subtitles = tr.map((t) => {
          const url = typeof t === 'string' ? t : (t?.file || t?.url || t?.src || '');
          if (!/^https?:\/\//i.test(url)) return null;
          let lang = '';
          const rawLang = typeof t === 'object' ? (t?.lang || t?.language || '') : '';
          if (rawLang && /^[a-z]{2,3}(-[a-z]{2})?$/i.test(String(rawLang))) lang = String(rawLang).toLowerCase();
          if (!lang) {
            const m = /subtitle_([a-z]{2,3})\.vtt/i.exec(url);
            if (m) lang = m[1].toLowerCase();
          }
          if (!lang) {
            const lab = String(typeof t === 'object' ? (t?.label || '') : '').toLowerCase().trim();
            if (LANG_LABEL_MAP[lab]) lang = LANG_LABEL_MAP[lab];
          }
          const label = typeof t === 'object' ? (t?.label || lang || 'Legenda') : (lang || 'Legenda');
          return { label, lang, url };
        }).filter(Boolean);
      }
      return { masterUrl: src, subtitles };
    };

    const tryGetVideo = async (token, useForceRelay) => {
      const videoApi = `${embedOrigin}/player/index.php?data=${token}&do=getVideo`;
      const pTracked = await rfetchTracked(videoApi, {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_UA,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'Accept': 'application/json, text/javascript, */*; q=0.01',
          'Origin': embedOrigin,
          'Referer': finalEmbedUrl,
          'X-Requested-With': 'XMLHttpRequest',
          ...(cookies ? { 'Cookie': cookies } : {}),
        },
        body: `hash=${encodeURIComponent(token)}&r=${encodeURIComponent(finalEmbedUrl)}`,
      }, { directTimeoutMs: 5000, forceRelay: useForceRelay });
      if (pTracked.res.ok) {
        const raw = await pTracked.res.text();
        let j = null; try { j = JSON.parse(raw); } catch {}
        const parsed = j ? parseGetVideo(j) : null;
        if (parsed) { diag.getVideo_via = pTracked.via; diag.getVideo_metodo = 'POST'; return { ok: true, token, ...parsed }; }
        lastPreview = raw.slice(0, 140);
      } else lastPreview = `http_${pTracked.res.status}(${pTracked.via})`;
      return { ok: false, token };
    };

    // Tenta os hashes em paralelo (o 1o costuma ser de sessao/imagem e o 2o o do video);
    // em serie eles somavam e estouravam a janela early quando rodava com todos os provedores.
    // Sem retry com o outro metodo: o rfetchTracked ja tenta direto->relay dentro de cada chamada.
    const attempts = hashList.map((token) => tryGetVideo(token, false));
    const settled = await Promise.allSettled(attempts);
    const winner = settled.find((r) => r.status === 'fulfilled' && r.value?.ok)?.value || null;
    const ok = !!winner;
    const usedToken = winner?.token || null;
    const masterUrl = winner?.masterUrl || null;
    const subtitles = winner?.subtitles || [];
    diag.token = usedToken;
    if (!ok || !masterUrl) {
      diag.status = 'getVideo_sem_fonte';
      if (lastPreview) diag.raw_preview = lastPreview;
      return [];
    }

    diag.status = 'sucesso';
    return [{
      name: `Pobreflix ${season}x${episode} 1080p DUB [HLS]`,
      provider: 'Pobreflix',
      url: masterUrl,
      quality: '1080p',
      dub: true,
      kind: 'hls',
      trusted: true,
      referer: `${embedOrigin}/`,
      userAgent: BROWSER_UA,
      forceRelay: diag.getVideo_via === 'relay',
      ...(subtitles.length ? { subtitles } : {}),
    }];
  } catch (err) {
    diag.status = 'erro';
    diag.error = String(err?.message || err);
    return [];
  }
}

// ============ CINEVEO (cineveo.cfd) ============
const CINEVEO_BASE = (process.env.CINEVEO_BASE || 'https://cineveo.cfd').replace(/\/$/, '');
const CINEVEO_REFERER = (process.env.CINEVEO_REFERER || 'https://cineveo.cfd/').trim();
const CINEVEO_ORIGIN = (() => {
  try { return new URL(CINEVEO_REFERER).origin; } catch { return 'https://cineveo.cfd'; }
})();

const cineveoSafeExt = (e) => (/^(mp4|mkv|m3u8|webm)$/i.test(String(e || '').trim()) ? String(e).trim().toLowerCase() : 'mp4');

function pickCineveoMatches(items, media) {
  if (!Array.isArray(items) || !items.length) return [];

  const sTmdb = media.tmdb ? String(media.tmdb) : '';
  if (sTmdb) {
    const byTmdb = items.filter((it) => it?.tmdb_id != null && String(it.tmdb_id) === sTmdb);
    if (byTmdb.length) return byTmdb.slice(0, 2);
  }

  const targets = [media.title, media.originalTitle]
    .filter(Boolean)
    .map((t) => cleanTitle(t))
    .filter(Boolean);
  if (!targets.length) return [];

  const scored = [];
  for (const item of items) {
    const raw = String(item?.name || item?.title || '');
    const clean = cleanTitle(raw);
    const iy = item?.year ? Number(item.year) : yearOf(raw);
    if (!clean) continue;

    let bestScore = 0;
    for (const target of targets) {
      let score = 0;
      if (clean === target) score = 90;
      else {
        const tw = words(target);
        const iw = words(clean);
        if (tw.length && iw.length && tw.every((w) => iw.includes(w)) && iw.length - tw.length <= 2) {
          score = 75 - (iw.length - tw.length) * 10;
        }
      }
      if (score > 0 && media.year && iy) {
        const d = Math.abs(Number(media.year) - iy);
        if (d > 1) continue;
        score += d === 0 ? 15 : 5;
      }
      if (score > bestScore) bestScore = score;
    }

    if (bestScore >= 50) scored.push({ item, score: bestScore });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 2).map((s) => s.item);
}

async function cineveoApiJson(queryString, ms = 10000) {
  const url = `${CINEVEO_BASE}/api?${queryString}`;
  return rjson(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept': 'application/json, */*',
      'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      'Referer': CINEVEO_REFERER,
      'Origin': CINEVEO_ORIGIN,
    },
  }, ms);
}

async function resolveCineveoStream(cineveoType, streamId, ext, diagEntry) {
  const safeExtension = cineveoSafeExt(ext);
  const streamApiUrl = `${CINEVEO_BASE}/api?action=stream&type=${encodeURIComponent(cineveoType)}&id=${encodeURIComponent(String(streamId))}&ext=${encodeURIComponent(safeExtension)}`;
  diagEntry.stream_api = streamApiUrl;

  try {
    const tracked = await rfetchTracked(streamApiUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': '*/*',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        'Referer': CINEVEO_REFERER,
        'Range': 'bytes=0-0',
      },
    }, { directTimeoutMs: 12000 });

    diagEntry.stream_status = tracked.res.status;
    diagEntry.stream_via = tracked.via;

    // Cancela o corpo imediatamente para não baixar o MP4 inteiro caso ignore Range
    await tracked.res.body?.cancel?.().catch(() => {});

    if (!tracked.res.ok && tracked.res.status !== 416) {
      return null;
    }

    let finalUrl = '';
    if (tracked.via === 'direct' && tracked.res.url && !tracked.res.url.startsWith(RELAY_URL || '___')) {
      finalUrl = tracked.res.url;
    } else {
      finalUrl = tracked.res.headers.get('x-final-url') || tracked.res.headers.get('location') || streamApiUrl;
    }

    if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) return null;
    diagEntry.final_url_host = (() => {
      try { return new URL(finalUrl).host; } catch { return null; }
    })();

    return {
      url: finalUrl,
      ext: safeExtension,
      via: tracked.via,
    };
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
  if (media.title && /[:\-–]/.test(media.title)) {
    const shortTitle = media.title.replace(/\s*[:\-–].*$/, '').trim();
    if (shortTitle.length >= 4) rawTerms.push(shortTitle);
  }
  const searchTerms = Array.from(new Set(rawTerms.map((t) => String(t).trim()).filter(Boolean)));

  if (!searchTerms.length) {
    diag.status = 'sem_titulo';
    return [];
  }

  try {
    let matchedItems = [];
    const searchDiags = [];
    let lastSearchStatus = 0;

    for (const term of searchTerms) {
      const r = await cineveoApiJson(`type=${cineveoType}&search=${encodeURIComponent(term)}&page=1`, 10000);
      const items = Array.isArray(r.data?.items) ? r.data.items : [];
      lastSearchStatus = r.status;
      searchDiags.push({ term, status: r.status, total: items.length });

      if (r.status === 200 && items.length) {
        const picked = pickCineveoMatches(items, media);
        if (picked.length) {
          matchedItems = picked;
          break;
        }
      }
    }

    diag.searches = searchDiags;
    diag.matches = matchedItems.map((it) => ({
      id: it.id,
      name: it.name || it.title,
      year: it.year || null,
      tmdb_id: it.tmdb_id || null,
      extension: it.extension || null,
    }));

    if (!matchedItems.length) {
      diag.status = lastSearchStatus === 200 ? 'nao_encontrado' : `busca_${lastSearchStatus || 'falhou'}`;
      return [];
    }

    const attemptDiags = [];

    const buildSource = (resolved, label, isLeg) => {
      const isHls = resolved.ext === 'm3u8' || /\.m3u8(\?|$)/i.test(resolved.url);
      return {
        name: `Cineveo ${label}1080p ${isHls ? 'HLS' : resolved.ext.toUpperCase()} ${isLeg ? 'LEG' : 'DUB'}`,
        provider: 'Cineveo',
        url: resolved.url,
        quality: '1080p',
        dub: !isLeg,
        kind: isHls ? 'hls' : 'video',
        trusted: true,
        referer: CINEVEO_REFERER,
        origin: CINEVEO_ORIGIN,
        userAgent: BROWSER_UA,
        followRedirect: true,
        forceRelay: resolved.via === 'relay',
      };
    };

    // Itens resolvidos em PARALELO (antes: sequencial)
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

      // SÉRIE: abre details da série -> acha o episódio -> resolve pelo id do episódio
      const detRes = await cineveoApiJson(`action=details&type=series&id=${encodeURIComponent(String(item.id))}`, 10000);
      d.details_status = detRes.status;
      const episodes = detRes.data?.episodes || detRes.data?.data?.episodes || [];
      d.episodes_count = Array.isArray(episodes) ? episodes.length : 0;

      if (!Array.isArray(episodes) || !episodes.length) {
        d.reason = 'sem_episodios';
        return null;
      }

      const ep = episodes.find(
        (e) => Number(e?.season ?? e?.season_number) === Number(season)
          && Number(e?.episode ?? e?.episode_number) === Number(episode)
      );
      if (!ep?.id) {
        d.reason = 'episodio_nao_encontrado';
        return null;
      }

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

// ============ VEYRA (veyra.shardweb.app -> nixplay.lat) ============
const VEYRA_BASE = (process.env.VEYRA_BASE || 'https://veyra.shardweb.app').replace(/\/+$/, '');
const VEYRA_TOKEN = (process.env.VEYRA_TOKEN || '').trim();

async function resolveVeyraRedirect(signedUrl, diagEntry) {
  const step2Headers = {
    'User-Agent': STREMIO_UA,
    'Referer': 'https://app.stremio.com/',
    'Origin': 'https://app.stremio.com',
  };

  const tryMethod = async (method) => {
    const tracked = await rfetchTracked(signedUrl, {
      method,
      redirect: 'manual',
      headers: step2Headers,
    }, { directTimeoutMs: 10000 });

    const { res, via } = tracked;
    diagEntry.redirect_status = res.status;
    diagEntry.redirect_via = via;

    let location = res.headers.get('location') || res.headers.get('x-final-url') || '';
    if (!location && via === 'direct' && res.url && res.url !== signedUrl) {
      location = res.url;
    }

    if (method === 'GET') {
      await res.body?.cancel?.().catch(() => {});
    }

    if (location && location !== signedUrl) {
      const resolved = /^https?:\/\//i.test(location)
        ? location
        : new URL(location, signedUrl).toString();
      return { url: resolved, status: res.status, via };
    }
    return { url: null, status: res.status, via };
  };

  let r = await tryMethod('HEAD');
  if (!r.url && (r.status === 405 || r.status === 501 || r.status === 400 || r.status === 403 || r.status === 200)) {
    r = await tryMethod('GET');
  }
  return r.url;
}

async function getVeyraSources(tmdb, imdb, type, season, episode, tokenOverride, diag = {}) {
  const token = String(tokenOverride || VEYRA_TOKEN || '').trim();
  const hasTokenInBase = /\/auto~[^/]+/i.test(VEYRA_BASE);
  if (!hasTokenInBase && !token) {
    diag.status = 'token_ausente';
    return [];
  }

  const baseWithToken = hasTokenInBase
    ? VEYRA_BASE
    : `${VEYRA_BASE}/auto~${enc(token)}`;

  const isTv = type === 'tv' || type === 'series';
  const candidateIds = [];
  if (tmdb) candidateIds.push(`tmdb:${tmdb}`);
  if (imdb) candidateIds.push(imdb);
  if (!candidateIds.length) {
    diag.status = 'sem_id';
    return [];
  }

  try {
    let streams = [];
    let usedId = null;
    let lastStatus = 0;

    // Passo 1 — buscar streams JSON
    for (const id of candidateIds) {
      usedId = id;
      const streamPath = isTv ? `series/${id}:${season}:${episode}` : `movie/${id}`;
      const jsonUrl = `${baseWithToken}/stream/${streamPath}.json`;
      const r = await rfetch(jsonUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent': STREMIO_UA,
          'Accept': 'application/json',
        },
      }, { directTimeoutMs: 10000 });

      lastStatus = r.status;
      if (!r.ok) continue;
      const data = await r.json().catch(() => null);
      if (Array.isArray(data?.streams) && data.streams.length) {
        streams = data.streams;
        break;
      }
    }

    diag.http_status = lastStatus;
    diag.id_used = usedId;
    if (!streams.length) {
      diag.status = lastStatus && lastStatus !== 200 ? `erro_${lastStatus}` : 'sem_streams';
      return [];
    }

    diag.total_raw = streams.length;
    diag.stream_fields = Object.keys(streams[0] || {}).slice(0, 12);

    // Passo 2 — resolver o redirect (302) logo após o passo 1 (token expira rápido)
    const attempts = [];
    const resolvedList = await Promise.all(
      streams.slice(0, 6).map(async (s, idx) => {
        const dEntry = { idx, fields: Object.keys(s || {}).slice(0, 10) };
        attempts.push(dEntry);
        // Veyra pode devolver { externalUrl } (aviso "Veyra mudou") em vez de { url }.
        const signedUrl = [s?.url, s?.file, s?.link]
          .find((v) => typeof v === 'string' && /^https?:\/\//i.test(v.trim()))?.trim() || '';
        if (!signedUrl) {
          dEntry.reason = s?.externalUrl ? 'external_url' : 'sem_url';
          if (s?.externalUrl) dEntry.external_url = String(s.externalUrl).slice(0, 160);
          return null;
        }
        try {
          const finalUrl = await resolveVeyraRedirect(signedUrl, dEntry);
          if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) {
            dEntry.reason = 'sem_location';
            return null;
          }

          try { dEntry.final_host = new URL(finalUrl).host; } catch {}

          const text = `${s.description || ''} ${s.title || ''} ${s.name || ''}`;
          const dub = /dublad|pt-?br|portugu|dual|\bdub\b/i.test(text);
          const isLeg = !dub && /\b(leg|legendad[oa]|subtitled|eng|english)\b/i.test(text);
          const is4k = /4k|2160p/i.test(text);
          const is1080 = /1080p?/i.test(text);
          const is720 = /720p?/i.test(text);
          const quality = is4k ? '4K' : is1080 ? '1080p' : is720 ? '720p' : '1080p';
          const isHls = /\.m3u8(\?|$)/i.test(finalUrl);

          return {
            name: `Veyra ${isTv ? `${season}x${episode} ` : ''}${quality}${dub ? ' DUB' : (isLeg ? ' LEG' : '')}`,
            provider: 'Veyra',
            url: finalUrl,
            quality,
            dub,
            kind: isHls ? 'hls' : 'video',
            trusted: true,
            noProxy: true,
          };
        } catch (err) {
          dEntry.error = String(err?.message || err);
          return null;
        }
      })
    );

    const out = resolvedList.filter(Boolean);
    diag.attempts = attempts;
    diag.total = out.length;
    if (out.length) {
      diag.status = 'sucesso';
    } else {
      const notice = streams.find((s) => s?.externalUrl
        || /mudou|entre com o discord|instale de novo/i.test(`${s?.name || ''} ${s?.description || ''}`));
      if (notice) {
        // Token antigo/ausente: a Veyra responde so com o aviso de migracao.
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

// ============ TMDB (com cache e pulo opcional) ============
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
        meta = {
          title: d.data.title || d.data.name || null,
          originalTitle: d.data.original_title || d.data.original_name || null,
          year: yearOf(d.data.release_date || d.data.first_air_date),
          imdb: d.data.external_ids?.imdb_id || d.data.imdb_id || '',
          exp: Date.now() + 10 * 60 * 1000,
        };
        tmdbCache.set(cacheKey, meta);
      }
    }
    if (meta) {
      media.title = meta.title || media.title;
      media.originalTitle = meta.originalTitle || media.originalTitle;
      media.year = meta.year || media.year;
      if (!media.imdb && meta.imdb) media.imdb = String(meta.imdb).toLowerCase();
    }
  }
}

// ============ HANDLER PRINCIPAL ============
function parseQuery(req) {
  if (req.query && typeof req.query === 'object' && Object.keys(req.query).length) return req.query;
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    return Object.fromEntries(u.searchParams.entries());
  } catch {
    return {};
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, apikey, x-client-info, x-brflix-enc, x-resolver-key');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const t0 = Date.now();
  const query = parseQuery(req);
  const type = /^(tv|series|serie)$/i.test(String(query.type || '')) ? 'tv' : 'movie';
  const tmdbIn = query.tmdb ? Number(query.tmdb) : undefined;
  const imdbIn = /^tt\d+$/i.test(String(query.imdb || '')) ? String(query.imdb).toLowerCase() : '';
  const season = Math.max(1, Number(query.season || 1) | 0);
  const episode = Math.max(1, Number(query.episode || 1) | 0);

  const tmdbKeyFromQuery = String(query.tmdb_key || query.api_key || '').trim();
  const tmdbKey = tmdbKeyFromQuery || process.env.TMDB_API_KEY || '';

  if (!tmdbIn && !imdbIn) {
    return res.status(400).json({ error: 'Informe tmdb ou imdb' });
  }

  try {
    const wanted = parseWantedProviders(query);

    const media = {
      type,
      tmdb: tmdbIn,
      imdb: imdbIn,
      title: query.title ? String(query.title).trim() : null,
      originalTitle: query.original_title ? String(query.original_title).trim() : null,
      year: query.year ? yearOf(query.year) : null,
    };
    const kind = type === 'movie' ? 'movie' : 'tv';

    // TMDB só quando falta algo essencial (antes: sempre, em sequência)
    const tmdbSkipped = !!(media.tmdb && media.title && media.year && media.imdb);
    const tmdbStarted = Date.now();
    if (!tmdbSkipped) {
      await resolveMediaFromTmdb({ tmdbKey, media, kind });
    }
    const tmdbMs = Date.now() - tmdbStarted;

    const tmdb = media.tmdb;
    const imdb = media.imdb || '';
    media.imdb = imdb || null;

    const proxyBase = getEffectiveProxyBase(req);

    const redeFlixDiag = {};
    const novelasDiag = {};
    const dioneyDiag = {}, watchDiag = {}, x2kDiag = {}, nixDiag = {}, hypeTvDiag = {};
    const stremioDiag = {}, saimoDiag = {}, brflixDiag = {};
    const vaiquecolDiag = {};
    const pobreflixDiag = {};
    const cineveoDiag = {};
    const veyraDiag = {};
    const redecanaisDiag = {};
    const timings = {};

    const budget = () => Math.max(1500, GLOBAL_DEADLINE_MS - (Date.now() - t0));
    // ?deadline=8000 força o mesmo teto para todos os provedores desta chamada (útil para testar).
    const deadlineOverride = Number(query.deadline) > 0 ? Number(query.deadline) : 0;
    const msFor = (name) => Math.min(deadlineOverride || PROVIDER_DEADLINES[name] || PROVIDER_DEADLINE_MS, budget());
    const ck = (name) => `${name}|${type}|${tmdb || ''}|${imdb || ''}|${season}|${episode}`;

    // ---- runners: cada um devolve uma lista de fontes ----
    const runners = {
      oneplayer: async () => getOnePlayerUrls(imdb, tmdb, type, season, episode)
        .map((url) => ({ name: 'OnePlayer MP4 DUB', provider: 'OnePlayer', url, quality: '1080p', dub: true, kind: 'video' })),

      saimo: () => fetchSaimoSources(media, season, episode, saimoDiag),


      watchplay: async () => {
        const source = await getWatchPlaySource(tmdb, type, season, episode, watchDiag);
        return source ? [source] : [];
      },

      painel: () => getPanelSources(imdb, tmdb, type, season, episode),

      redeflix: () => getRedeFlixSources(tmdb, type, season, episode, redeFlixDiag),

      dioney: async () => {
        const url = await getDioneyUrl(tmdb, type, season, episode, dioneyDiag);
        if (!url) return [];
        const hls = /\.m3u8(\?|$)|\/m3u8\/|\.txt(\?|$)/i.test(url);
        return [{
          name: `Dioney 1080p DUB${hls ? ' [HLS]' : ''}`,
          provider: 'Dioney',
          url,
          quality: '1080p',
          dub: true,
          kind: hls ? 'hls' : 'video',
          trusted: true,
          noProxy: true,
        }];
      },

      vaiquecol: () => getVaiquecolSources(tmdb, type, season, episode, vaiquecolDiag),

      pobreflix: () => getPobreflixSources(tmdb, type, season, episode, pobreflixDiag),

      cineveo: () => getCineveoSources(media, season, episode, cineveoDiag),

      redecanais: () => getRedeCanaisSources(tmdb, type, season, episode, redecanaisDiag),

      veyra: () => getVeyraSources(tmdb, imdb, type, season, episode, query.veyra_token, veyraDiag),

      novelas: () => {
        if (type !== 'tv') { novelasDiag.status = 'so_serie'; return []; }
        return getNovelasFlixSources({ tmdb, title: media.title, season, episode, diag: novelasDiag });
      },

      brflix: () => getAllBrflixResolvers(media, season, episode, brflixDiag),

      x2k: async () => {
        const url = await getXtreamUrl(XTREAM.x2k(), media, season, episode, x2kDiag);
        return url ? [{ name: '2K Fonte 1080p DUB', provider: '2K Fonte', url, quality: '1080p', dub: true, kind: /\.m3u8?$/i.test(url) ? 'hls' : 'video' }] : [];
      },

      nixplay: async () => {
        const url = await getXtreamUrl(XTREAM.nix(), media, season, episode, nixDiag);
        return url ? [{ name: 'NixPlay 1080p DUB', provider: 'NixPlay', url, quality: '1080p', dub: true, kind: 'video' }] : [];
      },

      hypetv: async () => {
        const url = await getXtreamUrl(XTREAM.hypetv(), media, season, episode, hypeTvDiag);
        return url ? [{ name: 'HypeTV 1080p DUB', provider: 'HypeTV', url, quality: '1080p', dub: true, kind: /\.m3u8?$/i.test(url) ? 'hls' : 'video' }] : [];
      },

      // Stremio: cada addon tem o próprio prazo; o conjunto só termina no prazo global
      stremio: async () => {
        const lists = await Promise.all(STREMIO_PROVIDERS.map((p) =>
          withDeadline(
            `stremio:${p.name}`,
            () => runStremio(p, imdb, tmdb, type, season, episode, stremioDiag),
            Math.min(p.timeout + 500, msFor('stremio'), budget()),
            timings,
            []
          )
        ));
        return lists.flat();
      },
    };

    // ---- executa só os provedores pedidos, todos em paralelo, cada um com prazo ----
    const active = ALL_PROVIDERS.filter((name) => wanted.has(name));

    // Resposta antecipada: o grupo não espera o provedor mais lento quando já tem fonte.
    // Teto = menor early_ms entre os grupos pedidos; settle_ms = janela após a 1ª fonte.
    const groupsAsked = new Set([...wanted].map((p) => PROVIDER_GROUP[p]).filter(Boolean));
    let earlyCap = Infinity;
    for (const g of groupsAsked) earlyCap = Math.min(earlyCap, EARLY_MS_BY_GROUP[g] ?? EARLY_DEFAULT_MS);
    // Chamada completa (sem providers=) continua esperando tudo, como antes.
    // A antecipação vale para as chamadas por grupo, que é como o player novo vai usar.
    if (!(query.providers || query.group)) earlyCap = 0;
    if (query.early_ms != null && String(query.early_ms).trim() !== '' && Number.isFinite(Number(query.early_ms))) {
      earlyCap = Math.max(0, Number(query.early_ms));
    }
    if (!Number.isFinite(earlyCap)) earlyCap = EARLY_DEFAULT_MS;
    const settleWindow = query.settle_ms != null && String(query.settle_ms).trim() !== '' && Number.isFinite(Number(query.settle_ms))
      ? Math.max(0, Number(query.settle_ms))
      : EARLY_SETTLE_MS;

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
      if (earlyCap <= 0) return; // early_ms=0 desliga a antecipação
      // Nunca antecipa antes do teto do grupo. A janela de settle só serve para fonte
      // que chega depois do teto: dá um respiro curto e responde.
      const elapsed = Date.now() - t0;
      const delay = elapsed >= earlyCap ? settleWindow : Math.max(0, earlyCap - elapsed);
      settleTimer = setTimeout(() => finishEarly('settle'), delay);
    };
    if (earlyCap > 0) capTimer = setTimeout(() => finishEarly('early_cap'), earlyCap);

    const runAll = Promise.all(active.map(async (name) => {
      const run = () => (CACHEABLE.has(name)
        ? cachedRun(ck(name), SHORT_CACHE_TTL_MS, runners[name])
        : runners[name]());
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
    runAll.catch(() => {}); // provedores que continuam rodando não podem derrubar o processo
    if (capTimer) clearTimeout(capTimer);
    if (settleTimer) clearTimeout(settleTimer);

    // O que não terminou aparece como "running" no diagnostics, em vez de sumir.
    const complete = pending.size === 0;
    for (const name of pending) {
      if (!timings[name]) timings[name] = { ms: null, status: 'running', count: 0 };
    }

    // ---- junta na mesma ordem do código original ----
    const ORDER = ['veyra', 'vaiquecol', 'pobreflix', 'cineveo', 'redecanais', 'novelas', 'redeflix', 'dioney', 'watchplay', 'x2k', 'nixplay', 'hypetv', 'saimo', 'brflix', 'painel', 'oneplayer'];
    const directServers = [];

    for (const name of ORDER) {
      const list = byProvider[name];
      if (!list?.length) continue;
      list.forEach((s, i) => directServers.push({
        ...s,
        group: PROVIDER_GROUP[name],
        arrival_ms: settledAt[name] ?? null,
        provider_rank: i,
      }));
    }

    (byProvider.stremio || []).forEach((item, i) => {
      const tagged = { ...item, group: 'g', arrival_ms: settledAt.stremio ?? null, provider_rank: i };
      directServers.push(tagged);
    });

    const finalDirect = directServers.map((s) => finalizeFonte(s, proxyBase));

    const seen = new Set();
    const filterUnique = (list) => list.filter((s) => {
      if (!s.url || seen.has(s.url)) return false;
      seen.add(s.url);
      return true;
    });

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

    // Valida iniciabilidade (moov gigante, HEVC, kind trocado, duplicata)
    // e reordena: penalidade desce a fonte, nunca remove.
    const validated = await validateStartability(uniqueDirect, req.selfFetch);
    validated.sort((a, b) => {
      const qScore = (q) => (q === '4K' ? 40 : q === '1080p' ? 30 : q === '720p' ? 20 : 10);
      const scoreA = (a.dub ? 100 : 0) + qScore(a.quality) - (a._penalty || 0);
      const scoreB = (b.dub ? 100 : 0) + qScore(b.quality) - (b._penalty || 0);
      return scoreB - scoreA;
    });
    for (const fonte of validated) {
      if (fonte._probeReason) fonte.probe = fonte._probeReason;
      delete fonte._penalty;
      delete fonte._probeReason;
      delete fonte._fingerprint;
    }

    // ?order=arrival: fontes na ordem em que chegaram (1ª resposta primeiro), sem reordenar por qualidade.
    const orderMode = String(query.order || '').toLowerCase() === 'arrival' ? 'arrival' : 'quality';
    if (orderMode === 'arrival') {
      const byArrival = (a, b) => ((a.arrival_ms ?? 1e9) - (b.arrival_ms ?? 1e9))
        || ((a.provider_rank ?? 0) - (b.provider_rank ?? 0));
      validated.sort(byArrival);
    }

    const allServers = validated;

    return res.status(200).json({
      success: true,
      tmdb: tmdb || null,
      imdb: imdb || null,
      type,
      ...(type === 'tv' ? { season, episode } : {}),
      count: allServers.length,
      partial: wanted.size < ALL_PROVIDERS.length,
      providers: active,
      elapsed_ms: Date.now() - t0,
      // completo=false significa: ainda havia provedor rodando quando a resposta saiu.
      complete,
      early: !complete,
      early_reason: earlyReason,
      first_source_ms: firstSourceAt,
      pending: [...pending],
      order: orderMode,
      media: {
        title: media.title,
        original_title: media.originalTitle,
        type,
        tmdb: tmdb || null,
        imdb: imdb || null,
        release_year: media.year,
        season: type === 'tv' ? season : undefined,
        episode: type === 'tv' ? episode : undefined,
      },
      diagnostics: {
        elapsed_ms: Date.now() - t0,
        tmdb_ms: tmdbMs,
        tmdb_skipped: tmdbSkipped,
        timings, // { provedor: { ms, status: ok|deadline|error|running, count } }
        deadlines: {
          provider_ms: PROVIDER_DEADLINE_MS,
          global_ms: GLOBAL_DEADLINE_MS,
          override_ms: deadlineOverride || null,
          by_provider: Object.fromEntries(active.map((n) => [n, msFor(n)])),
        },
        early: { cap_ms: earlyCap, settle_ms: settleWindow, reason: earlyReason },
        relay_configured: !!RELAY_URL,
        proxy_base: proxyBase,
        resolvers_ativos: BRFLIX_RESOLVERS,
        tmdb_key_source: tmdbKeyFromQuery ? 'query' : (process.env.TMDB_API_KEY ? 'env' : 'nenhuma'),
        redeflix: redeFlixDiag,
        novelasflix: novelasDiag,
        dioney: dioneyDiag,
        native: {
          watchplay: watchDiag,
          x2k: x2kDiag,
          nixplay: nixDiag,
          hypetv: hypeTvDiag,
          saimo: saimoDiag,
          vaiquecol: vaiquecolDiag,
          pobreflix: pobreflixDiag,
          cineveo: cineveoDiag,
          veyra: veyraDiag,
          redecanais: redecanaisDiag,
        },
        brflix: brflixDiag,
        stremio: stremioDiag,
      },
      servers: allServers,
      streams: allServers,
    });
  } catch (e) {
    console.error('[extract] ERRO FATAL:', e);
    return res.status(500).json({ success: false, error: 'Erro interno ao extrair fontes' });
  }
}
