// phone/backend.js — the pack's execution layer (pure pack: no src/** edits, no npm deps).
//
// SEATS. Loaded in the Electron main process (the pack's real home) and inside the sandboxed
// agent worker. Every tool in tools.json is host-seat (no `seat` key), so in a sandboxed run
// the worker bridges the call back here — this module is the only thing that talks to the
// network and writes the data dir.
//
// ON DEMAND, NEVER ON A TIMER. There is no background poll loop: a check happens exactly when
// a tool call or the page asks for one (sms `inbox`, `wait-code`, the records panel), which
// keeps the pack from touching the network behind the user's back and leaves scheduling to the
// host, where a Fatiao cron job can ask for a check whenever the user wants one. See PLUGIN.md.
//
// WHAT IT OWNS
//   - Twilio REST access (providers/twilio.js): sending, a one-shot fetch of received
//     messages, in-flight status, recordings.
//   - <dataDir>/numbers.json (the number pool) and <dataDir>/log.json (the record book).
//   - PORT A services for the pack's own page (status / numbers / records / recording /
//     credential wizard) — the page never gets a raw secret back, only masks.
//
// NO PUBLIC ENDPOINT, BY DESIGN. Sending SMS, reading messages (a REST query), speaking an
// announcement and bridging a call are all outbound REST calls with the instructions inline.
// Nothing in this pack wants an inbound webhook, so it needs no tunnel, no port and no domain.
// What that excludes is stated in PLUGIN.md: calls cannot react to what the callee does, and
// nobody can call the number.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SEGMENTS_MIN, SEGMENTS_MAX, KEEP_DAYS_MIN, KEEP_DAYS_MAX, readConfig, credentialsOf, voiceOf,
  voiceCatalog, validateAccountSid, validateAuthToken, packDataDir, CARD_OPTION_KEYS, coerceOption,
  clearedOptionsPatch } from './config.js'
import { t, normalizeLocale } from './i18n.js'
import {
  listNumbers,
  findNumber,
  addNumber,
  updateNumber,
  removeNumber,
  setDefault,
  mergeProviderNumbers,
  normalizePhone,
  clearNumbers,
} from './numbers.js'
import * as store from './store.js'
import { createTwilioProvider, TWILIO_LINKS, composeErrorReason } from './providers/twilio.js'
import { createMockProvider, MOCK_LINKS } from './providers/mock.js'
import { speakTwiml, connectTwiml, estimateSegments } from './twiml.js'

// ── module state (rebuilt from disk after every reload; see setDataRoot) ──

let BRIDGE = null
let DATA_ROOT = null
let providerCache = { key: '', provider: null }
let mockProvider = null
// The last on-demand fetch, for the page's "last check" line. No timer exists: a fetch is
// triggered by a tool call or a panel click and nothing else.
let lastFetch = { at: 0, error: '' }
// Resolved locale for every string this half produces. The host passes no locale to a
// pack backend, so the UI reports it with each service call; it is remembered here and
// persisted to <dataDir>/locale.json so a reload and the worker seat agree.
let LOCALE = null
let localeLoaded = false
let localeReported = false

const MAX_WAIT_SECONDS = 300
const DEFAULT_WAIT_SECONDS = 90

const ok = (value = {}) => ({ ok: true, ...value })
const fail = (message) => ({ ok: false, message })

// ── locale layer ───────────────────────────────────────────────────────────

function localeFile(root) {
  const dir = packDataDir(root)
  return dir ? join(dir, 'locale.json') : null
}

function loadLocaleFromDisk(root) {
  const file = localeFile(root)
  if (!file || !existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    return normalizeLocale(raw?.locale)
  } catch {
    return null
  }
}

/** The locale in force: remembered, else read once from disk, else 'en'. */
function currentLocale() {
  if (LOCALE) return LOCALE
  if (!localeLoaded) {
    localeLoaded = true
    LOCALE = loadLocaleFromDisk(resolveDataRoot()) || 'en'
  }
  return LOCALE || 'en'
}

/** Remember the UI's reported locale and persist it (best effort, never fatal). */
function rememberLocale(value) {
  const lang = normalizeLocale(value)
  if (!lang) return
  localeReported = true
  if (lang === LOCALE) return
  LOCALE = lang
  const root = resolveDataRoot()
  const file = localeFile(root)
  if (!file) return
  try {
    const dir = packDataDir(root)
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify({ locale: lang }, null, 2), 'utf-8')
  } catch {
    /* a locale write must never break a tool or a service call */
  }
}

/**
 * Why a record failed, in the locale in force NOW. The book stores the upstream code and the
 * upstream's own words (usually English); the human-readable explanation is composed on the
 * way out, so switching the app language never leaves a stale translation on screen.
 */
function reasonOf(record) {
  if (!record) return ''
  if (!record.errorCode && !record.errorRaw) return ''
  const reason = composeErrorReason(record.errorCode, record.errorRaw, currentLocale())
  // Keep the upstream code on the end: it is what a support thread or the Twilio console
  // needs, and it is language-neutral.
  return record.errorCode ? `${reason} [${record.errorCode}]` : reason
}

/**
 * A one-line label for a failure, so a page of rows does not repeat the same paragraph. The
 * full explanation stays one click away in the UI, and the model still gets it verbatim.
 */
function reasonShortOf(record) {
  if (!record) return ''
  if (!record.errorCode && !record.errorRaw) return ''
  const key = `reason.short.${record.errorCode || 'other'}`
  const short = msg(key)
  if (short !== key) return short
  return msg('reason.short.other', { code: record.errorCode || '—' })
}

/** Translate a key in the locale currently in force. */
const msg = (key, params) => t(key, params, currentLocale())

function log(line) {
  try {
    BRIDGE?.log?.(`[phone] ${line}`)
  } catch {
    /* logging must never break a tool */
  }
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
  const key = `${creds.accountSid}|${creds.user}|${creds.secret}|${currentLocale()}`
  if (providerCache.key === key && providerCache.provider) return providerCache.provider
  try {
    const provider = createTwilioProvider(creds, { locale: currentLocale() })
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
    return { error: fail(msg('err.needCreds')) }
  }
  return { provider }
}

function errorMessage(err) {
  const msgText = err instanceof Error ? err.message : String(err)
  return msgText || msg('err.unknown')
}

// ── tool: sms ──────────────────────────────────────────────────────────────

async function toolSms(args) {
  const action = String(args?.action ?? '').trim()
  try {
    if (action === 'send') return await smsSend(args)
    if (action === 'inbox') return await smsInbox(args)
    if (action === 'wait-code') return await smsWaitCode(args)
    return fail(msg('err.smsAction', { action: action || msg('err.emptyAction') }))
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
      return { error: fail(msg('err.noNumbers')) }
    }
    const available = rows
      .map((r) => `${r.phone}${r.isDefault ? msg('err.numberDefaultTag') : ''}`)
      .join(msg('numbers.listSeparator'))
    return {
      error: fail(msg('err.numberNotFound', { ref: args['from-number'] ?? '', available })),
    }
  }
  if (!row.enabled) return { error: fail(msg('err.numberDisabled', { phone: row.phone })) }
  if (need === 'canSms' && !row.canSms) return { error: fail(msg('err.noSmsCap', { phone: row.phone })) }
  if (need === 'canCall' && !row.canCall) return { error: fail(msg('err.noCallCap', { phone: row.phone })) }
  return { row, cfg, root }
}

async function smsSend(args) {
  const to = normalizePhone(args?.to)
  if (!to) return fail(msg('err.badRecipient', { to: args?.to ?? '' }))
  const text = String(args?.text ?? '')
  if (!text.trim()) return fail(msg('err.emptyText'))

  const picked = resolveSender(args, 'canSms')
  if (picked.error) return picked.error
  const { row, cfg, root } = picked

  const segments = estimateSegments(text)
  if (segments > cfg.segmentsMax) {
    return fail(msg('err.tooManySegments', { segments, max: cfg.segmentsMax }))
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
    note: msg('notice.smsSubmitted'),
  })
}

async function smsInbox(args) {
  const root = resolveDataRoot()
  // A check is on demand: asking for the inbox is what triggers the upstream query, so the
  // answer is never a stale read of the local book.
  const fetched = await fetchNow()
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
    // When the check itself failed, the model must not present a stale book as fresh.
    checkedAt: fetched.ok ? new Date(fetched.at).toISOString() : null,
    fetchError: fetched.ok ? null : fetched.error,
    // Same walk as the panel does, so a tool call tells the model how far back the book goes.
    history: fetched.ok && fetched.history ? fetched.history : null,
    messages: records.map((r) => ({
      id: r.id,
      when: new Date(r.createdAt).toISOString(),
      direction: r.direction === 'in' ? msg('tool.directionIn') : msg('tool.directionOut'),
      ourNumber: r.ourNumber,
      peer: r.peer,
      text: r.text,
      status: r.status,
      error: reasonOf(r) || null,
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
    return fail(msg('err.badPattern', { pattern: rawPattern }))
  }
  const timeoutSeconds = Math.min(
    Math.max(Math.round(Number(args?.['timeout-seconds']) || DEFAULT_WAIT_SECONDS), 5),
    MAX_WAIT_SECONDS,
  )
  const row = picked.row ?? null
  // The look-back window for the first (local) check: long enough to cover the seconds
  // between the user triggering a code and the agent asking for it, short enough that a
  // code from an earlier task is not handed back as if it were new.
  const sinceMs = Date.now() - 3 * 60_000
  const deadline = Date.now() + timeoutSeconds * 1000

  // Look once in the local book first: the SMS usually arrives before the tool call (the
  // agent is asked to wait right after the user hits "send code"). A code this tool has
  // already returned is skipped — otherwise the second request in a row silently answers
  // with the first, stale code.
  const local = findCodeIn(store.listRecords(root, { kind: 'sms', direction: 'inbound', limit: 20 }), re, sinceMs)
  if (local) {
    markCodeUsed(root, local)
    return codeAnswer(local, re)
  }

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
          markCodeUsed(root, found)
          return codeAnswer(found, re)
        }
      }
    } catch (err) {
      // A single failed poll must not kill the wait: keep trying until the deadline.
      log(`wait-code poll failed: ${errorMessage(err)}`)
    }
  }
  return fail(
    msg('err.waitTimeout', {
      seconds: timeoutSeconds,
      pattern: rawPattern || msg('err.defaultPattern'),
      number: row ? msg('err.waitTimeoutNumber', { phone: row.phone }) : '',
    }),
  )

  function markCodeUsed(root2, record) {
    if (record?.sid) store.updateRecordBySid(root2, 'sms', record.sid, { codeUsedAt: Date.now() })
    if (record?.id) store.markRead(root2, [record.id])
  }

  function findCodeIn(records, pattern, from) {
    for (const r of records) {
      if (r.codeUsedAt) continue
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
      note: msg('notice.codeNote'),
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
          error: reasonOf(r) || null,
          recording: r.recordingSid ? msg('tool.hasRecording') : null,
        })),
      })
    }
    if (action === 'hangup') {
      const callId = String(args?.['call-id'] ?? '').trim()
      if (!callId) return fail(msg('err.needCallId'))
      const { provider, error } = requireProvider()
      if (error) return error
      const res = await provider.endCall(callId)
      const root = resolveDataRoot()
      store.updateRecordBySid(root, 'call', callId, { status: res.status, endedBy: 'agent' })
      return ok({ callId, status: res.status })
    }
    return fail(msg('err.callAction', { action: action || msg('err.emptyAction') }))
  } catch (err) {
    return fail(errorMessage(err))
  }
}

async function callDial(args) {
  const to = normalizePhone(args?.to)
  if (!to) return fail(msg('err.badCallee', { to: args?.to ?? '' }))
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
      return fail(msg('err.noBridge', { phone: row.phone }))
    }
    dialTarget = bridgeTo
    twiml = connectTwiml({ to, callerId: row.phone, voice, notice: text })
  } else {
    if (!text) return fail(msg('err.needSpeakText'))
    twiml = speakTwiml({ text, voice, record, locale: currentLocale() })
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
        ? msg('notice.dialConnect')
        : msg('notice.dialSpeak'),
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
          ? msg('notice.syncCandidates')
          : msg('notice.syncAllInPool'),
      })
    }
    if (action === 'add') {
      const phone = normalizePhone(args?.number)
      if (!phone) return fail(msg('err.badNumberFormat', { number: args?.number ?? '' }))
      const { provider, error } = requireProvider()
      if (error) return error
      // Only numbers this account already owns: the pool must never point at a number we
      // cannot actually send from (that failure would look like "the plugin is broken").
      const owned = await provider.listIncomingNumbers()
      const match = owned.find((n) => normalizePhone(n.phone) === phone)
      if (!match) {
        return fail(
          msg('err.numberNotOwned', {
            phone,
            owned: owned.map((n) => n.phone).join(msg('numbers.listSeparator')) || msg('err.ownedNone'),
          }),
        )
      }
      const res = addNumber(root, {
        phone,
        label: args?.label,
        bridgeTo: args?.['bridge-to'],
        canSms: match.canSms,
        canCall: match.canCall,
      }, currentLocale())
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
      }, currentLocale())
      if (!res.ok) return fail(res.message)
      return ok({ ...numberView(root), updated: res.row })
    }
    if (action === 'remove') {
      const res = removeNumber(root, args?.['number-id'], currentLocale())
      if (!res.ok) return fail(res.message)
      return ok({ ...numberView(root), removed: res.removed })
    }
    if (action === 'set-default') {
      const res = setDefault(root, args?.['number-id'], currentLocale())
      if (!res.ok) return fail(res.message)
      return ok({ ...numberView(root), default: res.row })
    }
    return fail(msg('err.numbersAction', { action: action || msg('err.emptyAction') }))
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
    note: rows.length ? undefined : msg('notice.poolEmpty'),
  }
}

// ── the one-shot fetch (no timer, no background loop) ─────────────────────

/**
 * Ask upstream once for anything new: in-flight status of what we sent, then received
 * messages. Called by the tools and by the panel when the person asks for a check — never on
 * a schedule. Returns a small summary so a caller can report what a check did.
 *
 * Failures are reported, not thrown: a network hiccup must not break the tool call that
 * triggered the check (the caller still wants its own answer).
 */
async function fetchNow() {
  const root = resolveDataRoot()
  if (!root) return { ok: false, error: msg('err.noDataDir') }
  const provider = tryProvider()
  if (!provider) return { ok: false, error: msg('err.noCredentials') }
  const now = Date.now()
  try {
    const statusUpdates = await refreshPending(provider, root, now)
    const received = await pollInbound(provider, root, now)
    store.setLastPollAt(root, now)
    let history = null
    try {
      history = await backfillHistory(provider, root, now)
    } catch (err) {
      // A backfill hiccup must not turn a good check into a failed one: the new mail already
      // landed, and the next refresh resumes the walk where this one stopped.
      log(`history backfill skipped: ${errorMessage(err)}`)
    }
    pruneOldRecords(root, now)
    lastFetch = { at: now, error: '' }
    return { ok: true, at: now, statusUpdates, received, history }
  } catch (err) {
    lastFetch = { at: now, error: errorMessage(err) }
    log(`fetch failed: ${lastFetch.error}`)
    return { ok: false, at: now, error: lastFetch.error }
  }
}

async function refreshPending(provider, root, now) {
  let updated = 0
  for (const rec of store.pendingRecords(root, 'sms', now)) {
    try {
      const m = await provider.getMessage(rec.sid)
      store.updateRecordBySid(root, 'sms', rec.sid, {
        status: m.status,
        errorCode: m.errorCode,
        errorRaw: m.errorRaw,
        price: m.price,
        segments: m.segments ?? rec.segments,
      })
      updated += 1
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
        errorRaw: c.errorRaw,
        price: c.price,
        recordingSid,
      })
      updated += 1
    } catch (err) {
      log(`call ${rec.sid} status failed: ${errorMessage(err)}`)
    }
  }
  return updated
}

/**
 * Pull received messages for every SMS-capable number in the pool. Returns how many were
 * newly written to the book (already-known sids only get their status refreshed).
 */
async function pollInbound(provider, root, now) {
  const lastPollAt = store.getLastPollAt(root)
  const sinceIso = isoDate(Math.min(lastPollAt || now, now) - 24 * 3600_000)
  // Overlap the previous check by a minute so a message that landed during the last window is
  // still seen; the FIRST check has no window to overlap, so it backfills a day (the account
  // view the user expects right after configuring) — the sid dedupe makes that harmless.
  const overlapMs = lastPollAt ? lastPollAt - 60_000 : now - 24 * 3600_000
  let received = 0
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
      received += 1
    }
  }
  return received
}

/**
 * Drop records older than the retention window. Runs as part of a fetch (the only time the
 * book grows), so retention needs no timer either.
 */
/**
 * How many messages one history page may carry. Twilio's own ceiling for /Messages.json is 1000;
 * 200 keeps a refresh snappy and the responses small.
 */
const HISTORY_PAGE = 200

/**
 * A machine that has never seen this account (a new device, a fresh profile) walks back several
 * pages on its first check so it fills up in one go; after that a single page per check keeps
 * every refresh cheap, and repeated refreshes keep walking further back until the window floor.
 */
const HISTORY_FIRST_PAGES = 5
/**
 * Pull older inbound SMS into the local book.
 *
 * Records live on this machine only, so a new device starts with an empty book while the
 * incremental poll covers just the last day. This walks upstream backwards — one page per check,
 * continuing from Twilio's own PageToken cursor — until the ledger reaches the keep-days floor
 * (the same number the pruner uses; anything older would be deleted in the same refresh anyway)
 * or upstream runs out.
 *
 * Why a cursor and not a date: `DateSent` filters are day-granular, so asking again with a date
 * cursor re-reads the same page and silently drops whatever fell past the page boundary.
 *
 * Backfilled rows land as read: pages of old history must not light up the unread badge.
 */
async function backfillHistory(provider, root, now) {
  const cfg = currentConfig()
  const floorMs = now - cfg.keepDays * 24 * 3600_000
  const rows = listNumbers(root).filter((r) => r.enabled && r.canSms)
  const marks = store.readBackfillState(root)
  let added = 0
  let done = true
  for (const n of rows) {
    const mark = marks[n.id] || {}
    // Upstream had nothing older inside this window, and the window has not grown since.
    if (mark.exhausted && mark.floorDays === cfg.keepDays) continue
    const oldest = store.oldestRecordAt(root, n.id, 'sms')
    if (oldest && oldest <= floorMs) continue
    let token = mark.token || null
    // A machine that has never seen this account fills up in one go; afterwards a single page
    // per check keeps every refresh cheap and repeated refreshes keep walking deeper.
    const budget = token || oldest ? 1 : HISTORY_FIRST_PAGES
    let exhausted = false
    for (let page = 0; page < budget; page += 1) {
      const res = await provider.listMessagesPage({
        to: n.phone,
        sinceIso: isoDate(floorMs),
        // The first page of a walk seeks past what the book already holds (the filter is
        // day-granular, the sid dedupe cleans up the overlap); the cursor then walks deeper.
        throughIso: token ? undefined : isoDate(oldest || now),
        pageToken: token || undefined,
        pageSize: HISTORY_PAGE,
      })
      const inbound = res.messages.filter((m) => m.direction === 'in' && m.at >= floorMs)
      // One batched write per page: a first walk can carry a thousand rows, and the store
      // rewrites the whole book on every upsert.
      added += store.upsertRecords(
        root,
        inbound.map((m) => ({
          kind: 'sms',
          numberId: n.id,
          ourNumber: n.phone,
          peer: m.peer,
          direction: 'in',
          text: m.text,
          sid: m.sid,
          status: m.status || 'received',
          createdAt: m.at,
          // Old history lands read: it must not light up the unread badge.
          read: true,
        })),
      )
      token = res.nextToken
      if (!token) {
        exhausted = true
        break
      }
      if (inbound.length && Math.min(...inbound.map((m) => m.at)) <= floorMs) {
        exhausted = true
        break
      }
    }
    store.setBackfillState(root, n.id, { token, floorDays: cfg.keepDays, exhausted })
    if (!exhausted) done = false
  }
  if (added) log(`backfilled ${added} older sms`)
  return { added, done, fromAt: store.oldestRecordAt(root, null, 'sms'), targetDays: cfg.keepDays }
}

function pruneOldRecords(root, now) {
  const cfg = currentConfig()
  const { dropped, recordings } = store.pruneRecords(root, cfg.keepDays, now)
  for (const sid of recordings) store.removeRecordingFile(root, sid)
  if (dropped) log(`pruned ${dropped} records older than ${cfg.keepDays}d`)
}

function isoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * A short, bounded wait inside a handler. Deliberately NOT unref'd: the caller is awaiting
 * this promise, so it must hold the loop open — an unref'd timer here makes node exit
 * mid-wait (and would make the tool return nothing on a cold main process). Only the poll
 * timer is unref'd, because that one must never keep the app alive on quit.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ── PORT A services (the pack's own page) ──────────────────────────────────

// ── outbound links (the provider's own console pages) ──────────────────────

/**
 * Which adapter's links to use. Never derived from a service argument: the UI asks for a
 * named page and the backend resolves the URL, so a compromised/buggy caller cannot turn the
 * pack into an "open any URL" primitive.
 */
function providerLinks() {
  const useMock = process.env.FATIAO_PHONE_PROVIDER === 'mock'
  return useMock ? MOCK_LINKS : TWILIO_LINKS
}

/**
 * Open one of OUR urls in the system browser. `bridge.require('electron')` only exists on the
 * main-seat bridge (the pack page calls PORT A there); anywhere else this fails with a
 * readable message rather than pretending something opened.
 */
async function openInBrowser(url) {
  let shell = null
  try {
    const mod = await BRIDGE?.require?.('electron')
    const electron = mod && mod.default ? mod.default : mod
    shell = electron ? electron.shell : null
  } catch {
    shell = null
  }
  if (!shell || typeof shell.openExternal !== 'function') return fail(msg('err.noBrowser'))
  try {
    await shell.openExternal(url)
    return ok({ url })
  } catch (err) {
    return fail(msg('err.openUrlFailed', { message: errorMessage(err) }))
  }
}

/**
 * The options the pack's own config card renders, with their declared labels/choices and the value
 * in force right now. Read straight from `options.json` so the card can never drift from the file
 * the host validates against.
 */
function optionDescriptors() {
  const cfg = currentConfig()
  let declared = []
  try {
    declared = JSON.parse(readFileSync(new URL('./options.json', import.meta.url), 'utf-8')).options || []
  } catch (err) {
    log(`options.json unreadable: ${errorMessage(err)}`)
    return []
  }
  const values = {
    voice: cfg.voice,
    'record-calls': cfg.recordCalls,
    'log-keep-days': cfg.keepDays,
    'sms-segments-max': cfg.segmentsMax,
  }
  return declared
    .filter((o) => CARD_OPTION_KEYS.includes(o && o.key))
    .map((o) => ({
      key: o.key,
      type: o.type,
      choices: Array.isArray(o.choices) ? o.choices.slice() : [],
      label: o.label || o.key,
      labelEn: o.labelEn || o.label || o.key,
      description: o.description || '',
      descriptionEn: o.descriptionEn || o.description || '',
      value: values[o.key],
      // The voice control is a language → voice cascade, so the picker's data rides along
      // (labels already resolved in the panel's current language).
      catalog:
        o.key === 'voice'
          ? Object.assign(voiceCatalog(currentLocale()), {
              // Resolved through the alias table, so a config saved as `zh-female` still lands on
              // the right language and the right (canonical) voice in the picker.
              current: (() => {
                const v = voiceOf(cfg)
                return { id: v && v.voice ? v.voice : cfg.voice, language: v && v.language ? v.language : '' }
              })(),
            })
          : undefined,
      // options.json has no min/max (the host schema does not), so the bounds live in code and
      // ride along for the card's inputs.
      min: o.key === 'log-keep-days' ? KEEP_DAYS_MIN : o.key === 'sms-segments-max' ? SEGMENTS_MIN : undefined,
      max: o.key === 'log-keep-days' ? KEEP_DAYS_MAX : o.key === 'sms-segments-max' ? SEGMENTS_MAX : undefined,
    }))
}

/** Save one or more knobs from the card. Only keys options.json declares are accepted. */
async function serviceSaveOptions(args) {
  const incoming = args?.patch && typeof args.patch === 'object' && !Array.isArray(args.patch) ? args.patch : {}
  const keys = Object.keys(incoming)
  if (!keys.length) return fail(msg('err.optionBadValue', { key: '', value: '' }))
  const patch = {}
  for (const key of keys) {
    const coerced = coerceOption(key, incoming[key])
    if (!coerced.ok) {
      return fail(
        coerced.reason === 'unknown'
          ? msg('err.optionUnknown', { key })
          : msg('err.optionBadValue', { key, value: String(incoming[key]) }),
      )
    }
    patch[key] = coerced.value
  }
  const bridge = BRIDGE
  if (!bridge?.host?.call) return fail(msg('err.noHostConfig'))
  try {
    // A patch of only the changed keys: the host merges it into the raw stored config, so the
    // credentials sitting in the same file are never touched.
    await bridge.host.call('setPluginConfig', { patch })
  } catch (err) {
    return fail(msg('err.saveFailed', { message: errorMessage(err) }))
  }
  return ok({ saved: Object.keys(patch), options: optionDescriptors() })
}

/** The page ids the UI may ask for, all resolved from the adapter's table. */
async function serviceOpenExternal(args) {
  const links = providerLinks()
  // Ids are the table's own keys (buyNumber / numbers / credentials) — one naming scheme, so
  // a request for a page that does not exist fails instead of silently opening nothing.
  const what = String(args?.what ?? 'buyNumber')
  const url = links[what]
  if (!url) return fail(msg('err.noSuchLink', { what }))
  return openInBrowser(url)
}

function serviceStatus() {
  const root = resolveDataRoot()
  const cfg = currentConfig()
  const rows = listNumbers(root)
  return {
    configured: !!credentialsOf(cfg),
    mock: process.env.FATIAO_PHONE_PROVIDER === 'mock',
    // `account` is the masked form for display; `accountSid` is the editable value the
    // SID box is pre-filled with (a SID is not a secret — it rides in every API URL).
    account: cfg.accountSid ? maskSid(cfg.accountSid) : '',
    accountSid: cfg.accountSid || '',
    hasToken: !!cfg.authToken,
    // The provider's own console pages, so the page can offer "buy a number" before any
    // number exists. Resolved from the adapter, never from an argument.
    links: providerLinks(),
    numbers: rows,
    numberCount: rows.length,
    defaultNumber: rows.find((r) => r.isDefault)?.phone ?? null,
    // "Checked on demand": the page shows when the last check ran, not an interval.
    fetch: { at: lastFetch.at, error: lastFetch.error },
    // The card renders its own controls (it replaces the host's generic form), so it needs the
    // declared labels/choices and the values in force.
    options: optionDescriptors(),
    records: {
      sms: store.listRecords(root, { kind: 'sms', limit: 100 }).length,
      calls: store.listRecords(root, { kind: 'call', limit: 100 }).length,
      unreadInbound: store.unreadInboundCount(root),
    },
    config: {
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
    note: verified.isTrial ? msg('notice.trial') : '',
  })
}

/**
 * Save the two credential boxes.
 *
 * The SID box is pre-filled with the stored value and the token box is left empty once
 * something is saved, so an empty token means "keep what is stored" — never "erase it".
 * Only the keys the user actually (re)filled are patched; the host merges them into the
 * RAW stored config, so a token that is already saved is not round-tripped through the
 * renderer's mask.
 */
async function serviceSaveCredentials(args) {
  const sid = validateAccountSid(args?.['account-sid'], currentLocale())
  if (!sid.ok) return fail(sid.message)

  const root = resolveDataRoot()
  const storedToken = readConfig(root).authToken
  const typedToken = String(args?.['auth-token'] ?? '').trim()
  const patch = { 'account-sid': sid.value }
  if (typedToken) {
    const token = validateAuthToken(typedToken, currentLocale())
    if (!token.ok) return fail(token.message)
    patch['auth-token'] = token.value
  } else if (!storedToken) {
    return fail(msg('err.tokenEmpty'))
  }

  const bridge = BRIDGE
  if (!bridge?.host?.call) return fail(msg('err.noHostConfig'))
  try {
    await bridge.host.call('setPluginConfig', { patch })
  } catch (err) {
    return fail(msg('err.saveFailed', { message: errorMessage(err) }))
  }
  providerCache = { key: '', provider: null }
  return serviceTest()
}

/**
 * Clear the whole config AND the machine's own data: credentials/settings → the host,
 * then the number pool, the record book (+ lastPollAt), the recordings and the backfill
 * cursor.
 *
 * The card's credential boxes can only ever *replace* a value (an empty token box
 * means "keep the stored one", by design), so there was no way to take the account
 * back out — the 「清除配置」 button is that way. The patch is one full replacement
 * through the same slug-bound host port the wizard uses, so it is a single write
 * (credentials can never be left half-cleared) and an unknown key can never sneak in.
 *
 * ORDER MATTERS: the host write goes first, and the local wipe only runs once it has
 * succeeded. A failed host write must leave this machine's data untouched (the caller
 * gets err.clearFailed and nothing else changes).
 */
async function serviceClearConfig() {
  const bridge = BRIDGE
  if (!bridge?.host?.call) return fail(msg('err.noHostConfig'))
  try {
    await bridge.host.call('setPluginConfig', { patch: clearedOptionsPatch() })
  } catch (err) {
    return fail(msg('err.clearFailed', { message: errorMessage(err) }))
  }
  providerCache = { key: '', provider: null }
  lastFetch = { at: 0, error: '' }
  const root = resolveDataRoot()
  const wiped = { numbers: 0, records: 0, recordings: 0 }
  if (root) {
    wiped.numbers = clearNumbers(root).length
    const log = store.clearLog(root)
    wiped.records = log.dropped
    wiped.recordings = log.recordings
    store.clearBackfill(root)
  }
  // The status call carries the fresh, empty options back to the card and re-reads
  // the now-default config, so the page and the card both move on immediately.
  return ok({ cleared: true, wiped, status: serviceStatus() })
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
    }, currentLocale())
    return res.ok ? ok({ ...numberView(root), added: res.row }) : fail(res.message)
  }
  if (action === 'update') {
    const res = updateNumber(root, args?.['number-id'], {
      label: args?.label,
      bridgeTo: args?.['bridge-to'],
      canSms: args?.['can-sms'],
      canCall: args?.['can-call'],
      enabled: args?.enabled,
    }, currentLocale())
    return res.ok ? ok({ ...numberView(root), updated: res.row }) : fail(res.message)
  }
  if (action === 'remove') {
    const res = removeNumber(root, args?.['number-id'], currentLocale())
    return res.ok ? ok({ ...numberView(root), removed: res.removed }) : fail(res.message)
  }
  if (action === 'set-default') {
    const res = setDefault(root, args?.['number-id'], currentLocale())
    return res.ok ? ok({ ...numberView(root), default: res.row }) : fail(res.message)
  }
  return fail(msg('err.unknownNumberAction', { action }))
}

async function serviceRecords(args) {
  const root = resolveDataRoot()
  const kind = args?.kind === 'call' ? 'call' : 'sms'
  // The panel's own refresh is a real check: nothing is fetched on a timer any more, so the
  // book only grows when a tool call or this service asks upstream for what is new.
  const fetched = await fetchNow()
  const rows = store.listRecords(root, {
    kind,
    limit: Number(args?.limit) || 50,
    numberId: args?.['number-id'],
    direction: args?.direction,
  })
  return ok({
    kind,
    checkedAt: fetched.ok ? new Date(fetched.at).toISOString() : null,
    fetchError: fetched.ok ? null : fetched.error,
    history: fetched.ok && fetched.history ? fetched.history : null,
    records: rows.map((r) => ({
      ...r,
      // Composed here, not read from the book: the same record explains itself in whatever
      // language the panel is showing right now.
      errorMessage: reasonOf(r),
      errorShort: reasonShortOf(r),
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
  if (!sid) return fail(msg('err.needRecordingId'))
  const dir = store.recordingsDir(root)
  if (!dir) return fail(msg('err.noDataDir'))
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sid}.mp3`)
  if (!existsSync(file)) {
    const { provider, error } = requireProvider()
    if (error) return error
    try {
      const buf = await provider.downloadRecording(sid, 'mp3')
      writeFileSync(file, buf)
    } catch (err) {
      return fail(msg('err.downloadFailed', { message: errorMessage(err) }))
    }
  }
  if (args?.action === 'open') {
    try {
      const electron = BRIDGE?.require?.('electron')
      const res = await electron?.shell?.openPath?.(file)
      if (typeof res === 'string' && res) return fail(msg('err.openPathFailed', { path: res }))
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
    // The persisted locale lives under the data root, so re-read it once the root
    // is known — unless the UI already reported one this session (that wins).
    if (!localeReported) {
      LOCALE = null
      localeLoaded = false
    }
    providerCache = { key: '', provider: null }
    return { ok: true }
  })

  // Every renderer-facing service records the caller's locale first: the host hands a
  // pack backend no locale, so the UI reports it on each call and the backend remembers
  // it (persisting to <dataDir>/locale.json).
  const withLocale = (fn) => (args) => {
    rememberLocale(args && typeof args === 'object' ? args.locale : undefined)
    return fn(args)
  }

  bridge.registerService('phoneStatus', withLocale(() => serviceStatus()))
  bridge.registerService('phoneTest', withLocale(() => serviceTest()))
  bridge.registerService('phoneSaveCredentials', withLocale((args) => serviceSaveCredentials(args)))
  bridge.registerService('phoneClearConfig', withLocale(() => serviceClearConfig()))
  bridge.registerService('phoneSaveOptions', withLocale((args) => serviceSaveOptions(args)))
  bridge.registerService('phoneNumbers', withLocale((args) => serviceNumbers(args)))
  bridge.registerService('phoneRecords', withLocale((args) => serviceRecords(args)))
  bridge.registerService('phoneRecording', withLocale((args) => serviceRecording(args)))
  bridge.registerService('phoneMarkRead', withLocale((args) => serviceMarkRead(args)))
  bridge.registerService('phoneOpenExternal', withLocale((args) => serviceOpenExternal(args)))
  bridge.registerService('phoneSyncNumbers', withLocale(async () => {
    const { provider, error } = requireProvider()
    if (error) return error
    const providerRows = await provider.listIncomingNumbers()
    const merged = mergeProviderNumbers(resolveDataRoot(), providerRows)
    return ok({ ...numberView(resolveDataRoot()), candidates: merged.candidates, raw: providerRows })
  }))
  // Dev/test seam only: with the mock provider the page can prove the inbound path without
  // a real SMS. Absent (fails closed) for the real provider.
  bridge.registerService('phoneMockInject', withLocale((args) => {
    if (process.env.FATIAO_PHONE_PROVIDER !== 'mock') return fail(msg('err.notMock'))
    const state = mockProvider?.__state
    if (!state) return fail(msg('err.mockNotReady'))
    const to = normalizePhone(args?.to) || listNumbers(resolveDataRoot())[0]?.phone
    const injected = mockProvider.__injectInbound({
      to,
      from: normalizePhone(args?.from) || '+15551234567',
      text: String(args?.text ?? ''),
      // Fixture hook: a timestamp lets the selfcheck seed history the incremental poll can never
      // see (anything older than the last day).
      at: Number(args?.at) > 0 ? Number(args.at) : undefined,
    })
    return ok({ injected: injected.sid })
  }))

  bridge.registerTool('sms', (args) => toolSms(args))
  bridge.registerTool('call', (args) => toolCall(args))
  bridge.registerTool('numbers', (args) => toolNumbers(args))

  // No lifecycle handler: without a poll loop there is nothing to arm on app-ready and
  // nothing to clear on quit. The provider cache is dropped by the disposer below.

  // Disposer: the host runs it on disable / uninstall / reload.
  return () => {
    providerCache = { key: '', provider: null }
    mockProvider = null
  }
}

export { validateAccountSid, validateAuthToken, estimateSegments, speakTwiml, connectTwiml }

/**
 * Test/dev seam (precedent: the knowledge pack's `__askScope`, the automation sketches'
 * `__cron`): run a check by hand and read the pack's view of the last one. The product's own
 * only fetch triggers are the tools and the panel, which both go through the same function.
 */
export const __fetch = {
  now: () => fetchNow(),
  state: () => ({ ...lastFetch }),
}
