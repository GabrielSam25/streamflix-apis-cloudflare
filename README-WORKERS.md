# testar no Cloudflare Workers

Adaptação do projeto testar (catálogo de filmes/séries, painel admin) de
Vercel Functions para Cloudflare Workers. Os handlers originais foram
mantidos praticamente intactos — um adaptador (`src/adapter.js`) monta os
objetos `req`/`res` estilo Vercel em cima da Request/Response Web.

## Estrutura

```
testar-workers/
├── wrangler.toml          # nome, compatibilidade, assets, vars, cron
├── package.json           # @neondatabase/serverless + wrangler (dev)
├── .dev.vars.example      # TODAS as env vars (placeholders vazios)
├── public/
│   ├── admin.html         # painel admin (asset estático)
│   └── sw.js              # service worker (asset; também em /api/sw.js)
└── src/
    ├── index.js           # roteador fetch + scheduled (cron)
    ├── adapter.js         # req/res estilo Vercel + streaming p/ proxy
    └── handlers/          # handlers originais, quase sem alteração
        ├── extract.js     # multi-provedor (?providers=, resposta antecipada)
        ├── catalogo.js
        ├── proxy.js       # proxy de mídia (HLS + binário, Range, relay)
        ├── sync-tmdb.js
        ├── process-pending.js   # 1 ajuste: ver abaixo
        ├── admin-recent.js
        ├── admin-enqueue.js     # veio de ~/workspace/testar-admin/api/
        └── push-subscribe.js
```

## Rotas

| Caminho | Handler |
|---|---|
| `/` | redireciona para `/admin.html` |
| `/admin.html` | painel (asset) |
| `/sw.js` e `/api/sw.js` | service worker (asset + alias) |
| `/api/extract` | busca de fontes multi-provedor |
| `/api/catalogo` | busca no catálogo (Neon) |
| `/api/proxy` | proxy de mídia com streaming e Range |
| `/api/sync-tmdb` | descobre lançamentos (cron ou `?secret=`) |
| `/api/process-pending` | processa a fila (cron ou `?secret=`) |
| `/api/admin-recent` | últimos adicionados (`?secret=`) |
| `/api/admin-enqueue` | enfileirar no catálogo (POST, `?secret=`) |
| `/api/push-subscribe` | inscrições push (POST/DELETE) |

## Como subir

```bash
npm install
cp .dev.vars.example .dev.vars   # preencha para testes locais
npx wrangler dev --local         # testa em http://localhost:8787

npx wrangler login
npx wrangler secret put DATABASE_URL
npx wrangler secret put CRON_SECRET
npx wrangler secret put TMDB_API_KEY
# ... demais segredos da lista abaixo
npx wrangler deploy
```

Depois do primeiro deploy, ajuste no `wrangler.toml` o
`[vars] FONTES_API_BASE` para a URL pública do Worker
(ex.: `https://testar.seu-subdominio.workers.dev`) — ela é usada pelo
cron do process-pending para chamar o `/api/extract` do próprio Worker.
Nas chamadas HTTP normais o roteador já usa a origem do pedido.

## Segredos (wrangler secret put)

`DATABASE_URL`, `CRON_SECRET`, `TMDB_API_KEY`, `BACKEND_URL`,
`BACKEND_KEY`, `RELAY_URL`, `RELAY_KEY`, `BRFLIX_KEY_HEX`,
`RESOLVER_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`,
`DIONEY_EMAIL`, `DIONEY_PASSWORD`, `DIONEY_USER`, `DIONEY_PASS`,
`X2K_HOST`, `X2K_USER`, `X2K_PASS`, `NIXPLAY_HOST`, `NIXPLAY_USER`,
`NIXPLAY_PASS`, `HYPETV_HOST`, `HYPETV_USER`, `HYPETV_PASS`,
`VEYRA_TOKEN`. As demais vars (bases, timeouts, lotes) têm default no
código e podem ir no `[vars]` — ver `.dev.vars.example` com a lista
completa.

## Cron

`wrangler.toml` tem `[triggers] crons = ["0 3 * * *", "*/15 * * * *"]`:
03:00 roda o sync-tmdb; a cada 15 min roda o process-pending. Os
endpoints HTTP com `?secret=` continuam funcionando, então o cron
externo antigo não quebra — o trigger é adicional. Ajuste os horários
no `wrangler.toml` se quiser.

## O que mudou em relação à Vercel

- **Adaptador (`src/adapter.js`, novo):** monta `req` (`method`, `url`,
  `query`, `headers` com `.get`, `body` JSON, `connection: {}`,
  `req.on('close')`) e `res` (`setHeader`, `status().json()/send()/
  end()/write()`, `once('drain')`, `writableEnded`). O streaming do
  proxy usa `TransformStream` — o vídeo não é bufferizado na memória.
- **`process-pending.js` (1 ajuste):** `FONTES_BASE` (const no topo)
  virou a função `fontesBase(req)`, que aceita `req.fontesBase`
  (preenchido pelo roteador com a origem do pedido, ou com
  `FONTES_API_BASE` no cron). Sem isso, o process-pending continuaria
  chamando a API antiga na Vercel. Nenhum outro comportamento mudou.
- **`wrangler.toml`:** `compatibility_flags = ["nodejs_compat"]` — sem
  ele, `process.env`, `Buffer` (extract.js/proxy.js) e `node:crypto`
  (push-subscribe.js) não existem no Workers.
- **Assets:** `admin.html` e `sw.js` saíram de `api/` e foram para
  `public/`, servidos por Workers Static Assets (`[assets]` com
  `binding = "ASSETS"`). O `admin.html` não referencia o `sw.js` (o
  registro vive no site principal); a rota `/api/sw.js` é mantida como
  alias do asset `/sw.js`.
- **`admin-enqueue.js` não estava no zip** — foi copiado de
  `~/workspace/testar-admin/api/admin-enqueue.js` (versão atual).
- **Sem `.env`:** o `.env` do zip original (com segredos) não foi
  copiado para este projeto. Nenhum valor dele aparece em nenhum
  arquivo aqui.

## AVISO DE CPU — leia antes de subir

O Workers **grátis limita a 10 ms de CPU por pedido**; o plano pago
(US$ 5/mês) limita a **30 ms**. Isso é tempo de CPU, não de espera:
`fetch` aguardando resposta não conta muito, mas **parse e
processamento contam**. O `extract.js` faz parse pesado — catálogos
Xtream com milhares de itens e `pickMatch` por título — e pode
estourar o limite no plano grátis, principalmente com `?providers=all`
ou provedores lentos. Mitigações (o código já suporta):

- Use `?providers=` por grupo (`a`–`h`, um grupo por vez) em vez de
  todos os provedores juntos — menos parse por pedido.
- A resposta antecipada (`early_ms` + `settle_ms`) já devolve assim que
  a primeira fonte aparece, sem esperar o provedor mais lento.
- O `process-pending` já chama o extract com `early_ms=6000` e
  `deadline=15000`.

Não há garantia de que o extract rode igual ao da Vercel no plano
grátis: se aparecer erro de CPU excedida (`Worker exceeded CPU time`),
teste o plano pago. O proxy de mídia (streaming) é leve em CPU — o
gargalo é o extract. As rotas de catálogo/admin (Neon) são leves e
devem rodar tranquilas nos dois planos.

## Limites que continuam valendo

- Requisições no Workers têm teto de ~30 s de parede; o extract tem
  `GLOBAL_DEADLINE_MS` de 15 s por padrão e o process-pending para aos
  25 s — cabem no teto.
- O `scheduled` (cron) também tem teto de ~30 s por execução; o
  process-pending processa no máximo 4 itens por ciclo e adia o resto.
