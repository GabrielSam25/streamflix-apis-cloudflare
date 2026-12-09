// GET /api/tmdb-tipo?tmdb=<id>
// Descobre se um TMDB id e filme ou serie (e o titulo/ano), pra o admin nao
// buscar o tipo errado. O admin deixa o tipo padrao em "Filme" quando o usuario
// digita o TMDB manualmente; se for serie (ex.: Rauls 336108), a busca voltava
// 0 fontes porque o extract procurava um filme que nao existe.
// Publico (nao usa secret) — so devolve tipo/titulo/ano, nada sensivel.
export const config = { runtime: 'nodejs', maxDuration: 15 };

function yearOf(dateStr) {
  const m = String(dateStr || '').match(/\b(19\d\d|20\d\d)\b/);
  return m ? Number(m[1]) : null;
}

export default async function handler(req, res) {
  const tmdb = String(req.query?.tmdb || '').trim();
  if (!/^\d+$/.test(tmdb)) {
    return res.status(400).json({ ok: false, error: 'tmdb invalido' });
  }
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) {
    return res.status(500).json({ ok: false, error: 'TMDB_API_KEY nao configurada' });
  }
  const headers = tmdbKey.startsWith('eyJ') ? { Authorization: `Bearer ${tmdbKey}` } : {};
  const keyQ = tmdbKey.startsWith('eyJ') ? '' : `&api_key=${encodeURIComponent(tmdbKey)}`;

  // Tenta serie primeiro (o caso que mais confundia), depois filme.
  for (const kind of ['tv', 'movie']) {
    try {
      const r = await fetch(`https://api.themoviedb.org/3/${kind}/${tmdb}?language=pt-BR${keyQ}`, { headers });
      if (!r.ok) continue;
      const d = await r.json();
      return res.status(200).json({
        ok: true,
        tmdb_id: Number(tmdb),
        media_type: kind === 'tv' ? 'series' : 'movie',
        title: d.title || d.name || null,
        year: yearOf(d.release_date || d.first_air_date),
      });
    } catch { /* tenta o proximo tipo */ }
  }
  return res.status(404).json({ ok: false, error: 'TMDB nao encontrado como filme nem serie' });
}
