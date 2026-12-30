// src/index.js — roteador Cloudflare Workers para o projeto testar.
//
// Rotas /api/* chamam os handlers originais (estilo Vercel) através do
// adaptador em ./adapter.js. Arquivos estáticos (admin.html, sw.js) são
// servidos por Workers Static Assets (public/). O cron (scheduled) chama
// sync-tmdb e process-pending internamente.

import { invokeHandler } from './adapter.js';
import extractHandler from './handlers/extract.js';
import liveHandler from './handlers/live.js';
import catalogoHandler from './handlers/catalogo.js';
import proxyHandler from './handlers/proxy.js';
import syncTmdbHandler from './handlers/sync-tmdb.js';
import processPendingHandler from './handlers/process-pending.js';
import adminRecentHandler from './handlers/admin-recent.js';
import novosHandler from './handlers/novos.js';
import adminEnqueueHandler from './handlers/admin-enqueue.js';
import adminPendingHandler from './handlers/admin-pending.js';
import pushSubscribeHandler from './handlers/push-subscribe.js';
import tmdbTipoHandler from './handlers/tmdb-tipo.js';
import importNeonHandler from './handlers/import-neon.js';
import catalogoStatusHandler from './handlers/catalogo-status.js';

const ROUTES = {
  '/api/extract': extractHandler,
  '/api/catalogo': catalogoHandler,
  '/api/proxy': proxyHandler,
  '/api/live': liveHandler,          // <-- adicione esta linha
  '/api/sync-tmdb': syncTmdbHandler,
  '/api/process-pending': processPendingHandler,
  '/api/admin-recent': adminRecentHandler,
  '/api/novos': novosHandler,
  '/api/admin-enqueue': adminEnqueueHandler,
  '/api/admin-pending': adminPendingHandler,
  '/api/push-subscribe': pushSubscribeHandler,
  '/api/tmdb-tipo': tmdbTipoHandler,
  '/api/import-neon': importNeonHandler,
  '/api/catalogo-status': catalogoStatusHandler,
};

// Headers CORS do vercel.json original — garantidos em toda resposta /api/*
// (os handlers já setam parte deles; aqui só preenchemos o que faltar).
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
};

function withCors(response) {
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
}

// Despacha um Request para uma rota /api/* e devolve a Response.
async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const handler = ROUTES[url.pathname];
  if (!handler) {
    return withCors(
      new Response(JSON.stringify({ ok: false, error: 'Rota não encontrada' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    );
  }
  // process-pending e admin-pending chamam o /api/extract do próprio Worker;
  // sem isso ele chamaria a URL antiga da Vercel (ver o patch em
  // handlers/process-pending.js). Precedência: FONTES_API_BASE (essencial no
  // cron, que não tem origem de pedido) e, sem ela, a origem do pedido HTTP.
  const extra = { db: env.DB };
  if (handler === processPendingHandler || handler === adminPendingHandler) {
    extra.fontesBase = env.FONTES_API_BASE || url.origin;
    extra.selfFetch = env.SELF;
  }
  const response = await invokeHandler(handler, request, env, ctx, extra);
  return withCors(response);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      return Response.redirect(new URL('/admin.html', url), 302);
    }

    if (url.pathname.startsWith('/api/')) {
      // api/sw.js: o service worker é um asset estático (public/sw.js).
      // O admin.html não o referencia hoje (o registro vive no site
      // principal), mas a rota existia na Vercel e é mantida como alias.
      if (url.pathname === '/api/sw.js') {
        if (env.ASSETS) {
          const asset = await env.ASSETS.fetch(new Request(new URL('/sw.js', url), request));
          const headers = new Headers(asset.headers);
          headers.set('Content-Type', 'application/javascript; charset=utf-8');
          return new Response(asset.body, { status: asset.status, headers });
        }
        return new Response('sw.js indisponível', { status: 404 });
      }
      return handleApi(request, env, ctx);
    }

    // Qualquer outro caminho: tenta servir um asset estático (admin.html,
    // sw.js). Se não houver asset, 404.
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Não encontrado', { status: 404 });
  },

  // Cron (ver wrangler.toml [[triggers]]). O event.cron traz a expressão
  // que disparou: "0 */6 * * *" -> sync-tmdb; "*/10 * * * *" -> process-pending.
  // Os endpoints HTTP com ?secret= continuam funcionando, então o cron
  // externo antigo não quebra — o trigger é adicional.
  async scheduled(event, env, ctx) {
    const cron = event.cron || '';
    const jobs = [];
    if (cron === '0 */6 * * *') jobs.push('/api/import-neon', '/api/sync-tmdb');
    else if (cron === '*/10 * * * *') {
      // Reconstrução pós-migração D1: catálogo ainda pequeno -> sync antes
      // de processar, pra fila nunca ficar vazia esperando o ciclo de 6h.
      let total = 0;
      try {
        const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM catalog_items').first();
        total = r?.n || 0;
      } catch { /* schema ainda não criado: trata como vazio */ }
      if (total < 50) jobs.push('/api/import-neon', '/api/sync-tmdb');
      jobs.push('/api/process-pending');
    }
    else jobs.push('/api/sync-tmdb', '/api/process-pending');

    const run = (async () => {
      for (const path of jobs) {
        try {
          const req = new Request(`https://internal${path}`, {
            headers: { Authorization: `Bearer ${env.CRON_SECRET || ''}` },
          });
          const res = await handleApi(req, env, ctx);
          // Consome o corpo para garantir que o handler rodou até o fim.
          await res.text().catch(() => {});
          console.log(`[cron ${cron}] ${path} -> ${res.status}`);
        } catch (e) {
          console.error(`[cron ${cron}] ${path} erro:`, e);
        }
      }
    })();
    ctx.waitUntil(run);
    await run;
  },
};
