import { neon } from '@neondatabase/serverless';

export const config = { runtime: 'nodejs', maxDuration: 30 };

function yearOf(dateStr) {
  const m = String(dateStr || '').match(/\b(19\d\d|20\d\d)\b/);
  return m ? Number(m[1]) : null;
}
function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString().split('T')[0];
}

// Descoberta de lançamentos (2026-12-24): antes era só primary_release/air_date
// dos últimos 7 dias, página 1, vote_count>=3 — lançamento digital/streaming
// de filme que estreou no cinema semanas antes nunca aparecia, estreia sem
// voto ainda ficava de fora e a página 2+ era ignorada. Agora: janela de
// 45 dias por release_date (qualquer tipo: cinema, digital, físico, TV),
// trending da semana e séries no ar, 2 páginas, com prioridade por
// recência + popularidade gravada na fila pro process-pending furar a fila
// com lançamento em vez de processar o pendente mais antigo primeiro.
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

  const days = Math.min(Math.max(Number(req.query?.days || 45), 7), 90);
  const hoje = isoDaysAgo(0);
  const desde = isoDaysAgo(days);
  const desde14 = isoDaysAgo(14);

  const headers = tmdbKey.startsWith('eyJ') ? { Authorization: `Bearer ${tmdbKey}` } : {};
  const keyQ = tmdbKey.startsWith('eyJ') ? '' : `&api_key=${tmdbKey}`;

  async function tmdbList(path) {
    try {
      const r = await fetch(`https://api.themoviedb.org/3${path}${path.includes('?') ? '&' : '?'}language=pt-BR${keyQ}`, { headers });
      if (!r.ok) return [];
      const data = await r.json();
      return data.results || [];
    } catch { return []; }
  }

  function normalize(item, mediaType, bonus) {
    const release = item.release_date || item.first_air_date || null;
    const ageDays = release ? Math.max(0, (Date.now() - Date.parse(release)) / 86400000) : 999;
    const popularity = Number(item.popularity || 0);
    // Prioridade: estreia recente e popular fura a fila.
    const futuro = release && release > hoje;
    const priority = futuro ? 5 : Math.round(
      (ageDays <= 7 ? 60 : ageDays <= 14 ? 45 : ageDays <= 45 ? 30 : 10) +
      Math.min(40, Math.log10(popularity + 1) * 18) + bonus
    );
    return {
      tmdb_id: item.id,
      media_type: mediaType,
      title: item.title || item.name || null,
      year: yearOf(release),
      release_date: /^\d{4}-\d{2}-\d{2}$/.test(release || '') ? release : null,
      popularity,
      vote_count: Number(item.vote_count || 0),
      priority,
    };
  }

  const lists = await Promise.all([
    // Filmes: qualquer lançamento (incl. digital) na janela, 2 páginas
    tmdbList(`/discover/movie?sort_by=popularity.desc&release_date.gte=${desde}&release_date.lte=${hoje}&page=1`),
    tmdbList(`/discover/movie?sort_by=popularity.desc&release_date.gte=${desde}&release_date.lte=${hoje}&page=2`),
    // Filmes em alta na semana (pega estreia que bombou fora da janela)
    tmdbList(`/trending/movie/week?page=1`),
    // Séries: episódio no ar nos últimos 14 dias + estreia nos 45
    tmdbList(`/discover/tv?sort_by=popularity.desc&air_date.gte=${desde14}&air_date.lte=${hoje}&page=1`),
    tmdbList(`/discover/tv?sort_by=popularity.desc&air_date.gte=${desde14}&air_date.lte=${hoje}&page=2`),
    tmdbList(`/discover/tv?sort_by=popularity.desc&first_air_date.gte=${desde}&first_air_date.lte=${hoje}&page=1`),
    tmdbList(`/trending/tv/week?page=1`),
  ]);

  const byKey = new Map();
  const add = (items, type, bonus) => {
    for (const item of items) {
      if (!item?.id || !item.poster_path) continue;
      const n = normalize(item, type, bonus);
      // Sem voto nenhum E sem popularidade = ruído que só entope a fila.
      if (n.vote_count < 1 && n.popularity < 2) continue;
      const key = `${type}:${n.tmdb_id}`;
      const prev = byKey.get(key);
      if (!prev || n.priority > prev.priority) byKey.set(key, n);
    }
  };
  add(lists[0], 'movie', 0); add(lists[1], 'movie', 0); add(lists[2], 'movie', 20);
  add(lists[3], 'series', 0); add(lists[4], 'series', 0); add(lists[5], 'series', 10); add(lists[6], 'series', 20);

  const todos = [...byKey.values()].sort((a, b) => b.priority - a.priority).slice(0, 80);
  if (!todos.length) return res.status(200).json({ ok: true, descobertos: 0, enfileirados: 0 });

  // Colunas de prioridade (idempotente; fila antiga ganha default 0)
  await sql`ALTER TABLE tmdb_pending
    ADD COLUMN IF NOT EXISTS priority int NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS popularity real,
    ADD COLUMN IF NOT EXISTS release_date date`;

  const idsFilmes = todos.filter((t) => t.media_type === 'movie').map((t) => t.tmdb_id);
  const idsSeries = todos.filter((t) => t.media_type === 'series').map((t) => t.tmdb_id);
  const [exF, exS] = await Promise.all([
    idsFilmes.length ? sql`SELECT tmdb_id FROM catalog_items WHERE media_type='movie' AND tmdb_id = ANY(${idsFilmes}::bigint[])` : [],
    idsSeries.length ? sql`SELECT tmdb_id FROM catalog_items WHERE media_type='series' AND tmdb_id = ANY(${idsSeries}::bigint[])` : [],
  ]);
  const jaTenho = new Set([...exF.map((r) => `movie:${r.tmdb_id}`), ...exS.map((r) => `series:${r.tmdb_id}`)]);
  const faltantes = todos.filter((t) => !jaTenho.has(`${t.media_type}:${t.tmdb_id}`));
  if (!faltantes.length) {
    return res.status(200).json({ ok: true, descobertos: todos.length, existentes: jaTenho.size, enfileirados: 0 });
  }

  // Novo na fila entra JÁ elegível (last_try_at no passado, igual ao
  // admin-enqueue) — sem isso dependia do default da coluna. Quem já estava
  // na fila só ganha prioridade/popularidade novas, sem resetar o retry.
  await sql`
    INSERT INTO tmdb_pending (tmdb_id, media_type, title, year, last_try_at, tries, priority, popularity, release_date)
    SELECT * FROM unnest(
      ${faltantes.map((f) => f.tmdb_id)}::bigint[],
      ${faltantes.map((f) => f.media_type)}::text[],
      ${faltantes.map((f) => f.title)}::text[],
      ${faltantes.map((f) => f.year)}::int[],
      ${faltantes.map((f) => (f.release_date && f.release_date > hoje ? f.release_date : '2000-01-01'))}::timestamp[],
      ${faltantes.map(() => 0)}::int[],
      ${faltantes.map((f) => f.priority)}::int[],
      ${faltantes.map((f) => f.popularity)}::real[],
      ${faltantes.map((f) => f.release_date)}::date[]
    )
    ON CONFLICT (tmdb_id, media_type) DO UPDATE SET
      priority = GREATEST(tmdb_pending.priority, EXCLUDED.priority),
      popularity = EXCLUDED.popularity,
      release_date = COALESCE(EXCLUDED.release_date, tmdb_pending.release_date),
      title = COALESCE(tmdb_pending.title, EXCLUDED.title),
      year = COALESCE(tmdb_pending.year, EXCLUDED.year)
  `;

  return res.status(200).json({
    ok: true,
    descobertos: todos.length,
    existentes: jaTenho.size,
    enfileirados: faltantes.length,
    topo: faltantes.slice(0, 5).map((f) => ({ title: f.title, media_type: f.media_type, priority: f.priority })),
  });
}
