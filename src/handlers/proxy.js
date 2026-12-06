// api/proxy.js - Proxy de streams (HLS + binário) com RELAY GLOBAL inteligente
export const config = { maxDuration: 60 };

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const RELAY_URL = (process.env.RELAY_URL || '').replace(/\/$/, '');
const RELAY_KEY = process.env.RELAY_KEY || '';
const RELAY_TIMEOUT_MS = Number(process.env.RELAY_TIMEOUT_MS || 20000);
const RELAY_DIRECT_TIMEOUT_MS = Number(process.env.RELAY_DIRECT_TIMEOUT_MS || 15000);
const RELAY_RETRY_STATUS = new Set([0, 401, 403, 407, 429, 451, 500, 502, 503, 504]);

const DISGUISED_TS_EXT_RE =
  /\.(?:html?|mjs|js|css|woff2?|ttf|otf|png|jpe?g|gif|webp|ico|svg|txt|json|xml)(?:$|[?#])/i;

function buildRelayTarget(url) {
  return `${RELAY_URL}${RELAY_URL.includes('?') ? '&' : '?'}url=${encodeURIComponent(url)}`;
}

async function rfetch(url, init = {}, opts = {}) {
  const {
    relay = true,
    directTimeoutMs = RELAY_DIRECT_TIMEOUT_MS,
    relayTimeoutMs = RELAY_TIMEOUT_MS,
    forceRelay = false,
  } = opts;

  const runFetch = async (target, timeoutMs, extraHeaders = {}) => {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), timeoutMs);
    try {
      const r = await fetch(target, {
        ...init,
        redirect: 'follow',
        signal: c.signal,
        headers: { ...(init.headers || {}), ...extraHeaders },
      });
      return { ok: true, res: r };
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? 'timeout' : e.message };
    } finally {
      clearTimeout(t);
    }
  };

  const tryRelay = async () => {
    if (!RELAY_URL || !relay) return null;
    const extra = {};
    if (RELAY_KEY) extra['x-relay-key'] = RELAY_KEY;
    const rr = await runFetch(buildRelayTarget(url), relayTimeoutMs, extra);
    if (!rr.ok) return { ok: false, via: 'relay', error: rr.error };
    return { ok: true, via: 'relay', res: rr.res };
  };

  if (forceRelay && RELAY_URL) {
    const rr = await tryRelay();
    if (rr && rr.ok) return rr;
    if (rr && !rr.ok) {
      const dr = await runFetch(url, directTimeoutMs);
      if (dr.ok) return { ok: true, via: 'direct', res: dr.res };
      return rr;
    }
  }

  const direct = await runFetch(url, directTimeoutMs);
  if (direct.ok && !RELAY_RETRY_STATUS.has(direct.res.status)) {
    return { ok: true, via: 'direct', res: direct.res };
  }

  if (RELAY_URL && relay) {
    try {
      if (direct.ok && direct.res.body) await direct.res.body.cancel();
    } catch {}
    const rr = await tryRelay();
    if (rr && rr.ok) return rr;
    if (direct.ok) return { ok: true, via: 'direct', res: direct.res };
    return rr || { ok: false, via: 'direct', error: direct.error };
  }

  if (direct.ok) return { ok: true, via: 'direct', res: direct.res };
  return { ok: false, via: 'direct', error: direct.error };
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Accept, Origin, Referer');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Type'
  );
}

function getProxyBase(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}/api/proxy` : '/api/proxy';
}

function getEffectiveUrl(upstream, via, fallbackUrl) {
  const hdrUrl =
    upstream.headers.get('x-final-url') ||
    upstream.headers.get('x-resolved-url') ||
    upstream.headers.get('x-effective-url');
  if (hdrUrl && /^https?:\/\//i.test(hdrUrl)) return hdrUrl;

  if (via === 'direct' && upstream.url && /^https?:\/\//i.test(upstream.url)) {
    if (!RELAY_URL || !upstream.url.startsWith(RELAY_URL)) {
      return upstream.url;
    }
  }
  return fallbackUrl;
}

function shouldKeepRelayForUrl(absUrl, sourceHostSet, inheritRelay) {
  if (!inheritRelay) return false;
  try {
    const h = new URL(absUrl).hostname.toLowerCase();
    if (sourceHostSet.has(h) || h.endsWith('vaiquecol.com')) return true;
    // Segmentos em outros CDNs (ex.: nense*.xyz) vão direto primeiro (~200ms)
    // com fallback automático do rfetch caso retornem 403/5xx
    return false;
  } catch {
    return false;
  }
}

function buildProxyUrl(proxyBase, absUrl, { ref, origin, ua, relay, sourceHostSet }) {
  const params = new URLSearchParams();
  params.set('url', absUrl);
  if (ref) params.set('ref', ref);
  if (origin) params.set('origin', origin);
  if (ua && ua !== BROWSER_UA) params.set('ua', ua);
  if (shouldKeepRelayForUrl(absUrl, sourceHostSet, relay)) params.set('relay', '1');
  return `${proxyBase}?${params.toString()}`;
}

function rewriteM3u8(text, baseUrl, proxyBase, opts) {
  const clean = text.replace(/^\uFEFF/, '');
  const rawLines = clean.split(/\r?\n/);

  const audioLines = rawLines.filter((l) => /^#EXT-X-MEDIA:.*TYPE=AUDIO/i.test(l.trim()));
  const hasDefaultAudio = audioLines.some((l) => /DEFAULT=YES/i.test(l));
  const hasIndependent = rawLines.some((l) => /^#EXT-X-INDEPENDENT-SEGMENTS/i.test(l.trim()));
  const isPlaylist = rawLines.some((l) => /^#(EXTINF|EXT-X-STREAM-INF|EXT-X-ENDLIST)/i.test(l.trim()));

  const out = [];
  let injectedIndependent = false;

  for (let i = 0; i < rawLines.length; i++) {
    let trimmed = rawLines[i].trim();
    if (!trimmed) {
      out.push('');
      continue;
    }

    if (i === 0 && /^#EXTM3U/i.test(trimmed)) {
      out.push(trimmed);
      if (isPlaylist && !hasIndependent) {
        out.push('#EXT-X-INDEPENDENT-SEGMENTS');
        injectedIndependent = true;
      }
      continue;
    }

    if (trimmed.startsWith('#')) {
      if (audioLines.length === 1 && !hasDefaultAudio && /^#EXT-X-MEDIA:.*TYPE=AUDIO/i.test(trimmed)) {
        trimmed = trimmed.replace(/\bDEFAULT=NO\b/i, 'DEFAULT=YES');
      }

      const rewrittenTag = trimmed.replace(/URI="([^"]+)"/g, (m, uri) => {
        try {
          const abs = new URL(uri, baseUrl).href;
          return `URI="${buildProxyUrl(proxyBase, abs, opts)}"`;
        } catch {
          return m;
        }
      });
      out.push(rewrittenTag);
      continue;
    }

    try {
      const abs = new URL(trimmed, baseUrl).href;
      out.push(buildProxyUrl(proxyBase, abs, opts));
    } catch {
      out.push(trimmed);
    }
  }

  if (!injectedIndependent && isPlaylist && !hasIndependent && out[0] && /^#EXTM3U/i.test(out[0])) {
    out.splice(1, 0, '#EXT-X-INDEPENDENT-SEGMENTS');
  }

  return out.join('\n');
}

function isMpegTsChunk(chunk) {
  if (!chunk || chunk.length < 1) return false;
  if (chunk[0] !== 0x47) return false;
  return chunk.length < 189 || chunk[188] === 0x47;
}

function resolveSegmentContentType(rawCt, targetUrl, firstChunk) {
  const ctLower = String(rawCt || '').toLowerCase();
  if (
    isMpegTsChunk(firstChunk) ||
    DISGUISED_TS_EXT_RE.test(targetUrl) ||
    ctLower.includes('text/html') ||
    ctLower.includes('javascript') ||
    ctLower.includes('text/css') ||
    ctLower.includes('font/')
  ) {
    if (isMpegTsChunk(firstChunk) || DISGUISED_TS_EXT_RE.test(targetUrl)) {
      return 'video/mp2t';
    }
  }
  if (!rawCt || ctLower.includes('application/octet-stream')) {
    if (/\.mp4(?:$|[?#])/i.test(targetUrl)) return 'video/mp4';
    if (/\.aac(?:$|[?#])/i.test(targetUrl)) return 'audio/aac';
    if (/\.m4s(?:$|[?#])/i.test(targetUrl)) return 'video/iso.segment';
    return 'video/mp2t';
  }
  return rawCt;
}

export default async function handler(req, res) {
  setCors(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const reqUrl = new URL(req.url || '/', 'http://localhost');
  const targetUrl = reqUrl.searchParams.get('url');
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    return res.status(400).json({ error: 'Parâmetro url inválido' });
  }

  const ref = reqUrl.searchParams.get('ref') || '';
  const origin = reqUrl.searchParams.get('origin') || '';
  const ua = reqUrl.searchParams.get('ua') || BROWSER_UA;
  const forceRelay = reqUrl.searchParams.get('relay') === '1';

  const headers = {
    'User-Agent': ua,
    Accept: '*/*',
    'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    'Accept-Encoding': 'identity',
  };
  if (ref) headers.Referer = ref;
  if (origin) headers.Origin = origin;

  // Nunca encaminha "Range: bytes=0-" ao upstream/relay para evitar 206 sem Content-Range
  const clientRange = String(req.headers.range || '').trim();
  const isRealPartialRange = /^bytes=\d+-\d+$/i.test(clientRange) || /^bytes=[1-9]\d*-$/i.test(clientRange);
  if (isRealPartialRange) {
    headers.Range = clientRange;
  }

  const fetched = await rfetch(
    targetUrl,
    { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers },
    { forceRelay, relay: true }
  );

  if (!fetched.ok) {
    return res.status(502).json({ error: `Upstream indisponível: ${fetched.error || 'erro'}` });
  }

  const upstream = fetched.res;
  const effectiveUrl = getEffectiveUrl(upstream, fetched.via, targetUrl);
  const upstreamCt = upstream.headers.get('content-type') || '';
  const contentLength = upstream.headers.get('content-length');
  const contentRange = upstream.headers.get('content-range');

  if (upstream.status >= 400) {
    const errText = req.method === 'HEAD' ? '' : await upstream.text().catch(() => '');
    return res.status(upstream.status).send(errText);
  }

  if (req.method === 'HEAD') {
    const ct = DISGUISED_TS_EXT_RE.test(effectiveUrl) ? 'video/mp2t' : upstreamCt || 'video/mp2t';
    res.setHeader('Content-Type', ct);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).end();
  }

  if (!upstream.body) {
    return res.status(502).json({ error: 'Upstream sem corpo' });
  }

  const reader = upstream.body.getReader();
  let aborted = false;
  req.on('close', () => {
    aborted = true;
    reader.cancel().catch(() => {});
  });

  let firstChunk = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value && value.length > 0) {
        firstChunk = value;
        break;
      }
      if (done) break;
    }
  } catch (e) {
    if (aborted) return;
    return res.status(502).json({ error: `Erro ao ler upstream: ${e.message}` });
  }

  if (!firstChunk) {
    return res.status(upstream.status === 206 && contentRange ? 206 : 200).end();
  }

  // Checa apenas os primeiros bytes para detectar M3U8 (sem bufferizar .mp4/.ts na RAM)
  const peekStr = Buffer.from(firstChunk.subarray(0, Math.min(64, firstChunk.length)))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();

  const looksLikeM3u8 =
    peekStr.startsWith('#EXTM3U') ||
    upstreamCt.toLowerCase().includes('mpegurl');

  if (looksLikeM3u8 && peekStr.startsWith('#EXTM3U')) {
    const chunks = [Buffer.from(firstChunk)];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0) chunks.push(Buffer.from(value));
      }
    } catch (e) {
      if (aborted) return;
      return res.status(502).json({ error: `Erro ao ler playlist: ${e.message}` });
    }

    const rawText = Buffer.concat(chunks).toString('utf8');
    const sourceHostSet = new Set();
    try { sourceHostSet.add(new URL(targetUrl).hostname.toLowerCase()); } catch {}
    try { sourceHostSet.add(new URL(effectiveUrl).hostname.toLowerCase()); } catch {}

    const rewritten = rewriteM3u8(rawText, effectiveUrl, getProxyBase(req), {
      ref,
      origin,
      ua,
      relay: forceRelay || fetched.via === 'relay',
      sourceHostSet,
    });

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(rewritten);
  }

  // Binário / segmento: streaming direto sem acumular na memória
  const finalCt = resolveSegmentContentType(upstreamCt, effectiveUrl, firstChunk);
  res.setHeader('Content-Type', finalCt);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=300');

  let statusOut = 200;
  if (upstream.status === 206 && contentRange) {
    statusOut = 206;
    res.setHeader('Content-Range', contentRange);
  }
  if (contentLength) {
    res.setHeader('Content-Length', contentLength);
  }

  res.status(statusOut);

  const writeChunk = (buf) =>
    new Promise((resolve) => {
      if (res.writableEnded || aborted) return resolve();
      const ok = res.write(buf);
      if (ok) return resolve();
      res.once('drain', resolve);
    });

  try {
    await writeChunk(Buffer.from(firstChunk));
    while (!aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        await writeChunk(Buffer.from(value));
      }
    }
  } catch {
    // cliente fechou conexão durante o streaming
  } finally {
    if (!res.writableEnded) res.end();
  }
}
