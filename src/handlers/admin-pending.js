// src/handlers/admin-pending.js — área "Fila" do admin.
// GET  /api/admin-pending?secret=...  → lista tmdb_pending (a fila do catálogo)
// POST /api/admin-pending?secret=...  → ações num item da fila:
//   { action: 'verify' }   → roda o /api/extract no item e devolve quantas fontes achou (não muda nada)
//   { action: 'process' }  → processa o item agora (mesma lógica do cron: se tiver fonte, entra no catálogo e sai da fila)
//   { action: 'retry' }    → deixa o item elegível de novo no próximo ciclo (zera tries e last_try_at)
//   { action: 'remove' }   → tira o item da fila sem processar
//
// Proteção: mesmo CRON_SECRET do admin-recent/admin-enqueue (Bearer ou ?secret=).

import { getSql } from '../db.js';
import { buscarFontes, processOnePending } from './process-pending.js';

export const config = { runtime: 'nodejs', maxDuration: 30 };

const RETRY_HOURS = Math.min(Math.max(Number(process.env.PENDING_RETRY_HOURS || 24), 1), 24 * 7);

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

function authorized(req) {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  const auth = req.headers.authorization;
  const qs = String(req.query?.secret || '');
  return auth === `Bearer ${expected}` || qs === expected;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (!process.env.CRON_SECRET) {
    return json(res, 500, { ok: false, error: 'CRON_SECRET não configurado' });
  }
  if (!authorized(req)) {
    return json(res, 401, { ok: false, error: 'Não autorizado' });
  }
  if (!req.db) {
    return json(res, 500, { ok: false, error: 'D1 (binding DB) não configurado' });
  }

  const sql = getSql(req.db);

  // ── GET: lista a fila ──────────────────────────────────────────────
  if (req.method === 'GET') {
    const limit = Math.min(Math.max(Number(req.query?.limit || 60), 1), 200);
    const offset = Math.max(Number(req.query?.offset || 0), 0);
    const type = ['movie', 'series'].includes(String(req.query?.type || '')) ? req.query.type : null;
    const q = String(req.query?.q || '').trim().slice(0, 80);
    const qNorm = q
      ? q.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      : null;
    const status = ['elegivel', 'aguardando'].includes(String(req.query?.status || '')) ? req.query.status : null;

    try {
      const rows = await sql`
        SELECT
          tmdb_id, media_type, title, year, tries, last_try_at,
          (last_try_at < NOW() - (${RETRY_HOURS} || ' hours')::interval) AS elegivel,
          (last_try_at + (${RETRY_HOURS} || ' hours')::interval) AS proxima_tentativa
        FROM tmdb_pending
        WHERE (${type}::text IS NULL OR media_type = ${type}::text)
          AND (${qNorm}::text IS NULL OR title ILIKE ('%' || ${q} || '%'))
          AND (${status}::text IS NULL
            OR (${status}::text = 'elegivel' AND last_try_at < NOW() - (${RETRY_HOURS} || ' hours')::interval)
            OR (${status}::text = 'aguardando' AND last_try_at >= NOW() - (${RETRY_HOURS} || ' hours')::interval))
        ORDER BY last_try_at ASC
        LIMIT ${limit} OFFSET ${offset}
      `;

      const [{ total }] = await sql`
        SELECT COUNT(*)::int AS total
        FROM tmdb_pending
        WHERE (${type}::text IS NULL OR media_type = ${type}::text)
          AND (${qNorm}::text IS NULL OR title ILIKE ('%' || ${q} || '%'))
          AND (${status}::text IS NULL
            OR (${status}::text = 'elegivel' AND last_try_at < NOW() - (${RETRY_HOURS} || ' hours')::interval)
            OR (${status}::text = 'aguardando' AND last_try_at >= NOW() - (${RETRY_HOURS} || ' hours')::interval))
      `;

      const resumo = await sql`
        SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(CASE WHEN last_try_at < NOW() - (${RETRY_HOURS} || ' hours')::interval THEN 1 ELSE 0 END),0)::int AS elegiveis,
          COALESCE(SUM(CASE WHEN last_try_at >= NOW() - (${RETRY_HOURS} || ' hours')::interval THEN 1 ELSE 0 END),0)::int AS aguardando,
          COALESCE(SUM(CASE WHEN media_type = 'movie' THEN 1 ELSE 0 END),0)::int AS filmes,
          COALESCE(SUM(CASE WHEN media_type = 'series' THEN 1 ELSE 0 END),0)::int AS series,
          COALESCE(MAX(tries), 0)::int AS max_tentativas
        FROM tmdb_pending
      `;

      return json(res, 200, {
        ok: true,
        total,
        limit,
        offset,
        retry_hours: RETRY_HOURS,
        filtros: { type, q, status },
        resumo: resumo[0] || { total: 0, elegiveis: 0, aguardando: 0, filmes: 0, series: 0, max_tentativas: 0 },
        itens: rows.map((r) => ({
          tmdb_id: r.tmdb_id,
          media_type: r.media_type,
          title: r.title,
          year: r.year,
          tries: r.tries,
          last_try_at: r.last_try_at,
          elegivel: !!r.elegivel,
          proxima_tentativa: r.elegivel ? null : r.proxima_tentativa,
          link_tmdb: `https://www.themoviedb.org/${r.media_type === 'movie' ? 'movie' : 'tv'}/${r.tmdb_id}`,
        })),
      });
    } catch (e) {
      console.error('admin-pending GET:', e);
      return json(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }

  // ── POST: ações num item ───────────────────────────────────────────
  if (req.method === 'POST') {
    const input = { ...req.query, ...readBody(req) };
    const action = String(input.action || '').toLowerCase();
    const tmdbId = Number(input.tmdb_id);
    const mediaType = String(input.media_type || '').toLowerCase();

    if (!['verify', 'process', 'retry', 'remove'].includes(action)) {
      return json(res, 400, { ok: false, error: 'action inválida — use verify, process, retry ou remove' });
    }
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
      return json(res, 400, { ok: false, error: 'tmdb_id inválido' });
    }
    if (mediaType !== 'movie' && mediaType !== 'series') {
      return json(res, 400, { ok: false, error: 'media_type inválido — use "movie" ou "series"' });
    }

    try {
      const [item] = await sql`
        SELECT tmdb_id, media_type, title, year, tries, last_try_at
        FROM tmdb_pending
        WHERE tmdb_id = ${tmdbId} AND media_type = ${mediaType}
        LIMIT 1
      `;
      if (!item) {
        return json(res, 404, { ok: false, error: 'Item não está na fila' });
      }

      // Remover da fila (sem processar)
      if (action === 'remove') {
        await sql`
          DELETE FROM tmdb_pending
          WHERE tmdb_id = ${tmdbId} AND media_type = ${mediaType}
        `;
        return json(res, 200, { ok: true, action: 'remove', tmdb_id: tmdbId, media_type: mediaType, status: 'removido' });
      }

      // Tentar de novo: deixa elegível no próximo ciclo
      if (action === 'retry') {
        await sql`
          UPDATE tmdb_pending
          SET last_try_at = '2000-01-01'::timestamp, tries = 0
          WHERE tmdb_id = ${tmdbId} AND media_type = ${mediaType}
        `;
        return json(res, 200, { ok: true, action: 'retry', tmdb_id: tmdbId, media_type: mediaType, status: 'elegivel_novamente' });
      }

      // Verificar: roda o extract e devolve quantas fontes achou (não muda nada no banco)
      if (action === 'verify') {
        const busca = await buscarFontes(
          { tmdbId: item.tmdb_id, mediaType: item.media_type, title: item.title, year: item.year },
          req.selfFetch
        );
        if (!busca.ok) {
          return json(res, 200, {
            ok: true, action: 'verify', tmdb_id: tmdbId, media_type: mediaType,
            status: 'api_fontes_indisponivel', error: busca.error || `status_${busca.status}`, fontes: 0, provedores: [],
          });
        }
        const provedores = [...new Set(busca.fontes.map((f) => f.provider || f.name || 'fonte'))];
        return json(res, 200, {
          ok: true, action: 'verify', tmdb_id: tmdbId, media_type: mediaType,
          status: busca.fontes.length ? 'tem_fonte' : 'sem_fonte',
          fontes: busca.fontes.length, provedores,
        });
      }

      // Processar agora: mesma lógica do cron para este item
      if (action === 'process') {
        const resultado = await processOnePending({ sql, pendente: item, fetcher: req.selfFetch });
        return json(res, 200, { ok: true, action: 'process', ...resultado });
      }

      return json(res, 400, { ok: false, error: 'action inválida' });
    } catch (e) {
      console.error('admin-pending POST:', e);
      return json(res, 500, { ok: false, error: String(e?.message || e) });
    }
  }

  res.setHeader('Allow', 'GET, POST, OPTIONS');
  return json(res, 405, { ok: false, error: 'Método não permitido' });
}
