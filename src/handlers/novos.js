// src/handlers/novos.js — itens recém-adicionados ao catálogo (endpoint PÚBLICO).
//
// Espelha a consulta do admin-recent (catalog_items ordenados por
// first_seen_at DESC), mas SEM autenticação e SEM os dados do admin
// (sem pendentes, sem nomes de fontes). Usado pela seção "Novos no Catálogo" da home. Sem filtro de origem:
// manual, sync ou importação, vale a data real de entrada (first_seen_at).
// Cache curto no edge (60s): o catálogo muda a cada ~15 min via cron.

import { neon } from '@neondatabase/serverless';

export const config = { runtime: 'nodejs', maxDuration: 15 };

function json(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=600, stale-while-revalidate=3600');
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (!process.env.DATABASE_URL) {
    return json(res, 500, { ok: false, error: 'DATABASE_URL não configurada' });
  }

  const sql = neon(process.env.DATABASE_URL);

  const limit = Math.min(Math.max(Number(req.query?.limit || 60), 1), 200);
  const offset = Math.max(Number(req.query?.offset || 0), 0);
  const type = ['movie', 'series'].includes(String(req.query?.type || '')) ? req.query.type : null;

  try {
    const rows = await sql`
      SELECT
        i.id, i.title, i.year, i.media_type, i.tmdb_id, i.imdb_id,
        i.poster_url, i.backdrop_url, i.plot, i.genre, i.rating,
        i.first_seen_at
      FROM catalog_items i
      WHERE i.status = 'active' AND i.tmdb_id IS NOT NULL AND i.poster_url IS NOT NULL
        AND ((i.metadata->>'release_date') IS NULL OR (i.metadata->>'release_date')::date <= CURRENT_DATE)
        AND (${type}::text IS NULL OR i.media_type = ${type}::text)
      ORDER BY i.first_seen_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const [{ total }] = await sql`
      SELECT COUNT(*)::int AS total
      FROM catalog_items i
      WHERE i.status = 'active' AND i.tmdb_id IS NOT NULL AND i.poster_url IS NOT NULL
        AND ((i.metadata->>'release_date') IS NULL OR (i.metadata->>'release_date')::date <= CURRENT_DATE)
        AND (${type}::text IS NULL OR i.media_type = ${type}::text)
    `;

    return json(res, 200, {
      ok: true,
      total,
      limit,
      offset,
      itens: rows.map((r) => ({
        id: r.id,
        title: r.title,
        year: r.year,
        media_type: r.media_type,
        tmdb_id: r.tmdb_id,
        imdb_id: r.imdb_id,
        poster_url: r.poster_url,
        backdrop_url: r.backdrop_url,
        plot: r.plot,
        genre: r.genre,
        rating: r.rating == null ? null : Number(r.rating),
        inserido_em: r.first_seen_at,
      })),
    });
  } catch (e) {
    console.error('novos:', e);
    return json(res, 500, { ok: false, error: String(e?.message || e) });
  }
}
