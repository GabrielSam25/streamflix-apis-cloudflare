// api/live.js - Canais ao vivo (TVPlay, NTC TV, GuiRepo) com proxy HLS
export const config = { maxDuration: 30 };

const UA_STREMIO = 'Stremio/4.4.168';
const UA_PLAYER =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const LIST_TTL_MS = 10 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 12000;
const STREAM_TIMEOUT_MS = 15000;

const PROVIDERS = [
  {
    name: 'TVPlay',
    base: 'https://c69e439124f3-tvplay.baby-beamup.club',
    streamType: 'tv',
    prefix: 'tvplay:',
    catalogs: [{ type: 'tv', id: 'tvplay' }],
  },
  {
    name: 'NTC TV',
    base: 'https://ntcstudios.com.br/ntctv',
    streamType: 'tv',
    prefix: 'ntctv-',
    catalogs: [{ type: 'tv', id: 'ntctv-live', pages: 2, pageSize: 100 }],
  },
  {
    name: 'GuiRepo TV',
    base: 'https://guirepo-tv-addon.guirepo.workers.dev',
    streamType: 'channel',
    prefix: 'grtv:',
    catalogs: [
      { type: 'channel', id: 'grtv-canais' },
      { type: 'channel', id: 'grtv-esportes' },
    ],
  },
];

const listCache = { at: 0, payload: null };

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function parseQuery(req) {
  if (req.query && typeof req.query === 'object' && Object.keys(req.query).length) return req.query;
  try {
    return Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams.entries());
  } catch {
    return {};
  }
}

function proxyBase(req) {
  // 1) Base fixa via env (funciona no cron, onde não há request de origem)
  const envBase =
    (typeof process !== 'undefined' && process.env && process.env.PROXY_BASE) ||
    (req.env && req.env.PROXY_BASE) ||
    '';
  if (envBase) return String(envBase).replace(/\/$/, '');

  // 2) Deriva da URL absoluta do request (Workers sempre tem req.url absoluto)
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    if (u.host) return `${u.protocol}//${u.host}`.replace(/\/$/, '');
  } catch {}

  // 3) Fallback por headers (compatibilidade Vercel / proxies)
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host || '';
  if (!host) return '';
  const proto =
    req.headers?.['x-forwarded-proto'] ||
    (req.connection?.encrypted ? 'https' : 'http');
  return `${proto}://${host}`.replace(/\/$/, '');
}

async function getJson(url, timeoutMs = CATALOG_TIMEOUT_MS) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA_STREMIO, Accept: 'application/json', 'Accept-Encoding': 'identity' },
      signal: c.signal,
    });
    if (!r.ok) return { ok: false, status: r.status };
    return { ok: true, data: await r.json() };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'timeout' : String(e?.message || e) };
  } finally {
    clearTimeout(t);
  }
}

function providerForId(id) {
  const lower = String(id || '').toLowerCase();
  return PROVIDERS.find((p) => lower.startsWith(p.prefix)) || null;
}

async function loadCatalog(provider, cat) {
  const pages = Math.max(1, Number(cat.pages || 1));
  const pageSize = Number(cat.pageSize || 0);
  const out = [];
  for (let page = 0; page < pages; page += 1) {
    let url = `${provider.base}/catalog/${cat.type}/${encodeURIComponent(cat.id)}.json`;
    if (page > 0 && pageSize) url += `?skip=${page * pageSize}`;
    const r = await getJson(url);
    if (!r.ok || !Array.isArray(r.data?.metas)) break;
    out.push(...r.data.metas);
    if (!pageSize || r.data.metas.length < pageSize) break;
  }
  return out;
}

function toChannel(provider, meta) {
  if (!meta?.id || !meta?.name) return null;
  return {
    id: String(meta.id),
    name: String(meta.name).trim(),
    provider: provider.name,
    logo: meta.poster || meta.logo || null,
    genre: (Array.isArray(meta.genres) && meta.genres[0]) || meta.genre || null,
    description: meta.description ? String(meta.description).slice(0, 200) : null,
  };
}

async function loadAll() {
  const started = Date.now();
  const results = await Promise.allSettled(
    PROVIDERS.map(async (p) => {
      const metas = (await Promise.all(p.catalogs.map((c) => loadCatalog(p, c)))).flat();
      return { provider: p, metas };
    })
  );

  const channels = [];
  const seen = new Set();
  const diag = {};
  results.forEach((r, i) => {
    const p = PROVIDERS[i];
    if (r.status !== 'fulfilled') {
      diag[p.name] = { ok: false, error: String(r.reason?.message || r.reason) };
      return;
    }
    diag[p.name] = { ok: true, total: r.value.metas.length };
    for (const meta of r.value.metas) {
      const ch = toChannel(p, meta);
      if (!ch || seen.has(ch.id)) continue;
      seen.add(ch.id);
      channels.push(ch);
    }
  });

  return { channels, diag, elapsed_ms: Date.now() - started };
}

async function getChannelList() {
  if (listCache.payload && Date.now() - listCache.at < LIST_TTL_MS) return listCache.payload;
  const fresh = await loadAll();
  if (fresh.channels.length) listCache.payload = fresh;
  listCache.at = Date.now();
  return fresh;
}

function filterList(list, { q = '', provider = '', limit = 400 } = {}) {
  const term = String(q || '').trim().toLowerCase();
  const prov = String(provider || '').trim().toLowerCase();
  let filtered = list.channels;
  if (prov) filtered = filtered.filter((c) => c.provider.toLowerCase().includes(prov));
  if (term) filtered = filtered.filter((c) => c.name.toLowerCase().includes(term));
  const max = Math.min(2000, Math.max(1, Number(limit) || 400));
  return {
    ok: true,
    total: list.channels.length,
    count: Math.min(filtered.length, max),
    providers: list.diag,
    elapsed_ms: list.elapsed_ms,
    channels: filtered.slice(0, max),
  };
}

function pickHeaders(stream) {
  const src = stream?.behaviorHints?.proxyHeaders?.request || stream?.headers || {};
  const out = {};
  for (const key of ['User-Agent', 'Referer', 'Origin']) {
    const val = src[key] || src[key.toLowerCase()];
    if (val) out[key] = String(val);
  }
  return out;
}

function buildProxied(req, url, headers) {
  const base = proxyBase(req);
  const p = new URLSearchParams();
  p.set('url', url);
  if (headers.Referer) p.set('ref', headers.Referer);
  if (headers.Origin) p.set('origin', headers.Origin);
  if (headers['User-Agent']) p.set('ua', headers['User-Agent']);
  return `${base}/api/proxy?${p.toString()}`;
}

function isMediaStream(stream) {
  const url = String(stream?.url || '');
  if (!/^https?:\/\//i.test(url)) return false;
  if (/livepix|discord|t\.me\/|wa\.me\//i.test(url)) return false;
  return /\.m3u8(?:$|[?#])/i.test(url) || /\/hls|\/live\.m3u8|\/playlist\.m3u8/i.test(url);
}

async function playChannel(req, id) {
  const provider = providerForId(id);
  if (!provider) {
    return { status: 404, body: { ok: false, error: 'Canal não encontrado. Use um id da lista /api/live.' } };
  }
  const started = Date.now();
  const r = await getJson(
    `${provider.base}/stream/${provider.streamType}/${encodeURIComponent(id)}.json`,
    STREAM_TIMEOUT_MS
  );
  if (!r.ok) {
    return {
      status: 502,
      body: { ok: false, provider: provider.name, id, error: r.error || `addon HTTP ${r.status}`, took_ms: Date.now() - started },
    };
  }

  const raw = (Array.isArray(r.data?.streams) ? r.data.streams : []).filter(isMediaStream);
  const streams = raw.slice(0, 8).map((s, i) => {
    const headers = pickHeaders(s);
    return {
      id: `${id}#${i + 1}`,
      name: String(s.name || provider.name).slice(0, 60),
      title: s.title ? String(s.title).replace(/\s+/g, ' ').slice(0, 120) : null,
      kind: 'hls',
      quality: /4k/i.test(s.title || '') ? '4K' : /1080/.test(s.title || '') ? '1080p' : /720/.test(s.title || '') ? '720p' : 'auto',
      url: buildProxied(req, s.url, headers),
      originalUrl: s.url,
      needsHeaders: !!(headers.Referer || headers.Origin || headers['User-Agent']),
    };
  });

  return {
    status: 200,
    body: {
      ok: streams.length > 0,
      id,
      provider: provider.name,
      count: streams.length,
      took_ms: Date.now() - started,
      streams,
      ...(streams.length ? {} : { error: 'O addon não devolveu sinal ao vivo para este canal agora.' }),
    },
  };
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).json({ error: 'Method not allowed' });

  const query = parseQuery(req);
  const id = String(query.id || '').trim();

  try {
    if (id) {
      const out = await playChannel(req, id);
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') return res.status(out.status).end();
      return res.status(out.status).json(out.body);
    }

    const list = await getChannelList();
    const payload = filterList(list, {
      q: query.q || query.search || '',
      provider: query.provider || '',
      limit: query.limit || 400,
    });
    res.setHeader('Cache-Control', 'public, max-age=120');
    if (req.method === 'HEAD') return res.status(200).end();
    return res.status(200).json({ ...payload, providers_available: PROVIDERS.map((p) => p.name) });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e).slice(0, 200) });
  }
}
