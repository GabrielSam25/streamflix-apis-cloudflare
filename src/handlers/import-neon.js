// src/handlers/import-neon.js — importa o catálogo antigo do Neon pro D1.
//
// O Neon estourou a cota grátis em 29/12/2026 e ficou suspenso (402), sem
// export possível. O catálogo migrou pro D1 e está sendo reconstruído pela
// fila, mas o histórico (first_seen_at, variantes, pendentes) só existe no
// Neon. Este handler tenta importar a cada ciclo de sync (throttle de 6h
// via catalog_meta); quando a cota resetar, importa tudo de uma vez,
// preservando a data de entrada mais antiga, e marca neon_import_done.
// Nada é apagado no Neon. Manual: GET /api/import-neon?secret=...&force=1

import { neon } from '@neondatabase/serverless';
import { ensureSchema } from '../db.js';

export const config = { runtime: 'nodejs', maxDuration: 60 };

function json(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

function dt(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return String(v).slice(0, 19).replace('T', ' ');
  return d.toISOString().replace('T', ' ').slice(0, 19);
}
function meta(v) {
  if (!v) return '{}';
  return typeof v === 'string' ? v : JSON.stringify(v);
}
function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export default async function handler(req, res) {
  const expected = process.env.CRON_SECRET;
  const auth = req.headers.authorization;
  const qs = String(req.query?.secret || '');
  if (!expected || (auth !== `Bearer ${expected}` && qs !== expected)) {
    return json(res, 401, { ok: false, error: 'Não autorizado' });
  }
  const db = req.db;
  if (!db) return json(res, 500, { ok: false, error: 'D1 (binding DB) não configurado' });
  if (!process.env.DATABASE_URL) {
    return json(res, 200, { ok: true, status: 'sem_database_url' });
  }
  const force = String(req.query?.force || '') === '1';

  await ensureSchema(db);
  const getMeta = async (k) => {
    const r = await db.prepare('SELECT value FROM catalog_meta WHERE key=?').bind(k).first();
    return r?.value || null;
  };
  const setMeta = (k, v) =>
    db.prepare('INSERT INTO catalog_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .bind(k, v).run();

  if (!force && (await getMeta('neon_import_done'))) {
    return json(res, 200, { ok: true, status: 'ja_importado' });
  }
  const last = await getMeta('neon_import_last_try');
  if (!force && last && Date.now() - Date.parse(last) < 6 * 3600 * 1000) {
    return json(res, 200, { ok: true, status: 'aguardando_proxima_tentativa', ultima: last });
  }
  await setMeta('neon_import_last_try', new Date().toISOString());

  const sql = neon(process.env.DATABASE_URL);
  let items, variants, pending;
  try {
    items = await sql`SELECT * FROM catalog_items`;
    variants = await sql`SELECT * FROM catalog_variants`;
    pending = await sql`SELECT * FROM tmdb_pending`;
  } catch (e) {
    // 402 = cota ainda suspensa; tenta de novo no próximo ciclo.
    return json(res, 200, {
      ok: true, status: 'neon_indisponivel',
      error: String(e?.message || e).slice(0, 200),
    });
  }

  // Itens: upsert por (provider, media_type, provider_key), first_seen_at
  // fica com a data mais antiga entre D1 e Neon.
  const itemStmt = db.prepare(`
    INSERT INTO catalog_items (
      provider, media_type, provider_key, title, normalized_title, year,
      tmdb_id, imdb_id, poster_url, backdrop_url, plot, cast_text, genre,
      rating, status, source_added_epoch, first_seen_at, last_seen_at, metadata
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(provider, media_type, provider_key) DO UPDATE SET
      title=excluded.title, normalized_title=excluded.normalized_title,
      year=excluded.year, tmdb_id=excluded.tmdb_id, imdb_id=excluded.imdb_id,
      poster_url=excluded.poster_url, backdrop_url=excluded.backdrop_url,
      plot=excluded.plot, cast_text=excluded.cast_text, genre=excluded.genre,
      rating=excluded.rating, status=excluded.status,
      first_seen_at=MIN(catalog_items.first_seen_at, excluded.first_seen_at),
      last_seen_at=MAX(catalog_items.last_seen_at, excluded.last_seen_at),
      metadata=json_patch(COALESCE(catalog_items.metadata,'{}'), excluded.metadata)
  `);
  for (let i = 0; i < items.length; i += 50) {
    await db.batch(items.slice(i, i + 50).map((r) => itemStmt.bind(
      r.provider, r.media_type, r.provider_key, r.title, r.normalized_title,
      num(r.year), num(r.tmdb_id), r.imdb_id, r.poster_url, r.backdrop_url,
      r.plot, r.cast_text ?? null, r.genre, num(r.rating),
      r.status || 'active', num(r.source_added_epoch),
      dt(r.first_seen_at) || dt(new Date()), dt(r.last_seen_at) || dt(new Date()),
      meta(r.metadata)
    )));
  }

  // Variantes: remapeia item_id antigo -> id no D1 via provider_key.
  const d1Items = await db.prepare(
    'SELECT id, provider, media_type, provider_key FROM catalog_items'
  ).all().then((r) => r.results || []);
  const newIdByKey = new Map(d1Items.map((r) => [`${r.provider}|${r.media_type}|${r.provider_key}`, r.id]));
  const oldToNew = new Map();
  for (const r of items) {
    const nid = newIdByKey.get(`${r.provider}|${r.media_type}|${r.provider_key}`);
    if (nid) oldToNew.set(String(r.id), nid);
  }
  const varStmt = db.prepare(`
    INSERT INTO catalog_variants (
      item_id, provider, stream_id, category_key, category_name, extension,
      source_added_epoch, metadata
    ) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(item_id, provider, stream_id) DO UPDATE SET
      category_key=excluded.category_key, category_name=excluded.category_name,
      metadata=json_patch(COALESCE(catalog_variants.metadata,'{}'), excluded.metadata)
  `);
  const varRows = variants.filter((v) => oldToNew.has(String(v.item_id)));
  for (let i = 0; i < varRows.length; i += 50) {
    await db.batch(varRows.slice(i, i + 50).map((v) => varStmt.bind(
      oldToNew.get(String(v.item_id)), v.provider, v.stream_id,
      v.category_key, v.category_name, v.extension,
      num(v.source_added_epoch), meta(v.metadata)
    )));
  }

  // Fila: entra sem resetar retry de quem já está no D1.
  const pendStmt = db.prepare(`
    INSERT INTO tmdb_pending (tmdb_id, media_type, title, year, last_try_at, tries, priority, popularity, release_date)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tmdb_id, media_type) DO UPDATE SET
      priority=MAX(tmdb_pending.priority, excluded.priority),
      title=COALESCE(tmdb_pending.title, excluded.title),
      year=COALESCE(tmdb_pending.year, excluded.year)
  `);
  for (let i = 0; i < pending.length; i += 50) {
    await db.batch(pending.slice(i, i + 50).map((p) => pendStmt.bind(
      num(p.tmdb_id), p.media_type, p.title, num(p.year),
      dt(p.last_try_at) || '2000-01-01 00:00:00', num(p.tries) || 0,
      num(p.priority) || 0, num(p.popularity),
      p.release_date ? String(p.release_date).slice(0, 10) : null
    )));
  }

  await setMeta('neon_import_done', new Date().toISOString());
  return json(res, 200, {
    ok: true, status: 'importado',
    itens: items.length, variantes: varRows.length, pendentes: pending.length,
  });
}
