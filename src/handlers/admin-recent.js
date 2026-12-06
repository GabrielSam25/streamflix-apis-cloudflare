import { neon } from '@neondatabase/serverless';

export const config = { runtime: 'nodejs', maxDuration: 15 };

function json(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();

  // Proteção: aceita header Authorization OU ?secret= na query (para abrir no navegador)
  const expected = process.env.CRON_SECRET;
  const auth = req.headers.authorization;
  const qs = String(req.query?.secret || '');
  if (expected && auth !== `Bearer ${expected}` && qs !== expected) {
    return json(res, 401, { ok: false, error: 'Não autorizado' });
  }

  if (!process.env.DATABASE_URL) {
    return json(res, 500, { ok: false, error: 'DATABASE_URL não configurada' });
  }

  const sql = neon(process.env.DATABASE_URL);

  // Filtros
  const limit = Math.min(Math.max(Number(req.query?.limit || 60), 1), 200);
  const offset = Math.max(Number(req.query?.offset || 0), 0);
  const type = ['movie', 'series'].includes(String(req.query?.type || '')) ? req.query.type : null;
  const q = String(req.query?.q || '').trim().slice(0, 80);
  const qNorm = q
    ? q.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    : null;

  try {
    const rows = await sql`
      SELECT
        i.id, i.title, i.year, i.media_type, i.tmdb_id, i.imdb_id,
        i.poster_url, i.backdrop_url, i.plot, i.genre, i.rating,
        i.first_seen_at, i.last_seen_at,
        COUNT(DISTINCT v.id)::int AS variantes,
        string_agg(DISTINCT v.provider, ', ' ORDER BY v.provider) AS fontes
      FROM catalog_items i
      LEFT JOIN catalog_variants v ON v.item_id = i.id
      WHERE i.metadata ? 'tmdb_synced_at'
        AND (${type}::text IS NULL OR i.media_type = ${type}::text)
        AND (${qNorm}::text IS NULL OR i.normalized_title LIKE ('%' || ${qNorm} || '%'))
      GROUP BY i.id
      ORDER BY i.first_seen_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const [{ total }] = await sql`
      SELECT COUNT(*)::int AS total
      FROM catalog_items i
      WHERE i.metadata ? 'tmdb_synced_at'
        AND (${type}::text IS NULL OR i.media_type = ${type}::text)
        AND (${qNorm}::text IS NULL OR i.normalized_title LIKE ('%' || ${qNorm} || '%'))
    `;

    const pendentes = await sql`
      SELECT media_type, COUNT(*)::int AS total
      FROM tmdb_pending
      GROUP BY media_type
    `;

    return json(res, 200, {
      ok: true,
      total,
      limit,
      offset,
      filtros: { type, q },
      pendentes_por_tipo: pendentes,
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
        variantes: r.variantes,
        fontes: r.fontes ? String(r.fontes).split(', ') : [],
        inserido_em: r.first_seen_at,
        link_site: `/api/catalogo?q=${encodeURIComponent(r.title || '')}`,
        link_tmdb: r.tmdb_id
          ? `https://www.themoviedb.org/${r.media_type === 'movie' ? 'movie' : 'tv'}/${r.tmdb_id}`
          : null,
      })),
    });
  } catch (e) {
    console.error('admin-recent:', e);
    return json(res, 500, { ok: false, error: String(e?.message || e) });
  }
}
