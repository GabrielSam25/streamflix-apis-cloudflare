import { neon } from '@neondatabase/serverless';

// Vercel: 'nodejs' é o runtime correto. A versão vem do package.json (engines).
export const config = {
  runtime: 'nodejs',
  maxDuration: 30,
};

function normalize(value = '') {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function json(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600');
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  // CORS básico (opcional — ajuste a origem em produção)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return json(res, 405, { ok: false, error: 'Método não permitido' });
  }

  const rawQuery = Array.isArray(req.query?.q) ? req.query.q[0] : req.query?.q;
  const query = String(rawQuery || '').trim().slice(0, 120);
  const normalized = normalize(query);
  const requestedType = String(req.query?.type || '').toLowerCase();
  const type = requestedType === 'movie' || requestedType === 'series' ? requestedType : null;
  const limit = Math.min(Math.max(Number(req.query?.limit || 8), 1), 20);

  if (normalized.length < 2) return json(res, 200, { ok: true, results: [] });
  if (!process.env.DATABASE_URL) {
    return json(res, 500, { ok: false, error: 'DATABASE_URL não configurada' });
  }

  try {
    const sql = neon(process.env.DATABASE_URL);
    const pattern = `%${normalized}%`;
    const prefix = `${normalized}%`;

    // IMPORTANTE: o driver Neon NÃO compõe fragmentos SQL condicionais.
    // Solução: passar `type` como parâmetro e usar OR lógico no WHERE.
    const rows = await sql`
      SELECT
        s.id, s.media_type, s.title, s.year, s.tmdb_id, s.imdb_id,
        s.poster_url, s.backdrop_url, s.plot, s.genre, s.rating,
        s.variant_count, s.category_count,
        CASE
          WHEN s.normalized_title = ${normalized} THEN 0
          WHEN s.normalized_title LIKE ${prefix} THEN 1
          WHEN s.normalized_title LIKE ${pattern} THEN 2
          ELSE 3
        END AS rank
      FROM catalog_search s
      WHERE s.status = 'active'
        AND s.normalized_title LIKE ${pattern}
        AND (${type}::text IS NULL OR s.media_type = ${type}::text)
      ORDER BY rank,
               s.year DESC NULLS LAST,
               s.title ASC
      LIMIT ${limit}
    `;

    return json(res, 200, {
      ok: true,
      query,
      results: rows.map((row) => ({
        id: row.id,
        media_type: row.media_type,
        title: row.title,
        year: row.year,
        tmdb_id: row.tmdb_id,
        imdb_id: row.imdb_id,
        poster_url: row.poster_url,
        backdrop_url: row.backdrop_url,
        plot: row.plot,
        genre: row.genre,
        rating: row.rating == null ? null : Number(row.rating),
        variant_count: Number(row.variant_count || 0),
        category_count: Number(row.category_count || 0),
        has_tmdb: Number(row.tmdb_id || 0) > 0,
      })),
    });
  } catch (error) {
    console.error('catalogo:', error);
    return json(res, 500, {
      ok: false,
      error: 'Falha ao consultar o catálogo',
    });
  }
}
