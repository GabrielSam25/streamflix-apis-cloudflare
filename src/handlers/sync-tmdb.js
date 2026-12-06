import { neon } from '@neondatabase/serverless';

export const config = { runtime: 'nodejs', maxDuration: 30 };

function yearOf(dateStr) {
  const m = String(dateStr || '').match(/\b(19\d\d|20\d\d)\b/);
  return m ? Number(m[1]) : null;
}

export default async function handler(req, res) {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ ok: false, error: 'Não autorizado' });
  }
  if (!process.env.DATABASE_URL) {
    return res.status(500).json({ ok: false, error: 'DATABASE_URL não configurada' });
  }

  const sql = neon(process.env.DATABASE_URL);
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) {
    return res.status(500).json({ ok: false, error: 'TMDB_API_KEY não configurada' });
  }

  // Janela: últimos 7 dias (pode forçar ?days=N)
  const days = Math.min(Math.max(Number(req.query?.days || 7), 1), 30);
  const hoje = new Date().toISOString().split('T')[0];
  const desde = new Date(Date.now() - days * 86400000).toISOString().split('T')[0];

  const headers = tmdbKey.startsWith('eyJ')
    ? { Authorization: `Bearer ${tmdbKey}` }
    : {};
  const keyQ = tmdbKey.startsWith('eyJ') ? '' : `&api_key=${encodeURIComponent(tmdbKey)}`;

  async function discover(kind, extra) {
    const url = `https://api.themoviedb.org/3/discover/${kind}?language=pt-BR&vote_count.gte=3&${extra}${keyQ}`;
    const r = await fetch(url, { headers });
    if (!r.ok) return [];
    const data = await r.json();
    return (data.results || []).map((item) => ({
      tmdb_id: item.id,
      media_type: kind === 'movie' ? 'movie' : 'series',
      title: item.title || item.name || null,
      year: yearOf(item.release_date || item.first_air_date),
    }));
  }

  const [filmes, series] = await Promise.all([
    discover('movie', `primary_release_date.gte=${desde}&primary_release_date.lte=${hoje}`),
    discover('tv', `air_date.gte=${desde}&air_date.lte=${hoje}`),
  ]);

  const todos = [...filmes, ...series];
  if (!todos.length) {
    return res.status(200).json({ ok: true, descobertos: 0, enfileirados: 0 });
  }

  // Verifica existentes direto em catalog_items (não na View)
  const idsFilmes = filmes.map((x) => x.tmdb_id);
  const idsSeries = series.map((x) => x.tmdb_id);

  const [exF, exS] = await Promise.all([
    idsFilmes.length
      ? sql`SELECT tmdb_id FROM catalog_items WHERE media_type='movie' AND tmdb_id = ANY(${idsFilmes}::bigint[])`
      : [],
    idsSeries.length
      ? sql`SELECT tmdb_id FROM catalog_items WHERE media_type='series' AND tmdb_id = ANY(${idsSeries}::bigint[])`
      : [],
  ]);

  const jaTenho = new Set([
    ...exF.map((r) => `movie:${r.tmdb_id}`),
    ...exS.map((r) => `series:${r.tmdb_id}`),
  ]);

  const faltantes = todos.filter((t) => !jaTenho.has(`${t.media_type}:${t.tmdb_id}`));
  if (!faltantes.length) {
    return res.status(200).json({
      ok: true,
      descobertos: todos.length,
      existentes: jaTenho.size,
      enfileirados: 0,
    });
  }

  // Enfileira sem duplicar
  await sql`
    INSERT INTO tmdb_pending (tmdb_id, media_type, title, year)
    SELECT * FROM unnest(
      ${faltantes.map((f) => f.tmdb_id)}::bigint[],
      ${faltantes.map((f) => f.media_type)}::text[],
      ${faltantes.map((f) => f.title)}::text[],
      ${faltantes.map((f) => f.year)}::int[]
    )
    ON CONFLICT (tmdb_id, media_type) DO NOTHING
  `;

  return res.status(200).json({
    ok: true,
    descobertos: todos.length,
    existentes: jaTenho.size,
    enfileirados: faltantes.length,
  });
}
