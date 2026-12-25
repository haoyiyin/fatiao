// channelset.js — the binding rule with the host bot entity (#251).
//
// ONE host bot owns exactly ONE channel account, and a channel holds exactly one
// ACCOUNT RECORD per bound bot. Multi-account channels (`caps.multiAccount ===
// true` — all four shipped ones, wechat/signal included) therefore have one
// account per bot and no channel-wide exclusivity; a single-account channel
// (`caps.multiAccount === false`, third-party packs) keeps its one channel-level
// credential and fails closed when another bot owns it.
//
// Shared by the channel manager (runtimes available) and the IPC / agent-tool
// seats (no runtime). The runtime is therefore optional: when present the
// channel's own `botsAdd` / `botsRemove` services are used (they also stop/start
// pollers); otherwise the account shell is written to / removed from the
// channel's `bots.json`, whose store shape every adapter accepts
// (`{version, nextNum?, bots:[…]}`). Removing an account MUST really kill it:
// `botsRemove` (or the per-account `logout(accountId)`) is the adapter's own
// teardown, never a channel-wide logout.
//
// CREDENTIALS. A multi-account channel keeps an account's secrets in its private
// directory `<channelsRoot>/<channel>/accounts/<accountId>/`. `removeAccount`
// deletes that directory as the last step of an unlink OR a bot deletion, so no
// token survives the bot it belonged to. That purge is the guard
// `hostChannels.selfcheck.mjs` breaks on purpose to prove the check is real.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { bind, bindingForAccount, bindingForBot, listBindings, unbind, unbindBot } from './bindings.js'
import { isSafeAccountId } from './bindings.js'
import { clearSessionContextsFor } from './sessionmap-core.js'
import { appendEvent } from './registry.js'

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
    // The synthetic id of a channel with NO account list (`caps.multiAccount === false`,
    // i.e. a channel-level account). A multi-account channel — all four shipped
    // ones — allocates ONE record per bot instead, so it has no fixed id and a
    // stale `ACCOUNT_BOT_ID`/`BOT_ID` export must never come back as an allocation source.
    fixedAccountId: caps.multiAccount === true ? '' : str(mod?.ACCOUNT_BOT_ID) || str(mod?.BOT_ID) || '',
  }
}

/** `<channelsRoot>/<channel>/bots.json` — the channel's own account store. */
export function channelStoreFile(channelsRoot, channel) {
  return join(String(channelsRoot), str(channel), 'bots.json')
}

/** The private credential directory of ONE account. */
export function accountDir(channelsRoot, channel, accountId) {
  return join(String(channelsRoot), str(channel), 'accounts', str(accountId))
}

/** Account ids as the channel's own store holds them (array or {bots:[…]}). */
export function readBotIds(channelsRoot, channel) {
  const file = channelStoreFile(channelsRoot, channel)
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
 * Writes/patches ONE account record straight into the channel's store. Used as
 * the fallback when the channel's own `botsAdd` rejects an empty-credential shell
 * (telegram validates the token at creation) and as the whole path when no
 * runtime exists. Other records and `nextNum` are preserved.
 */
export function writeBotShell(channelsRoot, channel, shell) {
  const file = channelStoreFile(channelsRoot, channel)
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

/** Removes one account record from the channel's store (no-op when absent). */
export function removeBotRow(channelsRoot, channel, accountId) {
  const file = channelStoreFile(channelsRoot, channel)
  if (!existsSync(file)) return false
  let raw = null
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return false
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : []
  const kept = list.filter((b) => str(b?.id) !== str(accountId))
  if (kept.length === list.length) return false
  const nextNum = Math.max(Math.trunc(Number(raw?.nextNum)) || 0, kept.length)
  const tmp = `${file}.${process.pid}.tmp`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(tmp, JSON.stringify({ version: 1, nextNum, bots: kept }, null, 2), 'utf8')
  renameSync(tmp, file)
  return true
}

/**
 * PURGES one account's stored credentials. This is the ONLY place a channel
 * secret is destroyed, and both paths that may legally do it (an explicit unlink
 * and a bot deletion) go through `removeAccount` below, which always ends here.
 *
 * The move-then-delete is deliberate: an adapter teardown can recreate a
 * half-written dir, so the live dir is removed AFTER the teardown as well.
 * Returns true when something was actually purged.
 */
export function purgeAccountCredentials(channelsRoot, channel, accountId) {
  const dir = accountDir(channelsRoot, channel, accountId)
  if (!existsSync(dir)) return false
  try {
    rmSync(dir, { recursive: true, force: true })
    return !existsSync(dir)
  } catch {
    return false
  }
}

/**
 * Removes ONE account from a channel so it stops polling, and purges what it
 * held for the bot.
 *
 * MULTI-ACCOUNT (`caps.multiAccount === true` — all four shipped channels): one
 * record per bot, and the credential dies WITH the record. The teardown is the
 * adapter's own per-account `botsRemove` (CONTRACT: it clears that account's
 * token/accountId/state and its session contexts, then stops the poller). A
 * channel that does not serve `botsRemove` falls back to the frozen per-account
 * `logout(accountId)` — never a channel-wide logout, which would kill every
 * other account on the channel.
 *
 * SINGLE-ACCOUNT (`caps.multiAccount === false`): there is no account record; the
 * channel holds ONE credential. `clearAccount` distinguishes removing the channel
 * (wipe the sign-in) from a channel SWITCH (keep it: the account is not the bot's
 * property).
 */
export async function removeAccount({ channelsRoot, info, runtime, accountId, warn, clearAccount = false }) {
  if (!accountId) return
  if (info.caps.multiAccount !== true) {
    if (!clearAccount) return
    if (runtime) {
      try {
        await runtime.service('logout', {})
      } catch (e) {
        warn?.(`channel '${info.channel}' logout failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    try {
      clearSessionContextsFor(channelsRoot, { channel: info.channel })
    } catch (e) {
      warn?.(`channel '${info.channel}' session cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    return
  }
  if (runtime) {
    let removed = false
    // Stop any in-flight pairing timer/process first: an orphaned QR poll or
    // signal-cli link process would otherwise keep writing into the account dir
    // while we tear it down.
    try {
      const cancelRes = await runtime.service('pairCancel', { botId: accountId, id: accountId })
      if (cancelRes && cancelRes.removed === true) removed = true
    } catch {
      /* channel has no pairing flow (or nothing to cancel) — best-effort */
    }
    if (!removed) {
      try {
        // telegram reads `botId`, qq/wechat read `id`.
        await runtime.service('botsRemove', { botId: accountId, id: accountId })
        removed = true
      } catch (e) {
        warn?.(`channel '${info.channel}' account cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (!removed) {
      // Belt & braces for an older/drifted channel build: the frozen per-account
      // teardown still kills THIS account without touching the others.
      try {
        await runtime.service('logout', { botId: accountId, id: accountId })
      } catch (e) {
        warn?.(`channel '${info.channel}' logout('${accountId}') failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  // Belt & braces: a channel whose service threw (or a runtime-less seat) must
  // still lose the record, otherwise the old poller keeps running.
  removeBotRow(channelsRoot, info.channel, accountId)
  // Session contexts are cleared for THIS account only (account-scoped); another
  // bot's account keeps its conversations.
  try {
    clearSessionContextsFor(channelsRoot, { channel: info.channel, botId: accountId })
  } catch (e) {
    warn?.(`channel '${info.channel}' session cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  // THE GUARD (#251): the stored credentials of the removed account must not
  // survive. Ordered last on purpose — the adapter teardown above may still have
  // touched the directory. "Nothing to purge" is a normal outcome (an account
  // that never signed in); only a directory that SURVIVED is a real failure.
  purgeAccountCredentials(channelsRoot, info.channel, accountId)
  if (existsSync(accountDir(channelsRoot, info.channel, accountId))) {
    warn?.(`channel '${info.channel}' account '${accountId}' credentials could not be purged`)
  }
}

/**
 * Rollback helper for a FAILED create: drops every account record on `channel`
 * that appeared AFTER `before` was snapshotted — i.e. exactly the record(s) the
 * create flow itself allocated. A record that was already present (the user's
 * paired-but-unbound account) is NEVER touched. Returns the removed ids.
 */
export async function removeAccountsAddedAfter({ channelsRoot, channel, before, infoFor, runtimeFor, warn }) {
  const known = before instanceof Set ? before : new Set(Array.isArray(before) ? before : [])
  const info = infoFor ? infoFor(channel) : null
  if (!info) return []
  const removed = []
  for (const id of readBotIds(channelsRoot, channel)) {
    if (known.has(id)) continue
    await removeAccount({ channelsRoot, info, runtime: runtimeFor ? runtimeFor(channel) : null, accountId: id, warn })
    removed.push(id)
  }
  return removed
}

/**
 * Makes sure the channel holds exactly ONE account record for this bot — the
 * multi-account path. A single-account channel is a no-op: its id is fixed and
 * the credential is channel-level. An adopted id (the record the pairing panel
 * just wrote) is never duplicated.
 */
export async function ensureChannelAccount({ channelsRoot, info, runtime, accountId, label, brand, warn }) {
  if (info.caps.multiAccount !== true) return accountId
  const shell = {
    id: accountId,
    label,
    enabled: false,
    createdAt: Date.now(),
    ...(brand ? { brand: str(brand) } : {}),
  }
  const existing = readBotIds(channelsRoot, info.channel)
  if (existing.includes(accountId)) {
    // A chat-driven re-bind may pick a channel brand before the page was ever
    // opened: patch it onto the existing record.
    if (brand && info.caps.brands === true) {
      const file = channelStoreFile(channelsRoot, info.channel)
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'))
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : []
        const current = list.find((b) => str(b?.id) === accountId)
        if (current && str(current.brand) !== str(brand)) writeBotShell(channelsRoot, info.channel, shell)
      } catch {
        /* unreadable store: the next write recreates it */
      }
    }
    return accountId
  }
  if (runtime) {
    try {
      // `bot` for telegram/qq, flat fields for wechat; ignored by the others.
      // Binding allocates the account record only — it must never block on a
      // runtime download (signal) or launch a QR login whose result is discarded
      // (wechat). The pairing page calls pairStart/loginStart explicitly.
      await runtime.service('botsAdd', { bot: shell, ...shell, skipPair: true, skipLogin: true })
      const after = readBotIds(channelsRoot, info.channel)
      if (after.includes(accountId)) return accountId
      const fresh = after.filter((id) => !existing.includes(id))
      if (fresh.length === 1) return fresh[0] // the store allocated its own id (qq)
    } catch (e) {
      warn?.(`channel '${info.channel}' refused an empty-credential account: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  writeBotShell(channelsRoot, info.channel, shell)
  return accountId
}

/**
 * Binds one host bot to one channel account (replace semantics).
 *
 * TRANSFER-ON-REBIND: an account can MOVE between bots (whichever bot binds it
 * last owns it). The previous bot is never deleted — it simply loses the binding
 * and reads as offline — but the move is never silent: one line lands in the
 * channel event ring naming both sides. Switching channels first removes the old
 * channel's account record so its poller stops.
 *
 * `accountId` adopts the record the pairing panel already wrote. Without one, a
 * re-bind of the SAME channel keeps the id the bot already owns — allocating a
 * new id would orphan the account's legacy record (`account` / `default`) and
 * every roomKey/session id derived from it.
 */
export async function setBotChannel({
  channelsRoot,
  botId,
  botStore,
  channel,
  brand,
  accountId,
  infoFor,
  runtimeFor,
  warn,
}) {
  const bot = botStore && typeof botStore.getBot === 'function' ? botStore.getBot(botId) : null
  if (!bot) fail(`Bot 不存在：${botId}`, 'E_BOT_NOT_FOUND')
  const info = infoFor(channel)
  if (!info) fail(`未知渠道：${channel}`, 'E_CHANNEL_NOT_FOUND')
  if (info.caps.multiAccount !== true) {
    const taken = listBindings(channelsRoot).find((b) => b.channel === info.channel && b.botId !== bot.id)
    if (taken) {
      const owner = botStore.getBot(taken.botId)
      fail(`渠道「${info.label}」已被 Bot「${owner ? owner.name : taken.botId}」占用，先解除它的绑定再试`, 'E_CHANNEL_TAKEN')
    }
  }
  const previous = bindingForBot(channelsRoot, bot.id)
  const explicit = str(accountId).trim()
  const owned = previous && previous.channel === info.channel ? str(previous.accountId) : ''
  const requested = info.caps.multiAccount === true ? explicit || owned || bot.id : info.fixedAccountId
  if (!requested) fail(`渠道 ${info.channel} 没有声明它的账号 id`, 'E_CHANNEL_ACCOUNT_ID')
  if (!isSafeAccountId(requested)) fail(`账号 id 不合法：${requested}`, 'E_CHANNEL_ACCOUNT_ID')
  const runtime = runtimeFor ? runtimeFor(info.channel) : null
  const boundAccount = await ensureChannelAccount({
    channelsRoot,
    info,
    runtime,
    accountId: requested,
    label: bot.name,
    brand,
    warn,
  })
  // One account, one bot: whoever binds it last owns it. Trace the move.
  const previousOwner =
    info.caps.multiAccount === true && boundAccount ? bindingForAccount(channelsRoot, info.channel, boundAccount) : null
  const moved = previousOwner && previousOwner.botId !== bot.id ? previousOwner : null
  bind(channelsRoot, { botId: bot.id, channel: info.channel, accountId: boundAccount })
  if (moved) {
    const from = botStore.getBot(moved.botId)
    const fromName = from ? from.name : moved.botId
    warn?.(`channel '${info.channel}': account '${boundAccount}' moved from bot '${moved.botId}' to '${bot.id}'`)
    appendEvent(channelsRoot, {
      channel: info.channel,
      reason: 'bot-taken',
      detail: `账号「${boundAccount}」已改由「${bot.name}」使用（原「${fromName}」失去该账号，显示不在线）`,
      botId: boundAccount,
      from: moved.botId,
      to: bot.id,
    })
  }
  if (previous && (previous.channel !== info.channel || previous.accountId !== boundAccount)) {
    const prevInfo = infoFor(previous.channel) || { channel: previous.channel, caps: {}, label: previous.channel }
    await removeAccount({
      channelsRoot,
      info: prevInfo,
      runtime: runtimeFor ? runtimeFor(previous.channel) : null,
      accountId: previous.accountId,
      warn,
    })
  }
  return { botId: bot.id, channel: info.channel, accountId: boundAccount }
}

/**
 * Unbinds the bot and clears what the channel held for it: the bot's own account
 * record on a multi-account channel (its credential dies with it — other bots'
 * accounts are untouched), the SIGN-IN on a single-account one (clearAccount).
 * Removing a channel therefore always clears its configuration.
 */
export async function clearBotChannel({ channelsRoot, botId, botStore, infoFor, runtimeFor, warn }) {
  const bot = botStore && typeof botStore.getBot === 'function' ? botStore.getBot(botId) : null
  if (!bot) fail(`Bot 不存在：${botId}`, 'E_BOT_NOT_FOUND')
  const previous = bindingForBot(channelsRoot, bot.id)
  if (!previous) return { botId: bot.id, channel: '', accountId: '' }
  unbindBot(channelsRoot, bot.id)
  const info = infoFor(previous.channel) || {
    channel: previous.channel,
    caps: { multiAccount: true },
    label: previous.channel,
  }
  await removeAccount({
    channelsRoot,
    info,
    runtime: runtimeFor ? runtimeFor(previous.channel) : null,
    accountId: previous.accountId,
    warn,
    clearAccount: true,
  })
  return { botId: bot.id, channel: previous.channel, accountId: previous.accountId }
}

/**
 * THE bot-deletion hook (`bots/hooks.ts` → `lifecycle` step `disconnect-channels`).
 *
 * Stops the bot's channel, drops its account record and PURGES the stored
 * channel credentials. One shared account must survive for the next bot (it is
 * still the user's account), but a credential the channel wrote FOR THIS BOT
 * does not. The distinction is the binding row:
 *   * the bot's OWN binding row    → its account is dropped + credentials purged;
 *   * a binding another bot holds  → untouched (transfer-on-rebind semantics).
 * Never throws: a bot deletion must complete even if a channel is broken. Returns
 * a list of the channels it actually tore down, for the log/selfcheck.
 */
export async function disconnectBotChannels({ channelsRoot, botId, infoFor, runtimeFor, warn }) {
  const id = str(botId)
  if (!id) return []
  const toreDown = []
  let rows = []
  try {
    rows = listBindings(channelsRoot).filter((b) => b.botId === id)
  } catch {
    return []
  }
  for (const row of rows) {
    const info = (typeof infoFor === 'function' ? infoFor(row.channel) : null) || {
      channel: row.channel,
      caps: { multiAccount: true },
      label: row.channel,
    }
    try {
      await removeAccount({
        channelsRoot,
        info,
        runtime: typeof runtimeFor === 'function' ? runtimeFor(row.channel) : null,
        accountId: row.accountId,
        warn,
        clearAccount: true,
      })
      toreDown.push(row.channel)
    } catch (e) {
      warn?.(`channel '${row.channel}' teardown for bot '${id}' failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  try {
    unbindBot(channelsRoot, id)
  } catch (e) {
    warn?.(`bot '${id}' bindings cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  // Any leftover account dir this bot still points at (a channel whose record
  // row was already gone) must not keep a token around.
  for (const row of rows) {
    purgeAccountCredentials(channelsRoot, row.channel, row.accountId)
  }
  return toreDown
}

// ── one-time account self-repair (multi-account channels) ────────────────────
//
// A pairing bug can leave TWO records for ONE upstream account — the SAME WeChat
// userId / Signal phone — each believed to be online, plus a third, empty draft
// with no owner. `reconcileChannelAccounts` cleans that state up once after
// startup:
//
//   1. group a channel's records by ACCOUNT IDENTITY — WeChat: `userId` (the
//      stable ilink_user_id) from the row or `accounts/<id>/config.json`;
//      Signal: the phone (`account`), itself stable;
//   2. a record with an EMPTY identity and NO bot binding is a dead draft and is
//      retired; an empty-identity record WITH a binding is left alone;
//   3. in a group with more than one member KEEP exactly one — the HEALTHY one,
//      else the one with a binding, else the newest `createdAt`;
//   4. retire the rest: drop the record row, MOVE `accounts/<id>/` to
//      `accounts/.retired/<id>-<ts>/` (credentials are kept for rollback, and no
//      poller may read it again), unbind whatever bot held it, one ring event.
//
// Fully idempotent: a second run changes nothing.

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

/** Rows of the channel store, unknown fields preserved; only rows with an id. */
function readBotRows(channelsRoot, channel) {
  const raw = readJsonSafe(channelStoreFile(channelsRoot, channel))
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.bots) ? raw.bots : []
  return list.filter((r) => r && typeof r === 'object' && str(r.id) !== '')
}

/**
 * The stable upstream account identity of one record, or '' when it carries none
 * anywhere (a pairing draft that never finished).
 */
export function accountIdentityOf(channelsRoot, channel, row) {
  const ch = str(channel)
  const dir = accountDir(channelsRoot, ch, row?.id)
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
export function accountHealthOf(channelsRoot, channel, row, now) {
  const dir = accountDir(channelsRoot, channel, row?.id)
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
 * Retires ONE record: unbind, move its private dir out of the live tree, drop the
 * row and stop its poller. Never throws upward — a broken adapter teardown must
 * still leave the row removed.
 */
async function retireRecord({ channelsRoot, channel, info, runtime, row, warn, now }) {
  const id = str(row.id)
  // 1. The old owner loses the account.
  const binding = bindingForAccount(channelsRoot, channel, id)
  if (binding) {
    try {
      unbind(channelsRoot, { botId: binding.botId, channel, accountId: id })
    } catch (e) {
      warn?.(`channel '${channel}' account '${id}' unbind failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  // 2. Keep the credentials: MOVE the private dir out of the live tree BEFORE the
  //    adapter's own teardown (the adapters delete it).
  const live = accountDir(channelsRoot, channel, id)
  let retiredTo = ''
  if (existsSync(live)) {
    const base = join(String(channelsRoot), str(channel), 'accounts', '.retired')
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
  // 3. Stop the poller + drop the record via the adapter's own per-account teardown.
  removeBotRow(channelsRoot, channel, id)
  if (runtime) {
    try {
      await runtime.service('botsRemove', { botId: id, id })
    } catch {
      try {
        await runtime.service('logout', { botId: id, id })
      } catch {
        /* the row is already gone; the poller stops on its next tick */
      }
    }
  }
  return retiredTo
}

/**
 * One-time self-repair of one multi-account channel's records. Idempotent and
 * side-effect free when there is nothing to fix. Never throws: failures are
 * warned and skipped. Returns a small report for the caller / selfcheck.
 */
export async function reconcileChannelAccounts({ channelsRoot, channel, info, runtime, warn, now = Date.now() }) {
  const ch = str(channel)
  const report = { channel: ch, kept: [], retired: [] }
  if (!info || info.caps?.multiAccount !== true) return report
  let rows
  try {
    rows = readBotRows(channelsRoot, ch)
  } catch {
    return report
  }
  if (rows.length === 0) return report

  const entries = rows.map((row) => ({
    row,
    id: str(row.id),
    createdAt: Number(row.createdAt) || 0,
    identity: accountIdentityOf(channelsRoot, ch, row),
    hasBinding: Boolean(bindingForAccount(channelsRoot, ch, str(row.id))),
    health: accountHealthOf(channelsRoot, ch, row, now),
  }))

  const groups = new Map()
  const jobs = []
  for (const e of entries) {
    if (!e.identity) {
      if (!e.hasBinding) jobs.push({ entry: e, kind: 'draft', identity: '', keptId: '' })
      continue
    }
    const list = groups.get(e.identity)
    if (list) list.push(e)
    else groups.set(e.identity, [e])
  }
  for (const [identity, list] of groups) {
    if (list.length < 2) continue
    const keeper = list.reduce((best, e) => (preferCandidate(e, best) ? e : best))
    for (const e of list) if (e !== keeper) jobs.push({ entry: e, kind: 'merge', identity, keptId: keeper.id })
  }

  const retiredIds = new Set()
  for (const job of jobs) {
    const id = job.entry.id
    try {
      const retiredTo = await retireRecord({ channelsRoot, channel: ch, info, runtime, row: job.entry.row, warn, now })
      retiredIds.add(id)
      const merge = job.kind === 'merge'
      appendEvent(channelsRoot, {
        channel: ch,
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
 * any channel whose registry entry failed to load). Per-channel fail-soft.
 */
export async function reconcileAllChannelAccounts({ channelsRoot, channels, infoFor, runtimeFor, warn, now }) {
  const out = []
  const channelList = Array.isArray(channels) ? channels.map((c) => str(c)).filter(Boolean) : []
  // Prune bindings whose channel is no longer in the available catalog (for
  // example a legacy binding to an adapter that no longer ships). Fail-soft so
  // one corrupt row never blocks startup.
  if (channelList.length > 0) {
    const known = new Set(channelList)
    let rows = []
    try {
      rows = listBindings(channelsRoot)
    } catch {
      rows = []
    }
    for (const row of rows) {
      if (!row || known.has(row.channel)) continue
      try {
        unbindBot(channelsRoot, row.botId)
        appendEvent(channelsRoot, {
          channel: row.channel,
          reason: 'stale-binding-pruned',
          detail: `removed binding to unavailable channel '${row.channel}'`,
          botId: row.accountId,
          from: row.botId,
          to: '',
        })
      } catch (e) {
        warn?.(`stale binding for bot '${row.botId}' cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  for (const channel of channelList) {
    const info = typeof infoFor === 'function' ? infoFor(channel) : null
    if (!info || info.caps?.multiAccount !== true) continue
    try {
      out.push(
        await reconcileChannelAccounts({
          channelsRoot,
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