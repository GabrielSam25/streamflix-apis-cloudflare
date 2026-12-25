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
  const fallbackProto = req.socket?.encrypted ? 'https' : 'http';
  const proto = String(req.headers['x-forwarded-proto'] || fallbackProto).split(',')[0].trim();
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

const WATCHPLAY_PLAYLIST_CACHE_MS = Math.max(
  0,
  Math.min(Number(process.env.WATCHPLAY_PLAYLIST_CACHE_MS || 5000), 10000)
);
const resolvedPlaylistCache = new Map();

function extractHlsFromPage(html, pageUrl) {
  const text = String(html || '')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\x26/gi, '&')
    .replace(/&amp;/gi, '&');
  const patterns = [
    /(?:file|url|src|source)\s*[:=]\s*["'](https?:\/\/[^"']+?\.m3u8[^"']*)["']/i,
    /["'](https?:\/\/[^"'\s]+?\.m3u8[^"'\s]*)["']/i,
    /(?:file|url|src|source)\s*[:=]\s*["']([^"']+?\.m3u8[^"']*)["']/i,
    /["']([^"'\s]+?\.m3u8[^"'\s]*)["']/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match?.[1]) continue;
    try {
      return new URL(match[1].replace(/&amp;/gi, '&'), pageUrl).href;
    } catch {}
  }
  return null;
}

async function resolvePageToPlaylist(pageUrl, requestHeaders, forceRelay) {
  const cacheKey = JSON.stringify([
    pageUrl,
    requestHeaders.Referer || '',
    requestHeaders.Origin || '',
    requestHeaders['User-Agent'] || '',
    !!forceRelay,
  ]);
  const now = Date.now();
  const hit = resolvedPlaylistCache.get(cacheKey);
  if (hit && hit.expiresAt > now) return hit;
  if (hit) resolvedPlaylistCache.delete(cacheKey);

  const pageHeaders = { ...requestHeaders };
  delete pageHeaders.Range;
  const pageFetch = await rfetch(pageUrl, { method: 'GET', headers: pageHeaders }, { forceRelay });
  if (!pageFetch.ok) throw new Error(`page_fetch_${pageFetch.error || 'failed'}`);
  if (!pageFetch.res.ok) {
    const status = pageFetch.res.status;
    await pageFetch.res.body?.cancel?.().catch(() => {});
    throw new Error(`page_${status}`);
  }

  const html = await pageFetch.res.text();
  const playlistUrl = extractHlsFromPage(html, pageUrl);
  if (!playlistUrl) throw new Error('sem_m3u8_na_pagina');

  let pageOrigin = requestHeaders.Origin || '';
  try { pageOrigin = pageOrigin || new URL(pageUrl).origin; } catch {}
  const playlistHeaders = {
    ...pageHeaders,
    Referer: pageUrl,
    ...(pageOrigin ? { Origin: pageOrigin } : {}),
  };
  delete playlistHeaders.Range;

  // Mantém a mesma rota de saída usada ao obter a página para evitar trocar o IP
  // associado ao token assinado da playlist.
  const playlistFetch = await rfetch(
    playlistUrl,
    { method: 'GET', headers: playlistHeaders },
    pageFetch.via === 'relay' ? { forceRelay: true } : { relay: false }
  );
  if (!playlistFetch.ok) throw new Error(`playlist_fetch_${playlistFetch.error || 'failed'}`);
  if (!playlistFetch.res.ok) {
    const status = playlistFetch.res.status;
    await playlistFetch.res.body?.cancel?.().catch(() => {});
    throw new Error(`playlist_${status}`);
  }

  const rawText = await playlistFetch.res.text();
  if (!rawText.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
    throw new Error('resposta_nao_e_m3u8');
  }
  const effectivePlaylistUrl = getEffectiveUrl(playlistFetch.res, playlistFetch.via, playlistUrl);
  const resolved = {
    playlistUrl: effectivePlaylistUrl,
    rawText,
    via: playlistFetch.via,
    expiresAt: now + WATCHPLAY_PLAYLIST_CACHE_MS,
  };

  if (WATCHPLAY_PLAYLIST_CACHE_MS > 0) {
    if (resolvedPlaylistCache.size > 100) {
      for (const [key, value] of resolvedPlaylistCache) {
        if (value.expiresAt <= now) resolvedPlaylistCache.delete(key);
      }
      if (resolvedPlaylistCache.size > 100) resolvedPlaylistCache.clear();
    }
    resolvedPlaylistCache.set(cacheKey, resolved);
  }
  return resolved;
}

function isMpegTsChunk(chunk) {
  if (!chunk || chunk.length < 1) return false;
  if (chunk[0] !== 0x47) return false;
  return chunk.length < 189 || chunk[188] === 0x47;
}

function isFmp4Chunk(chunk) {
  if (!chunk || chunk.length < 8) return false;
  const type = Buffer.from(chunk.subarray(4, 8)).toString('latin1');
  return ['styp', 'ftyp', 'moof', 'moov', 'sidx', 'free', 'skip'].includes(type);
}

function resolveSegmentContentType(rawCt, targetUrl, firstChunk) {
  // Fragmento fMP4 (styp/ftyp/moof) servido como video/mp2t engasga no
  // hls.js/MSE do Chrome: o tipo real vem da caixa, nao do header da origem.
  if (!isMpegTsChunk(firstChunk) && (isFmp4Chunk(firstChunk) || /\.(?:m4s|mp4|m4v)(?:$|[?#])/i.test(targetUrl))) {
    return 'video/mp4';
  }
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
    if (/\.m4s(?:$|[?#])/i.test(targetUrl)) return 'video/mp4';
    return 'video/mp2t';
  }
  return rawCt;
}

const HTML_PAGE_RE = /^\s*<(?:!doctype\s+html|html\b|head\b|body\b)/i;

// ============ MUX TS (áudio + vídeo numa única faixa) ============
// Origem tipo vaiquecol/nensec entrega o vídeo num TS (4s) e o áudio em outro
// TS separado (10s). Player nativo (Chrome Android / MediaPlayer) trava ao
// buscar tempo porque os cortes não batem. Aqui o proxy junta os dois num TS
// só, com PAT/PMT próprios e PIDs 256 (vídeo) e 257 (áudio).
const MUX_V_PID = 0x0100;
const MUX_A_PID = 0x0101;

function crc32Mpeg(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] << 24;
    for (let k = 0; k < 8; k++) {
      crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04C11DB7) : (crc << 1);
    }
  }
  return crc >>> 0;
}

function buildPatPacket(cc = 0) {
  const sec = Buffer.alloc(16);
  sec[0] = 0x00;
  sec.writeUInt16BE(0xB00D, 1);
  sec.writeUInt16BE(0x0001, 3);
  sec[5] = 0xC1; sec[6] = 0; sec[7] = 0;
  sec.writeUInt16BE(0x0001, 8);
  sec.writeUInt16BE(0xF000, 10);
  sec.writeUInt32BE(crc32Mpeg(sec.subarray(0, 12)), 12);
  const pkt = Buffer.alloc(188, 0xFF);
  pkt[0] = 0x47; pkt[1] = 0x40; pkt[2] = 0x00; pkt[3] = 0x10 | (cc & 0x0F); pkt[4] = 0x00;
  sec.copy(pkt, 5);
  return pkt;
}

function buildPmtPacket(cc = 0) {
  const sec = Buffer.alloc(26);
  sec[0] = 0x02;
  sec.writeUInt16BE(0xB017, 1);
  sec.writeUInt16BE(0x0001, 3);
  sec[5] = 0xC1; sec[6] = 0; sec[7] = 0;
  sec.writeUInt16BE(0xE100, 8); // PCR PID = vídeo (256)
  sec.writeUInt16BE(0xF000, 10);
  let i = 12;
  sec[i++] = 0x1B; sec.writeUInt16BE(0xE100, i); i += 2; sec.writeUInt16BE(0xF000, i); i += 2; // H.264
  sec[i++] = 0x0F; sec.writeUInt16BE(0xE101, i); i += 2; sec.writeUInt16BE(0xF000, i); i += 2; // AAC ADTS
  sec.writeUInt32BE(crc32Mpeg(sec.subarray(0, i)), i);
  const pkt = Buffer.alloc(188, 0xFF);
  pkt[0] = 0x47; pkt[1] = 0x50; pkt[2] = 0x00; pkt[3] = 0x10 | (cc & 0x0F); pkt[4] = 0x00; // PID 0x1000 (PMT)
  sec.copy(pkt, 5);
  return pkt;
}

function findEsPid(buf) {
  const counts = new Map();
  for (let o = 0; o + 188 <= buf.length; o += 188) {
    if (buf[o] !== 0x47) continue;
    const pid = ((buf[o + 1] & 0x1F) << 8) | buf[o + 2];
    if (pid === 0 || pid === 17 || pid === 4096 || pid === 0x1FFF) continue;
    counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  let best = 0, n = 0;
  for (const [p, c] of counts) if (c > n) { best = p; n = c; }
  return best;
}

function parsePesGroups(buf, esPid) {
  const groups = [];
  let cur = null;
  for (let o = 0; o + 188 <= buf.length; o += 188) {
    if (buf[o] !== 0x47) continue;
    const pid = ((buf[o + 1] & 0x1F) << 8) | buf[o + 2];
    if (pid !== esPid) continue;
    const afc = (buf[o + 3] >> 4) & 3;
    if (afc === 2) continue;
    let p = o + 4;
    if (afc === 3) p += 1 + buf[o + 4];
    if (p >= o + 188) continue;
    if (buf[o + 1] & 0x40) {
      cur = { pts: null, dts: null, packets: [] };
      groups.push(cur);
      if (p + 14 <= o + 188 && buf[p] === 0 && buf[p + 1] === 0 && buf[p + 2] === 1 && (buf[p + 7] & 0x80)) {
        const pts = ((buf[p + 9] >> 1) & 7) * 1073741824 + buf[p + 10] * 4194304
          + ((buf[p + 11] >> 1) & 0x7F) * 32768 + buf[p + 12] * 128 + ((buf[p + 13] >> 1) & 0x7F);
        cur.pts = pts;
        if ((buf[p + 7] & 0xC0) === 0xC0 && p + 19 <= o + 188) {
          cur.dts = ((buf[p + 14] >> 1) & 7) * 1073741824 + buf[p + 15] * 4194304
            + ((buf[p + 16] >> 1) & 0x7F) * 32768 + buf[p + 17] * 128 + ((buf[p + 18] >> 1) & 0x7F);
        }
      }
    }
    if (cur) cur.packets.push(buf.subarray(o, o + 188));
  }
  return groups;
}

function muxTs(videoBuf, audioBufs, adDur = 4.004) {
  const vPid = findEsPid(videoBuf);
  if (!vPid) return null;
  const vGroups = parsePesGroups(videoBuf, vPid).filter((g) => g.pts != null && g.packets.length);
  if (!vGroups.length) return null;
  const vStart = Math.min(...vGroups.map((g) => g.pts));
  const vLast = Math.max(...vGroups.map((g) => g.pts));
  const vEnd = Math.max(vStart + Math.round(adDur * 90000), vLast + 900);
  const aGroups = [];
  for (const ab of audioBufs) {
    const aPid = findEsPid(ab);
    if (!aPid) continue;
    for (const g of parsePesGroups(ab, aPid)) {
      if (g.pts != null && g.pts >= vStart && g.pts < vEnd && g.packets.length) aGroups.push(g);
    }
  }
  aGroups.sort((a, b) => a.pts - b.pts);
  // Vídeo tem B-frames: PTS não é monotônico. A ordem de decodificação é a
  // ordem do arquivo (DTS), então o merge usa DTS no vídeo e PTS no áudio.
  const merged = [
    ...vGroups.map((g) => ({ key: g.dts ?? g.pts, packets: g.packets, audio: false })),
    ...aGroups.map((g) => ({ key: g.pts, packets: g.packets, audio: true })),
  ].sort((a, b) => (a.key - b.key) || ((a.audio ? 1 : 0) - (b.audio ? 1 : 0)));

  const out = [];
  let patCC = 0, pmtCC = 0, vCC = 0, aCC = 0, sincePsi = 0;
  const emitPsi = () => {
    out.push(buildPatPacket(patCC)); patCC = (patCC + 1) & 0x0F;
    out.push(buildPmtPacket(pmtCC)); pmtCC = (pmtCC + 1) & 0x0F;
    sincePsi = 0;
  };
  emitPsi();
  for (const g of merged) {
    if (sincePsi >= 120) emitPsi();
    sincePsi++;
    const pid = g.audio ? MUX_A_PID : MUX_V_PID;
    for (const src of g.packets) {
      const pk = Buffer.from(src);
      pk[1] = (pk[1] & 0xE0) | ((pid >> 8) & 0x1F);
      pk[2] = pid & 0xFF;
      const hasPayload = (pk[3] & 0x10) !== 0;
      if (g.audio) {
        if (hasPayload) { pk[3] = (pk[3] & 0xF0) | aCC; aCC = (aCC + 1) & 0x0F; }
        else pk[3] = (pk[3] & 0xF0) | aCC;
      } else {
        if (hasPayload) { pk[3] = (pk[3] & 0xF0) | vCC; vCC = (vCC + 1) & 0x0F; }
        else pk[3] = (pk[3] & 0xF0) | vCC;
      }
      out.push(pk);
    }
  }
  return Buffer.concat(out);
}

function parseAudioSegments(audioText, audioBase) {
  const lines = String(audioText || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const segs = [];
  let t = 0, dur = 0;
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith('#EXTINF:')) {
      const m = /^#EXTINF:\s*([\d.]+)/i.exec(l);
      dur = m ? parseFloat(m[1]) : 0;
      continue;
    }
    if (l.startsWith('#')) continue;
    let abs;
    try { abs = new URL(l, audioBase).href; } catch { continue; }
    segs.push({ url: abs, start: t, end: t + dur });
    t += dur;
    dur = 0;
  }
  return segs;
}

function pickMuxAudioUri(lines) {
  const audios = [];
  for (const raw of lines) {
    const l = raw.trim();
    if (!/^#EXT-X-MEDIA:/i.test(l) || !/TYPE=AUDIO/i.test(l)) continue;
    const m = /URI="([^"]+)"/i.exec(l);
    if (!m) continue;
    audios.push({ uri: m[1], pt: /LANGUAGE="por"|NAME="Portuguese"/i.test(l) });
  }
  return (audios.find((a) => a.pt) || audios[0])?.uri || null;
}

function rewriteMasterMuxed(text, baseUrl, proxyBase, opts) {
  const clean = text.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  const chosen = pickMuxAudioUri(lines);
  if (!chosen) return rewriteM3u8(text, baseUrl, proxyBase, opts);
  let audioAbs;
  try { audioAbs = new URL(chosen, baseUrl).href; } catch { return rewriteM3u8(text, baseUrl, proxyBase, opts); }
  const out = [];
  let expectUri = false;
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) { out.push(''); continue; }
    if (/^#EXT-X-MEDIA:/i.test(l) && /TYPE=AUDIO/i.test(l)) continue; // vai muxado no vídeo
    if (/^#EXT-X-STREAM-INF:/i.test(l)) {
      const cleaned = l
        .replace(/,?\s*AUDIO="[^"]*"/i, '')
        .replace(/,,+/g, ',')
        .replace(/:,/, ':');
      out.push(cleaned);
      expectUri = true;
      continue;
    }
    if (l.startsWith('#')) {
      out.push(l.replace(/URI="([^"]+)"/g, (m, u) => {
        try { return `URI="${buildProxyUrl(proxyBase, new URL(u, baseUrl).href, opts)}"`; } catch { return m; }
      }));
      continue;
    }
    let abs;
    try { abs = new URL(l, baseUrl).href; } catch { out.push(l); continue; }
    if (expectUri) {
      expectUri = false;
      out.push(`${buildProxyUrl(proxyBase, abs, opts)}&muxAudio=${encodeURIComponent(audioAbs)}`);
    } else {
      out.push(buildProxyUrl(proxyBase, abs, opts));
    }
  }
  return out.join('\n');
}

function rewriteVideoForMux(text, baseUrl, proxyBase, opts, audioText, audioAbsUrl) {
  const audioSegs = parseAudioSegments(audioText, audioAbsUrl);
  if (!audioSegs.length) return rewriteM3u8(text, baseUrl, proxyBase, opts);
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = [];
  let time = 0, dur = 0;
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) { out.push(''); continue; }
    if (l.startsWith('#EXTINF:')) {
      const m = /^#EXTINF:\s*([\d.]+)/i.exec(l);
      dur = m ? parseFloat(m[1]) : 0;
      out.push(l);
      continue;
    }
    if (l.startsWith('#')) {
      out.push(l.replace(/URI="([^"]+)"/g, (m, u) => {
        try { return `URI="${buildProxyUrl(proxyBase, new URL(u, baseUrl).href, opts)}"`; } catch { return m; }
      }));
      continue;
    }
    let abs;
    try { abs = new URL(l, baseUrl).href; } catch { out.push(l); time += dur; dur = 0; continue; }
    const segDur = dur > 0 ? dur : 4;
    const vStart = time, vEnd = time + segDur;
    const overlapping = audioSegs.filter((s) => s.end >= vStart - 1.5 && s.start <= vEnd + 1.5).slice(0, 3);
    const pu = buildProxyUrl(proxyBase, abs, opts);
    if (overlapping.length) {
      const urls = overlapping.map((s) => s.url).join('|');
      out.push(`${pu}&ad=${encodeURIComponent(String(segDur))}&a=${encodeURIComponent(urls)}`);
    } else {
      out.push(pu);
    }
    time = vEnd;
    dur = 0;
  }
  return out.join('\n');
}

async function fetchUpstreamBinary(url, headers, opts) {
  const r = await rfetch(url, { method: 'GET', headers }, opts);
  if (!r.ok || !r.res.ok) {
    const status = r.res?.status || 0;
    await r.res?.body?.cancel?.().catch(() => {});
    throw new Error(`upstream_${status || r.error || 'erro'}`);
  }
  return Buffer.from(await r.res.arrayBuffer());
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
  const resolvePage = reqUrl.searchParams.get('resolvePage') === '1';

  const headers = {
    'User-Agent': ua,
    Accept: '*/*',
    'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    'Accept-Encoding': 'identity',
  };
  if (/stremio/i.test(ua)) {
    headers['X-Stremio-Version'] = '4.4.168';
    headers['X-Stremio-Platform'] = 'web';
  }
  if (ref) headers.Referer = ref;
  if (origin) headers.Origin = origin;

  // Links do FenixFlix (stream.fenixhub.online) só devolvem o 302 para o vídeo
  // quando a chamada parece o app Stremio. Com cara de navegador vem a página
  // "Transmissão Protegida". Força os headers do Stremio para pegar o arquivo.
  try {
    if (/(?:^|\.)fenixhub\.online$/i.test(new URL(targetUrl).hostname)) {
      headers['User-Agent'] = 'Stremio/4.4.168';
      headers['X-Stremio-Version'] = '4.4.168';
      headers['X-Stremio-Platform'] = 'web';
      headers.Accept = '*/*';
      delete headers.Referer;
      delete headers.Origin;
    }
  } catch {}

  // Nunca encaminha "Range: bytes=0-" ao upstream/relay para evitar 206 sem Content-Range.
  // No segmento muxado (a=...) o Range é aplicado depois, no TS gerado.
  const clientRange = String(req.headers.range || '').trim();
  const isRealPartialRange = /^bytes=\d+-\d+$/i.test(clientRange) || /^bytes=[1-9]\d*-$/i.test(clientRange);
  const isMuxSegment = !!reqUrl.searchParams.get('a');
  if (isRealPartialRange && !isMuxSegment) {
    headers.Range = clientRange;
  }

  if (resolvePage) {
    try {
      const resolved = await resolvePageToPlaylist(targetUrl, headers, forceRelay);
      const streamRef = targetUrl;
      const streamOrigin = origin || (() => { try { return new URL(targetUrl).origin; } catch { return ''; } })();
      const sourceHostSet = new Set();
      try { sourceHostSet.add(new URL(targetUrl).hostname.toLowerCase()); } catch {}
      try { sourceHostSet.add(new URL(resolved.playlistUrl).hostname.toLowerCase()); } catch {}

      const rewritten = rewriteM3u8(resolved.rawText, resolved.playlistUrl, getProxyBase(req), {
        ref: streamRef,
        origin: streamOrigin,
        ua,
        relay: forceRelay || resolved.via === 'relay',
        sourceHostSet,
      });
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') return res.status(200).end();
      return res.status(200).send(rewritten);
    } catch (e) {
      const message = String(e?.message || e).slice(0, 160);
      return res.status(502).send(`WatchPlay resolve failed: ${message}`);
    }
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
    await upstream.body?.cancel?.().catch(() => {});
    // Não devolve página HTML de proteção/erro (ex.: "Transmissão Protegida") ao player.
    if (upstreamCt.toLowerCase().includes('text/html') || HTML_PAGE_RE.test(errText)) {
      return res.status(502).json({ error: `Fonte protegida ou indisponível (HTTP ${upstream.status})` });
    }
    return res.status(upstream.status).send(errText);
  }

  if (req.method === 'HEAD') {
    const ct = /\.(?:m4s|mp4|m4v)(?:$|[?#])/i.test(effectiveUrl) ? 'video/mp4' : DISGUISED_TS_EXT_RE.test(effectiveUrl) ? 'video/mp2t' : upstreamCt || 'video/mp2t';
    res.setHeader('Content-Type', ct);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).end();
  }

  // Segmento muxado: junta o TS de vídeo com o(s) TS de áudio e devolve um TS só.
  if (isMuxSegment) {
    const audioList = String(reqUrl.searchParams.get('a') || '').split('|').filter(Boolean);
    const adDur = Math.max(0.5, Math.min(20, Number(reqUrl.searchParams.get('ad')) || 4.004));
    let videoBuf;
    try {
      videoBuf = Buffer.from(await upstream.arrayBuffer());
    } catch (e) {
      return res.status(502).json({ error: `Erro ao ler vídeo: ${e.message}` });
    }
    const audioHeaders = { ...headers };
    delete audioHeaders.Range;
    const audioOpts = { forceRelay: forceRelay || fetched.via === 'relay' };
    const audioBufs = [];
    for (const au of audioList.slice(0, 3)) {
      try {
        audioBufs.push(await fetchUpstreamBinary(au, audioHeaders, audioOpts));
      } catch { /* tenta com os outros segmentos de áudio */ }
    }
    const muxed = audioBufs.length ? muxTs(videoBuf, audioBufs, adDur) : null;
    if (!muxed) return res.status(502).json({ error: 'Falha ao montar segmento muxado' });
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=300');
    const rm = /^bytes=(\d+)-(\d*)$/i.exec(clientRange);
    if (rm && !(Number(rm[1]) === 0 && rm[2] === '')) {
      const start = Number(rm[1]);
      const end = rm[2] ? Math.min(Number(rm[2]), muxed.length - 1) : muxed.length - 1;
      if (start < muxed.length && start <= end) {
        const chunk = muxed.subarray(start, end + 1);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${muxed.length}`);
        res.setHeader('Content-Length', String(chunk.length));
        return res.status(206).end(chunk);
      }
      res.setHeader('Content-Range', `bytes */${muxed.length}`);
      return res.status(416).end();
    }
    res.setHeader('Content-Length', String(muxed.length));
    return res.status(200).end(muxed);
  }

  if (!upstream.body) {
    return res.status(502).json({ error: 'Upstream sem corpo' });
  }

  const reader = upstream.body.getReader();
  let aborted = false;
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    reader.cancel().catch(() => {});
  };
  // req 'close' dispara também quando a requisição termina normalmente em Node 16+;
  // só conta como cancelamento se o cliente fechar antes da resposta terminar.
  req.on('aborted', onAbort);
  res.on('close', () => {
    if (!res.writableFinished) onAbort();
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

  if (looksLikeM3u8 && (peekStr.startsWith('#EXTM3U') || peekStr.startsWith('#EXT'))) {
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

    const baseOpts = {
      ref,
      origin,
      ua,
      relay: forceRelay || fetched.via === 'relay',
      sourceHostSet,
    };
    const proxyBase = getProxyBase(req);
    const muxAudio = reqUrl.searchParams.get('muxAudio');
    let rewritten;
    if (!muxAudio && /^#EXT-X-STREAM-INF:/m.test(rawText) && /^#EXT-X-MEDIA:.*TYPE=AUDIO/im.test(rawText)) {
      rewritten = rewriteMasterMuxed(rawText, effectiveUrl, proxyBase, baseOpts);
    } else if (muxAudio) {
      let audioText = '';
      try {
        const audioHeaders = { ...headers };
        delete audioHeaders.Range;
        const ar = await rfetch(muxAudio, { method: 'GET', headers: audioHeaders }, { forceRelay });
        if (ar.ok && ar.res.ok) audioText = await ar.res.text();
        else await ar.res?.body?.cancel?.().catch(() => {});
      } catch { /* mux sem áudio: devolve playlist normal */ }
      rewritten = audioText
        ? rewriteVideoForMux(rawText, effectiveUrl, proxyBase, baseOpts, audioText, muxAudio)
        : rewriteM3u8(rawText, effectiveUrl, proxyBase, baseOpts);
    } else {
      rewritten = rewriteM3u8(rawText, effectiveUrl, proxyBase, baseOpts);
    }

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(rewritten);
  }

  // Página HTML de proteção/erro (ex.: "Transmissão Protegida") não pode ir ao player
  // como se fosse vídeo. Segmentos TS disfarçados de .css/.html continuam passando.
  // CDNs como nensec.xyz servem TS com Content-Type: text/html; em Range no meio do
  // arquivo (ex.: bytes=32768-) o 1º byte não é 0x47, então só barra se o corpo
  // realmente parecer HTML (ou se não for Range parcial nem URL disfarçada).
  const firstIsTs = isMpegTsChunk(firstChunk);
  const looksHtml = HTML_PAGE_RE.test(peekStr);
  const partialRange = upstream.status === 206 || !!headers.Range;
  if (!firstIsTs && (looksHtml || (!partialRange && upstreamCt.toLowerCase().includes('text/html') && !DISGUISED_TS_EXT_RE.test(effectiveUrl)))) {
    reader.cancel().catch(() => {});
    return res.status(502).json({ error: 'Fonte protegida ou indisponível: página HTML no lugar do vídeo' });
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
