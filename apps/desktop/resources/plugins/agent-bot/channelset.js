// channelset.js — v2 binding rule: ONE agent owns exactly ONE channel (and the
// channel owns exactly one bot record per agent).
//
// Shared by the PORT A services (backend.js — channel runtimes available) and
// the agent-seat tools (chat creation — the handler may run in the main seat OR
// in the sandboxed agent worker, where there is no channel runtime). The
// runtime is therefore optional: when present the channel's own botsAdd /
// botsRemove services are used (they also stop/start pollers); otherwise the
// bot shell is written to / removed from the channel's `bots.json`, whose store
// shape every adapter accepts (`{version, nextNum?, bots:[…]}`).
//
// Everything else (validation, the single-account conflict, the binding row) is
// identical in both seats, so the two paths cannot drift.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { getAgent } from './agents.js'
import { bind, bindingForAgent, listBindings, unbindAgent } from './bindings.js'
import { clearSessionContextsFor } from './sessionmap-core.js'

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
    fixedBotId: str(mod?.ACCOUNT_BOT_ID) || str(mod?.BOT_ID) || '',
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

/** Removes the agent's bot record so the channel stops polling it. */
export async function removeChannelBot({ dataDir, info, runtime, botId, warn, clearAccount = false }) {
  if (!botId) return
  if (info.caps.multiAccount !== true) {
    // Single-account channels hold the credentials themselves (wechat/signal):
    // there is no bot record to drop, so removing the channel must clear the
    // account — otherwise a stale login (written by an older version, when no
    // agent page showed it) survives forever and keeps consuming messages.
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
    try {
      // telegram reads `botId`, qq/feishu read `id`.
      await runtime.service('botsRemove', { botId, id: botId })
    } catch (e) {
      warn?.(`channel '${info.channel}' bot cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  // Belt & braces: a channel whose service threw (or a worker-seat bind) must
  // still lose the record, otherwise the old poller keeps running.
  removeBotRow(dataDir, info.channel, botId)
  try {
    clearSessionContextsFor(dataDir, { channel: info.channel, botId })
  } catch (e) {
    warn?.(`channel '${info.channel}' session cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** Makes sure the channel holds exactly ONE bot record for this agent. */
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
 * removes the old channel's bot record so its poller stops. Single-account
 * channels (caps.multiAccount === false) fail closed when another agent owns
 * the account — the message names the current owner.
 *
 * `botId` (v7) adopts the record the PRE-AGENT pairing panel already wrote:
 * the channel keeps its own bot id instead of the agent-id default.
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
  // Multi-account: the pairing panel may hand in the record it created; without
  // one the agent's own id is the bot id (create-then-pair order).
  const explicitBotId = str(botId).trim()
  const requested = info.caps.multiAccount === true ? explicitBotId || agent.id : info.fixedBotId
  if (!requested) fail(`渠道 ${info.channel} 没有声明它的机器人 id`, 'E_CHANNEL_BOT_ID')
  const runtime = runtimeFor ? runtimeFor(info.channel) : null
  const boundBotId = await ensureChannelBot({ dataDir, info, runtime, botId: requested, label: agent.name, brand, warn })
  const previous = bindingForAgent(dataDir, agent.id)
  bind(dataDir, { agentId: agent.id, channel: info.channel, botId: boundBotId })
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
 * Unbinds the agent and clears what the channel held for it: the bot record on
 * a multi-account channel, the SIGN-IN on a single-account one (clearAccount).
 * Removing a channel therefore always clears its configuration.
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
