// http.js — the only network entry point for the QQ pack.
//
// Copied verbatim from the WeChat channel pack (same host, same Node runtime),
// because the contract is pack-independent: one injectable transport, bounded
// bodies, and a single place that stamps the undici `fetch failed` cause.
//
// Every call routes through a single module-level `transport`. Selfchecks and
// tests call setTransportForTest(fakeFn) to inject a fake; production keeps the
// fetch-based default. This is the only mutable module state, and it is
// deliberately process-local (never used for protocol logic).

/** @typedef {{method:string,url:string,headers?:object,body?:any,timeoutMs?:number,signal?:AbortSignal}} HttpRequest */
/** @typedef {{status:number,headers:object,body:Buffer,ok:boolean}} HttpResponse */

function defaultTransport(req) {
  const timeoutMs = Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : 30_000
  const maxBytes = Number(req.maxBytes) > 0 ? Number(req.maxBytes) : 0
  const ctrl = new AbortController()
  const onAbort = () => ctrl.abort()
  if (req.signal) {
    if (req.signal.aborted) ctrl.abort()
    else req.signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const tooLarge = (size) => {
    const err = new Error(`response body too large: ${size} bytes exceeds ${maxBytes} (maxBytes)`)
    err.code = 'E_TOO_LARGE'
    return err
  }
  return fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    signal: ctrl.signal,
  })
    .then(async (res) => {
      const hdrs = {}
      res.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v })
      // Inbound media can be attacker-sized: refuse oversized bodies BEFORE
      // buffering them (content-length when present, streamed cap otherwise).
      const declared = Number(res.headers.get('content-length'))
      if (maxBytes && Number.isFinite(declared) && declared > maxBytes) {
        try { await res.body?.cancel() } catch { /* ignore */ }
        throw tooLarge(declared)
      }
      let body
      if (maxBytes && res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader()
        const parts = []
        let total = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > maxBytes) {
            try { await reader.cancel() } catch { /* ignore */ }
            throw tooLarge(total)
          }
          parts.push(Buffer.from(value))
        }
        body = Buffer.concat(parts)
      } else {
        body = Buffer.from(await res.arrayBuffer())
        if (maxBytes && body.length > maxBytes) throw tooLarge(body.length)
      }
      return { status: res.status, headers: hdrs, body, ok: res.ok }
    })
    .finally(() => {
      clearTimeout(timer)
      if (req.signal) req.signal.removeEventListener('abort', onAbort)
    })
}

let transport = defaultTransport

/** Install a fake transport (pass null/undefined to restore the real one). */
export function setTransportForTest(fn) {
  transport = typeof fn === 'function' ? fn : defaultTransport
}

function bodyOf(body) {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) return body
  return JSON.stringify(body)
}

function jsonOf(res) {
  const text = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body ?? '')
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  return { status: res.status, headers: res.headers || {}, ok: res.ok !== false, json, text }
}

function bytesOf(res) {
  return { status: res.status, headers: res.headers || {}, ok: res.ok !== false, body: res.body }
}

/**
 * One place for transport failures: undici collapses DNS/socket/TLS problems
 * into a bare `TypeError: fetch failed`, so stamp the underlying cause
 * (ECONNRESET / ENOTFOUND / UND_ERR_SOCKET …). AbortError keeps its name/code, so
 * callers still classify client timeouts as control flow. Applies to injected
 * test transports too (the catch lives here, not inside defaultTransport).
 */
async function call(req) {
  try {
    return await transport(req)
  } catch (err) {
    const cause = err?.cause?.code || err?.cause?.message
    if (!cause) throw err
    const wrapped = new Error(`${err?.message || 'fetch failed'} (${cause})`)
    if (err?.name) wrapped.name = err.name
    if (err?.code !== undefined) wrapped.code = err.code
    wrapped.cause = err.cause
    throw wrapped
  }
}

/** POST JSON, parse the response as JSON. */
export async function postJson({ url, headers, body, timeoutMs, signal }) {
  const res = await call({ method: 'POST', url, headers, body: bodyOf(body) ?? '{}', timeoutMs, signal })
  return jsonOf(res)
}

/** GET, parse the response as JSON. */
export async function getJson({ url, headers, timeoutMs, signal }) {
  const res = await call({ method: 'GET', url, headers, timeoutMs, signal })
  return jsonOf(res)
}

/** POST raw bytes (e.g. CDN upload). Returns the raw response. */
export async function postBytes({ url, headers, body, timeoutMs, signal }) {
  const res = await call({ method: 'POST', url, headers, body: bodyOf(body), timeoutMs, signal })
  return bytesOf(res)
}

/** GET raw bytes (e.g. CDN download). Returns the raw response. */
export async function getBytes({ url, headers, timeoutMs, signal, maxBytes }) {
  // Delta vs the WeChat copy: `maxBytes` is forwarded to the transport so an
  // oversized inbound attachment is refused BEFORE it is buffered (the WeChat
  // copy accepts the option but dropped it here, so its cap never applied).
  const res = await call({ method: 'GET', url, headers, timeoutMs, signal, maxBytes })
  return bytesOf(res)
}

/**
 * PUT raw bytes to a pre-signed URL (QQ media upload).
 *
 * Delta vs the WeChat copy this file was taken from: the QQ chunked upload PUTs
 * each part to a Tencent COS pre-signed URL, so a PUT entry point is required.
 * No extra headers are sent — Tencent's own client PUTs with only
 * `Content-Length`, and an unsigned header can invalidate a COS signature.
 */
export async function putBytes({ url, body, timeoutMs, signal }) {
  const res = await call({ method: 'PUT', url, body: bodyOf(body), timeoutMs, signal })
  return bytesOf(res)
}
