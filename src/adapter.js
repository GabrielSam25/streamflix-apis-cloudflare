// src/adapter.js — adapta handlers estilo Vercel (req, res) para Cloudflare Workers.
//
// Os handlers originais (src/handlers/*) foram escritos para Vercel Functions:
// usam req.query, req.headers (objeto), req.body, req.url, req.on('close') e
// res.setHeader / res.status(n).json() / .send() / .end() / .write().
// Este adaptador monta esses dois objetos em cima da Request/Response Web.
//
// Streaming: o proxy escreve o vídeo aos poucos com res.write(). Para não
// bufferizar o vídeo inteiro na memória, as escritas vão para um
// TransformStream e a Response é devolvida assim que o handler define o
// status/headers (primeiro write ou fim da resposta). O resto do corpo
// continua fluindo em background (via ctx.waitUntil).

const encoder = new TextEncoder();

function toUint8(chunk) {
  if (chunk == null) return null;
  if (typeof chunk === 'string') return encoder.encode(chunk);
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(chunk)) return new Uint8Array(chunk);
  return encoder.encode(String(chunk));
}

function buildQuery(url) {
  const query = {};
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    query[key] = values.length > 1 ? values : values[0];
  }
  return query;
}

function buildHeaders(request, url) {
  // Objeto simples (o código original acessa req.headers['x-...'] e
  // req.headers.authorization) + método .get() estilo Headers.
  const headers = {};
  for (const [name, value] of request.headers.entries()) {
    headers[name.toLowerCase()] = value;
  }
  if (!headers.host) headers.host = url.host;
  if (!headers['x-forwarded-host']) headers['x-forwarded-host'] = url.host;
  if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = url.protocol.replace(':', '');
  headers.get = (name) => headers[String(name).toLowerCase()] ?? null;
  return headers;
}

async function buildBody(request) {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return undefined;
  const ct = request.headers.get('content-type') || '';
  try {
    if (ct.includes('application/json')) return await request.clone().json();
    return await request.clone().text();
  } catch {
    return {};
  }
}

export async function buildReq(request, env, extra = {}) {
  const url = new URL(request.url);
  return {
    method: request.method,
    url: request.url,
    query: buildQuery(url),
    headers: buildHeaders(request, url),
    body: await buildBody(request),
    connection: {},
    // proxy.js usa req.on('close') para cancelar a leitura do upstream
    // quando o cliente desconecta; no Workers isso é request.signal.
    on(event, fn) {
      if (event === 'close' && typeof fn === 'function') {
        request.signal.addEventListener('abort', fn, { once: true });
      }
    },
    ...extra,
  };
}

// Cria o `res` shim. Retorna { res, headPromise, readable, finish }.
// headPromise resolve { status, headers } quando o handler define o
// cabeçalho da resposta (primeiro write ou fim). `finish` é chamado pelo
// invokeHandler quando o handler termina.
export function createRes() {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const headers = new Headers();
  let status = 200;
  let headSent = false;
  let ended = false;
  let headResolve;
  const headPromise = new Promise((resolve) => { headResolve = resolve; });

  const flushHead = () => {
    if (!headSent) {
      headSent = true;
      headResolve({ status, headers });
    }
  };

  const closeWriter = async () => {
    if (ended) return;
    ended = true;
    try { await writer.close(); } catch { /* já fechado */ }
    flushHead();
  };

  const writeRaw = async (data) => {
    const bytes = toUint8(data);
    if (bytes && bytes.length > 0) {
      flushHead();
      await writer.write(bytes);
    }
  };

  const res = {
    headers,
    get statusCode() { return status; },
    set statusCode(code) { status = Number(code) || 200; },
    get writableEnded() { return ended; },

    setHeader(name, value) {
      headers.set(name, value);
      return res;
    },
    getHeader(name) {
      return headers.get(name);
    },

    status(code) {
      status = Number(code) || 200;
      return res;
    },

    json(obj) {
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json; charset=utf-8');
      }
      return (async () => {
        await writeRaw(JSON.stringify(obj));
        await closeWriter();
      })();
    },

    send(body) {
      if (body != null && typeof body === 'object' && !(body instanceof Uint8Array) && !(typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) && !(body instanceof ArrayBuffer)) {
        return res.json(body);
      }
      return (async () => {
        await writeRaw(body);
        await closeWriter();
      })();
    },

    end(data) {
      return (async () => {
        if (data !== undefined && data !== null) await writeRaw(data);
        await closeWriter();
      })();
    },

    // Streaming (proxy.js): retorna boolean estilo Node (true = pode
    // continuar escrevendo; false = esperar 'drain').
    write(chunk) {
      flushHead();
      const bytes = toUint8(chunk);
      if (!bytes || bytes.length === 0) return true;
      // Não aguarda: o backpressure é sinalizado por desiredSize/drain.
      writer.write(bytes).catch(() => {});
      return writer.desiredSize > 0;
    },

    once(event, cb) {
      if (event === 'drain' && typeof cb === 'function') {
        writer.ready.then(() => cb()).catch(() => {});
      }
    },

    on() { /* sem eventos no shim */ },

    // Internos, usados pelo invokeHandler:
    _headPromise: headPromise,
    get _headSent() { return headSent; },
    _flushHead: flushHead,
    _finish: closeWriter,
    _readable: readable,
  };

  return { res, headPromise, readable };
}

// Executa um handler Vercel (req, res) e devolve uma Web Response.
// Para respostas comuns (json/send/end) o corpo passa pelo mesmo
// TransformStream; para streaming o retorno sai no primeiro write.
export async function invokeHandler(handler, request, env, ctx, extra = {}) {
  const { res, headPromise, readable } = createRes();
  const req = await buildReq(request, env, extra);

  let handlerError = null;
  const done = (async () => {
    try {
      await handler(req, res);
    } catch (e) {
      handlerError = e;
    }
    if (handlerError && !res._headSent) {
      // Erro antes de qualquer resposta: devolve 500 JSON (só se o
      // handler ainda não começou a escrever nada).
      if (!res.writableEnded) {
        try {
          res.status(500);
          await res.json({ ok: false, error: String(handlerError?.message || handlerError) });
        } catch { /* res já em uso */ }
      }
    }
    // Handler terminou sem escrever nada: fecha com corpo vazio.
    if (!res.writableEnded) {
      await res._finish();
    }
  })();

  const head = await headPromise;
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(done.catch(() => {}));
  } else {
    done.catch(() => {});
  }
  return new Response(readable, { status: head.status, headers: head.headers });
}
