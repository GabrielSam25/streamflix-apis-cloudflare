import { neon } from '@neondatabase/serverless';

export const config = { runtime: 'nodejs', maxDuration: 15 };

function json(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

function readBody(req) {
  const body = req.body;
  if (body == null) return {};
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch { return {}; }
  }
  if (typeof body === 'object') return body;
  return {};
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();

  // Proteção: aceita header Authorization OU ?secret= na query (igual a admin-recent)
  const expected = process.env.CRON_SECRET;
  const auth = req.headers.authorization;
  const qs = String(req.query?.secret || '');
  if (!expected) {
    return json(res, 500, { ok: false, error: 'CRON_SECRET não configurado' });
  }
  if (auth !== `Bearer ${expected}` && qs !== expected) {
    return json(res, 401, { ok: false, error: 'Não autorizado' });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return json(res, 405, { ok: false, error: 'Método não permitido' });
  }

  if (!process.env.DATABASE_URL) {
    return json(res, 500, { ok: false, error: 'DATABASE_URL não configurada' });
  }

  // Corpo JSON; query como fallback de conveniência
  const input = { ...req.query, ...readBody(req) };
  const tmdbId = Number(input.tmdb_id);
  const mediaType = String(input.media_type || '').toLowerCase();
  const title = input.title != null ? String(input.title).trim().slice(0, 200) : null;
  const yearRaw = input.year != null && input.year !== '' ? Number(input.year) : null;
  const year = Number.isInteger(yearRaw) && yearRaw >= 1900 && yearRaw <= 2100 ? yearRaw : null;

  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return json(res, 400, { ok: false, error: 'tmdb_id inválido — informe um TMDB ID maior que 0' });
  }
  if (mediaType !== 'movie' && mediaType !== 'series') {
    return json(res, 400, { ok: false, error: 'media_type inválido — use "movie" ou "series"' });
  }

  try {
    const sql = neon(process.env.DATABASE_URL);

    // 1. Já está no catálogo? Não enfileira.
    const inCatalog = await sql`
      SELECT 1 AS found FROM catalog_items
      WHERE media_type = ${mediaType} AND tmdb_id = ${tmdbId}
      LIMIT 1
    `;
    if (inCatalog.length) {
      return json(res, 200, { ok: true, status: 'ja_no_catalogo', tmdb_id: tmdbId, media_type: mediaType });
    }

    // 2. Já estava na fila? Deixa elegível de novo no próximo ciclo.
    const inQueue = await sql`
      SELECT 1 AS found FROM tmdb_pending
      WHERE media_type = ${mediaType} AND tmdb_id = ${tmdbId}
      LIMIT 1
    `;
    if (inQueue.length) {
      await sql`
        UPDATE tmdb_pending
        SET last_try_at = '2000-01-01'::timestamp, tries = 0,
            title = COALESCE(${title}, title),
            year = COALESCE(${year}, year)
        WHERE media_type = ${mediaType} AND tmdb_id = ${tmdbId}
      `;
      return json(res, 200, { ok: true, status: 'ja_na_fila', tmdb_id: tmdbId, media_type: mediaType });
    }

    // 3. Enfileira já elegível: process-pending só pega pendentes com
    // last_try_at mais antigo que RETRY_HOURS (24h), então deixamos
    // last_try_at bem no passado e tries=0.
    await sql`
      INSERT INTO tmdb_pending (tmdb_id, media_type, title, year, last_try_at, tries)
      VALUES (${tmdbId}, ${mediaType}, ${title}, ${year}, '2000-01-01'::timestamp, 0)
      ON CONFLICT (tmdb_id, media_type) DO UPDATE SET
        title = COALESCE(EXCLUDED.title, tmdb_pending.title),
        year = COALESCE(EXCLUDED.year, tmdb_pending.year),
        last_try_at = '2000-01-01'::timestamp,
        tries = 0
    `;

    return json(res, 200, { ok: true, status: 'enfileirado', tmdb_id: tmdbId, media_type: mediaType });
  } catch (e) {
    console.error('admin-enqueue:', e);
    return json(res, 500, { ok: false, error: String(e?.message || e) });
  }
}
