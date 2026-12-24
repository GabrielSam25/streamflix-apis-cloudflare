import { neon } from '@neondatabase/serverless';
import { invokeHandler } from '../adapter.js';
import extractHandler from './extract.js';

export const config = { runtime: 'nodejs', maxDuration: 30 };

// O extract é chamado EM-PROCESSO (invokeHandler), não por fetch() na URL
// pública do próprio Worker: o subrequest HTTP para o workers.dev do
// próprio Worker devolvia 404 sistemático (e 530 quando a var estava com
// o placeholder), mesmo com a rota respondendo 200 de fora.
// Quantos pendentes processar por execução. Mantenha baixo por causa dos 30s da Vercel.
const BATCH_SIZE = Math.min(Math.max(Number(process.env.PENDING_BATCH_SIZE || 4), 1), 10);

// Quantas horas esperar antes de tentar de novo um título que não foi encontrado.
const RETRY_HOURS = Math.min(Math.max(Number(process.env.PENDING_RETRY_HOURS || 24), 1), 24 * 7);

// Timeout por chamada à API de fontes (deve ficar bem abaixo do maxDuration).
const FONTES_TIMEOUT_MS = Number(process.env.FONTES_TIMEOUT_MS || 18000);

function normalize(value = '') {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return null; }
}

/**
 * Chama a API multi-provedores (/extract) e devolve um array de fontes válidas.
 * A API retorna `servers` e `streams` (iguais) — escolhemos `servers`.
 */
export async function buscarFontes({ tmdbId, mediaType, title, year, runtime }, fetcher) {
  const type = mediaType === 'movie' ? 'movie' : 'tv';
  const params = new URLSearchParams();
  params.set('type', type);
  if (tmdbId) params.set('tmdb', String(tmdbId));
  if (title) params.set('title', title);
  if (year) params.set('year', String(year));
  if (runtime) params.set('runtime_min', String(runtime));
  // Limita o tempo de resposta da API para caber no orçamento da Vercel.
  // early_ms baixo + deadline curto: prioriza o que já está pronto.
  params.set('early_ms', '6000');
  params.set('deadline', '15000');
  params.set('order', 'arrival');

  // Como chamar o extract:
  // 1) Via service binding (fetcher): cada chamada é uma invocação
  //    separada do Worker, com seu próprio orçamento de 50 subrequests —
  //    sem ele, o extract em-processo somava com as queries Neon e
  //    estourava "Too many subrequests" no mesmo invocation.
  // 2) Sem binding (ex.: Vercel): em-processo via invokeHandler.
  const url = `https://internal/api/extract?${params.toString()}`;
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'AbortError' })), FONTES_TIMEOUT_MS)
  );
  try {
    const r = await Promise.race([
      fetcher && typeof fetcher.fetch === 'function'
        ? fetcher.fetch(new Request(url))
        : invokeHandler(extractHandler, new Request(url), {}, null),
      timeout,
    ]);
    if (!r.ok) {
      return { ok: false, status: r.status, error: `http_${r.status}`, fontes: [] };
    }
    const data = await r.json();
    const fontes = Array.isArray(data?.servers) ? data.servers : (Array.isArray(data?.streams) ? data.streams : []);
    // Filtra só fontes que tenham URL http(s) válida
    const validas = fontes.filter((f) => typeof f?.url === 'string' && /^https?:\/\//i.test(f.url));
    return { ok: true, status: r.status, fontes: validas, raw: data };
  } catch (e) {
    return { ok: false, status: 0, error: e.name === 'AbortError' ? 'timeout' : String(e?.message || e), fontes: [] };
  }
}

/**
 * Busca metadados completos no TMDB para enriquecer o INSERT.
 * (você pode pular se já tiver tudo na tmdb_pending — mas sinopse/poster não vêm no discover)
 */
async function buscarDetalhesTmdb(tmdbId, mediaType) {
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return null;
  const kind = mediaType === 'movie' ? 'movie' : 'tv';
  const headers = tmdbKey.startsWith('eyJ') ? { Authorization: `Bearer ${tmdbKey}` } : {};
  const keyQ = tmdbKey.startsWith('eyJ') ? '' : `&api_key=${encodeURIComponent(tmdbKey)}`;
  const url = `https://api.themoviedb.org/3/${kind}/${tmdbId}?language=pt-BR&append_to_response=external_ids,credits${keyQ}`;
  try {
    const r = await fetch(url, { headers });
    if (!r.ok) return null;
    const d = await r.json();
    return {
      title: d.title || d.name || null,
      original_title: d.original_title || d.original_name || null,
      year: Number((d.release_date || d.first_air_date || '').slice(0, 4)) || null,
      imdb_id: d.external_ids?.imdb_id || d.imdb_id || null,
      poster_url: d.poster_path ? `https://image.tmdb.org/t/p/w500${d.poster_path}` : null,
      backdrop_url: d.backdrop_path ? `https://image.tmdb.org/t/p/w1280${d.backdrop_path}` : null,
      plot: d.overview || null,
      genre: Array.isArray(d.genres) ? d.genres.map((g) => g.name).join(', ') : null,
      rating: d.vote_average ?? null,
      cast_text: Array.isArray(d.credits?.cast)
        ? d.credits.cast.slice(0, 8).map((c) => c.name).join(', ')
        : null,
      runtime: d.runtime || null,
      release_date: d.release_date || d.first_air_date || null,
    };
  } catch {
    return null;
  }
}

/**
 * Processa UM pendente (mesma logica do cron): busca fontes, se achar
 * insere no catalogo e tira da fila; se nao achar, marca retry.
 * Exportada para o admin-pending ("Processar agora" de um item).
 * Devolve o mesmo objeto de resultado que o cron coloca em `resultados`.
 */
function hojeSP() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

export async function processOnePending({ sql, pendente, fetcher }) {
  try {
    // Metadados primeiro: estreia futura fica segurada na fila até a data
    // (fonte antes da estreia é match errado ou cam rotulado), e o
    // runtime vai pro extract conferir a duração da fonte (±10%).
    const detalhes = await buscarDetalhesTmdb(pendente.tmdb_id, pendente.media_type);
    const releaseDate = detalhes?.release_date
      || (pendente.release_date ? String(pendente.release_date).slice(0, 10) : null);
    if (releaseDate && releaseDate > hojeSP()) {
      await sql`
        UPDATE tmdb_pending
        SET last_try_at = ${releaseDate}::timestamp, release_date = ${releaseDate}::date
        WHERE tmdb_id = ${pendente.tmdb_id} AND media_type = ${pendente.media_type}
      `;
      return { tmdb_id: pendente.tmdb_id, status: 'aguardando_estreia', release_date: releaseDate };
    }
    // 2. Chama a API de fontes
    const busca = await buscarFontes(
      {
        tmdbId: pendente.tmdb_id,
        mediaType: pendente.media_type,
        title: pendente.title,
        year: pendente.year,
        runtime: pendente.media_type === 'movie' ? detalhes?.runtime : null,
      },
      fetcher
    );

    // 2.1 API indisponível → não pune, tenta de novo no próximo ciclo
    if (!busca.ok) {
      return {
        tmdb_id: pendente.tmdb_id,
        status: 'api_fontes_indisponivel',
        error: busca.error || `status_${busca.status}`,
      };
    }

    // 2.2 Nenhuma fonte encontrada → bloqueia por RETRY_HOURS
    if (!busca.fontes.length) {
      await sql`
        UPDATE tmdb_pending
        SET last_try_at = NOW(), tries = tries + 1
        WHERE tmdb_id = ${pendente.tmdb_id} AND media_type = ${pendente.media_type}
      `;
      return {
        tmdb_id: pendente.tmdb_id,
        status: 'nao_encontrado',
        retry_em_horas: RETRY_HOURS,
      };
    }

    // 2.3 Tem fonte válida (match estrito + duração conferida no extract)
    const title = detalhes?.title || pendente.title || `TMDB ${pendente.tmdb_id}`;
    const normalizedTitle = normalize(title);
    const provider = 'hypetv'; // provider padrão do seu schema; ajuste se quiser outro
    // provider_key: usa o tmdb_id + media_type para garantir unicidade
    // (UNIQUE em catalog_items é provider+media_type+provider_key)
    const providerKey = `tmdb-${pendente.media_type}-${pendente.tmdb_id}`;
    const sourceAddedEpoch = Math.floor(Date.now() / 1000);

    // 3. INSERT em catalog_items com ON CONFLICT na UNIQUE real
    const [item] = await sql`
      INSERT INTO catalog_items (
        provider, media_type, provider_key,
        title, normalized_title, year,
        tmdb_id, imdb_id,
        poster_url, backdrop_url, plot, cast_text, genre, rating,
        status, source_added_epoch, metadata
      ) VALUES (
        ${provider}, ${pendente.media_type}, ${providerKey},
        ${title}, ${normalizedTitle}, ${detalhes?.year || pendente.year || null},
        ${pendente.tmdb_id}, ${detalhes?.imdb_id || null},
        ${detalhes?.poster_url || null}, ${detalhes?.backdrop_url || null},
        ${detalhes?.plot || null}, ${detalhes?.cast_text || null},
        ${detalhes?.genre || null}, ${detalhes?.rating ?? null},
        'active', ${sourceAddedEpoch},
        ${JSON.stringify({
          tmdb_synced_at: new Date().toISOString(),
          fontes_api: 'extract',
          release_date: releaseDate,
          runtime_min: detalhes?.runtime || null,
        })}::jsonb
      )
      ON CONFLICT (provider, media_type, provider_key) DO UPDATE SET
        title        = EXCLUDED.title,
        year         = EXCLUDED.year,
        tmdb_id      = EXCLUDED.tmdb_id,
        imdb_id      = EXCLUDED.imdb_id,
        poster_url   = EXCLUDED.poster_url,
        backdrop_url = EXCLUDED.backdrop_url,
        plot         = EXCLUDED.plot,
        cast_text    = EXCLUDED.cast_text,
        genre        = EXCLUDED.genre,
        rating       = EXCLUDED.rating,
        last_seen_at = NOW(),
        metadata     = catalog_items.metadata || EXCLUDED.metadata
      RETURNING id
    `;

    // 4. INSERT em catalog_variants (uma linha por fonte encontrada)
    //    O UNIQUE é (item_id, provider, stream_id), então a mesma fonte pode
    //    aparecer múltiplas vezes no mesmo item sem conflito.
    for (const fonte of busca.fontes) {
      // stream_id: usa a URL (mais estável). Se sua fonte tiver ID próprio, use.
      const streamId = hostOf(fonte.url) ? fonte.url : String(fonte.url).slice(0, 500);
      await sql`
        INSERT INTO catalog_variants (
          item_id, provider, stream_id,
          category_key, category_name, extension,
          source_added_epoch, metadata
        ) VALUES (
          ${item.id}, ${fonte.provider || provider}, ${streamId},
          ${fonte.kind || null}, ${fonte.name || null}, ${fonte.kind || null},
          ${sourceAddedEpoch},
          ${JSON.stringify({
            quality: fonte.quality || null,
            dub: !!fonte.dub,
            original_url: fonte.originalUrl || fonte.url,
          })}::jsonb
        )
        ON CONFLICT (item_id, provider, stream_id) DO UPDATE SET
          category_key  = EXCLUDED.category_key,
          category_name = EXCLUDED.category_name,
          metadata      = catalog_variants.metadata || EXCLUDED.metadata
      `;
    }

    // 5. Remove da fila — foi para o catálogo
    await sql`
      DELETE FROM tmdb_pending
      WHERE tmdb_id = ${pendente.tmdb_id} AND media_type = ${pendente.media_type}
    `;

    return {
      tmdb_id: pendente.tmdb_id,
      status: 'inserido',
      item_id: item.id,
      fontes: busca.fontes.length,
    };
  } catch (err) {
    console.error('process-pending:', pendente.tmdb_id, err);
    // Erro no INSERT/UPDATE: NÃO marca last_try_at (tenta de novo no próximo ciclo)
    return {
      tmdb_id: pendente.tmdb_id,
      status: 'erro',
      error: String(err?.message || err).slice(0, 200),
    };
  }
}

export default async function handler(req, res) {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ ok: false, error: 'Não autorizado' });
  }
  if (!process.env.DATABASE_URL) {
    return res.status(500).json({ ok: false, error: 'DATABASE_URL não configurada' });
  }

  const sql = neon(process.env.DATABASE_URL);
  const t0 = Date.now();
  const resultados = [];

  // 1. Pega N pendentes elegíveis. Retry curto no começo (fonte de
  // lançamento costuma aparecer horas depois, não 24h): 2h, 6h, 12h e só
  // então RETRY_HOURS. Ordem por prioridade (lançamento recente/popular
  // primeiro) — antes era last_try_at ASC, ou seja, o pendente velho sem
  // fonte furava na frente de toda estreia.
  await sql`ALTER TABLE tmdb_pending
    ADD COLUMN IF NOT EXISTS priority int NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS popularity real,
    ADD COLUMN IF NOT EXISTS release_date date`;
  const pendentes = await sql`
    SELECT tmdb_id, media_type, title, year, tries, priority, release_date
    FROM tmdb_pending
    WHERE last_try_at < NOW() - (CASE
        WHEN tries <= 0 THEN 0
        WHEN tries = 1 THEN 2
        WHEN tries = 2 THEN 6
        WHEN tries = 3 THEN 12
        ELSE ${RETRY_HOURS}
      END || ' hours')::interval
    ORDER BY priority DESC, release_date DESC NULLS LAST,
             popularity DESC NULLS LAST, last_try_at ASC
    LIMIT ${BATCH_SIZE}
  `;

  for (const pendente of pendentes) {
    // Respeita o tempo restante da função (30s). Se já passou de 25s, para aqui
    // e deixa o resto para a próxima execução do cron.
    if (Date.now() - t0 > 25000) {
      resultados.push({ tmdb_id: pendente.tmdb_id, status: 'adiado_por_tempo' });
      break;
    }
    resultados.push(await processOnePending({ sql, pendente, fetcher: req.selfFetch }));
  }

  // Varredura: item já no catálogo sem release_date no metadata ganha a
  // data real do TMDB (20 por rodada, só ano corrente pra frente, onde
  // estreia futura é possível). O /api/novos esconde quem ainda não
  // estreou; nada é apagado do catálogo.
  let varredura = 0;
  try {
    const semData = await sql`
      SELECT id, tmdb_id, media_type FROM catalog_items
      WHERE status = 'active' AND tmdb_id IS NOT NULL
        AND year >= EXTRACT(YEAR FROM CURRENT_DATE)::int
        AND (metadata->>'release_date') IS NULL
      ORDER BY first_seen_at DESC
      LIMIT 20
    `;
    const marcados = [];
    for (const item of semData) {
      const det = await buscarDetalhesTmdb(item.tmdb_id, item.media_type);
      if (det?.release_date) marcados.push({ id: item.id, release_date: det.release_date, runtime_min: det.runtime || null });
    }
    if (marcados.length) {
      await sql`
        UPDATE catalog_items i
        SET metadata = i.metadata || jsonb_build_object('release_date', m.release_date, 'runtime_min', m.runtime_min)
        FROM unnest(${marcados.map((m) => m.id)}::bigint[], ${marcados.map((m) => m.release_date)}::text[], ${marcados.map((m) => m.runtime_min)}::int[])
          AS m(id, release_date, runtime_min)
        WHERE i.id = m.id
      `;
      varredura = marcados.length;
    }
  } catch (e) { console.error('varredura release_date:', e); }

  return res.status(200).json({
    ok: true,
    varredura_release_date: varredura,
    processados: resultados.length,
    batch_size: BATCH_SIZE,
    retry_hours: RETRY_HOURS,
    elapsed_ms: Date.now() - t0,
    resultados,
  });
}
