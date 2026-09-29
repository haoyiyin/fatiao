// inbound.js — the inbound side of the Signal channel: `receive` notifications
// become agent runs, and everything the agent produced gets delivered.
//
// Split out of backend.js to keep both files readable. It owns no process: the
// daemon session is injected via `getRpc()`, host services via `hostCall`, and
// the senders via `outbound` (so a selfcheck can drive the whole path offline).

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'

import {
  COMMANDS,
  ERR_RATE_LIMIT,
  ERR_SIGNAL_DOWN,
  ERR_UNTRUSTED,
  SLUG,
  attachmentKey,
  attachmentList,
  attachmentFrameBytes,
  clockTitle,
  dataMessageOf,
  envelopeId,
  inboundFileName,
  inboundText,
  isGroupMessage,
  isSyncEnvelope,
  kindForName,
  mediaGoal,
  peerSafeReason,
  receiveParams,
  senderOf,
} from './protocol.js'
import { readOutbox, writeOutbox, enqueueOutbox } from './outbox.js'
import { readSession, sessionIdForPeer, writeSession } from './sessionmap.js'
import {
  classifySendError,
  isDeniedSendPath,
  sendMediaFile as realSendMediaFile,
  sendText as realSendText,
  sendTyping as realSendTyping,
} from './outbound.js'
import { truncateReason } from './store.js'

/** "typing…" shows for 15s in the client; refreshed only at dispatch. */
const SEND_TIMEOUT_MS = 60_000
/** `getAttachment` may have to wait for the daemon to write the file to disk. */
const GET_ATTACHMENT_TIMEOUT_MS = 120_000
const RUN_STALE_MS = 5 * 60 * 1000
const DRAIN_RATE_LIMIT_COOLDOWN_MS = 60_000
const DRAIN_DOWN_COOLDOWN_MS = 5000
const DRAIN_MAX_ATTEMPTS = 20

/** Never overwrite an upload: after 1000 collisions fall back to a hash tail. */
function uniqueName(dir, name) {
  const ext = extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  let candidate = name
  for (let i = 2; existsSync(join(dir, candidate)); i++) {
    candidate = `${stem}-${i}${ext}`
    if (i > 1000) {
      candidate = `${stem}-${createHash('sha1').update(`${name}:${i}`).digest('hex').slice(0, 6)}${ext}`
      break
    }
  }
  return candidate
}

/**
 * @param store       createStore(...) instance
 * @param hostCall    (name, args) => Promise — host services
 * @param getRpc      () => live daemon session or null
 * @param outbound    optional test seam (defaults to the real senders)
 * @param warn        warn-once logger
 * @param recordError writes the channel's lastError
 */
export function createInbound({ store, hostCall, getRpc, outbound, warn, recordError, log }) {
  // Production callers pass nothing and get the real senders; a selfcheck
  // overrides them to observe what would go on the wire.
  const sendTextReal = outbound?.sendText ?? realSendText
  const sendMediaFileReal = outbound?.sendMediaFile ?? realSendMediaFile
  const sendTypingReal = outbound?.sendTyping ?? realSendTyping
  const warnOnce = typeof warn === 'function' ? warn : () => {}
  const say = typeof log === 'function' ? log : () => {}

  const peerChains = new Map()
  const runChains = new Map()
  const runStartedAt = new Map()
  let drainInFlight = null
  let drainNotBefore = 0

  function rpc() {
    const r = getRpc()
    return r && r.alive !== false ? r : null
  }

  /** Remembered rebound id (tombstoned sessions) or the derived one. */
  function activeSessionId(peer) {
    return store.activeSessionId(peer) || sessionIdForPeer(store.roomKeyFor(peer))
  }

  function sessionRecord(sessionId) {
    return readSession(store.dataDir(), sessionId)
  }

  // ── inbound frames ──

  function handleNotification({ method, params }) {
    if (method !== 'receive') {
      warnOnce(`notif:${method}`, `ignoring unsupported notification: ${method}`)
      return
    }
    const parsed = receiveParams(params)
    if (!parsed) return
    void handleEnvelope(parsed.envelope).catch((e) => recordError(e))
  }

  async function handleEnvelope(envelope) {
    // Messages the user typed on their own phone arrive as syncMessage; running
    // the agent on them would make the bot answer the user's own messages (a
    // note-to-self would even loop).
    if (isSyncEnvelope(envelope)) return
    const data = dataMessageOf(envelope)
    if (!data) return
    if (isGroupMessage(data)) {
      warnOnce('group', 'group message ignored (v1 supports direct messages only)')
      return
    }
    const text = inboundText(data)
    const attachments = attachmentList(data)
    if (!text && attachments.length === 0) return

    const sender = senderOf(envelope)
    if (!sender.peerKey) return

    const cfg = store.readConfig()
    if (!cfg.enabled || !cfg.account) return

    const id = envelopeId(envelope, sender)
    // Identity dedupe is primary; the content fingerprint exists only for a
    // redelivery that lost its id, so two identical "ok" messages both get through.
    if (id) {
      if (store.dedupe.isDuplicate(`id:${id}`)) return
      store.markDelivered(id)
    } else {
      const fp = createHash('md5')
        .update(`${text}|${attachments.map(attachmentKey).join(',')}`, 'utf8')
        .digest('hex')
      if (store.dedupe.isDuplicate(`content:${sender.peerKey}:${fp}`)) return
    }

    if (!store.peerAllowed(cfg, sender)) return
    store.writeState({ lastInboundAt: Date.now() })

    // Serialize the whole delivery per peer (attachment fetch included): the agent
    // must see messages in arrival order, and a media-bearing message must not
    // overtake an earlier text one.
    await chainPerPeer(sender.peerKey, () => deliverMessage(cfg, sender, text, attachments, envelope))
  }

  function chainPerPeer(peer, fn) {
    const prev = peerChains.get(peer) || Promise.resolve()
    const run = prev.then(fn, fn)
    const guard = run.catch(() => {})
    peerChains.set(peer, guard)
    void guard.then(() => {
      if (peerChains.get(peer) === guard) peerChains.delete(peer)
    })
    return run
  }

  /** One agent run at a time per session; a wedged run is skipped after 5 min. */
  async function runSerialized(sessionId, fn) {
    const prev = runChains.get(sessionId)
    if (prev) {
      const startedAt = Number(runStartedAt.get(sessionId)) || 0
      if (Date.now() - startedAt < RUN_STALE_MS) await prev.catch(() => {})
      else warnOnce(`stale:${sessionId}`, 'previous run still in flight after 5min; dispatching anyway')
    }
    const p = fn()
    runStartedAt.set(sessionId, Date.now())
    const guard = p.catch(() => {})
    runChains.set(sessionId, guard)
    void guard.then(() => {
      if (runChains.get(sessionId) === guard) runChains.delete(sessionId)
      runStartedAt.delete(sessionId)
    })
    return p
  }

  async function deliverMessage(cfg, sender, text, attachments, envelope) {
    const peer = sender.peerKey
    if (String(text).trim().startsWith('/') && (await handleCommand(cfg, peer, text))) return

    const sessionId = activeSessionId(peer)
    const isNewSession = !sessionRecord(sessionId)
    // A file-only first message is titled by the wall-clock stamp; later messages
    // never carry a title (the host stamps it write-once).
    const firstMessage = text || clockTitle()

    const ensured = await hostCall('ensureSessionDir', {
      sessionId,
      ...(isNewSession ? { firstMessage } : {}),
      permissionMode: { approvals: 'auto' },
    })
    const runSessionId = typeof ensured?.sessionId === 'string' && ensured.sessionId ? ensured.sessionId : sessionId
    if (runSessionId !== sessionId) {
      // Tombstoned id → the host allocated a fresh session. Stick to it, or every
      // later message would spawn yet another conversation.
      console.warn(`[${SLUG}] session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
      store.rememberSessionId(store.roomKeyFor(peer), runSessionId)
    }

    const uploaded = []
    const failed = []
    const media = attachments.map((att, i) => {
      const kind = kindForName(att.filename, att.contentType)
      return { att, kind, name: inboundFileName(att, kind, i + 1) }
    })

    if (media.length > 0) {
      const sessionDir = typeof ensured?.absolutePath === 'string' ? ensured.absolutePath : ''
      let uploads = ''
      if (sessionDir) {
        uploads = join(sessionDir, 'uploads')
        mkdirSync(uploads, { recursive: true })
      }
      for (const m of media) {
        try {
          if (!uploads) throw new Error('会话目录不可用')
          if (m.att.size && m.att.size > cfg.maxFileMB * 1024 * 1024) {
            throw new Error(`超过 ${cfg.maxFileMB} MB 上限`)
          }
          const buf = await downloadAttachment(m.att, sender, cfg)
          const name = uniqueName(uploads, m.name)
          writeFileSync(join(uploads, name), buf)
          uploaded.push({ name, relPath: `uploads/${name}`, size: buf.length })
        } catch (e) {
          failed.push(m.name)
          console.warn(`[${SLUG}] attachment fetch failed (${m.name}): ${truncateReason(e)}`)
        }
      }
    }

    writeSession(store.dataDir(), runSessionId, {
      sessionId: runSessionId,
      peerId: peer,
      peerNumber: sender.number,
      peerUuid: sender.uuid,
      peerName: sender.name,
      accountId: cfg.account,
      chatType: 'direct',
      lastMessageAt: Number(envelope?.timestamp) || Date.now(),
      lastInboundAt: Date.now(),
    })

    // "typing…" in the Signal client while the agent works.
    const live = rpc()
    if (live && sendTypingReal) {
      void sendTypingReal({ rpc: live, peer, stop: false }).catch(() => {})
    }

    // When files arrived the host appends its own `[附件] …` note to the goal, so
    // the goal stays text-only. A media-only message with nothing downloadable
    // still needs the names, or the agent sees an empty goal.
    let goal = text
    if (!goal && media.length > 0 && uploaded.length === 0) goal = mediaGoal(media)
    if (failed.length > 0) goal += `\n（附件下载失败：${failed.join('、')}）`

    const opts = { sessionId: runSessionId, goal, permissionMode: { approvals: 'auto' } }
    if (uploaded.length > 0) opts.attachments = uploaded
    const res = await runSerialized(runSessionId, () => hostCall('agentRun', opts))
    if (res && res.ok === false) {
      await replyFailure(cfg, peer, new Error(String(res?.message || 'agent run failed')))
    }
  }

  /**
   * Fetches one inbound attachment over JSON-RPC. `getAttachment` is the supported
   * route (GetAttachmentCommand): it returns the bytes base64-encoded, so we never
   * guess signal-cli's on-disk attachment layout, which differs per platform.
   */
  async function downloadAttachment(att, sender, cfg) {
    const live = rpc()
    if (!live) {
      const err = new Error('signal-cli 未在运行')
      err.code = ERR_SIGNAL_DOWN
      throw err
    }
    const res = await live.request(
      'getAttachment',
      { id: att.id, recipient: sender.number || sender.peerKey },
      {
        timeoutMs: GET_ATTACHMENT_TIMEOUT_MS,
        // The response is one base64 line: it must be allowed to exceed the
        // default stdout frame cap, or the bytes are dropped and the request
        // dies on its timeout instead of delivering the file.
        maxFrameBytes: attachmentFrameBytes(cfg.maxFileMB),
      },
    )
    const b64 = typeof res?.data === 'string' ? res.data : ''
    if (!b64) throw new Error('附件内容为空')
    return Buffer.from(b64, 'base64')
  }

  /** Best-effort "something went wrong" line so a failed turn is never silent. */
  async function replyFailure(cfg, peer, err) {
    const live = rpc()
    if (!cfg.enabled || !live) return
    try {
      await sendTextReal({
        rpc: live,
        peer,
        // Never hand a local absolute path (or an internal code) to the peer.
        text: `⚠️ 处理失败，请稍后重试（${peerSafeReason(err)}）`,
        chunkChars: cfg.chunkChars,
        chunkDelayMs: cfg.chunkDelayMs,
        timeoutMs: SEND_TIMEOUT_MS,
      })
    } catch (e) {
      console.warn(`[${SLUG}] failure notice failed: ${truncateReason(e)}`)
    }
  }

  // ── commands (answered by the pack, never sent to the agent) ──

  const HELP = [
    '可用命令：',
    '/new — 开启新会话',
    '/status — 查看渠道状态',
    '/stop — 停止当前任务',
    '/help — 本说明',
  ].join('\n')

  async function handleCommand(cfg, peer, text) {
    const cmd = String(text).trim().toLowerCase().split(/\s+/)[0]
    if (!COMMANDS.includes(cmd)) return false
    const live = rpc()
    if (!live) return false
    const say_line = (line) =>
      sendTextReal({
        rpc: live,
        peer,
        text: line,
        chunkChars: cfg.chunkChars,
        chunkDelayMs: cfg.chunkDelayMs,
        timeoutMs: SEND_TIMEOUT_MS,
      }).catch((e) => {
        console.warn(`[${SLUG}] command reply failed: ${truncateReason(e)}`)
        // A channel answer that could not go out is queued, never dropped: the
        // drain retries it (rate-limit / daemon-down are not the caller's fault).
        try {
          enqueueOutbox(store.dataDir(), { kind: 'text', peer, text: line })
        } catch (e2) {
          console.warn(`[${SLUG}] command reply could not be queued: ${truncateReason(e2)}`)
        }
      })

    if (cmd === '/new' || cmd === '/reset') {
      store.rotateRoom(peer)
      await say_line('已开启新会话，之前的内容还在左侧任务列表里。直接说你要做什么就行。')
      return true
    }
    if (cmd === '/status') {
      const st = store.readState()
      await say_line(
        [
          `状态：${rpc() ? '已连接' : '未连接'}`,
          `过程消息：${cfg.replyProgress === 'verbose' ? '详细（每步）' : cfg.replyProgress === 'chat' ? '只发进度' : '只发最终回复'}`,
          `单聊策略：${cfg.dmPolicy === 'open' ? '所有人' : '仅白名单'}`,
          st.lastError ? `最近错误：${peerSafeReason(st.lastError)}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      )
      return true
    }
    if (cmd === '/stop') {
      let stopped = false
      try {
        const res = await hostCall('agentCancel', { sessionId: activeSessionId(peer) })
        stopped = res?.ok !== false && res?.value?.alreadyIdle !== true
      } catch (e) {
        console.warn(`[${SLUG}] /stop failed: ${truncateReason(e)}`)
      }
      await say_line(stopped ? '已停止当前任务。' : '当前没有在跑的任务。')
      return true
    }
    await say_line(HELP)
    return true
  }

  // ── outbox drain ──
  // The pi-extension cannot hold the account lock (signal-cli takes an exclusive
  // one), so it spools replies into data/outbox.json and this drain delivers
  // them. The queue is also the retry lane for rate limits and daemon restarts.

  function outboxKey(e) {
    return `${String(e.kind)}|${String(e.peer)}|${Number(e.ts) || 0}|${String(e.text ?? e.path)}`
  }

  function pendingCount() {
    try {
      return readOutbox(store.dataDir()).length
    } catch {
      return 0
    }
  }

  async function drain() {
    if (drainInFlight) return drainInFlight
    drainInFlight = drainInner().finally(() => {
      drainInFlight = null
    })
    return drainInFlight
  }

  async function drainInner() {
    const cfg = store.readConfig()
    const live = rpc()
    if (!cfg.enabled || !cfg.account || !live) return 0
    if (drainNotBefore > Date.now()) return 0
    const entries = readOutbox(store.dataDir())
    if (entries.length === 0) return 0

    const delivered = new Set()
    const consumed = new Set()
    const upserts = new Map()
    let sent = 0

    for (const e of entries) {
      const key = outboxKey(e)
      const peer = String(e.peer || '')
      if (!peer) {
        consumed.add(key)
        continue
      }
      try {
        if (e.kind === 'file') {
          const path = String(e.path || '')
          if (isDeniedSendPath(path, store.root)) {
            const err = new Error('拒绝发送 dataRoot/agent 下的文件')
            err.code = 'E_DENIED_PATH'
            throw err
          }
          await sendMediaFileReal({
            rpc: live,
            peer,
            filePath: path,
            caption: String(e.caption || ''),
            maxFileMB: cfg.maxFileMB,
            timeoutMs: SEND_TIMEOUT_MS,
            // The queue IS the retry lane: an in-band rate-limit backoff would
            // freeze the drain (and the daemon) for as long as the hint says.
            rateLimitRetries: 0,
          })
        } else {
          await sendTextReal({
            rpc: live,
            peer,
            text: String(e.text || ''),
            chunkChars: cfg.chunkChars,
            chunkDelayMs: cfg.chunkDelayMs,
            timeoutMs: SEND_TIMEOUT_MS,
            rateLimitRetries: 0,
          })
        }
        sent++
        delivered.add(key)
      } catch (err) {
        const cls = classifySendError(err)
        if (!cls.retryable) {
          // A permanently rejected message must not sit in the queue forever.
          say(`outbox entry dropped (${cls.code}): ${truncateReason(err)}`)
          if (cls.code !== 'E_DENIED_PATH') await replyFailure(cfg, peer, err)
          consumed.add(key)
          continue
        }
        // Not our fault: a rate limit / a dead daemon must not age the entry out.
        const cooldown = cls.code === ERR_RATE_LIMIT ? DRAIN_RATE_LIMIT_COOLDOWN_MS : DRAIN_DOWN_COOLDOWN_MS
        drainNotBefore = Date.now() + Math.max(cooldown, Number(cls.retryAfterMs) || 0)
        if (cls.code === ERR_RATE_LIMIT) store.writeState({ rateLimitedUntil: drainNotBefore })
        const attempts = cls.agesEntry ? (Number(e.attempts) || 0) + 1 : Number(e.attempts) || 0
        if (attempts > DRAIN_MAX_ATTEMPTS) {
          say(`outbox entry dropped after ${attempts} attempts: ${truncateReason(err)}`)
          consumed.add(key)
          continue
        }
        if (e.kind === 'text') {
          const remaining = Array.isArray(err?.remaining) && err.remaining.length ? err.remaining : [String(e.text || '')]
          if (remaining.length === 1 && remaining[0] === String(e.text || '')) {
            upserts.set(key, { ...e, attempts, lastError: truncateReason(err) })
          } else {
            // Some chunks already went out — queue only the unsent tail.
            consumed.add(key)
            for (const chunk of remaining) {
              const next = { ...e, text: chunk, attempts, lastError: truncateReason(err) }
              upserts.set(outboxKey(next), next)
            }
          }
        } else {
          upserts.set(key, { ...e, attempts, lastError: truncateReason(err) })
        }
        if (cls.code === ERR_UNTRUSTED) await replyFailure(cfg, peer, err)
        // One failure stops the drain: the remaining entries face the same
        // daemon/quota and would fail identically.
        break
      }
    }

    // Re-read before writing: entries the extension appended while we were
    // sending must survive (a blind snapshot write would clobber them).
    const merged = []
    const seen = new Set()
    for (const e of readOutbox(store.dataDir())) {
      const key = outboxKey(e)
      if (delivered.has(key) || consumed.has(key)) continue
      const updated = upserts.get(key)
      if (updated) {
        merged.push(updated)
        seen.add(key)
        continue
      }
      merged.push(e)
    }
    for (const [key, entry] of upserts) {
      if (!seen.has(key)) merged.push(entry)
    }
    writeOutbox(store.dataDir(), merged)
    if (sent > 0 || merged.length !== entries.length) {
      say(`outbox: delivered ${sent}, pending ${merged.length}`)
    }
    return sent
  }

  return {
    handleNotification,
    handleEnvelope,
    drain,
    pendingCount,
    activeSessionId,
    /** Test/debug seam: clears the cooldown imposed by a failed drain. */
    _resetDrainCooldown: () => {
      drainNotBefore = 0
    },
  }
}

export const INBOUND_TIMINGS = {
  SEND_TIMEOUT_MS,
  GET_ATTACHMENT_TIMEOUT_MS,
  RUN_STALE_MS,
  DRAIN_RATE_LIMIT_COOLDOWN_MS,
  DRAIN_DOWN_COOLDOWN_MS,
  DRAIN_MAX_ATTEMPTS,
}
