// channelset.js — v2 binding rule: ONE agent owns exactly ONE channel, and a
// channel holds exactly one bot RECORD per agent. Multi-account channels
// (`caps.multiAccount === true` — all five shipped ones, wechat/signal included)
// therefore have one account per agent and no channel-wide exclusivity; a
// single-account channel (`caps.multiAccount === false`, third-party packs)
// keeps its one channel-level credential and fails closed when another agent
// owns it.
//
// Shared by the PORT A services (backend.js — channel runtimes available) and
// the agent-seat tools (chat creation — the handler may run in the main seat OR
// in the sandboxed agent worker, where there is no channel runtime). The
// runtime is therefore optional: when present the channel's own botsAdd /
// botsRemove services are used (they also stop/start pollers); otherwise the
// bot shell is written to / removed from the channel's `bots.json`, whose store
// shape every adapter accepts (`{version, nextNum?, bots:[…]}`). Removing a
// record MUST really kill its account: `botsRemove` (or the per-account
// `logout(botId)`) is the adapter's own teardown, never a channel-wide logout.
//
// Everything else (validation, the single-account conflict, the binding row) is
// identical in both seats, so the two paths cannot drift.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { getAgent } from './agents.js'
import { bind, bindingForAgent, bindingForBot, listBindings, unbind, unbindAgent } from './bindings.js'
import { clearSessionContextsFor } from './sessionmap-core.js'
import { appendEvent } from './channels/registry.js'

function str(v) {
  return typeof v === 'string' ? v : ''
}

function fail(message, code) {
  const err = new Error(message)
  if (code) err.code = code
  throw err
}

/** Normalized view of one discovered channel module. */
export function channelInfo(mod, channel) {
  const caps = mod?.caps && typeof mod.caps === 'object' ? mod.caps : {}
  return {
    channel: str(channel),
    caps,
    label: str(mod?.label?.zh) || str(channel),
    // The synthetic id of a channel with NO bot list (`caps.multiAccount === false`,
    // i.e. a channel-level account). A multi-account channel — all five shipped
    // ones now, wechat/signal included — allocates ONE record per agent instead,
    // so it has no fixed id and a stale `ACCOUNT_BOT_ID`/`BOT_ID` export must
    // never come back as an allocation source.
    fixedBotId: caps.multiAccount === true ? '' : str(mod?.ACCOUNT_BOT_ID) || str(mod?.BOT_ID) || '',
  }
}

function botsFile(dataDir, channel) {
  return join(String(dataDir), 'channels', str(channel), 'bots.json')
}

/** Bot ids as the channel's own store holds them (array or {bots:[…]}). */
export function readBotIds(dataDir, channel) {
  const file = botsFile(dataDir, channel)
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : []
  return list.map((b) => str(b?.id)).filter(Boolean)
}

/**
 * Writes/patches ONE bot record straight into the channel's store. Used as the
 * fallback when the channel's own `botsAdd` rejects an empty-credential shell
 * (telegram validates the token at creation) and as the whole path in the
 * worker seat. Other records and `nextNum` are preserved.
 */
export function writeBotShell(dataDir, channel, shell) {
  const file = botsFile(dataDir, channel)
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  const list = Array.isArray(raw) ? raw.slice() : Array.isArray(raw?.bots) ? raw.bots.slice() : []
  const idx = list.findIndex((b) => str(b?.id) === str(shell.id))
  if (idx >= 0) list[idx] = { ...list[idx], ...shell }
  else list.push(shell)
  const nextNum = Math.max(Math.trunc(Number(raw?.nextNum)) || 0, list.length)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, nextNum, bots: list }, null, 2), 'utf8')
  renameSync(tmp, file)
}

/** Removes one bot record from the channel's store (no-op when absent). */
export function removeBotRow(dataDir, channel, botId) {
  const file = botsFile(dataDir, channel)
  if (!existsSync(file)) return false
  let raw = null
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return false
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : []
  const kept = list.filter((b) => str(b?.id) !== str(botId))
  if (kept.length === list.length) return false
  const nextNum = Math.max(Math.trunc(Number(raw?.nextNum)) || 0, kept.length)
  const tmp = `${file}.${process.pid}.tmp`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(tmp, JSON.stringify({ version: 1, nextNum, bots: kept }, null, 2), 'utf8')
  renameSync(tmp, file)
  return true
}

/**
 * Removes the agent's bot record so the channel stops polling it.
 *
 * MULTI-ACCOUNT (`caps.multiAccount === true` — all five shipped channels): one
 * record per agent, and the credential dies WITH the record. The teardown is the
 * adapter's own per-account `botsRemove` (CONTRACT: it clears that account's
 * token/accountId/state and its session contexts, then stops the poller). A
 * channel that does not serve `botsRemove` falls back to the frozen per-account
 * `logout(botId)` — never a channel-wide logout, which would kill every other
 * account on the channel. Both are SAME-NAME services on the frozen PORT A
 * surface (CONTRACT.md); a channel serving neither keeps its credential and the
 * warn says so.
 *
 * SINGLE-ACCOUNT (`caps.multiAccount === false`, e.g. a third-party pack): there
 * is no bot record; the channel holds ONE credential. `clearAccount`
 * distinguishes removing the channel (wipe the sign-in) from a channel SWITCH
 * (keep it: the account is not the agent's property).
 */
export async function removeChannelBot({ dataDir, info, runtime, botId, warn, clearAccount = false }) {
  if (!botId) return
  if (info.caps.multiAccount !== true) {
    // Single-account channels hold the credentials themselves: there is no bot
    // record to drop, so removing the channel must clear the account — otherwise
    // a stale login (written by an older version, when no agent page showed it)
    // survives forever and keeps consuming messages.
    // A channel SWITCH keeps it (clearAccount stays false): the account is not
    // the agent's property and switching back should not need a fresh scan.
    if (!clearAccount) return
    if (runtime) {
      try {
        await runtime.service('logout', {})
      } catch (e) {
        warn?.(`channel '${info.channel}' logout failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    try {
      clearSessionContextsFor(dataDir, { channel: info.channel })
    } catch (e) {
      warn?.(`channel '${info.channel}' session cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    return
  }
  if (runtime) {
    let removed = false
    try {
      // telegram reads `botId`, qq/feishu read `id`.
      await runtime.service('botsRemove', { botId, id: botId })
      removed = true
    } catch (e) {
      warn?.(`channel '${info.channel}' bot cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (!removed) {
      // Belt & braces for an older/drifted channel build: the frozen per-account
      // teardown still kills THIS account without touching the others.
      try {
        await runtime.service('logout', { botId, id: botId })
      } catch (e) {
        warn?.(`channel '${info.channel}' logout('${botId}') failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  // Belt & braces: a channel whose service threw (or a worker-seat bind) must
  // still lose the record, otherwise the old poller keeps running.
  removeBotRow(dataDir, info.channel, botId)
  // Session contexts are cleared for THIS account only (bot-scoped); another
  // agent's account keeps its conversations.
  try {
    clearSessionContextsFor(dataDir, { channel: info.channel, botId })
  } catch (e) {
    warn?.(`channel '${info.channel}' session cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * Rollback helper for a FAILED create (backend.js agentCreateWithChannel): drops
 * every bot record on `channel` that appeared AFTER `before` was snapshotted —
 * i.e. exactly the record(s) the create flow itself allocated. A record that was
 * already present (the user's paired-but-unbound account) is NEVER touched: only
 * an explicit cancel/clear may remove that. Returns the removed ids.
 */
export async function removeBotsAddedAfter({ dataDir, channel, before, infoFor, runtimeFor, warn }) {
  const known = before instanceof Set ? before : new Set(Array.isArray(before) ? before : [])
  const info = infoFor ? infoFor(channel) : null
  if (!info) return []
  const removed = []
  for (const id of readBotIds(dataDir, channel)) {
    if (known.has(id)) continue
    await removeChannelBot({
      dataDir,
      info,
      runtime: runtimeFor ? runtimeFor(channel) : null,
      botId: id,
      warn,
    })
    removed.push(id)
  }
  return removed
}

/**
 * Makes sure the channel holds exactly ONE bot record for this agent — the
 * multi-account path (wechat/signal included now). A single-account channel is
 * a no-op: its id is fixed and the credential is channel-level. An adopted id
 * (the record the pairing panel just wrote) is never duplicated.
 */
export async function ensureChannelBot({ dataDir, info, runtime, botId, label, brand, warn }) {
  if (info.caps.multiAccount !== true) return botId
  const shell = {
    id: botId,
    label,
    enabled: false,
    createdAt: Date.now(),
    ...(brand ? { brand: str(brand) } : {}),
  }
  const existing = readBotIds(dataDir, info.channel)
  if (existing.includes(botId)) {
    // A chat-driven re-bind may pick the Lark/Feishu brand before the page was
    // ever opened: patch it onto the existing record.
    if (brand && info.caps.brands === true) {
      const file = botsFile(dataDir, info.channel)
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'))
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : []
        const current = list.find((b) => str(b?.id) === botId)
        if (current && str(current.brand) !== str(brand)) writeBotShell(dataDir, info.channel, shell)
      } catch {
        /* unreadable store: the next write recreates it */
      }
    }
    return botId
  }
  if (runtime) {
    try {
      // `bot` for telegram/qq, flat fields for feishu; ignored by the others.
      await runtime.service('botsAdd', { bot: shell, ...shell })
      const after = readBotIds(dataDir, info.channel)
      if (after.includes(botId)) return botId
      const fresh = after.filter((id) => !existing.includes(id))
      if (fresh.length === 1) return fresh[0] // the store allocated its own id (qq)
    } catch (e) {
      warn?.(`channel '${info.channel}' refused an empty-credential bot: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  writeBotShell(dataDir, info.channel, shell)
  return botId
}

/**
 * Binds one agent to one channel (replace semantics). Switching channels first
 * removes the old channel's bot record so its poller stops. Channels that still
 * declare `caps.multiAccount === false` (single-account: a third-party pack)
 * fail closed when another agent owns the account — the message names the
 * current owner. Multi-account channels (all five shipped ones, wechat/signal
 * included) have no channel-wide exclusivity: one record per agent.
 *
 * `botId` (v7) adopts the record the PRE-AGENT pairing panel already wrote: the
 * channel keeps its own bot id instead of the agent-id default. Without one, a
 * re-bind of the SAME channel keeps the id the agent already owns — allocating a
 * new id would orphan the account's legacy record (`account` / `default`) and
 * every roomKey/session id derived from it.
 *
 * @param infoFor (channel) => channelInfo | null   (must reflect enabled channels only)
 * @param runtimeFor (channel) => runtime | null    (null in the worker seat)
 */
export async function setAgentChannel({ dataDir, agentId, channel, brand, botId, infoFor, runtimeFor, warn }) {
  const agent = getAgent(dataDir, agentId)
  if (!agent) fail(`智能体不存在：${agentId}`, 'E_AGENT_NOT_FOUND')
  const info = infoFor(channel)
  if (!info) fail(`未知渠道：${channel}`, 'E_CHANNEL_NOT_FOUND')
  if (info.caps.multiAccount !== true) {
    const taken = listBindings(dataDir).find((b) => b.channel === info.channel && b.agentId !== agent.id)
    if (taken) {
      const owner = getAgent(dataDir, taken.agentId)
      fail(
        `渠道「${info.label}」已被智能体「${owner ? owner.name : taken.agentId}」占用，先解除它的绑定再试`,
        'E_CHANNEL_TAKEN',
      )
    }
  }
  const previous = bindingForAgent(dataDir, agent.id)
  // Multi-account: the pairing panel may hand in the record it created; without
  // one the agent keeps the id it already owns on this channel (a re-bind must
  // not re-allocate), else the agent's own id (create-then-pair order).
  const explicitBotId = str(botId).trim()
  const owned = previous && previous.channel === info.channel ? str(previous.botId) : ''
  const requested = info.caps.multiAccount === true ? explicitBotId || owned || agent.id : info.fixedBotId
  if (!requested) fail(`渠道 ${info.channel} 没有声明它的机器人 id`, 'E_CHANNEL_BOT_ID')
  const runtime = runtimeFor ? runtimeFor(info.channel) : null
  const boundBotId = await ensureChannelBot({ dataDir, info, runtime, botId: requested, label: agent.name, brand, warn })
  // An account can MOVE between agents (whichever agent binds it last owns it):
  // that flexibility is intended, and the previous agent is never deleted — it
  // simply loses the binding and reads as offline. Moving it must not be silent
  // though, so leave one line in the channel event ring naming both sides.
  const previousOwner =
    info.caps.multiAccount === true && boundBotId ? bindingForBot(dataDir, info.channel, boundBotId) : null
  const moved = previousOwner && previousOwner.agentId !== agent.id ? previousOwner : null
  bind(dataDir, { agentId: agent.id, channel: info.channel, botId: boundBotId })
  if (moved) {
    const from = getAgent(dataDir, moved.agentId)
    const fromName = from ? from.name : moved.agentId
    warn?.(`channel '${info.channel}': account '${boundBotId}' moved from agent '${moved.agentId}' to '${agent.id}'`)
    appendEvent(dirname(dataDir), {
      channel: info.channel,
      reason: 'bot-taken',
      detail: `账号「${boundBotId}」已改由「${agent.name}」使用（原「${fromName}」失去该账号，显示不在线）`,
      botId: boundBotId,
      from: moved.agentId,
      to: agent.id,
    })
  }
  if (previous && (previous.channel !== info.channel || previous.botId !== boundBotId)) {
    const prevInfo = infoFor(previous.channel) || { channel: previous.channel, caps: {}, label: previous.channel }
    await removeChannelBot({
      dataDir,
      info: prevInfo,
      runtime: runtimeFor ? runtimeFor(previous.channel) : null,
      botId: previous.botId,
      warn,
    })
  }
  return { agentId: agent.id, channel: info.channel, botId: boundBotId }
}

/**
 * Unbinds the agent and clears what the channel held for it: the agent's own bot
 * record on a multi-account channel (its account/credential dies with it — other
 * agents' accounts are untouched), the SIGN-IN on a single-account one
 * (clearAccount). Removing a channel therefore always clears its configuration.
 */
export async function clearAgentChannel({ dataDir, agentId, infoFor, runtimeFor, warn }) {
  if (!getAgent(dataDir, agentId)) fail(`智能体不存在：${agentId}`, 'E_AGENT_NOT_FOUND')
  const previous = bindingForAgent(dataDir, agentId)
  if (!previous) return { agentId, channel: '', botId: '' }
  unbindAgent(dataDir, agentId)
  const info = infoFor(previous.channel) || { channel: previous.channel, caps: {}, label: previous.channel }
  await removeChannelBot({
    dataDir,
    info,
    runtime: runtimeFor ? runtimeFor(previous.channel) : null,
    botId: previous.botId,
    warn,
    clearAccount: true,
  })
  return { agentId, channel: previous.channel, botId: previous.botId }
}

// ── one-time account self-repair (multi-account channels) ────────────────────
//
// A pairing bug can leave TWO records for ONE upstream account — the SAME WeChat
// userId / Signal phone — each believed to be online, plus a third, empty draft
// with no owner. The account whose upstream token is still live is the one that
// keeps answering; the older record is dead weight (its poller keeps running and
// its agent still believes it owns the channel). `reconcileChannelAccounts`
// cleans that state up once after startup:
//
//   1. group a channel's records by ACCOUNT IDENTITY — WeChat: `userId` (the
//      stable ilink_user_id) from the row or `accounts/<id>/config.json`;
//      Signal: the phone (`account`), itself stable. `accountId`
//      (ilink_bot_id) is only a LAST resort for WeChat, because it is re-issued
//      on every login and therefore cannot be the dedupe key;
//   2. a record with an EMPTY identity and NO agent binding is a dead draft and
//      is retired; an empty-identity record WITH a binding is left alone — it
//      is unidentifiable, so guessing could retire a working account;
//   3. in a group with more than one member KEEP exactly one — the HEALTHY one
//      (state not error/expired/paused, and a newer state timestamp: that is the
//      record whose upstream token is still live), else the one with an agent
//      binding, else the newest `createdAt`;
//   4. retire the rest: drop the record row, MOVE `accounts/<id>/` to
//      `accounts/.retired/<id>-<ts>/` (credentials are kept for rollback, and no
//      poller may read it again), unbind whatever agent held it (that agent then
//      reads as offline/unbound), and append ONE ring event.
//
// Records alone in their identity group, and records whose identity differs from
// every other, are NEVER touched. Fully idempotent: a second run changes nothing.

/** Tolerant JSON read (a missing/corrupt file is `null`, never a throw). */
function readJsonSafe(file) {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    return null
  }
}

function numOr0(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** One account's private dir: `<dataDir>/channels/<channel>/accounts/<id>`. */
function accountDirFor(dataDir, channel, botId) {
  return join(String(dataDir), 'channels', str(channel), 'accounts', str(botId))
}

/** Rows of the channel store, unknown fields preserved; only rows with an id. */
function readBotRows(dataDir, channel) {
  const raw = readJsonSafe(botsFile(dataDir, channel))
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : []
  return list.filter((r) => r && typeof r === 'object' && str(r.id) !== '')
}

/**
 * The stable upstream account identity of one record, or '' when it carries none
 * anywhere (a pairing draft that never finished).
 */
export function accountIdentityOf(dataDir, channel, row) {
  const ch = str(channel)
  const dir = accountDirFor(dataDir, ch, row?.id)
  const cfg = readJsonSafe(join(dir, 'config.json')) || {}
  const acct = readJsonSafe(join(dir, 'account.json')) || {}
  if (ch === 'wechat') {
    // ilink_user_id is stable across logins; ilink_bot_id (accountId) is not, so
    // accountId is only the last resort (legacy rows with no userId on disk).
    return (
      str(row?.userId).trim() ||
      str(cfg.userId).trim() ||
      str(acct.userId).trim() ||
      str(row?.accountId).trim() ||
      str(cfg.accountId).trim()
    )
  }
  if (ch === 'signal') {
    return str(row?.account).trim() || str(cfg.account).trim() || str(acct.account).trim()
  }
  return str(row?.accountId).trim() || str(cfg.accountId).trim()
}

/** Runtime health of one record, read from its own `state.json` (+ row facts). */
export function accountHealthOf(dataDir, channel, row, now) {
  const dir = accountDirFor(dataDir, channel, row?.id)
  const st = readJsonSafe(join(dir, 'state.json')) || {}
  const paused = numOr0(st.pausedUntil) > now
  const limited = numOr0(st.rateLimitedUntil) > now
  const errored = str(row?.lastError).trim() !== '' || str(st.lastError).trim() !== ''
  const stamp = Math.max(
    numOr0(st.lastEventAt),
    numOr0(st.lastInboundAt),
    numOr0(row?.lastInboundAt),
    numOr0(st.lastErrorAt),
    numOr0(row?.lastErrorAt),
  )
  return { healthy: !paused && !limited && !errored, stamp }
}

/** True when `a` should be KEPT over `b` (strict; ties keep the incumbent `b`). */
function preferCandidate(a, b) {
  if (a.health.healthy !== b.health.healthy) return a.health.healthy
  if (a.health.stamp !== b.health.stamp) return a.health.stamp > b.health.stamp
  if (a.hasBinding !== b.hasBinding) return a.hasBinding
  return a.createdAt > b.createdAt
}

/**
 * Retires ONE record: unbind, move its private dir out of the live tree, drop
 * the row and stop its poller. Returns the retired dir (or ''), and never throws
 * upward — a broken adapter teardown must still leave the row removed.
 */
async function retireRecord({ dataDir, channel, info, runtime, row, warn, now }) {
  const id = str(row.id)
  // 1. The old owner loses the account: unbind first, so the agent reads as
  //    unbound/offline the moment the poller dies.
  const binding = bindingForBot(dataDir, channel, id)
  if (binding) {
    try {
      unbind(dataDir, { agentId: binding.agentId, channel, botId: id })
    } catch (e) {
      warn?.(`channel '${channel}' account '${id}' unbind failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  // 2. Keep the credentials: MOVE the private dir out of the live tree BEFORE
  //    the adapter's own teardown (the adapters delete it).
  const live = accountDirFor(dataDir, channel, id)
  let retiredTo = ''
  if (existsSync(live)) {
    const base = join(String(dataDir), 'channels', str(channel), 'accounts', '.retired')
    let dest = join(base, `${id}-${now}`)
    let n = 1
    while (existsSync(dest)) dest = join(base, `${id}-${now}-${n++}`)
    try {
      mkdirSync(base, { recursive: true })
      renameSync(live, dest)
      retiredTo = dest
    } catch (e) {
      warn?.(`channel '${channel}' could not retire account '${id}': ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  // 3. Stop the poller + drop the record via the adapter's own per-account
  //    teardown; a channel that throws still loses the row via removeBotRow.
  await removeChannelBot({ dataDir, info, runtime, botId: id, warn })
  // 4. Belt & braces: the teardown must not leave a live dir behind (its writes
  //    after the move could have recreated it). The credentials already live in
  //    `.retired/`, so this removal is not silent.
  if (existsSync(live)) {
    try {
      rmSync(live, { recursive: true, force: true })
    } catch (e) {
      warn?.(`channel '${channel}' leftover account dir '${id}' not removed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return retiredTo
}

/**
 * One-time self-repair of one multi-account channel's records. Idempotent and
 * side-effect free when there is nothing to fix. Never throws: failures are
 * warned and skipped. Returns a small report for the caller / selfcheck.
 */
export async function reconcileChannelAccounts({ dataDir, channel, info, runtime, warn, now = Date.now() }) {
  const ch = str(channel)
  const report = { channel: ch, kept: [], retired: [] }
  if (!info || info.caps?.multiAccount !== true) return report
  let rows
  try {
    rows = readBotRows(dataDir, ch)
  } catch {
    return report
  }
  if (rows.length === 0) return report

  const entries = rows.map((row) => ({
    row,
    id: str(row.id),
    createdAt: Number(row.createdAt) || 0,
    identity: accountIdentityOf(dataDir, ch, row),
    hasBinding: Boolean(bindingForBot(dataDir, ch, str(row.id))),
    health: accountHealthOf(dataDir, ch, row, now),
  }))

  const groups = new Map()
  const jobs = []
  for (const e of entries) {
    if (!e.identity) {
      // Empty identity: only a record with NO binding is a dead draft. One that
      // has an owner is left strictly alone (unidentifiable ≠ duplicate).
      if (!e.hasBinding) jobs.push({ entry: e, kind: 'draft', identity: '', keptId: '' })
      continue
    }
    const list = groups.get(e.identity)
    if (list) list.push(e)
    else groups.set(e.identity, [e])
  }
  for (const [identity, list] of groups) {
    if (list.length < 2) continue // a record alone in its identity group is kept
    const keeper = list.reduce((best, e) => (preferCandidate(e, best) ? e : best))
    for (const e of list) if (e !== keeper) jobs.push({ entry: e, kind: 'merge', identity, keptId: keeper.id })
  }

  const retiredIds = new Set()
  for (const job of jobs) {
    const id = job.entry.id
    try {
      const retiredTo = await retireRecord({ dataDir, channel: ch, info, runtime, row: job.entry.row, warn, now })
      retiredIds.add(id)
      const merge = job.kind === 'merge'
      appendEvent(dirname(String(dataDir)), {
        channel: ch,
        // MAINTENANCE, not a failure: `kind: 'repair'` keeps the self-repair out of
        // the panel's 最近错误 line (the UI renders the last PROBLEM event there).
        // A live identity merge keeps the `account-merged` name; a dead draft is
        // traceable under its own reason so an identity merge stays countable.
        kind: 'repair',
        reason: merge ? 'account-merged' : 'account-draft-retired',
        botId: merge ? job.keptId : id,
        from: id,
        to: merge ? job.keptId : '',
        keptId: merge ? job.keptId : '',
        retiredId: id,
        identity: job.identity,
        detail: merge
          ? `渠道「${ch}」账号「${job.identity}」有重复记录：保留「${job.keptId}」，回收「${id}」`
          : `渠道「${ch}」已清理未配对的空记录「${id}」`,
      })
      report.retired.push({ id, keptId: merge ? job.keptId : '', identity: job.identity, kind: job.kind, retiredTo })
    } catch (e) {
      warn?.(`channel '${ch}' account '${id}' self-repair failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  report.kept = entries.filter((e) => !retiredIds.has(e.id)).map((e) => e.id)
  if (report.retired.length > 0) {
    warn?.(`channel '${ch}': account self-repair retired ${report.retired.map((r) => r.id).join(', ')}`)
  }
  return report
}

/**
 * Runs the self-repair across several channels (skipping single-account ones and
 * any channel whose registry entry failed to load). Per-channel fail-soft: one
 * broken channel never stops the others.
 */
export async function reconcileAllChannelAccounts({ dataDir, channels, infoFor, runtimeFor, warn, now }) {
  const out = []
  for (const channel of Array.isArray(channels) ? channels : []) {
    const info = typeof infoFor === 'function' ? infoFor(channel) : null
    if (!info || info.caps?.multiAccount !== true) continue
    try {
      out.push(
        await reconcileChannelAccounts({
          dataDir,
          channel,
          info,
          runtime: typeof runtimeFor === 'function' ? runtimeFor(channel) : null,
          warn,
          now,
        }),
      )
    } catch (e) {
      warn?.(`channel '${str(channel)}' account self-repair failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return out
}
