// src/db.js — camada D1 (SQLite) do catálogo, substituindo o Neon (Postgres)
// que estourou a cota grátis em 29/12/2026.
//
// Os handlers foram escritos com tagged template `sql\`...\`` do driver Neon.
// Aqui o mesmo formato é traduzido pra SQLite/D1: placeholders ?, casts
// ::tipo removidos, NOW()/CURRENT_DATE, metadata->>'x' e metadata ? 'x'
// viram json_extract, merge de jsonb vira json_patch, ILIKE vira LIKE.
// Queries com unnest/ANY/FILTER foram reescritas nos handlers (loop/IN).
//
// Schema criado na primeira chamada (idempotente). Datas em texto ISO
// 'YYYY-MM-DD HH:MM:SS' (UTC), comparáveis lexicograficamente.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS catalog_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  media_type TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  title TEXT,
  normalized_title TEXT,
  year INTEGER,
  tmdb_id INTEGER,
  imdb_id TEXT,
  poster_url TEXT,
  backdrop_url TEXT,
  plot TEXT,
  cast_text TEXT,
  genre TEXT,
  rating REAL,
  status TEXT NOT NULL DEFAULT 'active',
  source_added_epoch INTEGER,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  metadata TEXT NOT NULL DEFAULT '{}',
  UNIQUE (provider, media_type, provider_key)
);
CREATE INDEX IF NOT EXISTS idx_items_normalized ON catalog_items (normalized_title);
CREATE INDEX IF NOT EXISTS idx_items_first_seen ON catalog_items (first_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_tmdb ON catalog_items (media_type, tmdb_id);
CREATE TABLE IF NOT EXISTS catalog_variants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES catalog_items(id),
  provider TEXT,
  stream_id TEXT,
  category_key TEXT,
  category_name TEXT,
  extension TEXT,
  source_added_epoch INTEGER,
  metadata TEXT NOT NULL DEFAULT '{}',
  UNIQUE (item_id, provider, stream_id)
);
CREATE TABLE IF NOT EXISTS tmdb_pending (
  tmdb_id INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  title TEXT,
  year INTEGER,
  last_try_at TEXT NOT NULL DEFAULT '2000-01-01 00:00:00',
  tries INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 0,
  popularity REAL,
  release_date TEXT,
  PRIMARY KEY (tmdb_id, media_type)
);
CREATE TABLE IF NOT EXISTS catalog_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE VIEW IF NOT EXISTS catalog_search AS
  SELECT i.*,
         COUNT(DISTINCT v.id) AS variant_count,
         COUNT(DISTINCT v.category_key) AS category_count
  FROM catalog_items i
  LEFT JOIN catalog_variants v ON v.item_id = i.id
  GROUP BY i.id;
`;

let schemaReady = null;
export function ensureSchema(db) {
  if (!schemaReady) {
    // db.exec do D1 não aceita statement multilinha; batch de prepares sim.
    const stmts = SCHEMA.split(/;\s*\n/).map((x) => x.trim()).filter(Boolean);
    schemaReady = db.batch(stmts.map((x) => db.prepare(x)))
      .catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

function translate(text) {
  let t = text;
  // merge de jsonb: a.metadata || EXCLUDED.metadata
  t = t.replace(/(\w+)\.metadata\s*\|\|\s*EXCLUDED\.metadata/gi,
    "json_patch(COALESCE($1.metadata,'{}'), excluded.metadata)");
  // metadata ? 'chave'
  t = t.replace(/(\w+)\.metadata\s*\?\s*'(\w+)'/g,
    "json_extract($1.metadata,'$.$2') IS NOT NULL");
  // metadata->>'chave' (com ou sem prefixo de tabela)
  t = t.replace(/(\w+\.)?metadata->>'(\w+)'/g,
    "json_extract($1metadata,'$.$2')");
  // intervalos de horas com parâmetro
  t = t.replace(/NOW\(\)\s*-\s*\(\?\s*\|\|\s*' hours'\)::interval/gi,
    "datetime('now','-' || (?) || ' hours')");
  t = t.replace(/(\w+(?:\.\w+)?)\s*\+\s*\(\?\s*\|\|\s*' hours'\)::interval/gi,
    "datetime($1,'+' || (?) || ' hours')");
  t = t.replace(/EXTRACT\(YEAR FROM CURRENT_DATE\)/gi, "CAST(strftime('%Y','now') AS INTEGER)");
  t = t.replace(/\bNOW\(\)/gi, "datetime('now')");
  t = t.replace(/\bCURRENT_DATE\b/gi, "date('now')");
  t = t.replace(/\bILIKE\b/gi, 'LIKE');
  t = t.replace(/\bGREATEST\(/gi, 'MAX(');
  t = t.replace(/string_agg\(DISTINCT\s+([\w.]+),\s*', '\s+ORDER BY\s+[\w.]+\)/gi,
    'group_concat(DISTINCT $1)');
  // casts do Postgres ::text, ::int, ::timestamp, ::date, ::jsonb, ::bigint[]...
  t = t.replace(/::[a-zA-Z]+(\[\])?/g, '');
  return t;
}

function bindValue(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString().replace('T', ' ').slice(0, 19);
  return v;
}

// Devolve um `sql` tagged-template compatível com o uso dos handlers.
// Retorna array de linhas (SELECT/RETURNING) ou [] (INSERT/UPDATE/DELETE).
export function getSql(db) {
  async function sql(strings, ...values) {
    let text = strings[0];
    for (let i = 0; i < values.length; i++) text += '?' + strings[i + 1];
    if (/^\s*ALTER TABLE/i.test(text)) return []; // schema já nasce completo
    await ensureSchema(db);
    const stmt = db.prepare(translate(text)).bind(...values.map(bindValue));
    const { results } = await stmt.all();
    return results || [];
  }
  // Query crua já em SQLite, pra IN (?,?,...) montado na hora.
  sql.raw = async (text, params = []) => {
    await ensureSchema(db);
    const { results } = await db.prepare(text).bind(...params.map(bindValue)).all();
    return results || [];
  };
  sql.db = db;
  return sql;
}
