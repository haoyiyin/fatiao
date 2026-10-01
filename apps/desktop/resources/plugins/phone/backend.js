// phone/backend.js — the pack's execution layer (pure pack: no src/** edits, no npm deps).
//
// SEATS. Loaded twice: in the Electron main process (the pack's real home) and inside the
// sandboxed agent worker. Every tool in tools.json is host-seat (no `seat` key), so in a
// sandboxed run the worker bridges the call back here — which is why this module is the
// only thing that talks to the network, owns the poller and writes the data dir, and why
// isWorkerSeat() must stop it from arming a second poller.
//
// WHAT IT OWNS
//   - Twilio REST access (providers/twilio.js) and the poll loop for received messages
//     plus in-flight status (one connection owner, main seat only).
//   - <dataDir>/numbers.json (the number pool) and <dataDir>/log.json (the record book).
//   - PORT A services for the pack's own page (status / numbers / records / recording /
//     credential wizard) — the page never gets a raw secret back, only masks.
//
// NO PUBLIC ENDPOINT, BY DESIGN. Sending SMS, reading messages (poll), speaking an
// announcement and bridging a call are all outbound REST calls with the instructions
// inline. Nothing in this pack wants an inbound webhook, so it needs no tunnel, no port
// and no domain. What that excludes is stated in PLUGIN.md: calls cannot react to what the
// callee does, and nobody can call the number.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  readConfig,
  credentialsOf,
  voiceOf,
  parsePastedCredentials,
} from './config.js'
import {
  listNumbers,
  findNumber,
  addNumber,
  updateNumber,
  removeNumber,
  setDefault,
  mergeProviderNumbers,
  normalizePhone,
} from './numbers.js'
import * as store from './store.js'
import { createTwilioProvider } from './providers/twilio.js'
import { createMockProvider } from './providers/mock.js'
import { speakTwiml, connectTwiml, estimateSegments } from './twiml.js'

// ── module state (rebuilt from disk after every reload; see setDataRoot) ──

let BRIDGE = null
let DATA_ROOT = null
let providerCache = { key: '', provider: null }
let mockProvider = null
let pollTimer = null
let polling = { enabled: false, seconds: 0, lastAt: 0, lastError: '', lastTickAt: 0 }

const MAX_WAIT_SECONDS = 300
const DEFAULT_WAIT_SECONDS = 90

const ok = (value = {}) => ({ ok: true, ...value })
const fail = (message) => ({ ok: false, message })

function log(line) {
  try {
    BRIDGE?.log?.(`[phone] ${line}`)
  } catch {
    /* logging must never break a tool */
  }
}

function isWorkerSeat() {
  return BRIDGE !== null && BRIDGE.seat === 'worker'
}

/**
 * The data root: env first (the main seat's own preference), then the value the host
 * pushes through the setDataRoot service, then the worker bridge's copy.
 */
function resolveDataRoot() {
  const env = process.env.FATIAO_DATA_ROOT
  if (typeof env === 'string' && env.trim()) return env.trim()
  if (DATA_ROOT) return DATA_ROOT
  const fromBridge = BRIDGE && typeof BRIDGE.dataDir === 'string' ? BRIDGE.dataDir : ''
  const marker = join('agent', 'plugins', PACK_SLUG)
  const idx = fromBridge.indexOf(marker)
  return idx > 0 ? fromBridge.slice(0, idx - 1) : null
}

function currentConfig() {
  return readConfig(resolveDataRoot())
}

/**
 * The active provider, memoised on the credential values so a panel save takes effect on
 * the next call without a reload. `FATIAO_PHONE_PROVIDER=mock` swaps in the offline
 * stand-in (selfchecks and dev boxes).
 */
function tryProvider() {
  if (process.env.FATIAO_PHONE_PROVIDER === 'mock') {
    if (!mockProvider) mockProvider = createMockProvider()
    return mockProvider
  }
  const cfg = currentConfig()
  const creds = credentialsOf(cfg)
  if (!creds) return null
  const key = `${creds.accountSid}|${creds.user}|${creds.secret}`
  if (providerCache.key === key && providerCache.provider) return providerCache.provider
  try {
    const provider = createTwilioProvider(creds)
    providerCache = { key, provider }
    return provider
  } catch (err) {
    log(`provider init failed: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

function requireProvider() {
  const provider = tryProvider()
  if (!provider) {
    return {
      error: fail(
        '还没有配置 Twilio 凭证：打开「设置 → 插件 → 虚拟号」填 Account SID 和 Auth Token（也可以把两行一起粘进去，会自动识别）。',
      ),
    }
  }
  return { provider }
}

function errorMessage(err) {
  const msg = err instanceof Error ? err.message : String(err)
  return msg || '未知错误'
}

// ── tool: sms ──────────────────────────────────────────────────────────────

async function toolSms(args) {
  const action = String(args?.action ?? '').trim()
  try {
    if (action === 'send') return await smsSend(args)
    if (action === 'inbox') return smsInbox(args)
    if (action === 'wait-code') return await smsWaitCode(args)
    return fail(`action 只能是 send / inbox / wait-code，收到的是「${action || '空'}」。`)
  } catch (err) {
    return fail(errorMessage(err))
  }
}

function resolveSender(args, need = 'canSms') {
  const root = resolveDataRoot()
  const cfg = currentConfig()
  const row = findNumber(root, args['from-number'])
  if (!row) {
    const rows = listNumbers(root)
    if (!rows.length) {
      return { error: fail('还没有任何虚拟号码：在虚拟号页面点「从 Twilio 拉取号码」把号加进来。') }
    }
    return {
      error: fail(
        `找不到要用的号码「${args['from-number'] ?? ''}」。可用：${rows.map((r) => `${r.phone}${r.isDefault ? '(默认)' : ''}`).join('、')}`,
      ),
    }
  }
  if (!row.enabled) return { error: fail(`${row.phone} 已停用，先在虚拟号页面启用它。`) }
  if (need === 'canSms' && !row.canSms) return { error: fail(`${row.phone} 没有开短信能力（在号码设置里勾上或换一个号）。`) }
  if (need === 'canCall' && !row.canCall) return { error: fail(`${row.phone} 没有开语音能力（在号码设置里勾上或换一个号）。`) }
  return { row, cfg, root }
}

async function smsSend(args) {
  const to = normalizePhone(args?.to)
  if (!to) return fail(`收件人号码格式不对：${args?.to ?? ''}。要用国际格式，例如 +8613800138000。`)
  const text = String(args?.text ?? '')
  if (!text.trim()) return fail('短信正文不能为空。')

  const picked = resolveSender(args, 'canSms')
  if (picked.error) return picked.error
  const { row, cfg, root } = picked

  const segments = estimateSegments(text)
  if (segments > cfg.segmentsMax) {
    return fail(
      `这条短信会被拆成 ${segments} 段，超过设置里允许的 ${cfg.segmentsMax} 段。要么把内容缩短到 ${cfg.segmentsMax} 段以内，要么请用户调高「单条短信最大段数」。`,
    )
  }

  const { provider, error } = requireProvider()
  if (error) return error

  const sent = await provider.sendSms({ from: row.phone, to, body: text })
  const { record } = store.upsertRecord(root, {
    kind: 'sms',
    numberId: row.id,
    ourNumber: row.phone,
    peer: to,
    direction: 'out',
    text,
    sid: sent.sid,
    status: sent.status,
    segments: sent.segments ?? segments,
  })
  return ok({
    id: record.id,
    sid: record.sid,
    from: row.phone,
    to,
    status: record.status,
    segments: record.segments,
    note: '已提交给 Twilio，送到与否用 inbox（或过几十秒再看这条记录的状态）。',
  })
}

function smsInbox(args) {
  const root = resolveDataRoot()
  const direction = ['inbound', 'outbound'].includes(args?.direction) ? args.direction : 'all'
  const sinceMinutes = Number(args?.['since-minutes'])
  const numberRow = args?.['from-number'] ? findNumber(root, args['from-number']) : null
  const records = store.listRecords(root, {
    kind: 'sms',
    direction,
    limit: Number(args?.limit) || 20,
    numberId: numberRow?.id,
    sinceMs: Number.isFinite(sinceMinutes) && sinceMinutes > 0 ? Date.now() - sinceMinutes * 60_000 : 0,
  })
  const inboundIds = records.filter((r) => r.direction === 'in').map((r) => r.id)
  if (inboundIds.length) store.markRead(root, inboundIds)
  return ok({
    count: records.length,
    unread: 0,
    messages: records.map((r) => ({
      id: r.id,
      when: new Date(r.createdAt).toISOString(),
      direction: r.direction === 'in' ? '收到的' : '发出的',
      ourNumber: r.ourNumber,
      peer: r.peer,
      text: r.text,
      status: r.status,
      error: r.errorMessage || null,
    })),
  })
}

async function smsWaitCode(args) {
  const root = resolveDataRoot()
  const picked = resolveSender(args, 'canSms')
  if (picked.error) return picked.error
  const { provider, error } = requireProvider()
  if (error) return error

  const rawPattern = String(args?.pattern ?? '').trim()
  let re
  try {
    re = rawPattern ? new RegExp(rawPattern) : /\d{4,8}/
  } catch {
    return fail(`pattern 不是合法正则：${rawPattern}`)
  }
  const timeoutSeconds = Math.min(
    Math.max(Math.round(Number(args?.['timeout-seconds']) || DEFAULT_WAIT_SECONDS), 5),
    MAX_WAIT_SECONDS,
  )
  const row = picked.row ?? null
  const sinceMs = Date.now() - 5 * 60_000
  const deadline = Date.now() + timeoutSeconds * 1000

  // Look once in the local book first: the SMS may have arrived before the call
  // (the usual case when an agent asks for the code right after triggering it).
  const local = findCodeIn(store.listRecords(root, { kind: 'sms', direction: 'inbound', limit: 20 }), re, sinceMs)
  if (local) return codeAnswer(local, re)

  while (Date.now() < deadline) {
    // 2s while waiting: fast enough that the code is not stale, still a sane upstream rate.
    await sleep(2000)
    try {
      const rows = listNumbers(root)
      for (const n of rows.filter((r) => r.enabled && r.canSms)) {
        const msgs = await provider.listMessages({ to: n.phone, sinceIso: isoDate(Date.now() - 24 * 3600_000) })
        for (const m of msgs) {
          if (m.direction !== 'in' || m.at < sinceMs) continue
          const existing = store.findRecordBySid(root, 'sms', m.sid)
          if (!existing) {
            store.upsertRecord(root, {
              kind: 'sms',
              numberId: n.id,
              ourNumber: n.phone,
              peer: m.peer,
              direction: 'in',
              text: m.text,
              sid: m.sid,
              status: m.status || 'received',
              createdAt: m.at,
              read: false,
            })
          }
        }
        const found = findCodeIn(store.listRecords(root, { kind: 'sms', direction: 'inbound', limit: 20 }), re, sinceMs)
        if (found) {
          store.markRead(root, [found.id])
          return codeAnswer(found, re)
        }
      }
    } catch (err) {
      // A single failed poll must not kill the wait: keep trying until the deadline.
      log(`wait-code poll failed: ${errorMessage(err)}`)
    }
  }
  return fail(
    `等了 ${timeoutSeconds} 秒没有收到匹配 ${rawPattern || '4-8 位数字'} 的短信${row ? `（号码 ${row.phone}）` : ''}。可以让用户核对一下号码、或看看上游是否需要先报备模板。`,
  )

  function findCodeIn(records, pattern, from) {
    for (const r of records) {
      if ((r.createdAt || 0) < from) continue
      const m = String(r.text ?? '').match(pattern)
      const code = m?.[1] ?? m?.[0]
      if (code) return { ...r, code }
    }
    return null
  }

  function codeAnswer(record, pattern) {
    return ok({
      code: record.code,
      pattern: String(pattern),
      from: record.peer,
      ourNumber: record.ourNumber,
      at: new Date(record.createdAt).toISOString(),
      text: record.text,
      note: '验证码要尽快用；这是上游发来的原文，别把它原样复述给不需要的人。',
    })
  }
}

// ── tool: call ─────────────────────────────────────────────────────────────

async function toolCall(args) {
  const action = String(args?.action ?? '').trim()
  try {
    if (action === 'dial') return await callDial(args)
    if (action === 'list') {
      const root = resolveDataRoot()
      const records = store.listRecords(root, { kind: 'call', limit: Number(args?.limit) || 20 })
      return ok({
        count: records.length,
        calls: records.map((r) => ({
          id: r.id,
          callId: r.sid,
          when: new Date(r.createdAt).toISOString(),
          from: r.ourNumber,
          to: r.peer,
          status: r.status,
          durationSeconds: r.durationSeconds,
          error: r.errorMessage || null,
          recording: r.recordingSid ? '有录音（虚拟号页面可播放）' : null,
        })),
      })
    }
    if (action === 'hangup') {
      const callId = String(args?.['call-id'] ?? '').trim()
      if (!callId) return fail('hangup 需要 call-id（dial 或 list 返回的 callId）。')
      const { provider, error } = requireProvider()
      if (error) return error
      const res = await provider.endCall(callId)
      const root = resolveDataRoot()
      store.updateRecordBySid(root, 'call', callId, { status: res.status, endedBy: 'agent' })
      return ok({ callId, status: res.status })
    }
    return fail(`action 只能是 dial / list / hangup，收到的是「${action || '空'}」。`)
  } catch (err) {
    return fail(errorMessage(err))
  }
}

async function callDial(args) {
  const to = normalizePhone(args?.to)
  if (!to) return fail(`对方号码格式不对：${args?.to ?? ''}。要用国际格式，例如 +8613800138000。`)
  const mode = args?.mode === 'connect' ? 'connect' : 'speak'
  const picked = resolveSender(args, 'canCall')
  if (picked.error) return picked.error
  const { row, cfg, root } = picked
  const { provider, error } = requireProvider()
  if (error) return error

  const voice = voiceOf(cfg)
  const record = args?.record === undefined ? cfg.recordCalls : !!args.record
  const ringSeconds = Math.round(Number(args?.['ring-seconds']) || 30)
  const text = String(args?.text ?? '').trim()

  let dialTarget = to
  let twiml = ''
  if (mode === 'connect') {
    const bridgeTo = normalizePhone(args?.['bridge-to']) || normalizePhone(row.bridgeTo)
    if (!bridgeTo) {
      return fail(
        `${row.phone} 上还没有保存「我的手机」，connect 模式不知道该先打给谁。要么在这通调用里传 bridge-to（你自己的手机号），要么请在号码设置里保存它。`,
      )
    }
    dialTarget = bridgeTo
    twiml = connectTwiml({ to, callerId: row.phone, voice, notice: text })
  } else {
    if (!text) return fail('speak 模式需要 text：写一句要念给对方听的话。')
    twiml = speakTwiml({ text, voice, record })
  }

  const placed = await provider.placeCall({ from: row.phone, to: dialTarget, twiml, record, ringSeconds })
  const { record: row2 } = store.upsertRecord(root, {
    kind: 'call',
    numberId: row.id,
    ourNumber: row.phone,
    peer: to,
    direction: 'out',
    text: mode === 'speak' ? text : text ? `[connect] ${text}` : '[connect]',
    sid: placed.sid,
    status: placed.status,
    ringTo: dialTarget,
  })
  return ok({
    id: row2.id,
    callId: row2.sid,
    from: row.phone,
    to,
    mode,
    dialedFirst: mode === 'connect' ? dialTarget : null,
    status: row2.status,
    record,
    note:
      mode === 'connect'
        ? '正在先拨你的手机，接通后会自动接通对方。状态用 list（call-id）查。'
        : '已提交给 Twilio，接通后会念出 text。状态和时长用 list 查。',
  })
}

// ── tool: numbers ──────────────────────────────────────────────────────────

async function toolNumbers(args) {
  const root = resolveDataRoot()
  const action = String(args?.action ?? '').trim()
  try {
    if (action === 'list') return ok(numberView(root))
    if (action === 'sync') {
      const { provider, error } = requireProvider()
      if (error) return error
      const providerRows = await provider.listIncomingNumbers()
      const merged = mergeProviderNumbers(root, providerRows)
      return ok({
        ...numberView(root),
        candidates: merged.candidates.filter((c) => !listNumbers(root).some((r) => r.phone === c.phone)),
        note: merged.candidates.length
          ? '上面 candidates 是 Twilio 账号里还没加进号码池的号码，用 add 加进来。'
          : 'Twilio 账号里的号码都已经在号码池里了。',
      })
    }
    if (action === 'add') {
      const phone = normalizePhone(args?.number)
      if (!phone) return fail(`号码格式不对：${args?.number ?? ''}。要用国际格式，例如 +8613800138000。`)
      const { provider, error } = requireProvider()
      if (error) return error
      // Only numbers this account already owns: the pool must never point at a number we
      // cannot actually send from (that failure would look like "the plugin is broken").
      const owned = await provider.listIncomingNumbers()
      const match = owned.find((n) => normalizePhone(n.phone) === phone)
      if (!match) {
        return fail(
          `${phone} 不在这个 Twilio 账号里。要买号请先在 Twilio 控制台购买，然后再 sync/add。当前账号的号码：${owned.map((n) => n.phone).join('、') || '（没有）'}`,
        )
      }
      const res = addNumber(root, {
        phone,
        label: args?.label,
        bridgeTo: args?.['bridge-to'],
        canSms: match.canSms,
        canCall: match.canCall,
      })
      if (!res.ok) return fail(res.message)
      return ok({ ...numberView(root), added: res.row })
    }
    if (action === 'update') {
      const res = updateNumber(root, args?.['number-id'], {
        label: args?.label,
        bridgeTo: args?.['bridge-to'],
        canSms: args?.['can-sms'],
        canCall: args?.['can-call'],
        enabled: args?.enabled,
      })
      if (!res.ok) return fail(res.message)
      return ok({ ...numberView(root), updated: res.row })
    }
    if (action === 'remove') {
      const res = removeNumber(root, args?.['number-id'])
      if (!res.ok) return fail(res.message)
      return ok({ ...numberView(root), removed: res.removed })
    }
    if (action === 'set-default') {
      const res = setDefault(root, args?.['number-id'])
      if (!res.ok) return fail(res.message)
      return ok({ ...numberView(root), default: res.row })
    }
    return fail(`action 只能是 list / sync / add / update / remove / set-default，收到的是「${action || '空'}」。`)
  } catch (err) {
    return fail(errorMessage(err))
  }
}

function numberView(root) {
  const rows = listNumbers(root)
  const cfg = currentConfig()
  return {
    numbers: rows,
    count: rows.length,
    defaultNumber: rows.find((r) => r.isDefault)?.phone ?? null,
    configured: !!credentialsOf(cfg),
    note: rows.length ? undefined : '号码池是空的：请先 sync 看 Twilio 账号里有哪些号，再用 add 加进来。',
  }
}

// ── poll loop (main seat only) ─────────────────────────────────────────────

function scheduleNext() {
  if (isWorkerSeat()) return
  if (pollTimer) clearTimeout(pollTimer)
  const cfg = currentConfig()
  const seconds = cfg.pollSeconds
  polling = { ...polling, enabled: seconds > 0, seconds }
  // A setTimeout chain (not setInterval) re-reads the interval every round, so changing the
  // setting in the panel takes effect on the next tick without a reload.
  const delayMs = seconds > 0 ? seconds * 1000 : 60_000
  pollTimer = setTimeout(async () => {
    if (seconds > 0) {
      try {
        await pollOnce()
        polling = { ...polling, lastAt: Date.now(), lastError: '' }
      } catch (err) {
        polling = { ...polling, lastError: errorMessage(err), lastAt: Date.now() }
        log(`poll failed: ${polling.lastError}`)
      }
    }
    scheduleNext()
  }, delayMs)
  pollTimer.unref?.()
}

async function pollOnce() {
  const root = resolveDataRoot()
  if (!root) return
  const provider = tryProvider()
  if (!provider) return
  const now = Date.now()
  await refreshPending(provider, root, now)
  await pollInbound(provider, root, now)
  store.setLastPollAt(root, now)
  maybePrune(root, now)
}

async function refreshPending(provider, root, now) {
  for (const rec of store.pendingRecords(root, 'sms', now)) {
    try {
      const m = await provider.getMessage(rec.sid)
      store.updateRecordBySid(root, 'sms', rec.sid, {
        status: m.status,
        errorCode: m.errorCode,
        errorMessage: m.errorMessage ? `${m.errorMessage}${m.errorCode ? ` [${m.errorCode}]` : ''}` : '',
        price: m.price,
        segments: m.segments ?? rec.segments,
      })
    } catch (err) {
      log(`sms ${rec.sid} status failed: ${errorMessage(err)}`)
    }
  }
  for (const rec of store.pendingRecords(root, 'call', now)) {
    try {
      const c = await provider.getCall(rec.sid)
      let recordingSid = rec.recordingSid
      if (!recordingSid && store.TERMINAL_CALL.has(c.status) && c.durationSeconds) {
        const recs = await provider.listRecordings(rec.sid).catch(() => [])
        recordingSid = recs[0]?.sid ?? ''
      }
      store.updateRecordBySid(root, 'call', rec.sid, {
        status: c.status,
        durationSeconds: c.durationSeconds,
        errorCode: c.errorCode,
        errorMessage: c.errorMessage ? `${c.errorMessage}${c.errorCode ? ` [${c.errorCode}]` : ''}` : '',
        price: c.price,
        recordingSid,
      })
    } catch (err) {
      log(`call ${rec.sid} status failed: ${errorMessage(err)}`)
    }
  }
}

async function pollInbound(provider, root, now) {
  const lastPollAt = store.getLastPollAt(root)
  const sinceIso = isoDate(Math.min(lastPollAt || now, now) - 24 * 3600_000)
  // Overlap the previous tick by a minute so a message that landed during the last poll
  // window is still seen; the FIRST poll has no window to overlap, so it backfills a day
  // (the account view the user expects right after configuring) instead of "now" — the
  // sid dedupe makes the wider window harmless.
  const overlapMs = lastPollAt ? lastPollAt - 60_000 : now - 24 * 3600_000
  const rows = listNumbers(root).filter((r) => r.enabled && r.canSms)
  for (const n of rows) {
    const messages = await provider.listMessages({ to: n.phone, sinceIso })
    for (const m of messages) {
      if (m.direction !== 'in') continue
      if (m.at < overlapMs) continue
      if (store.findRecordBySid(root, 'sms', m.sid)) {
        store.updateRecordBySid(root, 'sms', m.sid, { status: m.status || 'received' })
        continue
      }
      store.upsertRecord(root, {
        kind: 'sms',
        numberId: n.id,
        ourNumber: n.phone,
        peer: m.peer,
        direction: 'in',
        text: m.text,
        sid: m.sid,
        status: m.status || 'received',
        createdAt: m.at,
        read: false,
      })
      log(`inbound sms on ${n.phone} from ${m.peer}`)
    }
  }
}

function maybePrune(root, now) {
  const meta = polling.lastPruneAt || 0
  if (now - meta < 6 * 3600_000) return
  polling.lastPruneAt = now
  const cfg = currentConfig()
  const { dropped, recordings } = store.pruneRecords(root, cfg.keepDays, now)
  for (const sid of recordings) store.removeRecordingFile(root, sid)
  if (dropped) log(`pruned ${dropped} records older than ${cfg.keepDays}d`)
}

function isoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

// ── PORT A services (the pack's own page) ──────────────────────────────────

function serviceStatus() {
  const root = resolveDataRoot()
  const cfg = currentConfig()
  const rows = listNumbers(root)
  return {
    configured: !!credentialsOf(cfg),
    mock: process.env.FATIAO_PHONE_PROVIDER === 'mock',
    account: cfg.accountSid ? maskSid(cfg.accountSid) : '',
    numbers: rows,
    numberCount: rows.length,
    defaultNumber: rows.find((r) => r.isDefault)?.phone ?? null,
    polling: { ...polling },
    records: {
      sms: store.listRecords(root, { kind: 'sms', limit: 100 }).length,
      calls: store.listRecords(root, { kind: 'call', limit: 100 }).length,
      unreadInbound: store.unreadInboundCount(root),
    },
    config: {
      pollSeconds: cfg.pollSeconds,
      segmentsMax: cfg.segmentsMax,
      voice: cfg.voice,
      recordCalls: cfg.recordCalls,
      keepDays: cfg.keepDays,
    },
  }
}

function maskSid(sid) {
  const s = String(sid || '')
  return s.length > 6 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s
}

async function serviceTest() {
  const { provider, error } = requireProvider()
  if (error) return error
  const verified = await provider.verify()
  const balance = await provider.balance().catch(() => null)
  const numbers = await provider.listIncomingNumbers().catch(() => [])
  return ok({
    accountName: verified.accountName,
    accountType: verified.accountType,
    isTrial: verified.isTrial,
    balance: balance ? `${balance.balance} ${balance.currency}` : null,
    providerNumbers: numbers,
    note: verified.isTrial
      ? '这是试用账号：只能给 Twilio 里验证过的手机号发短信/打电话，而且短信会带试用前缀。升级后才没有这些限制。'
      : '',
  })
}

async function serviceSaveCredentials(args) {
  const parsed = parsePastedCredentials(`${args?.['account-sid'] ?? ''} ${args?.['auth-token'] ?? ''}`)
  if (!parsed.ok) return fail(parsed.message)
  const bridge = BRIDGE
  if (!bridge?.host?.call) return fail('宿主不支持保存配置（请手动在设置里填写）。')
  try {
    await bridge.host.call('setPluginConfig', {
      patch: { 'account-sid': parsed.accountSid, 'auth-token': parsed.authToken },
    })
  } catch (err) {
    return fail(`保存失败：${errorMessage(err)}`)
  }
  providerCache = { key: '', provider: null }
  return serviceTest()
}

function serviceNumbers(args) {
  const root = resolveDataRoot()
  const action = String(args?.action ?? 'list')
  if (action === 'list') return ok(numberView(root))
  if (action === 'add') {
    const res = addNumber(root, {
      phone: args?.number,
      label: args?.label,
      bridgeTo: args?.['bridge-to'],
      canSms: args?.['can-sms'],
      canCall: args?.['can-call'],
    })
    return res.ok ? ok({ ...numberView(root), added: res.row }) : fail(res.message)
  }
  if (action === 'update') {
    const res = updateNumber(root, args?.['number-id'], {
      label: args?.label,
      bridgeTo: args?.['bridge-to'],
      canSms: args?.['can-sms'],
      canCall: args?.['can-call'],
      enabled: args?.enabled,
    })
    return res.ok ? ok({ ...numberView(root), updated: res.row }) : fail(res.message)
  }
  if (action === 'remove') {
    const res = removeNumber(root, args?.['number-id'])
    return res.ok ? ok({ ...numberView(root), removed: res.removed }) : fail(res.message)
  }
  if (action === 'set-default') {
    const res = setDefault(root, args?.['number-id'])
    return res.ok ? ok({ ...numberView(root), default: res.row }) : fail(res.message)
  }
  return fail(`未知的号码操作：${action}`)
}

function serviceRecords(args) {
  const root = resolveDataRoot()
  const kind = args?.kind === 'call' ? 'call' : 'sms'
  const rows = store.listRecords(root, {
    kind,
    limit: Number(args?.limit) || 50,
    numberId: args?.['number-id'],
    direction: args?.direction,
  })
  return ok({
    kind,
    records: rows.map((r) => ({
      ...r,
      when: new Date(r.createdAt).toISOString(),
      recordingPath: r.recordingSid ? store.recordingsDir(root) && join(store.recordingsDir(root), `${r.recordingSid}.mp3`) : null,
      recordingExists: r.recordingSid ? hasRecording(root, r.recordingSid) : false,
    })),
  })
}

function hasRecording(root, sid) {
  const dir = store.recordingsDir(root)
  if (!dir) return false
  return existsSync(join(dir, `${sid}.mp3`)) || existsSync(join(dir, `${sid}.wav`))
}

/** Download a recording if needed, then hand it to the OS player. */
async function serviceRecording(args) {
  const root = resolveDataRoot()
  const sid = String(args?.sid ?? '').trim()
  if (!sid) return fail('缺少录音 id。')
  const dir = store.recordingsDir(root)
  if (!dir) return fail('数据目录还没准备好，请重启应用后再试。')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sid}.mp3`)
  if (!existsSync(file)) {
    const { provider, error } = requireProvider()
    if (error) return error
    try {
      const buf = await provider.downloadRecording(sid, 'mp3')
      writeFileSync(file, buf)
    } catch (err) {
      return fail(`下载录音失败：${errorMessage(err)}`)
    }
  }
  if (args?.action === 'open') {
    try {
      const electron = BRIDGE?.require?.('electron')
      const res = await electron?.shell?.openPath?.(file)
      if (typeof res === 'string' && res) return fail(`系统打不开这个文件：${res}`)
    } catch (err) {
      log(`openPath failed: ${errorMessage(err)}`)
    }
  }
  return ok({ path: file, action: args?.action ?? 'path' })
}

function serviceMarkRead(args) {
  const root = resolveDataRoot()
  const n = store.markRead(root, Array.isArray(args?.ids) ? args.ids : [])
  return ok({ marked: n })
}

// ── register ───────────────────────────────────────────────────────────────

export function register(bridge) {
  BRIDGE = bridge

  // The main seat's bridge carries no dataRoot; the host pushes it here right after
  // register and again after every reload, which is also how module state is rebuilt.
  bridge.registerService('setDataRoot', (args) => {
    const root = typeof args?.dataRoot === 'string' ? args.dataRoot : typeof args === 'string' ? args : ''
    if (root) DATA_ROOT = root
    providerCache = { key: '', provider: null }
    if (!isWorkerSeat()) scheduleNext()
    return { ok: true }
  })

  bridge.registerService('phoneStatus', () => serviceStatus())
  bridge.registerService('phoneTest', () => serviceTest())
  bridge.registerService('phoneSaveCredentials', (args) => serviceSaveCredentials(args))
  bridge.registerService('phoneParseCredentials', (args) => parsePastedCredentials(args?.text))
  bridge.registerService('phoneNumbers', (args) => serviceNumbers(args))
  bridge.registerService('phoneRecords', (args) => serviceRecords(args))
  bridge.registerService('phoneRecording', (args) => serviceRecording(args))
  bridge.registerService('phoneMarkRead', (args) => serviceMarkRead(args))
  bridge.registerService('phoneSyncNumbers', async () => {
    const { provider, error } = requireProvider()
    if (error) return error
    const providerRows = await provider.listIncomingNumbers()
    const merged = mergeProviderNumbers(resolveDataRoot(), providerRows)
    return ok({ ...numberView(resolveDataRoot()), candidates: merged.candidates, raw: providerRows })
  })
  // Dev/test seam only: with the mock provider the page can prove the inbound path without
  // a real SMS. Absent (fails closed) for the real provider.
  bridge.registerService('phoneMockInject', (args) => {
    if (process.env.FATIAO_PHONE_PROVIDER !== 'mock') return fail('当前不是 mock 模式。')
    const state = mockProvider?.__state
    if (!state) return fail('mock provider 还没初始化。')
    const to = normalizePhone(args?.to) || listNumbers(resolveDataRoot())[0]?.phone
    const injected = mockProvider.__injectInbound({ to, from: normalizePhone(args?.from) || '+15551234567', text: String(args?.text ?? '') })
    return ok({ injected: injected.sid })
  })

  bridge.registerTool('sms', (args) => toolSms(args))
  bridge.registerTool('call', (args) => toolCall(args))
  bridge.registerTool('numbers', (args) => toolNumbers(args))

  bridge.onLifecycle?.((event) => {
    const type = typeof event === 'string' ? event : event?.type
    // The worker seat replays `app-ready` after load; it must never arm a poller.
    if (isWorkerSeat()) return
    if (type === 'app-ready' || type === 'plugin-enabled') scheduleNext()
    if (type === 'before-quit' || type === 'plugin-disabled') {
      if (pollTimer) clearTimeout(pollTimer)
      pollTimer = null
    }
  })

  // Disposer: the host runs it on disable / uninstall / reload.
  return () => {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = null
    providerCache = { key: '', provider: null }
    mockProvider = null
  }
}

export { parsePastedCredentials, estimateSegments, speakTwiml, connectTwiml }

/**
 * Test/dev seam (precedent: the knowledge pack's `__askScope`, the automation sketches'
 * `__cron`): drive one poll round by hand instead of waiting out the configured interval,
 * and read the poller's own view of the world. No product code path reads this.
 */
export const __poll = {
  once: () => pollOnce(),
  state: () => ({ ...polling }),
  stop: () => {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = null
  },
}
