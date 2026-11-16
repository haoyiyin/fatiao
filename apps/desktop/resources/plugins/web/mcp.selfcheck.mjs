#!/usr/bin/env node
/**
 * web/mcp.selfcheck.mjs — the web pack's private stdio MCP server.
 *
 * Run: node apps/desktop/resources/plugins/web/mcp.selfcheck.mjs
 *
 * The file has ONE explicit top-level async runner (`main()` at the bottom,
 * invoked immediately). It prints one line per assertion, a final
 * `N passed, M failed` summary, and sets a nonzero exit code on any failure —
 * a selfcheck that prints nothing and exits 0 is a broken selfcheck, which is
 * exactly what this harness was once able to do by defining checks it never ran.
 *
 * Why this exists: web.fetch / web.search used to execute in the host main
 * process (backend.js held the SSRF guard, the redirect follower, the search
 * engines and could even create a BrowserWindow). The correction moves the
 * ACTUAL execution into a plugin-private stdio MCP server (mcpServer.mjs over
 * webCore.mjs) that backend.js only adapts, and keeps exactly ONE host-only
 * callback — the hidden-browser fallback — instead of a generic backend
 * trampoline.
 *
 * Every acceptance assertion below runs against a REAL child process speaking
 * REAL JSON-RPC over its pipes, and against a REAL loopback HTTPS fixture. No
 * mocked MCP success is used as acceptance.
 *
 *     A. PROTOCOL      initialize / initialized / tools/list / tools/call /
 *                      ping / unknown method / parse error / cancelled / exit.
 *     B. EXECUTION     HTML->Markdown, title, final URL, redirect follow +
 *                      re-validation, HTTPS-only, SSRF, anti-bot fallback,
 *                      coded envelopes, empty body, search merge.
 *     C. ADAPTER       backend.js registers the unchanged public tools and
 *                      forwards to the child; the hidden-browser fallback is one
 *                      narrow server->client request answered by the host.
 *     D. SEMANTICS     tools.json names/schema/risk unchanged; the helper
 *                      exports the old selfchecks measure still agree.
 *     E. ENV           the child env is an allowlist, never process.env.
 *     F. NEGATIVE      execution moved back into backend.js, or the loopback
 *                      seam leaking into production, must turn a guard red.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:https'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = HERE
const TOOLS_JSON = join(PACK, 'tools.json')
const SERVER = join(PACK, 'mcpServer.mjs')
const BACKEND = join(PACK, 'backend.js')
const REPO_ROOT = join(PACK, '..', '..', '..', '..', '..')

let checks = 0
let failed = 0
function check(cond, label, detail) {
  checks++
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label, detail === undefined ? '' : detail)
  }
}
function checkEq(actual, expected, label) {
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    label,
    `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
  )
}
/**
 * Structural equality that ignores object key ORDER (JSON.stringify does not,
 * and a schema is the same schema whichever order its keys are written in).
 */
function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(value[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}
function checkCanon(actual, expected, label) {
  check(canon(actual) === canon(expected), label, `actual=${canon(actual)} expected=${canon(expected)}`)
}
function section(name) {
  console.log(`\n== ${name} ==`)
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
/** Source with comments removed, for the "backend.js holds no executor" guards. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

// ── tiny MCP client (independent of mcpClient.mjs on purpose) ───────────────
//
// If both sides shared the framing code, "the server speaks MCP" would only
// prove the module agrees with itself somewhere else.

class McpChild {
  constructor(env, file = SERVER) {
    this.proc = spawn(process.execPath, [file], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Deliberately NOT cwd: the pack must not need the host's cwd.
      cwd: tmpdir(),
    })
    this.nextId = 1
    this.pending = new Map()
    this.frames = []
    this.stderr = ''
    this.buffer = ''
    this.onFrame = []
    this.exited = new Promise((resolve) => {
      this.proc.on('exit', (code, signal) => resolve({ code, signal }))
    })
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk) => this.onData(chunk))
    this.proc.stderr.setEncoding('utf8')
    this.proc.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4000)
    })
    this.proc.on('exit', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error('mcp child exited'))
      }
      this.pending.clear()
    })
  }

  onData(chunk) {
    this.buffer += chunk
    let nl
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      if (!line.trim()) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        msg = { __unparsable: line }
      }
      this.frames.push(msg)
      for (const fn of this.onFrame) fn(msg)
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        entry.resolve(msg)
      }
    }
  }

  send(msg) {
    this.proc.stdin.write(JSON.stringify(msg) + '\n')
  }

  raw(line) {
    this.proc.stdin.write(line + '\n')
  }

  request(method, params, timeoutMs = 20000, id) {
    const rid = id ?? this.nextId++
    const frame = { jsonrpc: '2.0', id: rid, method }
    if (params !== undefined) frame.params = params
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid)
        reject(new Error(`timeout waiting for ${method}`))
      }, timeoutMs)
      this.pending.set(rid, { resolve, reject, timer })
      this.send(frame)
    })
  }

  notify(method, params) {
    const frame = { jsonrpc: '2.0', method }
    if (params !== undefined) frame.params = params
    this.send(frame)
  }

  responsesFor(id) {
    return this.frames.filter((f) => f.id === id && f.method === undefined)
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'web-selfcheck', version: '0' },
    })
    this.notify('notifications/initialized')
    return res
  }

  async close() {
    try {
      this.proc.stdin.end()
    } catch {
      /* already closed */
    }
    return this.exited
  }

  kill() {
    try {
      this.proc.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

// ── loopback HTTPS fixture ──────────────────────────────────────────────────

function makeCert(dir) {
  const key = join(dir, 'key.pem')
  const cert = join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', key, '-out', cert, '-days', '2',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
  return { key, cert }
}

const ARTICLE_HTML = `<!doctype html><html><head><title>Fixture Article</title></head>
<body><article><h1>Fixture Heading</h1><p>FIXTURE-BODY-MARKER paragraph one.</p>
<p>Second paragraph with <b>bold</b> text.</p></article></body></html>`

const RENDERED_HTML = `<!doctype html><html><head><title>Rendered Article</title></head>
<body><p>RENDERED-ONLY-MARKER from the hidden browser.</p></body></html>`

const DDG_HTML = `<html><body>
<table><tr><td><a class="result-link" href="https://example.com/one">Duck One</a>
<span class="result-snippet">Snippet one from ddg.</span></td></tr>
<tr><td><a class="result-link" href="https://example.com/two">Duck Two</a>
<span class="result-snippet">Snippet two from ddg.</span></td></tr></table></body></html>`

const BING_HTML = `<html><body><ol>
<li class="b_algo"><h2><a href="https://example.com/one">Bing One</a></h2>
<div class="b_caption"><p>Bing snippet one.</p></div></li>
<li class="b_algo"><h2><a href="https://example.com/three">Bing Three</a></h2>
<div class="b_caption"><p>Bing snippet three.</p></div></li></ol></body></html>`

const MOJEEK_HTML = `<html><body><ul class="results-standard">
<li><a class="title" href="https://example.com/two">Mojeek Two</a><p class="s">Mojeek snippet two.</p></li>
<li><a class="title" href="https://example.com/four">Mojeek Four</a><p class="s">Mojeek snippet four.</p></li>
</ul></body></html>`

function startFixture({ key, cert }) {
  const state = { requests: [], sockets: 0 }
  const sockets = new Set()
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1')
    state.requests.push(url.pathname + url.search)
    const send = (status, body, headers = {}) => {
      // The /slow route answers after the client has already timed out and gone;
      // writing to that dead socket must never crash the selfcheck process.
      try {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers })
        res.end(body)
      } catch {
        /* client gone */
      }
    }
    if (url.pathname === '/article') return send(200, ARTICLE_HTML)
    if (url.pathname === '/redirect') return send(302, '', { location: '/article' })
    if (url.pathname === '/redirect-private') return send(302, '', { location: 'https://10.0.0.1/secret' })
    if (url.pathname === '/redirect-http') return send(302, '', { location: 'http://127.0.0.1/' })
    if (url.pathname === '/blocked') return send(403, '<html><body>are you a robot</body></html>')
    if (url.pathname === '/empty') return send(200, '<html><body>   </body></html>')
    if (url.pathname === '/slow') {
      setTimeout(() => send(200, ARTICLE_HTML), 4000)
      return
    }
    // DuckDuckGo Lite lives under /lite/; the query is the real search term.
    if (url.pathname === '/lite/') {
      if (url.searchParams.get('q') === 'allblocked') return send(429, 'rate limited')
      return send(200, DDG_HTML)
    }
    // Bing (mkt=) and Mojeek share /search; the engines are told apart by
    // their real query parameters, exactly as in production.
    if (url.pathname === '/search') {
      if (url.searchParams.get('q') === 'allblocked') return send(429, 'rate limited')
      if (url.searchParams.has('mkt')) return send(200, BING_HTML)
      return send(200, MOJEEK_HTML)
    }
    return send(404, 'not found')
  })
  server.on('connection', (socket) => {
    state.sockets++
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        server,
        port,
        origin: `https://127.0.0.1:${port}`,
        state,
        close: async () => {
          // Destroy first: keep-alive sockets would otherwise hold the loop open.
          for (const socket of sockets) socket.destroy()
          await new Promise((r) => server.close(r))
        },
      })
    })
  })
}

function baseChildEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? '',
    FATIAO_WEB_MODULE_ROOT: REPO_ROOT,
    ...extra,
  }
}

// ── A. real subprocess protocol ─────────────────────────────────────────────

async function protocolChecks(fixture, certPath) {
  section('A. stdio MCP protocol (real child process, real pipes)')
  // The cancellation check needs a request that really hangs: /slow is only
  // reachable through the same test-only loopback seam section B uses.
  const child = new McpChild(
    baseChildEnv({ FATIAO_UI_LOCALE: 'en', NODE_EXTRA_CA_CERTS: certPath, FATIAO_WEB_TEST_ALLOW_LOOPBACK: '1' }),
  )
  try {
    const init = await child.initialize()
    check(init.result?.protocolVersion === '2025-06-18', 'A1 initialize negotiates protocolVersion', init)
    check(init.result?.serverInfo?.name === 'fatiao-web', 'A2 serverInfo identifies the web pack', init.result?.serverInfo)
    check(!!init.result?.capabilities?.tools, 'A3 declares the tools capability')

    const before = child.frames.length
    await delay(120)
    check(child.frames.length === before, 'A4 notifications/initialized produces no response frame')

    const list = await child.request('tools/list')
    const tools = list.result?.tools ?? []
    checkEq(tools.map((t) => t.name).sort(), ['web.fetch', 'web.search'], 'A5 tools/list exposes both public tools')
    const declared = JSON.parse(readFileSync(TOOLS_JSON, 'utf8')).tools
    for (const t of tools) {
      const want = declared.find((d) => d.name === t.name)
      check(!!want, `A6 ${t.name} is declared in tools.json`)
      if (want) checkCanon(t.inputSchema, want.parameters, `A7 ${t.name} inputSchema equals tools.json parameters`)
    }

    const ping = await child.request('ping')
    checkEq(ping.result, {}, 'A8 ping answers {}')

    const unknownMethod = await child.request('tools/nope')
    check(unknownMethod.error?.code === -32601, 'A9 unknown method is -32601', unknownMethod)

    child.raw('{not json')
    await delay(150)
    const parseError = child.frames.find((f) => f.error?.code === -32700)
    check(!!parseError, 'A10 malformed line is -32700 parse error', child.stderr)

    const unknownTool = await child.request('tools/call', { name: 'web.nope', arguments: {} })
    check(unknownTool.error?.code === -32602, 'A11 unknown tool is -32602', unknownTool)

    const badArgs = await child.request('tools/call', { name: 'web.fetch', arguments: {} })
    check(badArgs.error?.code === -32602, 'A12 missing required argument is -32602', badArgs)

    // The frozen schema requires BOTH url and timeoutMs: a call that omits the
    // second required field is refused before any network code runs.
    const noTimeout = await child.request('tools/call', { name: 'web.fetch', arguments: { url: 'https://example.com/' } })
    check(noTimeout.error?.code === -32602, 'A12b web.fetch without the required timeoutMs is -32602', noTimeout)
    const badQuery = await child.request('tools/call', { name: 'web.search', arguments: { query: 5 } })
    check(badQuery.error?.code === -32602, 'A12c web.search with a non-string query is -32602', badQuery)

    // ── cancellation: a slow call must be abandoned WITHOUT a response ──
    const id = child.nextId++
    const slow = child.request('tools/call', { name: 'web.fetch', arguments: { url: fixture.origin + '/slow', timeoutMs: 30000 } }, 500, id)
    slow.catch(() => {})
    await delay(250)
    child.notify('notifications/cancelled', { requestId: id, reason: 'selfcheck' })
    await delay(1500)
    check(child.responsesFor(id).length === 0, 'A13 cancelled request gets no response', child.responsesFor(id))
    const afterCancel = await child.request('ping')
    checkEq(afterCancel.result, {}, 'A14 the pipe still serves requests after a cancellation')

    const exited = await child.close()
    check(exited.code === 0, `A15 stdin EOF exits 0 (code=${exited.code} signal=${exited.signal})`, child.stderr)
  } finally {
    child.kill()
  }
}

// ── B. real execution in the child ──────────────────────────────────────────

async function executionChecks(fixture, certPath) {
  section('B. web.fetch / web.search execute inside the child')
  const env = baseChildEnv({
    FATIAO_UI_LOCALE: 'en',
    NODE_EXTRA_CA_CERTS: certPath,
    FATIAO_WEB_TEST_ALLOW_LOOPBACK: '1',
    FATIAO_WEB_TEST_SEARCH_ORIGINS: JSON.stringify({
      ddg: fixture.origin,
      bing: fixture.origin,
      mojeek: fixture.origin,
    }),
  })
  const child = new McpChild(env)
  const renderRequests = []
  child.onFrame.push((f) => {
    if (f.method !== 'internal/browser_render') return
    renderRequests.push(f)
    // The host side answers with what a hidden BrowserWindow would return.
    child.send({ jsonrpc: '2.0', id: f.id, result: { html: RENDERED_HTML, finalUrl: f.params.url } })
  })
  const call = async (name, args) => {
    const res = await child.request('tools/call', { name, arguments: args })
    check(!res.error, `${name} answers with a result, not a JSON-RPC error`, res.error)
    return res.result?.structuredContent ?? {}
  }
  // tools.json freezes `required: [url, timeoutMs]`, so every valid call carries
  // both. A12b above pins that a call without timeoutMs is refused.
  const fetchCall = (url, extra = {}) => call('web.fetch', { url, timeoutMs: 20000, ...extra })
  try {
    await child.initialize()

    const ok = await fetchCall(fixture.origin + '/article')
    check(ok.ok === true, 'B1 https fetch succeeds in the child', ok)
    check(/FIXTURE-BODY-MARKER/.test(ok.value?.markdown ?? ''), 'B2 HTML is converted to Markdown', ok.value?.markdown?.slice(0, 200))
    check(ok.value?.title === 'Fixture Article', 'B3 title is extracted', ok.value?.title)
    check(ok.value?.url === fixture.origin + '/article', 'B4 url is the final URL', ok.value?.url)

    const redirected = await fetchCall(fixture.origin + '/redirect')
    check(redirected.ok === true && redirected.value?.url === fixture.origin + '/article', 'B5 same-origin redirect is followed', redirected)

    const toHttp = await fetchCall(fixture.origin + '/redirect-http')
    check(toHttp.ok === false && toHttp.fatiaoCode === 'E_FETCH_SSRF', 'B6 redirect to http:// is refused', toHttp)

    const toPrivate = await fetchCall(fixture.origin + '/redirect-private')
    check(toPrivate.ok === false && toPrivate.fatiaoCode === 'E_FETCH_SSRF', 'B7 redirect to a private address is refused', toPrivate)

    const notFound = await fetchCall(fixture.origin + '/nope')
    check(notFound.ok === false && notFound.fatiaoCode === 'E_FETCH_NETWORK' && /HTTP 404/.test(notFound.message), 'B8 HTTP 404 is a coded failure', notFound)

    const blocked = await fetchCall(fixture.origin + '/blocked')
    check(renderRequests.length === 1, 'B9 anti-bot page asks the host for exactly one render', renderRequests.length)
    check(renderRequests[0]?.params?.url === fixture.origin + '/blocked', 'B10 render request names the page URL', renderRequests[0]?.params)
    check(blocked.ok === true && /RENDERED-ONLY-MARKER/.test(blocked.value?.markdown ?? ''), 'B11 the rendered DOM is what comes back', blocked)

    const empty = await fetchCall(fixture.origin + '/empty')
    check(empty.ok === false && empty.fatiaoCode === 'E_FETCH_EMPTY', 'B12 empty body is a coded failure', empty)

    const insecure = await fetchCall('http://example.com/')
    check(insecure.ok === false && insecure.fatiaoCode === 'E_FETCH_SSRF', 'B13 http:// is refused', insecure)

    const metadata = await fetchCall('https://169.254.169.254/latest/meta-data/')
    check(metadata.ok === false && metadata.fatiaoCode === 'E_FETCH_SSRF', 'B14 link-local metadata IP is refused', metadata)

    const privateIp = await fetchCall('https://10.0.0.1/')
    check(privateIp.ok === false && privateIp.fatiaoCode === 'E_FETCH_SSRF', 'B15 private IPv4 is refused', privateIp)

    const bad = await fetchCall('notaurl')
    check(bad.ok === false && bad.fatiaoCode === 'E_FETCH_BAD_URL', 'B16 malformed URL is E_FETCH_BAD_URL', bad)

    const searched = await call('web.search', { query: 'fixture query', numResults: 5 })
    check(searched.ok === true, 'B17 search returns ok', searched)
    const urls = (searched.value?.results ?? []).map((r) => r.route ?? r.url)
    check(urls.length >= 3, 'B18 search merges the three engines', searched.value)
    check(new Set(urls).size === urls.length, 'B19 search results are de-duplicated', urls)
    const first = searched.value?.results?.[0]
    check(
      typeof first?.title === 'string' && typeof first?.snippet === 'string' && /^https:\/\//.test(first?.url ?? ''),
      'B20 result contract is {title,url,snippet}',
      first,
    )

    const blockedSearch = await call('web.search', { query: 'allblocked' })
    check(
      blockedSearch.ok === false && blockedSearch.fatiaoCode === 'E_SEARCH_RATE_LIMIT',
      'B21 all engines blocked is E_SEARCH_RATE_LIMIT',
      blockedSearch,
    )

    // 1000ms is the schema minimum (tools.json); the fixture answers after 4000ms.
    const timed = await call('web.fetch', { url: fixture.origin + '/slow', timeoutMs: 1000 })
    check(timed.ok === false && timed.fatiaoCode === 'E_FETCH_TIMEOUT', 'B22 timeoutMs is enforced in the child', timed)
  } finally {
    await child.close()
  }
}

// ── C. adapter: register() → real child, one host-only callback ─────────────

function fakeElectron(rendered) {
  const handlers = new Map()
  class FakeWebContents {
    constructor() {
      this.url = ''
      this.handlers = new Map()
    }
    setWindowOpenHandler() {}
    on(evt, fn) {
      const list = this.handlers.get(evt) ?? []
      list.push(fn)
      this.handlers.set(evt, list)
    }
    once(evt, fn) {
      this.on(evt, fn)
    }
    async executeJavaScript() {
      return rendered
    }
    getURL() {
      return this.url
    }
  }
  class FakeBrowserWindow {
    constructor() {
      this.webContents = new FakeWebContents()
      this.destroyed = false
    }
    loadURL(url) {
      this.webContents.url = url
      handlers.set('url', url)
      setImmediate(() => {
        for (const fn of this.webContents.handlers.get('did-finish-load') ?? []) fn()
      })
      return Promise.resolve()
    }
    isDestroyed() {
      return this.destroyed
    }
    destroy() {
      this.destroyed = true
    }
  }
  const es = { setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} } }
  return { api: { BrowserWindow: FakeBrowserWindow, session: { fromPartition: () => es } }, handlers }
}

function fakeBridge({ rendered }) {
  const { api, handlers } = fakeElectron(rendered)
  const tools = new Map()
  const services = new Map()
  const lifecycle = []
  const required = []
  return {
    tools,
    services,
    lifecycle,
    required,
    renderHandlers: handlers,
    bridge: {
      slug: 'web',
      async require(id) {
        required.push(id)
        if (id === 'electron') return api
        throw new Error(`not allowlisted in this selfcheck: ${id}`)
      },
      registerTool(name, fn) {
        tools.set(name, fn)
      },
      registerIpcChannel() {},
      registerService(name, fn) {
        services.set(name, fn)
      },
      registerRetrieval() {},
      onLifecycle(fn) {
        lifecycle.push(fn)
      },
    },
  }
}

async function adapterChecks(fixture, certPath, tmp) {
  section('C. backend.js is a thin adapter over the real child')
  const { register, createWebTools } = await import('./backend.js')
  const src = readFileSync(BACKEND, 'utf8')
  // Comments are prose about the old design ("load linkedom/turndown from..."),
  // so the guards read the CODE only. Section F proves each guard still trips.
  const code = stripComments(src)

  // Static shape: no network executor and no BrowserWindow live in backend.js.
  check(staticGuards().C1(code), 'C1 backend.js performs no fetch() itself')
  check(staticGuards().C2(code), 'C2 backend.js does not parse HTML itself')
  check(staticGuards().C3(code), 'C3 backend.js does not own a BrowserWindow')
  check(staticGuards().C4(code), 'C4 backend.js calls the private MCP client')

  const env = fakeBridge({ rendered: RENDERED_HTML })
  const dataRoot = join(tmp, 'adapter-data')
  const shutdown = register(env.bridge)
  check(typeof shutdown === 'function', 'C5 register() returns a shutdown handle')
  checkEq([...env.tools.keys()].sort(), ['web.fetch', 'web.search'], 'C6 registers the public tool names')
  check(env.services.has('setDataRoot'), 'C7 registers the setDataRoot service')

  // register() cannot be told about the loopback fixture, so drive the SAME
  // adapter with the same seams the selfcheck needs, through createWebTools.
  await shutdown()
  const tools = createWebTools({
    requirePort: env.bridge.require,
    dataRoot,
    uiLocale: 'en',
    moduleRoot: REPO_ROOT,
    testAllowLoopback: true,
    testExtraCaCert: certPath,
  })
  try {
    const fetched = await tools.fetch({ url: fixture.origin + '/article', timeoutMs: 20000 })
    check(fetched.ok === true && /FIXTURE-BODY-MARKER/.test(fetched.value?.markdown ?? ''), 'C8 adapter fetches through the child', fetched)

    const rendered = await tools.fetch({ url: fixture.origin + '/blocked', timeoutMs: 20000 })
    check(rendered.ok === true, 'C9 host render fallback produces a result', rendered)
    check(/RENDERED-ONLY-MARKER/.test(rendered.value?.markdown ?? ''), 'C10 the RENDERED DOM is what the caller gets', rendered.value?.markdown?.slice(0, 120))
    check(env.renderHandlers.get('url') === fixture.origin + '/blocked', 'C11 the host rendered exactly the vetted URL', env.renderHandlers.get('url'))
    checkEq(env.required, ['electron'], 'C12 the host require port was asked for electron only')

    const ssrf = await tools.fetch({ url: 'https://10.0.0.1/', timeoutMs: 20000 })
    check(ssrf.ok === false && ssrf.fatiaoCode === 'E_FETCH_SSRF', 'C13 adapter keeps the SSRF refusal', ssrf)

  } finally {
    await tools.close()
  }
  // ── the transport contract backend.js stands on ──────────────────────────
  //
  // Measured through the module backend.js imports (mcpClient.mjs), which the
  // adapter cannot expose without widening its public API: one shared child per
  // data root, a transport failure that never dresses up as a site failure, an
  // abandoned call, and a rebuild after the child dies.
  const { getSharedWebClient, closeSharedWebClient, WebMcpTransportError } = await import('./mcpClient.mjs')
  const sharedOptions = {
    dataRoot: join(tmp, 'client-data'),
    uiLocale: 'en',
    moduleRoot: REPO_ROOT,
    testAllowLoopback: true,
    testExtraCaCert: certPath,
  }
  const shared = getSharedWebClient(sharedOptions)
  const directArgs = { url: fixture.origin + '/article', timeoutMs: 20000 }
  try {
    const first = await shared.callTool('web.fetch', directArgs)
    check(first?.structuredContent?.ok === true, 'C14 the shared client serves a real tools/call', first?.structuredContent)
    check(getSharedWebClient(sharedOptions) === shared, 'C15 the same data root reuses one child')
    check(typeof shared.child?.pid === 'number' && shared.child.pid > 0, 'C16 the shared client owns a real child process', shared.child?.pid)

    const ac = new AbortController()
    const pending = shared.callTool('web.fetch', { url: fixture.origin + '/slow', timeoutMs: 30000 }, { signal: ac.signal })
    setTimeout(() => ac.abort(), 250)
    const cancelErr = await pending.then(() => null, (err) => err)
    check(cancelErr instanceof WebMcpTransportError, 'C17 an aborted call rejects as a transport cancellation', cancelErr?.message)
    const afterCancel = await shared.callTool('web.fetch', directArgs)
    check(afterCancel?.structuredContent?.ok === true, 'C18 the child keeps serving after a cancelled call', afterCancel?.structuredContent)

    shared.child.kill('SIGKILL')
    await delay(300)
    const deadErr = await shared.callTool('web.fetch', directArgs).then(() => null, (err) => err)
    check(
      deadErr instanceof WebMcpTransportError && /closed|exited/i.test(deadErr.message ?? ''),
      'C19 a dead child is a named transport error, not a site failure',
      deadErr?.message,
    )
    const rebuilt = getSharedWebClient(sharedOptions)
    check(rebuilt !== shared, 'C20 a dead client is discarded')
    const recovered = await rebuilt.callTool('web.fetch', directArgs)
    check(recovered?.structuredContent?.ok === true, 'C21 a fresh child is built on demand', recovered?.structuredContent)
  } finally {
    await closeSharedWebClient()
  }

  return env
}

// ── D. the public contract, and the helpers the older selfchecks measured ────

/** The measured defect shape: undici wraps the real reason in `cause.code`. */
function undiciFailure(code = 'ECONNREFUSED') {
  const err = new TypeError('fetch failed')
  err.cause = { code, name: 'Error', message: `connect ${code} 93.184.216.34:443` }
  return err
}

async function semanticsChecks() {
  section('D. public contract (tools.json) and the re-exported helpers still agree')
  const core = await import('./webCore.mjs')
  const backend = await import('./backend.js')
  const declared = JSON.parse(readFileSync(TOOLS_JSON, 'utf8')).tools
  const definitions = core.TOOL_DEFINITIONS ?? []

  checkCanon(declared.map((t) => t.name), ['web.fetch', 'web.search'], 'D1 tools.json declares exactly the two public tools')
  for (const t of declared) {
    check(t.risk === 'network', `D2 ${t.name} keeps risk=network`, t.risk)
    check(t.kind === 'desktop' && t.target === t.name, `D3 ${t.name} keeps kind=desktop and target=name`, { kind: t.kind, target: t.target })
  }
  checkCanon(definitions.map((t) => t.name), declared.map((t) => t.name), 'D4 the child advertises the same tool set as tools.json')
  for (const def of definitions) {
    const want = declared.find((t) => t.name === def.name)
    check(!!want && canon(def.inputSchema) === canon(want.parameters), `D5 ${def.name} inputSchema is exactly the frozen tools.json parameters`, canon(def.inputSchema))
  }
  const fetchSchema = declared.find((t) => t.name === 'web.fetch')?.parameters
  const searchSchema = declared.find((t) => t.name === 'web.search')?.parameters
  checkCanon(fetchSchema?.required, ['url', 'timeoutMs'], 'D6 web.fetch still requires url + timeoutMs')
  checkCanon(searchSchema?.required, ['query'], 'D7 web.search still requires query')
  check(
    fetchSchema?.additionalProperties === false && searchSchema?.additionalProperties === false,
    'D8 unknown arguments stay refused by both schemas',
    { fetch: fetchSchema?.additionalProperties, search: searchSchema?.additionalProperties },
  )

  // Execution moved into the child; the pure helpers the pack already exported
  // must still be re-exported and still answer identically.
  for (const name of [
    'causeCodeOf',
    'classifyFetchBodyError',
    'describeFetchFailure',
    'normalizePackLocale',
    'packCopyText',
    'requestHost',
    'resolvePackLocale',
  ]) {
    check(typeof backend[name] === 'function', `D9 backend.js still re-exports ${name}()`)
  }

  const network = backend.describeFetchFailure(undiciFailure('ECONNREFUSED'), 'https://example.com/a?q=1', { locale: 'en' })
  check(network.fatiaoCode === 'E_FETCH_NETWORK', 'D10 a network failure keeps E_FETCH_NETWORK', network)
  check(
    network.message.includes('example.com') && network.message.includes('ECONNREFUSED'),
    'D11 the sentence names the host and the cause code',
    network.message,
  )
  check(
    !/[{}]/.test(network.message) && !/fetch failed/i.test(network.message),
    'D12 no placeholder braces and no raw `fetch failed` reach the model',
    network.message,
  )
  check(
    backend.describeFetchFailure(new Error('x'), 'https://slow.example.org:8443/x', { locale: 'en', kind: 'timeout' }).fatiaoCode === 'E_FETCH_TIMEOUT',
    'D13 kind=timeout still yields E_FETCH_TIMEOUT',
  )
  check(backend.causeCodeOf(undiciFailure('ENOTFOUND')) === 'ENOTFOUND', 'D14 cause.code wins')
  check(backend.causeCodeOf({ cause: { name: 'HeadersTimeoutError' } }) === 'HeadersTimeoutError', 'D15 cause.name is the second choice')
  check(backend.causeCodeOf({ code: 'ECONNRESET' }) === 'ECONNRESET', 'D16 err.code is used when there is no cause')
  check(backend.causeCodeOf(null) === 'UNKNOWN', 'D17 a missing error still yields a token, never a crash')
  check(
    backend.causeCodeOf({ cause: { code: 'connect ECONNREFUSED 1.2.3.4:443' } }) !== 'connect ECONNREFUSED 1.2.3.4:443',
    'D18 a spaced raw message is refused as a code (not echoed)',
  )
  check(
    backend.normalizePackLocale('zh-Hant') === 'zh' && backend.normalizePackLocale('ja') === 'en' && backend.normalizePackLocale('') === null,
    'D19 locale normalisation is unchanged',
  )
  check(
    backend.requestHost('not a url') === 'not a url' && backend.requestHost(undefined) === 'unknown host',
    'D20 requestHost never throws',
  )
  check(
    backend.requestHost('https://Example.COM:8443/x') === 'example.com:8443',
    'D21 the host (with port, normalised) comes from the parsed URL',
  )
  check(backend.packCopyText('no.such.key', undefined, 'zh') === 'no.such.key', 'D22 a missing key resolves to the key, never to undefined')
  check(
    backend.packCopyText('fetchFailed', { host: 'h.example', code: 'ENOTFOUND' }, 'fr') ===
      backend.packCopyText('fetchFailed', { host: 'h.example', code: 'ENOTFOUND' }, 'en'),
    'D23 an unsupported locale falls back to en',
  )
  const copy = JSON.parse(readFileSync(join(PACK, 'locales.json'), 'utf8'))
  check(!!copy.zh.mcpUnavailable && !!copy.en.mcpUnavailable, 'D24 locales.json declares the mcpUnavailable copy in both languages')
  check(
    backend.packCopyText('mcpUnavailable', { error: 'child exited' }, 'en').includes('child exited'),
    'D25 mcpUnavailable interpolates the transport error',
  )
  check(backend.classifyFetchBodyError(200, 'OK', '# readable') === null, 'D26 readable markdown is not a body error')
  check(backend.classifyFetchBodyError(200, 'OK', '   ')?.fatiaoCode === 'E_FETCH_EMPTY', 'D27 an empty body is E_FETCH_EMPTY')
  const httpStatus = backend.classifyFetchBodyError(404, 'Not Found', '')
  check(
    httpStatus?.fatiaoCode === 'E_FETCH_NETWORK' && httpStatus?.message === 'HTTP 404 Not Found',
    'D28 the HTTP-status contract of classifyFetchBodyError is intact',
    httpStatus,
  )
}

// ── E. the child env is an allowlist, never process.env ─────────────────────

const CHILD_ENV_ALLOWLIST = new Set([
  'PATH',
  'NODE_NO_WARNINGS',
  'FATIAO_DATA_ROOT',
  'FATIAO_UI_LOCALE',
  'FATIAO_WEB_MODULE_ROOT',
  'FATIAO_WEB_TEST_ALLOW_LOOPBACK',
  'FATIAO_WEB_TEST_SEARCH_ORIGINS',
  'NODE_EXTRA_CA_CERTS',
])

async function envChecks(tmp) {
  section('E. the spawned child inherits an allowlist, never the host env')
  const { buildChildEnv } = await import('./mcpClient.mjs')
  const SECRET = `FATIAO_SELFCHECK_SECRET_${process.pid}`
  const saved = {
    secret: process.env[SECRET],
    openai: process.env.OPENAI_API_KEY,
    github: process.env.GITHUB_TOKEN,
  }
  process.env[SECRET] = 'do-not-leak'
  process.env.OPENAI_API_KEY = 'sk-selfcheck-must-not-leak'
  process.env.GITHUB_TOKEN = 'ghp_selfcheck_must_not_leak'
  try {
    const env = buildChildEnv({
      dataRoot: join(tmp, 'data'),
      uiLocale: 'en',
      moduleRoot: REPO_ROOT,
      testAllowLoopback: true,
    })
    const keys = Object.keys(env)
    check(!(SECRET in env), 'E1 an arbitrary host variable is not forwarded', keys)
    check(!('OPENAI_API_KEY' in env) && !('GITHUB_TOKEN' in env), 'E2 provider credentials are not forwarded', keys)
    checkEq(keys.filter((k) => !CHILD_ENV_ALLOWLIST.has(k)), [], 'E3 every forwarded variable is on the allowlist')
    check(
      env.FATIAO_DATA_ROOT === join(tmp, 'data') && env.FATIAO_UI_LOCALE === 'en' && env.FATIAO_WEB_MODULE_ROOT === REPO_ROOT,
      'E4 the values the child legitimately needs are still passed',
      env,
    )
    const plain = buildChildEnv({})
    check(
      !('FATIAO_WEB_TEST_ALLOW_LOOPBACK' in plain) && !('FATIAO_WEB_TEST_SEARCH_ORIGINS' in plain) && !('NODE_EXTRA_CA_CERTS' in plain),
      'E5 the test seams stay off unless the caller explicitly asks',
      plain,
    )

    // The real thing: a spawned child reports what it actually received.
    const out = execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], {
      env,
      encoding: 'utf8',
    })
    const seen = JSON.parse(out)
    check(
      !seen.includes(SECRET) && !seen.includes('OPENAI_API_KEY') && !seen.includes('GITHUB_TOKEN'),
      'E6 a spawned child really does not see the host secrets',
      seen,
    )
    checkEq(seen.filter((k) => !CHILD_ENV_ALLOWLIST.has(k)), [], 'E7 the spawned child sees only allowlisted names')

    const clientSrc = stripComments(readFileSync(join(PACK, 'mcpClient.mjs'), 'utf8'))
    check(
      !/env:\s*process\.env/.test(clientSrc) && !/\.\.\.\s*process\.env/.test(clientSrc),
      'E8 the client never hands process.env to spawn',
    )
    check(!/spawn\s*\(/.test(stripComments(readFileSync(BACKEND, 'utf8'))), 'E9 backend.js never spawns the child itself (mcpClient does)')
  } finally {
    if (saved.secret === undefined) delete process.env[SECRET]
    else process.env[SECRET] = saved.secret
    if (saved.openai === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = saved.openai
    if (saved.github === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = saved.github
  }
}

// ── F. negatives: every guard above can still go red ────────────────────────

/**
 * The four static guards C1–C4 apply to backend.js. One named table so section F
 * can prove the SAME predicates trip on a regressed source (a guard that cannot
 * fail is not a guard).
 */
function staticGuards() {
  return {
    // A bare `fetch(` or `globalThis.fetch(` is network I/O; `.fetch(...)` is the
    // adapter calling its own registered tool handler, which is the whole point.
    C1: (code) => !/(^|[^.\w])(globalThis\.)?fetch\s*\(/.test(code),
    C2: (code) => !/linkedom|turndown|readability/.test(code),
    C3: (code) => !/new BrowserWindow|fromPartition/.test(code),
    C4: (code) => /getSharedWebClient/.test(code) && /callTool/.test(code),
  }
}

async function negativeChecks(fixture) {
  section('F. negatives: the guards notice a regression')
  const source = readFileSync(BACKEND, 'utf8')
  const code = stripComments(source)
  const guards = staticGuards()
  check(
    guards.C1(code) && guards.C2(code) && guards.C3(code) && guards.C4(code),
    'F1 the real backend.js passes every static guard',
  )
  check(!guards.C1(stripComments(`${source}\nconst raw = await fetch(url)\n`)), 'F2 a fetch() put back into backend.js trips C1')
  check(!guards.C2(stripComments(`${source}\nimport 'turndown'\n`)), 'F3 an HTML parser put back into backend.js trips C2')
  check(!guards.C3(stripComments(`${source}\nconst win = new BrowserWindow({ show: false })\n`)), 'F4 a hidden BrowserWindow put back trips C3')
  check(!guards.C4(stripComments(source.replace(/getSharedWebClient/g, 'placeholder'))), 'F5 dropping the private MCP client trips C4')

  // The loopback seam is TEST-ONLY. The same child, without it, must refuse the
  // very fixture URL the rest of this file fetches successfully.
  const gated = new McpChild(baseChildEnv({ FATIAO_UI_LOCALE: 'en' }))
  try {
    await gated.initialize()
    const res = await gated.request('tools/call', {
      name: 'web.fetch',
      arguments: { url: fixture.origin + '/article', timeoutMs: 5000 },
    })
    const payload = res.result?.structuredContent ?? {}
    check(
      payload.ok === false && payload.fatiaoCode === 'E_FETCH_SSRF',
      'F6 without the test seam the loopback fixture is refused (E_FETCH_SSRF)',
      payload,
    )
  } finally {
    await gated.close()
  }

  const core = await import('./webCore.mjs')
  const origins = core.SEARCH_ENGINE_ORIGINS ?? {}
  checkCanon(Object.keys(origins).sort(), ['bing', 'ddg', 'mojeek'], 'F7 search still has exactly the three production engines')
  check(
    Object.values(origins).every((origin) => /^https:\/\//.test(origin) && !origin.includes('127.0.0.1')),
    'F8 no selfcheck origin leaked into the production search defaults',
    origins,
  )
}

// ── runner ──────────────────────────────────────────────────────────────────
//
// An explicit, invoked, async top level: every section above is awaited, a throw
// anywhere turns into a FAIL (never a silent zero-output exit), and the process
// exit code is nonzero the moment one assertion fails.

const STARTED_AT = Date.now()
const WATCHDOG_MS = 240_000
let reported = false

function report() {
  if (reported) return
  reported = true
  const passed = checks - failed
  const seconds = ((Date.now() - STARTED_AT) / 1000).toFixed(1)
  console.log(`\n${passed} passed, ${failed} failed (${checks} assertions in ${seconds}s)`)
  process.exitCode = failed === 0 && checks > 0 ? 0 : 1
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-web-mcp-'))
  let fixture = null
  try {
    const certs = makeCert(tmp)
    fixture = await startFixture({ key: certs.key, cert: certs.cert })
    console.log(`fixture: ${fixture.origin}  (tmp ${tmp})`)
    await protocolChecks(fixture, certs.cert)
    await executionChecks(fixture, certs.cert)
    await adapterChecks(fixture, certs.cert, tmp)
    await semanticsChecks()
    await envChecks(tmp)
    await negativeChecks(fixture)
  } finally {
    if (fixture) await fixture.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

const watchdog = setTimeout(() => {
  check(false, `the selfcheck finished inside ${WATCHDOG_MS}ms`)
  report()
  process.exit(1)
}, WATCHDOG_MS)
watchdog.unref?.()

main()
  .then(() => {
    check(checks > 0, 'at least one assertion ran (a zero-assertion run is not a pass)')
    console.log('mcp.selfcheck: sections A–F complete')
  })
  .catch((err) => {
    check(false, 'the runner completed without throwing', err instanceof Error ? (err.stack ?? err.message) : String(err))
  })
  .finally(() => {
    clearTimeout(watchdog)
    report()
    // Give a piped stdout a moment to flush, then make sure a lingering child or
    // socket can never leave a green-looking hung process behind.
    const code = process.exitCode ?? 1
    setTimeout(() => process.exit(code), 1_500).unref?.()
  })
