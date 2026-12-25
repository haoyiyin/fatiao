// channels/wechat/index.js — WeChat (iLink) channel adapter (MULTI-ACCOUNT).
//
// Ported from the standalone `wechat-channel` pack; the differences are exactly
// the ones the adapter contract requires:
//   * one runtime instance per load (no module-level mutable state) built by
//     createRuntime(deps) — start()/stop() own the long polls and the QR logins;
//   * host calls go through deps (ensureSession / runAgent / cancelAgent);
//   * persona + 过程消息 come from the AGENT record (bindings), not the channel
//     config;
//   * channel settings live in data/channels/wechat/config.json (CHANNEL-WIDE);
//   * session ids come from the pack's sticky map (core owns the roomKey).
//
// Multi-account shape (mirrors the Telegram adapter):
//   * data/channels/wechat/bots.json            — the account record table
//     (accounts.js); the pre-existing account keeps the LEGACY id `account`.
//   * data/channels/wechat/accounts/<botId>/    — per-account config.json /
//     state.json / sync.json / delivered.json / sessions/ (store.js).
//   * ONE poller, ONE login flow, ONE inbound pipeline (own DedupeWindow +
//     DeliveredStore) and ONE set of chains PER ACCOUNT — zero cross-account
//     sharing. Every send path resolves the account from the inbound message
//     (botId) or the run's session context, never from a single closure config.
//   * data/channels/wechat/outbox.json          — one retry queue, entries carry
//     `botId`; the drain sends each entry with ITS account's token.
//
// Responsibilities (the ONLY long-pollers for these accounts):
//   1. start()/stop()        — bring up / tear down every enabled account poller
//   2. status() / service()  — PORT A surface for the pack UI (accounts, login…)
//   3. QR login state machine (login.js), one flow per account
//   4. inbound pipeline (inbound.js) — dedupe → policy → binding → session →
//      media landing → deps.runAgent
//   5. outbox drain (drain.js) on the poll cadence
//   6. send-file tool (sendfile.js)
//
// Outbound replies during a run are NOT sent here: hooks.js observes the run in
// the pi seat and sends through the same stateless outbound.js. This runtime only
// writes the room mapping the hooks read.

import { rmSync } from 'node:fs'

import {
  ERR_RATE_LIMIT,
  ERR_TOKEN_EXPIRED,
  ILINK_BASE_URL,
} from './protocol.js'
import { getUpdates, notifyStart, notifyStop } from './ilink.js'
import { sendMediaFile, sendText, sendTyping, fetchTypingTicket } from './outbound.js'
import { createStore, parseAllowlist, CHUNK_CHARS_RANGE, CHUNK_DELAY_RANGE, MAX_FILE_RANGE } from './store.js'
import { createCommands } from './commands.js'
import { createDrainer } from './drain.js'
import { createHooks, CHANNEL_APPENDIX } from './hooks.js'
import { createInboundPipeline } from './inbound.js'
import { assertSafeLoginUrl, createLoginFlow, isAbortLike, pairingPatch } from './login.js'
import { createSendFileTool } from './sendfile.js'
import { clearAllSessions } from './sessionmap.js'
import {
  LEGACY_ACCOUNT_ID,
  addAccount,
  getAccount,
  getAccountByIdentity,
  listAccounts,
  patchAccountRuntime,
  removeAccount,
  setAccountEnabled,
  accountForUi,
} from './accounts.js'

export const id = 'wechat'
export const label = { zh: '微信', en: 'WeChat' }
export const caps = { bots: true, pair: true, brands: false, multiAccount: true }
export const promptAppendix = CHANNEL_APPENDIX
/** The pre-existing account keeps this legacy id (migration + back-compat). */
export const ACCOUNT_BOT_ID = LEGACY_ACCOUNT_ID

const LONGPOLL_MS = 35_000
const POLL_GAP_MS = 250
const RATE_LIMIT_BACKOFF_MS = 5_000
const ERROR_BACKOFF_MS = 2_000
const PAUSE_ON_TOKEN_EXPIRED_MS = 60 * 60 * 1000
const ERROR_LINGER_MS = 60_000
const RUN_STALE_MS = 5 * 60 * 1000
const MAX_INFLIGHT_DISPATCH = 8
/** How long a resolved pairing (adopted id) stays visible in `status.pairing`. */
const PAIR_RESOLUTION_TTL_MS = 120_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function str(v) {
  return typeof v === 'string' ? v : ''
}

function describeError(e) {
  const base = e instanceof Error ? e.message : String(e)
  const op = e && typeof e === 'object' ? e.op : undefined
  return op && !base.includes(String(op)) ? `${base} (${op})` : base
}

function maskPeer(peer) {
  const s = String(peer || '')
  if (s.length <= 6) return s
  return `${s.slice(0, 3)}***${s.slice(-3)}`
}

export function createRuntime(deps) {
  const channel = id
  const dataDir = () => deps.dataDir(channel)
  const store = createStore({ dataDir: dataDir(), defaults: { baseUrl: ILINK_BASE_URL, maxFileMB: 25 } })

  // ── runtime-wide bookkeeping (diagnostics only; never account state) ──
  const warnedKeys = new Set()
  const inFlight = new Set()

  function warnOnce(key, message) {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    deps.warn(message)
  }

  const accountRecords = () => listAccounts(dataDir())
  const accountRecord = (botId) => getAccount(dataDir(), botId)

  /**
   * The merged channel+account view every send/route path consumes. The token,
   * accountId, baseUrl, dmPolicy and allowlist are THIS account's; the chunking,
   * maxFileMB and botAgent are channel-wide (D3). `enabled` is only true when the
   * gateway, the channel AND the account record are all on.
   */
  function effectiveConfig(botId) {
    const ch = store.readConfig()
    const acc = store.readAccountConfig(botId)
    const rec = accountRecord(botId)
    return {
      ...ch,
      ...acc,
      enabled: deps.readConfig()?.enabled !== false && ch.enabled === true && rec?.enabled === true,
      channelEnabled: ch.enabled === true,
      accountEnabled: rec?.enabled === true,
      botAgent: ch.botAgent,
      chunkChars: ch.chunkChars,
      chunkDelayMs: ch.chunkDelayMs,
      maxFileMB: ch.maxFileMB,
    }
  }

  // ── one drainer for the whole channel (one outbox.json, entries carry botId) ──

  const drainer = createDrainer({
    dataDir,
    readConfig: (botId) => effectiveConfig(botId),
    readState: (botId) => store.readAccountState(botId),
    writeState: (botId, patch) => store.writeAccountState(botId, patch),
    hasAccount: (botId) => Boolean(accountRecord(botId)),
    log: (message) => deps.log(message),
    warn: (message) => deps.warn(message),
    describe: describeError,
  })

  // ── per-account runtimes ──

  /** botId -> account runtime (poll loop + login flow + inbound pipeline). */
  const accounts = new Map()

  function accountFor(botId) {
    const id = str(botId)
    let acc = accounts.get(id)
    if (!acc) {
      acc = makeAccount(id)
      accounts.set(id, acc)
    }
    return acc
  }

  /** Called after a successful pairing: flip the record ON and remember the id. */
  function onPaired(botId, acc) {
    try {
      setAccountEnabled(dataDir(), botId, true)
      // Persist BOTH identity keys on the record ROW: userId is the stable one
      // (future dedupe needs no per-account read); accountId stays for display /
      // back-compat. The per-account account.json/config.json are written by the
      // login flow's store.writeAccount.
      patchAccountRuntime(dataDir(), botId, {
        accountId: str(acc?.accountId),
        userId: str(acc?.userId),
        lastError: '',
        lastErrorAt: 0,
      })
    } catch (e) {
      warnOnce(`paired:${botId}`, `could not enable account ${botId}: ${describeError(e)}`)
    }
    pairResolution = { draftId: botId, botId, adopted: false, at: Date.now() }
    deps.notifyChange?.({ channel, kind: 'paired', botId })
  }

  /** Last resolved pairing (draft id → the account record that actually owns it). */
  let pairResolution = null

  /**
   * Retires ONE draft account: stops its login flow / poller, drops the record
   * and deletes its private store dir. Used by cancellation and by an adopted
   * pairing — a cancelled or deduped draft must leave NOTHING behind.
   */
  function retireDraft(botId) {
    const id = str(botId)
    if (!id) return
    const acc = accounts.get(id)
    if (acc) {
      accounts.delete(id)
      try {
        acc.login.stop()
      } catch {
        /* best-effort */
      }
      void acc.stop({ notify: false })
    }
    try {
      removeAccount(dataDir(), id)
    } catch (e) {
      warnOnce(`retire-record:${id}`, `could not remove the draft record ${id}: ${describeError(e)}`)
    }
    try {
      rmSync(store.accountDir(id), { recursive: true, force: true })
    } catch (e) {
      warnOnce(`retire-dir:${id}`, `could not remove the draft store dir ${id}: ${describeError(e)}`)
    }
  }

  /**
   * Index.js side of an ADOPTED pairing (login.js detected that this WeChat
   * identity already owns a record): write the credential into the EXISTING
   * record, turn it on, retire the draft, and remember the resolved id so the
   * create flow can adopt it (`status.pairing.botId`).
   */
  function onAdopted(draftId, ownerId, acc) {
    try {
      // 1. Write the credential into the EXISTING record FIRST — never lose it.
      const patch = pairingPatch(store.readAccountConfig(ownerId), acc)
      const channelEnabled = patch.enabled === true
      delete patch.enabled
      if (Object.keys(patch).length > 0) store.writeAccountConfig(ownerId, patch)
      store.writeAccount(ownerId, { accountId: acc.accountId, userId: acc.userId })
      store.writeAccountState(ownerId, { pausedUntil: 0, lastError: '', lastErrorAt: 0 })
      if (channelEnabled && store.readConfig().enabled !== true) store.writeConfig({ enabled: true })
      onPaired(ownerId, acc)
      pairResolution = { draftId, botId: ownerId, adopted: true, at: Date.now() }
      deps.notifyChange?.({ channel, kind: 'paired', botId: ownerId })
      // 2. Only then retire the draft (its record + private store dir): one
      //    identity must never be owned by two records.
      retireDraft(draftId)
      void accountFor(ownerId).start()
    } catch (e) {
      warnOnce(`adopt:${draftId}`, `account adoption failed: ${describeError(e)}`)
    }
  }

  function makeAccount(botId) {
    const accountDir = store.accountDir(botId)

    // ── per-account runtime state (guarded by the poll generation) ──
    let pollGen = 0
    let pollRunning = false
    let pollAbort = null
    let pollConnected = false
    const peerChains = new Map()
    const runChains = new Map()
    const runStartedAt = new Map()

    function notifyConnection() {
      deps.notifyChange?.({ channel, kind: 'connection', botId })
    }

    function setPollConnected(next, force = false) {
      if (pollConnected !== next) {
        pollConnected = next
        notifyConnection()
        return true
      }
      if (force) notifyConnection()
      return false
    }

    function chainPerPeer(key, fn) {
      const prev = peerChains.get(key) || Promise.resolve()
      const run = prev.then(fn, fn)
      const guard = run.catch(() => {})
      peerChains.set(key, guard)
      void guard.then(() => {
        if (peerChains.get(key) === guard) peerChains.delete(key)
      })
      return run
    }

    async function runSerialized(sessionId, fn) {
      const prev = runChains.get(sessionId)
      if (prev) {
        const startedAt = Number(runStartedAt.get(sessionId)) || 0
        if (Date.now() - startedAt < RUN_STALE_MS) {
          await prev.catch(() => {})
        } else {
          warnOnce(`stale:${botId}:${sessionId}`, 'previous run still in flight after 5min; dispatching anyway')
        }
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

    function recordError(err) {
      // Client-side long-poll / socket timeouts are normal control flow, not
      // failures: surfacing them as "最近错误" on an idle account is pure noise.
      if (isAbortLike(err)) return
      const text = describeError(err)
      warnOnce(`error:${botId}:${text.slice(0, 60)}`, `[${botId}] ${text}`)
      store.writeAccountState(botId, { lastError: text, lastErrorAt: Date.now() })
      patchAccountRuntime(dataDir(), botId, { lastError: text, lastErrorAt: Date.now() })
      pollConnected = false
      notifyConnection()
    }

    /** Called after a healthy cycle: drop a stale error once it has lingered. */
    function clearStaleError() {
      const st = store.readAccountState(botId)
      if (st.lastError && Date.now() - st.lastErrorAt > ERROR_LINGER_MS) {
        store.writeAccountState(botId, { lastError: '', lastErrorAt: 0 })
        patchAccountRuntime(dataDir(), botId, { lastError: '', lastErrorAt: 0 })
        notifyConnection()
      }
    }

    /** An allowlist drop: remembered on the account record so the page can offer 「允许 TA」. */
    function noteDenied(peer) {
      const who = str(peer) || 'unknown'
      try {
        patchAccountRuntime(dataDir(), botId, { lastDenied: { id: who, at: Date.now() } })
      } catch (e) {
        warnOnce(`denied:${botId}`, `could not record the denied sender: ${describeError(e)}`)
      }
      deps.onInbound?.({ channel, kind: 'dropped', reason: 'not-allowed', detail: `sender ${who} is not in the allowlist`, botId, at: Date.now() })
      const key = `${botId}:${who}`
      if (!warnedKeys.has(key)) {
        warnedKeys.add(key)
        deps.warn(`account ${botId}: sender not in allowlist — ignored`)
      }
    }

    function noteInbound() {
      const at = Date.now()
      store.writeAccountState(botId, { lastInboundAt: at })
      try {
        patchAccountRuntime(dataDir(), botId, { lastInboundAt: at })
      } catch {
        /* diagnostics only */
      }
    }

    // ── pack-answered commands + typing (per account: sessions + state live in its dir) ──

    const commands = createCommands({
      channel,
      dataDir: accountDir,
      sessionIdFor: (roomKey, ch) => deps.sessionIdFor(roomKey, ch),
      rotateRoom: (roomKey, ch) => deps.rotateRoom(roomKey, ch),
      stateLabel: () => uiState(),
      progressLevelFor: (agent) => deps.progressLevelFor(agent),
      cancelAgent: (sessionId) => deps.cancelAgent(sessionId),
      sendText,
      sendTyping,
      fetchTypingTicket,
      warn: (message) => deps.warn(message),
    })

    // ── inbound pipeline (ONE per account: own DedupeWindow + DeliveredStore) ──

    const inbound = createInboundPipeline({
      channel,
      botId,
      dataDir: accountDir,
      readConfig: () => effectiveConfig(botId),
      readAccount: () => store.readAccount(botId),
      resolveAgentForBot: (ch, id) => deps.resolveAgentForBot(ch, id),
      roomKeyFor: (agentId, ch, id, peerKey) => deps.roomKeyFor(agentId, ch, id, peerKey),
      sessionIdFor: (roomKey, ch) => deps.sessionIdFor(roomKey, ch),
      rememberSessionId: (roomKey, sessionId, ch) => deps.rememberSessionId(roomKey, sessionId, ch),
      rememberSession: (record) => deps.rememberSession(record),
      sessionContext: (sessionId) => deps.sessionContext(sessionId),
      ensureSession: (sessionId, firstMessage, target) => deps.ensureSession(sessionId, firstMessage, target),
      runAgent: (args) => deps.runAgent(args),
      handleCommand: (args) => commands.handleCommand(args),
      handleApprovalReply: (args) => deps.handleApprovalReply?.(args) ?? { handled: false },
      startTyping: (args) => commands.startTyping(args),
      runSerialized,
      chainPerPeer,
      sendText,
      noteInbound,
      onInbound: (event) => deps.onInbound(event),
      denied: noteDenied,
      warn: (message) => deps.warn(message),
    })

    // ── QR login (per account; state.json.qr is this account's own file) ──

    const login = createLoginFlow({
      store,
      botId,
      startPolling: () => start(),
      onPaired,
      onPhaseChange: (id, phase) => deps.notifyChange?.({ channel, kind: `pairing:${phase}`, botId: id }),
      // Identity dedupe: does this scanning WeChat ACCOUNT already own a record?
      // The STABLE key is userId (`ilink_user_id`, constant across re-logins);
      // accountId (`ilink_bot_id`) is minted fresh on every login and is only a
      // secondary match. A record's identity lives in the bots.json row (written
      // by pairing) OR — for records paired before that field existed — only in
      // accounts/<id>/config.json, so we read BOTH (row first).
      ownerOfIdentity: (identity, draftId) => {
        const userId = str(identity?.userId).trim()
        const accountId = str(identity?.accountId).trim()
        if (!userId && !accountId) return ''
        const rowHit = getAccountByIdentity(dataDir(), { userId, accountId })
        if (rowHit && rowHit.id !== draftId) return rowHit.id
        for (const rec of accountRecords()) {
          if (rec.id === draftId) continue
          const cfg = store.readAccountConfig(rec.id)
          if (userId && str(cfg.userId).trim() === userId) return rec.id
          if (accountId && str(cfg.accountId).trim() === accountId) return rec.id
        }
        return ''
      },
      onAdopted,
      warn: (message) => deps.warn(message),
    })

    // ── poll loop ──

    function active() {
      const ch = store.readConfig()
      const rec = accountRecord(botId)
      const acc = store.readAccountConfig(botId)
      return deps.readConfig()?.enabled !== false && ch.enabled === true && rec?.enabled === true && Boolean(acc.botToken)
    }

    async function start() {
      if (pollRunning) return
      if (!active()) return
      const st = store.readAccountState(botId)
      if (st.pausedUntil > Date.now()) return
      const cfg = store.readAccountConfig(botId)
      const gen = ++pollGen
      pollRunning = true
      pollAbort = new AbortController()
      // Best-effort lifecycle notice: after a process restart we start polling from
      // a saved token with no QR confirm. Never blocks the loop.
      void notifyStart({ baseUrl: cfg.baseUrl, token: cfg.botToken, botAgent: store.readConfig().botAgent || undefined }).catch(
        (e) => warnOnce(`notify-start:${botId}`, `notifyStart failed: ${describeError(e)}`),
      )
      void pollLoop(gen, pollAbort.signal).catch((e) => recordError(e))
    }

    async function stop({ notify = true } = {}) {
      const wasActive = pollRunning || pollConnected
      pollGen++
      pollRunning = false
      pollConnected = false
      if (pollAbort) {
        try {
          pollAbort.abort()
        } catch {
          /* already aborted */
        }
        pollAbort = null
      }
      if (wasActive) notifyConnection()
      if (notify) {
        const cfg = store.readAccountConfig(botId)
        if (cfg.botToken) {
          await notifyStop({
            baseUrl: cfg.baseUrl,
            token: cfg.botToken,
            botAgent: store.readConfig().botAgent || undefined,
            timeoutMs: 3000,
          }).catch(() => {})
        }
      }
    }

    async function restart() {
      await stop({ notify: false })
      return start()
    }

    async function pollLoop(gen, signal) {
      while (pollRunning && gen === pollGen) {
        const ch = store.readConfig()
        const rec = accountRecord(botId)
        const cfg = store.readAccountConfig(botId)
        if (ch.enabled !== true || !rec?.enabled || !cfg.botToken || deps.readConfig()?.enabled === false) break
        const eff = effectiveConfig(botId)
        const startedAt = Date.now()
        let res
        try {
          res = await getUpdates({
            baseUrl: cfg.baseUrl,
            token: cfg.botToken,
            syncBuf: store.readSyncBuf(botId),
            timeoutMs: LONGPOLL_MS,
            signal,
            botAgent: ch.botAgent || undefined,
          })
        } catch (e) {
          if (!pollRunning || gen !== pollGen) break
          if (e?.code === ERR_TOKEN_EXPIRED) {
            store.writeAccountState(botId, {
              pausedUntil: Date.now() + PAUSE_ON_TOKEN_EXPIRED_MS,
              lastError: '登录已过期（-14）：请重新扫码登录',
              lastErrorAt: Date.now(),
            })
            pollConnected = false
            notifyConnection()
            deps.warn(`account ${botId}: token expired (-14): polling paused for 1h until re-login`)
            break
          }
          // A client-side long-poll timeout / stop-abort is control flow and must
          // not surface as "最近错误: This operation was aborted" in the UI.
          if (isAbortLike(e)) continue
          recordError(e)
          await sleep(e?.code === ERR_RATE_LIMIT ? RATE_LIMIT_BACKOFF_MS : ERROR_BACKOFF_MS)
          continue
        }
        if (!pollRunning || gen !== pollGen) break
        setPollConnected(true)

        const msgs = Array.isArray(res.msgs) ? res.msgs : []
        // Hand every message to its own task and advance the cursor immediately:
        // awaiting a full agent run here would stall the long poll for minutes, and
        // a crash mid-run would re-deliver the whole batch (delivered.json absorbs
        // that on restart). Per-peer ordering is enforced by chainPerPeer.
        for (const msg of msgs) {
          if (!pollRunning || gen !== pollGen) break
          trackInFlight(inbound.dispatchMessage(msg, eff).catch((e) => recordError(e)))
        }
        // Cursor persists ONLY after the batch has been handed off.
        if (res.get_updates_buf !== undefined && res.get_updates_buf !== null) {
          store.writeSyncBuf(botId, res.get_updates_buf)
        }
        store.writeAccountState(botId, { lastEventAt: Date.now() })
        clearStaleError()
        // Retry anything the extension could not send (rate limits) on the poll
        // cadence; the settle hook kicks the same drain immediately.
        void drainer.drain().catch(() => {})
        // Minimum gap between rounds: a misbehaving endpoint answering instantly
        // must not turn this loop into a CPU spin.
        const elapsed = Date.now() - startedAt
        if (elapsed < POLL_GAP_MS) await sleep(POLL_GAP_MS - elapsed)
      }
      if (gen === pollGen) pollRunning = false
    }

    function trackInFlight(promise) {
      if (inFlight.size >= MAX_INFLIGHT_DISPATCH) {
        warnOnce('inflight', `too many in-flight dispatches (${inFlight.size}); per-account ordering still holds`)
      }
      const p = promise.finally(() => inFlight.delete(p))
      inFlight.add(p)
    }

    // ── per-account status ──

    function uiState() {
      const ch = store.readConfig()
      const rec = accountRecord(botId)
      const cfg = store.readAccountConfig(botId)
      const st = store.readAccountState(botId)
      // A pairing in flight is visible even while the channel/account is off.
      if (login.loginActive()) return login.snapshot()?.status === 'scaned' ? 'scaned' : 'waiting-qr'
      const snap = login.snapshot()
      if (snap && snap.status === 'expired') return 'expired'
      if (snap && snap.status === 'error') return 'error'
      if (ch.enabled !== true) return 'disabled'
      if (st.pausedUntil > Date.now()) return 'paused'
      if (!rec) return 'logged-out'
      if (rec.enabled === false) return 'disabled'
      if (cfg.botToken) return 'connected'
      return 'logged-out'
    }

    async function logout() {
      login.stop()
      await stop({ notify: true })
      const cfg = store.readAccountConfig(botId)
      const patch = {}
      if (cfg.botToken) patch.botToken = ''
      if (cfg.accountId) patch.accountId = ''
      if (cfg.allowedUserIds) patch.allowedUserIds = ''
      if (Object.keys(patch).length > 0) store.writeAccountConfig(botId, patch)
      store.writeAccountState(botId, { pausedUntil: 0, lastError: '', lastErrorAt: 0, qr: null })
      // The transport session files (and the context tokens in them) belonged to
      // the sign-in we just cleared — drop ONLY this account's.
      try {
        clearAllSessions(accountDir)
      } catch (e) {
        warnOnce(`clear-sessions:${botId}`, `clearAllSessions failed: ${describeError(e)}`)
      }
      // And the pack-level session contexts of THIS bot only (other accounts keep
      // their conversations).
      try {
        deps.clearSessionContexts({ channel, botId })
      } catch (e) {
        warnOnce(`clear-contexts:${botId}`, `clearSessionContexts failed: ${describeError(e)}`)
      }
    }

    return {
      botId,
      start,
      stop,
      restart,
      logout,
      login,
      uiState,
      isRunning: () => pollRunning,
      snapshot: () => login.snapshot(),
    }
  }

  // ── channel-level lifecycle ──

  /** Starts every enabled account's poller; stops the rest. Idempotent. */
  async function syncAccounts() {
    const recs = accountRecords()
    const wanted = new Set()
    for (const rec of recs) {
      const ch = store.readConfig()
      const acc = store.readAccountConfig(rec.id)
      if (deps.readConfig()?.enabled !== false && ch.enabled === true && rec.enabled === true && acc.botToken) {
        wanted.add(rec.id)
        void accountFor(rec.id).start()
      } else if (accounts.has(rec.id)) {
        void accounts.get(rec.id).stop({ notify: true })
      }
    }
    // Accounts removed from the record table: stop and forget them.
    for (const botId of [...accounts.keys()]) {
      if (!recs.some((r) => r.id === botId)) {
        await accounts.get(botId).stop({ notify: true })
        accounts.delete(botId)
      }
    }
    return status()
  }

  async function stopAll() {
    await Promise.all([...accounts.values()].map((a) => a.stop({ notify: true })))
  }

  // ── status ──

  function peerCount(botId) {
    try {
      return deps.sessionCount(channel, botId)
    } catch {
      return 0
    }
  }

  function ranges() {
    return { chunkChars: CHUNK_CHARS_RANGE, chunkDelayMs: CHUNK_DELAY_RANGE, maxFileMB: MAX_FILE_RANGE }
  }

  /** Channel-level (non-secret) config shape for the renderer. */
  function channelConfigForUi() {
    const ch = store.readConfig()
    const hasToken = accountRecords().some((r) => Boolean(store.readAccountConfig(r.id).botToken))
    return { ...ch, enabled: ch.enabled === true, hasToken }
  }

  function botStatus(rec) {
    const acc = accountFor(rec.id)
    const cfg = store.readAccountConfig(rec.id)
    const st = store.readAccountState(rec.id)
    return {
      id: rec.id,
      label: rec.label || '微信',
      enabled: rec.enabled === true,
      state: acc.uiState(),
      running: acc.isRunning(),
      connected: Boolean(cfg.botToken),
      queue: drainer.queueDepth(rec.id),
      peerCount: cfg.botToken ? peerCount(rec.id) : 0,
      hasToken: Boolean(cfg.botToken),
      accountId: cfg.accountId || rec.accountId || '',
      agentId: deps.resolveAgentForBot(channel, rec.id)?.id || null,
      lastError: st.lastError,
      lastErrorAt: st.lastErrorAt,
      lastInboundAt: st.lastInboundAt,
      denied: rec.lastDenied || null,
      deniedPreview: rec.lastDenied ? maskPeer(rec.lastDenied.id) : '',
      dmPolicy: cfg.dmPolicy,
      allowedUserIds: parseAllowlist(cfg.allowedUserIds),
    }
  }

  function botRows() {
    return accountRecords().map((rec) => botStatus(rec))
  }

  function channelState(rows) {
    const ch = store.readConfig()
    if (ch.enabled !== true || deps.readConfig()?.enabled === false) return 'disabled'
    if (rows.length === 0) return 'logged-out'
    if (rows.some((r) => r.state === 'connected')) return 'connected'
    return rows[0].state
  }

  /**
   * The pairing surface the create modal consumes. While a QR login is in
   * flight it names the draft; once the scan confirmed, it names the record that
   * actually owns the account — which is the DRAFT id normally, but the EXISTING
   * id when the same WeChat account was already on file (`adopted: true`). The
   * create flow adopts `botId` from here, so a re-scan transfers the account.
   */
  function pairingInfo() {
    for (const rec of accountRecords()) {
      const snap = accountFor(rec.id).snapshot()
      if (snap && (snap.status === 'wait' || snap.status === 'scaned' || snap.status === 'scaned_but_redirect')) {
        return { botId: rec.id, draftId: rec.id, status: snap.status, adopted: false, at: Number(snap.startedAt) || 0 }
      }
    }
    if (pairResolution && Date.now() - pairResolution.at < PAIR_RESOLUTION_TTL_MS) {
      return { ...pairResolution, status: 'confirmed' }
    }
    return null
  }

  function status() {
    const ch = store.readConfig()
    const rows = botRows()
    const states = accountRecords().map((r) => store.readAccountState(r.id))
    const lastErr = states.reduce((best, s) => ((s.lastErrorAt || 0) > (best.at || 0) ? { at: s.lastErrorAt || 0, msg: s.lastError } : best), { at: 0, msg: '' })
    const qr = rows.map((r) => accountFor(r.id).snapshot()).find((s) => s && (s.status === 'wait' || s.status === 'scaned' || s.status === 'scaned_but_redirect')) || null
    return {
      slug: channel,
      label,
      state: channelState(rows),
      enabled: ch.enabled && deps.readConfig()?.enabled !== false,
      connected: rows.some((r) => r.connected),
      running: rows.some((r) => r.running),
      pausedUntil: states.reduce((n, s) => Math.max(n, Number(s.pausedUntil) || 0), 0),
      lastError: lastErr.msg || '',
      lastErrorAt: lastErr.at || 0,
      lastInboundAt: states.reduce((n, s) => Math.max(n, Number(s.lastInboundAt) || 0), 0),
      bots: rows,
      botCount: rows.length,
      maxBots: 0, // 0 = unlimited (D1)
      totalPeers: rows.reduce((n, r) => n + r.peerCount, 0),
      outbox: rows.reduce((n, r) => n + r.queue, 0),
      config: channelConfigForUi(),
      qr,
      pairing: pairingInfo(),
      ranges: ranges(),
    }
  }

  // ── send-file tool (per-run; resolves the account from the session context) ──

  const sendFileTool = createSendFileTool({
    dataRoot: () => deps.dataRoot,
    readChannelConfig: () => store.readConfig(),
    readAccountConfig: (botId) => store.readAccountConfig(botId),
    readAccountRecord: (botId) => accountRecord(botId),
    sessionDir: (botId) => store.accountDir(botId),
    sessionContext: (sessionId) => deps.sessionContext(sessionId),
  })

  // ── PORT A services ──

  /** The single account when the caller did not name one (never guesses among many). */
  function resolveBotId(args) {
    const explicit = str(args && typeof args === 'object' ? args.botId : '')
    if (explicit) return explicit
    const recs = accountRecords()
    return recs.length === 1 ? recs[0].id : ''
  }

  function botsListPayload() {
    return { max: 0, bots: botRows(), ranges: ranges() }
  }

  const services = {
    status: () => status(),
    globalGet: (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const base = channelConfigForUi()
      const botId = resolveBotId(a)
      if (botId && accountRecord(botId)) {
        const acc = store.readAccountConfig(botId)
        return {
          ...base,
          botId,
          dmPolicy: acc.dmPolicy,
          allowedUserIds: acc.allowedUserIds,
          baseUrl: acc.baseUrl,
          accountId: acc.accountId,
          botToken: '',
          hasToken: Boolean(acc.botToken),
        }
      }
      return base
    },
    globalSet: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const patch = a.patch && typeof a.patch === 'object' ? a.patch : a
      // Per-account keys (dmPolicy / allowlist / baseUrl) when an account is named.
      const botId = str(a.botId)
      const targetBot = botId && accountRecord(botId) ? botId : str(a.botId) ? '' : resolveBotId(a)
      if (targetBot && accountRecord(targetBot)) {
        const accPatch = {}
        if ('dmPolicy' in patch) accPatch.dmPolicy = patch.dmPolicy === 'open' ? 'open' : 'allowlist'
        if ('allowedUserIds' in patch) accPatch.allowedUserIds = str(patch.allowedUserIds)
        if ('baseUrl' in patch) accPatch.baseUrl = str(patch.baseUrl).trim()
        if (Object.keys(accPatch).length > 0) store.writeAccountConfig(targetBot, accPatch)
      }
      const clean = {}
      if ('enabled' in patch) clean.enabled = patch.enabled === true
      if ('chunkChars' in patch) clean.chunkChars = Number(patch.chunkChars)
      if ('chunkDelayMs' in patch) clean.chunkDelayMs = Number(patch.chunkDelayMs)
      if ('maxFileMB' in patch) clean.maxFileMB = Number(patch.maxFileMB)
      if ('botAgent' in patch) clean.botAgent = str(patch.botAgent)
      if (Object.keys(clean).length > 0) store.writeConfig(clean)
      if ('enabled' in clean) await syncAccounts()
      return status()
    },
    /** Server (renderer) allowlist as text — the settings textarea shape. */
    allowlistText: (args) => {
      const botId = resolveBotId(args)
      const acc = botId ? store.readAccountConfig(botId) : { allowedUserIds: '' }
      return { text: parseAllowlist(acc.allowedUserIds).join('\n'), botId }
    },
    botsList: () => botsListPayload(),
    /** Creates an enabled:false draft and starts a login for it (D7 pairing). */
    botsAdd: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const input = a.bot && typeof a.bot === 'object' ? a.bot : a
      const rec = addAccount(dataDir(), { label: input.label, enabled: false })
      store.writeAccountConfig(rec.id, {}) // materialize accounts/<id>/config.json
      // Binding only allocates the draft record. Starting a QR login here would
      // spawn an orphan poll whose QR nobody displays and whose result is lost.
      if (a.skipLogin === true) {
        return {
          ok: true,
          id: rec.id,
          bot: accountForUi(accountRecord(rec.id) || rec, { hasToken: false }),
          bots: botRows(),
        }
      }
      const acc = accountFor(rec.id)
      const loginRes = await acc.login.loginStart()
      return {
        ok: true,
        id: rec.id,
        bot: accountForUi(accountRecord(rec.id) || rec, { hasToken: false }),
        bots: botRows(),
        login: loginRes,
        qr: loginRes?.qr,
        expiresInMs: loginRes?.expiresInMs,
      }
    },
    botsRemove: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = str(a.botId)
      if (!botId) throw new Error('请指定要删除的账号')
      const rec = accountRecord(botId)
      if (!rec) throw new Error(`账号不存在：${botId}`)
      const acc = accountFor(botId)
      try {
        await acc.logout()
      } catch (e) {
        warnOnce(`remove-logout:${botId}`, `logout during removal failed: ${describeError(e)}`)
      }
      await acc.stop({ notify: false })
      accounts.delete(botId)
      removeAccount(dataDir(), botId)
      // Drop THIS account's private state (credentials/cursor/sessions). Other
      // accounts' directories are untouched.
      try {
        rmSync(store.accountDir(botId), { recursive: true, force: true })
      } catch (e) {
        warnOnce(`remove-dir:${botId}`, `could not remove account dir: ${describeError(e)}`)
      }
      return { ok: true, bots: botRows() }
    },
    /**
     * Cancels a pairing/scan. An UNPAIRED draft is removed completely (record +
     * its private store dir) so a cancelled create leaves nothing behind; a
     * signed-in account only has its login flow stopped (cancel ≠ delete).
     */
    pairCancel: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = str(a.botId) || resolveBotId(a)
      if (!botId) throw new Error('请指定要取消配对的账号')
      const rec = accountRecord(botId)
      if (!rec) return { ok: true, removed: false, bots: botRows() }
      const acc = accountFor(botId)
      try {
        acc.login.stop()
      } catch {
        /* best-effort */
      }
      if (a.keepDraft === true) {
        return { ok: true, removed: false, botId, bots: botRows() }
      }
      if (!store.readAccountConfig(botId).botToken) {
        retireDraft(botId)
        return { ok: true, removed: true, botId, bots: botRows() }
      }
      return { ok: true, removed: false, botId, bots: botRows() }
    },
    /** The resolved pairing target (draft id vs the record that owns it). */
    pairingResult: () => pairingInfo(),
    botsSetEnabled: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = str(a.botId)
      if (!accountRecord(botId)) throw new Error(`账号不存在：${botId}`)
      setAccountEnabled(dataDir(), botId, a.enabled === true)
      void accountFor(botId).restart()
      return { ok: true, bots: botRows() }
    },
    botsReconnect: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = str(a.botId)
      if (!accountRecord(botId)) throw new Error(`账号不存在：${botId}`)
      void accountFor(botId).restart()
      return { ok: true, bots: botRows() }
    },
    botsAllowPeer: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = resolveBotId(a)
      const rec = accountRecord(botId)
      if (!rec) throw new Error(`账号不存在：${botId || '(未指定)'}`)
      const peer = (str(a.peer) || str(rec.lastDenied?.id)).trim()
      if (peer) {
        const acc = store.readAccountConfig(botId)
        const list = parseAllowlist(acc.allowedUserIds)
        const next = list.includes(peer) ? list : [...list, peer]
        store.writeAccountConfig(botId, { allowedUserIds: next.join('\n') })
      }
      patchAccountRuntime(dataDir(), botId, { lastDenied: null })
      return { ok: true, bot: botStatus(accountRecord(botId)), bots: botRows() }
    },
    loginStart: async (args) => {
      const a = typeof args === 'string' ? { botId: args } : args && typeof args === 'object' ? args : {}
      let botId = str(a.botId)
      if (!botId) {
        const recs = accountRecords()
        if (recs.length === 1) botId = recs[0].id
        else if (recs.length === 0) {
          const rec = addAccount(dataDir(), { label: '微信', enabled: false })
          store.writeAccountConfig(rec.id, {})
          botId = rec.id
        } else {
          const pending = recs.find((r) => !store.readAccountConfig(r.id).botToken)
          botId = (pending || recs[0]).id
        }
      } else if (!accountRecord(botId)) {
        throw new Error(`账号不存在：${botId}`)
      }
      return accountFor(botId).login.loginStart()
    },
    /** Clears ONLY this account's token/accountId/allowlist + session contexts. */
    logout: async (args) => {
      const a = typeof args === 'string' ? { botId: args } : args && typeof args === 'object' ? args : {}
      const botId = resolveBotId(a)
      if (!botId) throw new Error('请指定要退出登录的账号')
      if (!accountRecord(botId)) throw new Error(`账号不存在：${botId}`)
      await accountFor(botId).logout()
      return status()
    },
    sync: async () => syncAccounts(),
    // On-demand flush of this channel's own outbox.
    drainOutbox: async () => {
      await drainer.drain()
      return status()
    },
    openLoginUrl: async (args) => {
      const a = typeof args === 'string' ? { botId: args } : args && typeof args === 'object' ? args : {}
      const botId = str(a.botId)
      let snap = null
      if (botId) snap = accountFor(botId).snapshot()
      else {
        for (const rec of accountRecords()) {
          const s = accountFor(rec.id).snapshot()
          if (s?.url) {
            snap = s
            break
          }
        }
      }
      if (!snap?.url) throw new Error('没有可打开的登录链接')
      const safeUrl = assertSafeLoginUrl(snap.url)
      const electron = await deps.hostRequire('electron')
      const shell = electron?.shell
      if (!shell || typeof shell.openExternal !== 'function') throw new Error('无法打开浏览器')
      await shell.openExternal(safeUrl)
      return { ok: true }
    },
  }

  function service(method, args) {
    const fn = services[str(method)]
    if (typeof fn !== 'function') throw new Error(`wechat: unknown channel method: ${String(method)}`)
    return fn(args)
  }

  return {
    start: () => syncAccounts(),
    stop: () => stopAll(),
    status,
    service,
    agentIdForBot: (botId) => deps.resolveAgentForBot(channel, botId)?.id || null,
    hooks: createHooks({
      dataRoot: deps.dataRoot,
      dataDir: store.dataDir,
      readPackConfig: () => deps.readConfig(),
      readChannelConfig: () => store.readConfig(),
      readAccountConfig: (botId) => store.readAccountConfig(botId),
      readAccountRecord: (botId) => accountRecord(botId),
      sessionDir: (botId) => store.accountDir(botId),
      log: (message) => deps.log(message),
      drain: () => drainer.drain(),
    }),
    tools: {
      'send-file': (args, ctx) => sendFileTool(args, ctx),
    },
  }
}
