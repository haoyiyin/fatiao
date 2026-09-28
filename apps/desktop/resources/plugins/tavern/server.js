// tavern/server.js — the local web tavern: a node:http server bound to
// 127.0.0.1 that serves the page in ./web and a small JSON API over the pack's
// own store (library.js / chats.js / settings.js) plus the LLM layer (llm.js).
//
// Pure ESM, node builtins only (core/* used for parsing, assembling and
// exports). Never binds anything but 127.0.0.1, and cross-origin browser
// requests are rejected before any handler runs.
//
// Routes (all JSON bodies unless noted):
//   GET    /                          → the page (web/index.html + assets)
//   GET    /api/state                 → cards, chats, worlds, presets, settings
//   GET    /api/cards                 POST /api/cards           (create/update)
//   GET    /api/cards/:id             DELETE /api/cards/:id
//   GET    /api/cards/:id/avatar      POST (raw PNG) / DELETE
//   POST   /api/cards/import?filename=name.png
//   GET    /api/cards/:id/export?format=png|json|charx
//   GET    /api/worlds                POST /api/worlds
//   GET    /api/worlds/:id            DELETE /api/worlds/:id
//   GET    /api/worlds/:id/export     POST /api/worlds/import?filename=…
//   GET    /api/presets               POST /api/presets
//   GET    /api/presets/:id           DELETE /api/presets/:id
//   GET    /api/chats                 POST /api/chats
//   GET    /api/chats/:id             DELETE /api/chats/:id   PATCH /api/chats/:id
//   POST   /api/chats/:id/send        → NDJSON frames {t:'delta'|'done'|'error'}
//   GET    /api/settings              PUT /api/settings
//
// The chat stream is deliberately NDJSON (not SSE): one JSON frame per line,
// flushed as it is produced; the page reads it with fetch + ReadableStream.

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseResource, cardExportBuffer, sniffKind } from './importer.js'
import { defaultPreset } from './core/preset.js'
import { assemble } from './core/pipeline.js'
import { complete } from './llm.js'
import { str, slug } from './store.js'

/** Error carrying a stable code the page localizes (see web/app.js errorText). */
function kindError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

const HOST = '127.0.0.1'
const MAX_BODY_BYTES = 64 * 1024 * 1024
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
])

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendError(res, status, message, fatiaoCode) {
  sendJson(res, status, fatiaoCode ? { error: message, code: fatiaoCode } : { error: message })
}

/**
 * A user-facing download name that keeps non-ASCII display names (the internal
 * id is an ASCII slug, so `slug(name)` turned every CJK card into `card.png`).
 * Path-hostile characters are folded to spaces; the id is only the fallback.
 */
function downloadName(name, fallbackId, ext) {
  const cleaned = str(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  const base = cleaned || slug(str(fallbackId), 'file')
  return `${base}.${ext}`
}

function sendBinary(res, status, buf, contentType, filename) {
  const headers = {
    'content-type': contentType,
    'content-length': buf.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }
  if (filename) {
    // RFC 6266: keep an ASCII fallback plus the UTF-8 form, so CJK names stay
    // readable instead of degrading to the internal slug id.
    const ascii = String(filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
    headers['content-disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  }
  res.writeHead(status, headers)
  res.end(buf)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let overflow = false
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        // Drain (do NOT destroy): killing the socket mid-upload showed up as a
        // bare `fetch failed` in the browser (RB-4). Finishing the read lets a
        // clean 413 answer come back instead.
        overflow = true
        chunks.length = 0
        return
      }
      if (!overflow) chunks.push(chunk)
    })
    req.on('end', () => {
      if (overflow) {
        const err = new Error(`file too large (${size} bytes)`)
        err.code = 'E_IMPORT_TOO_LARGE'
        reject(err)
        return
      }
      resolve(Buffer.concat(chunks))
    })
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const buf = await readBody(req)
  if (!buf.length) return {}
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/**
 * Reject cross-site requests. Two independent checks:
 *   - a browser Origin must match our own host (classic CSRF);
 *   - the Host header must be a loopback name, so a DNS-rebinding page
 *     (Origin-less requests aimed at a name that resolves to 127.0.0.1) is
 *     refused even though it never sends an Origin the browser controls.
 */
function requestAllowed(req) {
  const host = String(req.headers.host || '')
  const hostname = host.replace(/^\[/, '').split(']')[0].split(':')[0]
  if (host && !['127.0.0.1', 'localhost', '::1'].includes(hostname)) return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * @param {object} deps
 * @param {object} deps.lib        createLibrary() result
 * @param {object} deps.chats      createChatStore() result
 * @param {object} deps.settings   createSettings() result
 * @param {(name:string,args:unknown)=>Promise<unknown>} deps.hostCall
 * @param {string} deps.packDir    absolute pack directory (serves ./web)
 * @param {(line:string)=>void} deps.log
 */
export function createTavernServer(deps) {
  const { lib, chats, settings, hostCall, packDir, log } = deps
  let server = null
  let port = 0
  let requests = 0

  // ── helpers ───────────────────────────────────────────────────────────────

  function cardGreetings(cardId) {
    const rec = lib.readCard(cardId)
    if (!rec) throw new Error('角色卡不存在')
    const data = rec.envelope.data || {}
    const pool = [str(data.first_mes)]
      .concat(Array.isArray(data.alternate_greetings) ? data.alternate_greetings : [])
      .map((g) => str(g))
      .filter((g) => g.trim() !== '')
    return { rec, pool }
  }

  /** Build the assemble() input for one generation from chat state. */
  function assembleInput(chat, genType) {
    const rec = lib.readCard(chat.cardId)
    if (!rec) throw new Error('角色卡不存在，可能已被删除')
    const worlds = []
    for (const id of chat.worldIds) {
      const book = lib.readWorld(id)
      if (book) worlds.push({ kind: 'chat', book })
    }
    if (rec.envelope.data && rec.envelope.data.character_book && typeof rec.envelope.data.character_book === 'object') {
      worlds.push({ kind: 'character', book: rec.envelope.data.character_book })
    }
    const preset = chat.presetId ? lib.readPreset(chat.presetId) || defaultPreset() : lib.readPreset('default') || defaultPreset()
    const s = settings.read()
    const persona = s.personaName || s.personaDescription ? { name: s.personaName, description: s.personaDescription } : null
    return {
      cards: [{ ...rec.envelope, id: rec.id }],
      activeCardId: rec.id,
      persona,
      preset,
      worlds,
      history: chat.messages.map((m) => ({ role: m.role, content: m.content })),
      genType,
      greeting: '',
      rng: Math.random,
    }
  }

  async function handleSend(req, res, chatId) {
    const body = await readJsonBody(req)
    const mode = body.mode === 'continue' || body.mode === 'regenerate' ? body.mode : 'chat'
    const text = str(body.text).trim()
    let chat = chats.getChat(chatId)

    if (mode === 'chat') {
      if (!text) throw new Error('消息不能为空')
      chat = chats.appendMessages(chatId, [{ role: 'user', content: text }])
    } else if (mode === 'regenerate') {
      // Nothing is written here: the prompt is assembled from an in-memory view
      // with the trailing assistant turn dropped, and the replacement lands in
      // ONE write only after the model answered (a failed regenerate must not
      // delete the greeting or the previous reply — user-simulation H1/H2).
      if (!chat.messages.some((m) => m.role === 'user')) throw new Error('还没有可重新生成的内容')
      const trimmed = chat.messages.slice()
      while (trimmed.length > 0 && trimmed[trimmed.length - 1].role === 'assistant') trimmed.pop()
      chat = { ...chat, messages: trimmed }
    } else if (!chat.messages.some((m) => m.role === 'assistant')) {
      throw new Error('还没有可继续的内容')
    }

    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    let closed = false
    req.on('close', () => {
      closed = true
    })
    const writeFrame = (frame) => {
      if (closed || res.writableEnded) return
      res.write(JSON.stringify(frame) + '\n')
    }

    try {
      const rec = lib.readCard(chat.cardId)
      const cardName = rec ? str(rec.envelope.data.name, chat.cardId) : chat.cardId
      const s = settings.read()
      const preset = chat.presetId ? lib.readPreset(chat.presetId) || defaultPreset() : lib.readPreset('default') || defaultPreset()
      const input = assembleInput(chat, mode === 'continue' ? 'continue' : 'normal')
      const assembled = assemble(input)
      const result = await complete({
        settings: s,
        preset,
        system: assembled.system,
        messages: assembled.messages,
        charName: cardName,
        userName: s.personaName || 'User',
        genType: mode === 'continue' ? 'continue' : 'normal',
        onDelta: (chunk) => writeFrame({ t: 'delta', text: chunk }),
        hostCall,
      })
      const updated = chats.commitAssistant(chatId, result.text, { dropTrailingAssistant: mode === 'regenerate' })
      writeFrame({
        t: 'done',
        message: updated.messages[updated.messages.length - 1],
        chat: { id: updated.id, updatedAt: updated.updatedAt, messageCount: updated.messages.length },
        source: s.source,
        warning: result.warning,
        diagnostics: assembled.diagnostics ? { errors: assembled.diagnostics.errors || 0 } : undefined,
      })
    } catch (err) {
      writeFrame({ t: 'error', message: err instanceof Error ? err.message : String(err) })
    } finally {
      if (!res.writableEnded) res.end()
    }
  }

  // ── routing ───────────────────────────────────────────────────────────────

  const routes = []
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler })

  route('GET', '/api/state', async () => ({
    cards: lib.listCards(),
    chats: chats.listChats(),
    worlds: lib.listWorlds(),
    presets: lib.listPresets(),
    settings: settings.forClient(),
    stats: { ...lib.stats(), chats: chats.count() },
  }))

  // cards ─────────────────────────────────────────────────────────────────
  route('GET', '/api/cards', async () => ({ cards: lib.listCards() }))
  route('POST', '/api/cards', async (req) => lib.saveCard(await readJsonBody(req)))
  route('GET', '/api/cards/:id', async (req, res, p) => {
    const rec = lib.readCard(p.id)
    if (!rec) return sendError(res, 404, '角色卡不存在')
    return { id: rec.id, card: rec.envelope, name: str(rec.envelope.data.name, rec.id), hasAvatar: rec.hasAvatar }
  })
  route('DELETE', '/api/cards/:id', async (req, res, p) => {
    const out = lib.deleteCard(p.id)
    const removed = chats.removeByCard(p.id)
    return { ...out, chatsRemoved: removed }
  })
  route('GET', '/api/cards/:id/avatar', async (req, res, p) => {
    const buf = lib.avatarBytes(p.id)
    if (!buf) return sendError(res, 404, '没有头像')
    return sendBinary(res, 200, buf, 'image/png')
  })
  route('POST', '/api/cards/:id/avatar', async (req, res, p) => {
    const buf = await readBody(req)
    return lib.setAvatar(p.id, buf)
  })
  route('DELETE', '/api/cards/:id/avatar', async (req, res, p) => lib.clearAvatar(p.id))
  route('GET', '/api/cards/:id/export', async (req, res, p, query) => {
    const rec = lib.readCard(p.id)
    if (!rec) return sendError(res, 404, '角色卡不存在')
    const format = ['png', 'json', 'charx'].includes(query.get('format') || '') ? query.get('format') : 'png'
    const avatar = rec.hasAvatar ? lib.avatarBytes(p.id) : null
    const { buffer, ext } = cardExportBuffer(rec.envelope, { format, avatarPng: avatar || undefined })
    const filename = downloadName(str(rec.envelope.data.name, p.id), p.id, ext)
    return sendBinary(res, 200, buffer, ext === 'json' ? 'application/json; charset=utf-8' : 'application/octet-stream', filename)
  })

  // worlds ────────────────────────────────────────────────────────────────
  route('GET', '/api/worlds', async () => ({ worlds: lib.listWorlds() }))
  route('POST', '/api/worlds', async (req) => lib.saveWorld(await readJsonBody(req)))
  route('GET', '/api/worlds/:id', async (req, res, p) => {
    const book = lib.readWorld(p.id)
    if (!book) return sendError(res, 404, '世界书不存在')
    return { id: p.id, book }
  })
  route('DELETE', '/api/worlds/:id', async (req, res, p) => lib.deleteWorld(p.id))
  route('GET', '/api/worlds/:id/export', async (req, res, p) => {
    const book = lib.readWorld(p.id)
    if (!book) return sendError(res, 404, '世界书不存在')
    const text = lib.bookToStJson(book)
    const filename = downloadName(str(book.name, p.id), p.id, 'json')
    return sendBinary(res, 200, Buffer.from(text, 'utf8'), 'application/json; charset=utf-8', filename)
  })

  // presets ───────────────────────────────────────────────────────────────
  route('GET', '/api/presets', async () => ({ presets: lib.listPresets() }))
  route('POST', '/api/presets', async (req) => lib.savePreset(await readJsonBody(req)))
  route('GET', '/api/presets/:id', async (req, res, p) => {
    const preset = lib.readPreset(p.id)
    if (!preset) return sendError(res, 404, '预设不存在')
    return { id: p.id, preset }
  })
  route('DELETE', '/api/presets/:id', async (req, res, p) => lib.deletePreset(p.id))

  // chats ─────────────────────────────────────────────────────────────────
  route('GET', '/api/chats', async () => ({ chats: chats.listChats() }))
  route('POST', '/api/chats', async (req) => {
    const body = await readJsonBody(req)
    const cardId = str(body.cardId)
    const { rec, pool } = cardGreetings(cardId)
    const idx = Number.isInteger(body.greetingIndex) ? body.greetingIndex : 0
    const greeting = pool[idx] !== undefined ? pool[idx] : pool[0] || ''
    return chats.createChat({
      cardId,
      title: str(body.title).trim() || str(rec.envelope.data.name, cardId),
      worldIds: Array.isArray(body.worldIds) ? body.worldIds : [],
      presetId: body.presetId,
      greeting,
      fallbackTitle: str(rec.envelope.data.name, cardId),
    })
  })
  route('GET', '/api/chats/:id', async (req, res, p) => {
    const chat = chats.getChat(p.id)
    if (!chat) return sendError(res, 404, '会话不存在')
    return chat
  })
  route('PATCH', '/api/chats/:id', async (req, res, p) => chats.updateChat(p.id, await readJsonBody(req)))
  route('DELETE', '/api/chats/:id', async (req, res, p) => chats.removeChat(p.id))

  // settings ──────────────────────────────────────────────────────────────
  route('GET', '/api/settings', async () => settings.forClient())
  route('PUT', '/api/settings', async (req) => {
    settings.write(await readJsonBody(req))
    // Never echo the raw key back to the browser.
    return settings.forClient()
  })

  // imports (raw bytes) ───────────────────────────────────────────────────
  route('POST', '/api/cards/import', async (req, res, p, query) => {
    const buf = await readBody(req)
    if (!buf.length) throw new Error('导入内容为空')
    const filename = query.get('filename') || 'card.png'
    // Content sniffing, not the filename: picking a world book here used to
    // create a same-named character card with no warning (user-simulation M4).
    if (sniffKind(buf) === 'world') throw kindError('E_IMPORT_WORLD_AS_CARD', '这看起来是世界书（不是角色卡），请到「世界书」里导入')
    return lib.importParsed(parseResource(buf, filename, 'card'))
  })
  route('POST', '/api/worlds/import', async (req, res, p, query) => {
    const buf = await readBody(req)
    if (!buf.length) throw new Error('导入内容为空')
    const filename = query.get('filename') || 'world.json'
    if (sniffKind(buf) === 'card') throw kindError('E_IMPORT_CARD_AS_WORLD', '这看起来是角色卡，请用「导入角色卡」')
    return lib.importParsed(parseResource(buf, filename, 'world'))
  })

  // chat send (streaming) ─────────────────────────────────────────────────
  route('POST', '/api/chats/:id/send', async (req, res, p) => {
    await handleSend(req, res, p.id)
    return undefined
  })

  // ── request dispatch ──────────────────────────────────────────────────────

  function matchRoute(method, pathname) {
    for (const r of routes) {
      if (r.method !== method) continue
      const parts = r.pattern.split('/')
      const got = pathname.split('/')
      if (parts.length !== got.length) continue
      const params = {}
      let ok = true
      for (let i = 0; i < parts.length; i += 1) {
        const want = parts[i]
        const have = got[i]
        if (want.startsWith(':')) {
          if (!have) {
            ok = false
            break
          }
          params[want.slice(1)] = decodeURIComponent(have)
        } else if (want !== have) {
          ok = false
          break
        }
      }
      if (ok) return { route: r, params }
    }
    return null
  }

  async function handle(req, res) {
    requests += 1
    try {
      const url = new URL(req.url || '/', `http://${HOST}:${port || 0}`)
      const pathname = url.pathname

      if (pathname.startsWith('/api/')) {
        if (!requestAllowed(req)) return sendError(res, 403, 'cross-origin request rejected')
        const hit = matchRoute(req.method || 'GET', pathname)
        if (!hit) return sendError(res, 404, 'not found')
        const out = await hit.route.handler(req, res, hit.params, url.searchParams)
        if (res.writableEnded) return undefined
        if (out === undefined) {
          sendJson(res, 200, { ok: true })
          return undefined
        }
        sendJson(res, 200, out)
        return undefined
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        const entry = STATIC_FILES.get(pathname)
        if (entry) {
          const [file, type] = entry
          let buf
          try {
            buf = readFileSync(join(packDir, 'web', file))
          } catch {
            return sendError(res, 500, `missing web asset: ${file}`)
          }
          res.writeHead(200, {
            'content-type': type,
            'content-length': buf.length,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          })
          res.end(req.method === 'HEAD' ? undefined : buf)
          return undefined
        }
        if (pathname === '/favicon.ico') {
          res.writeHead(204, { 'cache-control': 'no-store' })
          res.end()
          return undefined
        }
      }
      return sendError(res, 404, 'not found')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (log) log(`request failed: ${message}`)
      // Missing resources answer 404 like the static routes do; everything else
      // stays 400.
      if (!res.writableEnded) {
        const status = err && err.code === 'E_IMPORT_TOO_LARGE' ? 413 : /not found$/i.test(message) ? 404 : 400
        sendError(res, status, message, err && err.code)
      }
      return undefined
    }
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  const sockets = new Set()

  function listen(desiredPort) {
    return new Promise((resolve, reject) => {
      const srv = createServer((req, res) => {
        void handle(req, res)
      })
      srv.on('connection', (socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
      })
      const onError = (err) => {
        srv.removeListener('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        srv.removeListener('error', onError)
        server = srv
        const address = srv.address()
        port = address && typeof address === 'object' ? address.port : desiredPort
        resolve(port)
      }
      srv.once('error', onError)
      srv.once('listening', onListening)
      srv.listen(desiredPort, HOST)
    })
  }

  function close() {
    return new Promise((resolve) => {
      const srv = server
      server = null
      if (!srv) {
        resolve()
        return
      }
      try {
        srv.close(() => resolve())
      } catch {
        resolve()
      }
      // `close()` alone waits for open connections — a streaming reply would
      // block a restart / before-quit for minutes (user-simulation config M-3/M-4).
      // Drop the idle keep-alives and the in-flight streams right away.
      try {
        srv.closeAllConnections?.()
      } catch {
        /* older node: fall through to the socket sweep */
      }
      for (const socket of sockets) {
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
      }
      sockets.clear()
    })
  }

  return {
    listen,
    close,
    status: () => ({ running: !!server, port, url: server ? `http://${HOST}:${port}` : '', requests }),
    /** Effective port once listening (0 when stopped). */
    get port() {
      return port
    },
  }
}
