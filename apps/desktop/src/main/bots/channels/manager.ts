// bots/channels/manager.ts — the host channel gateway (#251).
//
// The standalone `agents` pack is retired: its four channel adapters, its
// binding store and its per-channel account handling now live in this directory
// and are driven by the HOST, so there is exactly ONE bot entity. A bot created
// on the desktop Bot page is the same bot a Telegram / WeChat / QQ / Signal
// peer talks to: same id, same `bots/<id>/memory`, same skills, same soul.
//
// WHAT THIS MODULE OWNS
//   * one runtime per discovered channel adapter (`registry.js` discovery + the
//     static fallback the bundle needs);
//   * the gateway master switch (`<channelsRoot>/config.json` → `{ enabled }`);
//   * bind / unbind / status per host bot (`channelset.js`);
//   * the INBOUND SEAM — `deps.resolveAgentForBot(channel, accountId)` returns the
//     host bot record and `deps.runAgent` forwards `agent.id` as the run's
//     `botId`, so a channel reply is a normal host run of that bot;
//   * the `deleteBot` cascade hook (`disconnectBotChannels`), which stops the
//     pollers and PURGES the channel credentials of the deleted bot.
//
// ELECTRON-FREE ON PURPOSE. Every host port is injected (`ChannelHostPorts`), so
// `hostChannels.selfcheck.mjs` drives the REAL code with stubs and `channels/ipc.ts`
// wires the real ports (runAgentGoal / ensureSessionDir / setSessionTitleService).

import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { getBot, listBots, updateBot } from '../store'
import { STATIC_CHANNELS } from './staticChannels'
import { BOT_NAME_MAX_CHARS, BOT_SOUL_MAX_CHARS, assertSafeBotId, type BotRecord, type UpdateBotInput } from '../types'

// The channel runtime/store modules are plain-JS ports of the retired `agents`
// pack (see CONTRACT.md). Their surface is frozen by that contract and is
// deliberately untyped here: a `.d.ts` mirror would be a second source of truth
// that drifts the moment an adapter gains a field. Everything crossing this
// boundary is re-validated by `sanitize` before it reaches a renderer.
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as registryModule from './registry.js'
import * as channelsetModule from './channelset.js'
import * as bindingsModule from './bindings.js'
import * as onboardingModule from './onboarding.js'
import {
  setChannelApprovalMessageMeta,
  tryHandleChannelApprovalAction,
  tryHandleChannelApprovalReply,
  type ChannelApprovalActionArgs,
  type ChannelApprovalActionResult,
} from './approvalBridge'

const {
  appendEvent,
  createChannelDeps,
  discoverChannelsWithFallback,
  readEventRing,
  readGatewayConfig,
  writeGatewayConfig,
}: any = registryModule
const {
  accountDir,
  channelInfo,
  clearBotChannel,
  disconnectBotChannels: tearDownBotChannels,
  readBotIds,
  reconcileAllChannelAccounts,
  setBotChannel,
}: any = channelsetModule
const { bindingForBot, listBindings, unbindBot }: any = bindingsModule
const {
  ONBOARDING_STEPS,
  clearOnboarding,
  guidanceText,
  markOnboardingSteps,
  pendingFor: pendingOnboarding,
  readOnboardingFor,
  startOnboarding,
  stepOptionLines,
  stepQuestion,
  stepResolutionLines,
}: any = onboardingModule

// ── Types ───────────────────────────────────────────────────────────────────

/** The subset of a channel adapter module the host uses. All optional-safe. */
export interface ChannelModuleLike {
  id?: string
  label?: { zh?: string; en?: string }
  labelForBrand?: (brand: string, lang: string) => string
  caps?: Record<string, unknown>
  promptAppendix?: string
  createRuntime?: (deps: unknown) => ChannelRuntimeLike
}

/** The frozen PORT A runtime surface (see CONTRACT.md §runtime). */
export interface ChannelRuntimeLike {
  start: () => Promise<void>
  stop: () => Promise<void>
  status: () => unknown
  service: (method: string, args?: unknown) => unknown
  agentIdForBot?: (accountId: string) => string | null
}

/**
 * The host ports every adapter reaches through the channel deps.
 *
 * `runAgent` is the routing seam: `botId` is the HOST bot, and the implementation
 * must be `runAgentGoal` (or an equivalent) so the channel run and a desktop chat
 * share memory, skills and soul.
 */
export interface ChannelHostPorts {
  runAgent: (args: {
    sessionId: string
    goal: string
    botId: string
    permissionMode?: { approvals: 'auto' | 'skip' }
    attachments?: Array<{ name: string; relPath: string; size?: number }>
    /** In-memory channel context for this channel-originated run (never persisted). */
    channelContext?: Record<string, unknown>
  }) => Promise<{ ok?: boolean; message?: string; value?: unknown }>
  cancelAgent?: (sessionId: string) => Promise<unknown> | unknown
  ensureSession?: (args: {
    sessionId: string
    firstMessage?: string
    botId?: string
  }) => { sessionId: string; absolutePath?: string; relativeDir?: string } | unknown
  setSessionTitle?: (args: { sessionId: string; title: string }) => Promise<unknown> | unknown
  hostRequire?: (id: string) => Promise<unknown>
  onStateChanged?: (event: { channel: string; kind: string; botId?: string }) => void
  handleApprovalReply?: (args: {
    sessionId: string
    channel: string
    botId: string
    peerKey: string
    text: string
    locale?: string
  }) => { handled: boolean; resolved?: boolean; replyText?: string }
  handleApprovalAction?: (args: ChannelApprovalActionArgs) => ChannelApprovalActionResult
  setApprovalMessageMeta?: (requestId: string, meta: Record<string, unknown>) => void
}

export interface ChannelManagerOptions {
  dataRoot: string
  ports: ChannelHostPorts
  /**
   * Where `channels/<id>/index.js` lives on disk. Optional: a packaged build has
   * no such tree and falls back to `STATIC_CHANNELS`. Disk wins when it answers.
   */
  channelsDir?: string
  staticChannels?: Record<string, unknown>
  log?: (line: string) => void
  warn?: (line: string) => void
}

export interface ChannelCatalogRow {
  channel: string
  label: { zh: string; en: string }
  caps: Record<string, unknown>
}

export interface ChannelBindingRow {
  botId: string
  channel: string
  accountId: string
}

/** One account row as the renderer may see it — secrets already stripped. */
export interface ChannelAccountView {
  id: string
  label: string
  enabled: boolean
  connected: boolean
  startedAt: number
  queue: number
  state: string
  brand: string
  agentId: string
  lastError: string
  lastErrorAt: number
  lastInboundAt: number
  hasToken?: boolean
  hasSecret?: boolean
  hasAccount?: boolean
  username?: string
  phone?: string
  maskedAccount?: string
  appIdHint?: string
  tokenHint?: string
  dmPolicy?: string
  allowedUserIds?: string[]
  denied?: Record<string, unknown> | null
  deniedPreview?: string
  setupCheck?: Record<string, unknown> | null
  hint?: string
}

export interface ChannelStatusView {
  channel: string
  label: { zh: string; en: string }
  caps: Record<string, unknown>
  enabled: boolean
  connected: number
  accountCount: number
  outbox: number
  totalPeers: number
  error: string
  accounts: ChannelAccountView[]
}

// ── Paths ───────────────────────────────────────────────────────────────────

export const CHANNELS_DIR_NAME = 'channels'
export const SHIPPED_CHANNELS = ['qq', 'signal', 'telegram', 'wechat'] as const

/** `<dataRoot>/bots/channels` — bindings, contexts, per-channel accounts, gateway config. */
export function channelsRootFor(dataRoot: string): string {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    throw new Error('channels: dataRoot must be a non-empty string')
  }
  return join(dataRoot, 'bots', CHANNELS_DIR_NAME)
}

// ── Sanitisation ────────────────────────────────────────────────────────────
//
// THE RULE (#251): a renderer never receives a raw channel secret. Adapters keep
// tokens in their account rows / private dirs and report them through `status()`
// and `service()`; every value that leaves this module for the UI goes through
// `sanitize`. It is deny-by-key and recursive, so a NEW secret field is dropped
// by default instead of leaking by default.

const SECRET_KEY = /(^|_|-|\.)?(token|secret|password|passwd|credential|credentials|cookie|cookies|authorization|auth|apikey|api_key|privatekey|private_key|signature|nonce|salt|ciphertext|sessionkey|session_key|accesstoken|access_token|refresh|webhook)$/i

/** Safe, non-secret metadata keys that happen to end in a secret-ish word. */
const SAFE_METADATA_KEYS = new Set(['hasToken', 'hasSecret', 'hasAccount', 'tokenHint', 'appIdHint'])

export function isSecretKey(key: string): boolean {
  const k = String(key)
  if (SAFE_METADATA_KEYS.has(k)) return false
  return SECRET_KEY.test(k)
}

/** Deep copy with every secret-looking key removed. Never throws. */
export function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1))
  if (typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretKey(key)) continue
    const clean = sanitize(raw, depth + 1)
    if (clean !== undefined) out[key] = clean
  }
  return out
}

// ── Manager state ───────────────────────────────────────────────────────────

interface ManagerState {
  dataRoot: string
  channelsRoot: string
  deps: ReturnType<typeof createChannelDeps>
  modules: Map<string, ChannelModuleLike>
  runtimes: Map<string, ChannelRuntimeLike>
  discovery: Promise<Map<string, ChannelModuleLike>> | null
  reconciled: Set<string>
  titlesBackfilled: boolean
  started: boolean
  ports: ChannelHostPorts
  log: (line: string) => void
  warn: (line: string) => void
}

let state: ManagerState | null = null

/**
 * The data root of the running app, recorded even when the gateway never boots.
 * `deleteBot` must be able to purge a bot's channel credentials in a seat where
 * no runtime ever started (a migrated legacy install, a disabled gateway, a
 * crash before boot), so this is separate from `state`.
 */
let registeredDataRoot = ''

export function registerChannelDataRoot(dataRoot: string): void {
  registeredDataRoot = str(dataRoot).trim()
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** The manager for a data root, or null when it was never initialised. */
export function currentManager(): ManagerState | null {
  return state
}

export function channelManagerDataRoot(): string {
  return state?.dataRoot ?? ''
}

/** Test seam: drop all module state (the selfcheck runs several "processes"). */
export function __resetChannelManager(): void {
  state = null
}

// ── Init ────────────────────────────────────────────────────────────────────

/**
 * Boot the gateway for one data root. Idempotent per root: a second call with
 * the same root only re-syncs start/stop, it does NOT rebuild the runtimes (a
 * second poller for the same account is exactly the failure this prevents).
 */
export async function initChannelManager(options: ChannelManagerOptions): Promise<void> {
  const dataRoot = str(options?.dataRoot).trim()
  if (!dataRoot) throw new Error('channels: dataRoot is required')
  const log = typeof options.log === 'function' ? options.log : (line: string) => console.log(`[channels] ${line}`)
  const warn = typeof options.warn === 'function' ? options.warn : (line: string) => console.warn(`[channels] ${line}`)
  const channelsRoot = channelsRootFor(dataRoot)

  if (state && state.dataRoot === dataRoot) {
    state.ports = options.ports
    await syncGateway()
    return
  }
  if (state) await stopChannelManager()

  try {
    mkdirSync(channelsRoot, { recursive: true })
  } catch {
    /* a read-only root still reads; nothing to create */
  }

  const botStore = {
    listBots: () => listBots(dataRoot),
    getBot: (botId: string) => getBot(dataRoot, botId),
  }

  const next: ManagerState = {
    dataRoot,
    channelsRoot,
    modules: new Map(),
    runtimes: new Map(),
    discovery: null,
    reconciled: new Set(),
    titlesBackfilled: false,
    started: false,
    ports: options.ports,
    log,
    warn,
    // `deps` is assigned right below; the field is required by the type so the
    // object literal stays total.
    deps: undefined as unknown as ManagerState['deps'],
  }

  const channels = (): Promise<Map<string, ChannelModuleLike>> => {
    if (next.discovery) return next.discovery
    const discovery: Promise<Map<string, ChannelModuleLike>> = (
      discoverChannelsWithFallback(options.channelsDir ?? '', options.staticChannels ?? STATIC_CHANNELS, {
        log: (line: string) => warn(line),
      }) as Promise<Map<string, unknown>>
    ).then((found: Map<string, unknown>) => {
      for (const [id, raw] of found) {
        const mod = raw as ChannelModuleLike
        next.modules.set(id, mod)
        if (next.runtimes.has(id)) continue
        try {
          if (typeof mod.createRuntime !== 'function') continue
          next.runtimes.set(id, mod.createRuntime(next.deps))
        } catch (e) {
          warn(`channel '${id}' failed to create a runtime: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      return next.modules
    })
    next.discovery = discovery
    return discovery
  }

  next.deps = createChannelDeps({
    dataRoot,
    channelsRoot,
    botStore,
    hooks: {
      runAgent: options.ports.runAgent,
      cancelAgent: options.ports.cancelAgent,
      ensureSession: options.ports.ensureSession,
      setSessionTitle: options.ports.setSessionTitle,
      hostRequire: options.ports.hostRequire,
      onStateChanged: options.ports.onStateChanged,
      channels,
      handleApprovalReply:
        typeof options.ports.handleApprovalReply === 'function'
          ? options.ports.handleApprovalReply
          : (args: {
              sessionId: string
              channel: string
              botId: string
              peerKey: string
              text: string
              locale?: string
            }) => tryHandleChannelApprovalReply(args),
      handleApprovalAction:
        typeof options.ports.handleApprovalAction === 'function'
          ? options.ports.handleApprovalAction
          : (args: ChannelApprovalActionArgs) => tryHandleChannelApprovalAction(args),
      setApprovalMessageMeta:
        typeof options.ports.setApprovalMessageMeta === 'function'
          ? options.ports.setApprovalMessageMeta
          : (requestId: string, meta: Record<string, unknown>) =>
              setChannelApprovalMessageMeta(requestId, meta),
    },
    log,
    warn,
  })

  state = next

  await channels()
  log(`channels: ${[...next.runtimes.keys()].join(', ') || 'none'}`)
  await reconcileAccounts()
  await syncGateway()
  void backfillAllTitles()
}

/** Stops every runtime (before-quit / plugin-disabled equivalent). Idempotent. */
export async function stopChannelManager(): Promise<void> {
  const current = state
  if (!current) return
  for (const runtime of current.runtimes.values()) {
    try {
      await runtime.stop()
    } catch {
      /* best-effort */
    }
  }
  current.started = false
}

/** Drops the manager entirely (tests / a data-root switch). */
export async function shutdownChannelManager(): Promise<void> {
  await stopChannelManager()
  state = null
}

// ── Gateway switch ──────────────────────────────────────────────────────────

/** The pack-era default: absent `enabled` means ON. */
export function gatewayEnabled(): boolean {
  if (!state) return false
  try {
    return readGatewayConfig(state.channelsRoot)?.enabled !== false
  } catch {
    return false
  }
}

export async function setGatewayEnabled(enabled: boolean): Promise<boolean> {
  if (!state) throw new Error('channels: manager is not initialised')
  writeGatewayConfig(state.channelsRoot, { enabled: enabled === true })
  await syncGateway()
  return gatewayEnabled()
}

/** Starts/stops every runtime according to the gateway master switch. */
async function syncGateway(): Promise<void> {
  const current = state
  if (!current) return
  const on = gatewayEnabled()
  for (const [channelId, runtime] of current.runtimes) {
    try {
      if (on) {
        await runtime.start()
      } else {
        await runtime.stop()
      }
    } catch (e) {
      current.warn(`channel '${channelId}' sync failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  current.started = on
}

/**
 * One-time account self-repair per channel per manager (see `channelset.js`):
 * remove duplicate records and empty dead drafts a pairing bug can leave behind,
 * BEFORE a channel starts answering. Idempotent and fail-soft.
 */
async function reconcileAccounts(): Promise<void> {
  const current = state
  if (!current) return
  const todo = [...current.runtimes.keys()].filter((channel) => !current.reconciled.has(channel))
  if (todo.length === 0) return
  for (const channel of todo) current.reconciled.add(channel)
  // Backwards compatibility: a data root migrated from an older build may still
  // carry a binding for a channel that no longer ships. Prune it before any
  // runtime starts answering, so it can never crash status/bind/unbind paths
  // or route to a missing adapter.
  try {
    const knownChannels = new Set(current.modules.keys())
    for (const row of listBindings(current.channelsRoot) as ChannelBindingRow[]) {
      if (!row || knownChannels.has(row.channel)) continue
      try {
        unbindBot(current.channelsRoot, row.botId)
        appendEvent(current.channelsRoot, {
          channel: row.channel,
          reason: 'stale-binding-pruned',
          detail: `removed binding to unavailable channel '${row.channel}'`,
          botId: row.accountId,
          from: row.botId,
          to: '',
        })
      } catch (e) {
        current.warn(`stale binding for bot '${row.botId}' cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  } catch (e) {
    current.warn(`stale channel binding scan failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    await reconcileAllChannelAccounts({
      channelsRoot: current.channelsRoot,
      channels: todo,
      infoFor: (channel: string) => infoFor(channel),
      runtimeFor: (channel: string) => current.runtimes.get(str(channel)) || null,
      warn: current.warn,
    })
  } catch (e) {
    current.warn(`account self-repair failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── Catalog / status ────────────────────────────────────────────────────────

function infoFor(channel: string) {
  const current = state
  if (!current) return null
  const mod = current.modules.get(str(channel))
  return mod ? channelInfo(mod, channel) : null
}

function labelOf(mod: ChannelModuleLike | undefined, channel: string): { zh: string; en: string } {
  const zh = str(mod?.label?.zh)
  const en = str(mod?.label?.en)
  return { zh: zh || channel, en: en || zh || channel }
}

/** The channels this host can bind (discovered, not just shipped). */
export function listChannelCatalog(): ChannelCatalogRow[] {
  const current = state
  if (!current) return []
  return [...current.modules.keys()].sort().map((channel) => ({
    channel,
    label: labelOf(current.modules.get(channel), channel),
    caps: sanitize(current.modules.get(channel)?.caps ?? {}) as Record<string, unknown>,
  }))
}

/**
 * One channel's live status, sanitized for the renderer.
 *
 * One row per ACCOUNT (0..N). Every count is derived from the rows, so a channel
 * with no account reads as an honest empty state — never as a channel-level
 * connection claim left over from a single-account shape.
 */
export function channelStatus(channel: string): ChannelStatusView {
  const current = state
  const id = str(channel)
  const runtime = current?.runtimes.get(id)
  const mod = current?.modules.get(id)
  let snapshot: Record<string, unknown> | null = null
  let error = ''
  try {
    snapshot = (runtime ? runtime.status() : null) as Record<string, unknown> | null
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  const rawRows = Array.isArray(snapshot?.bots) ? (snapshot?.bots as unknown[]) : []
  const accounts: ChannelAccountView[] = []
  for (const raw of rawRows) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const clean = (sanitize(row) || {}) as Record<string, unknown>
    const account: ChannelAccountView = {
      id: str(clean.id),
      label: str(clean.label),
      enabled: clean.enabled === true,
      connected: clean.connected === true,
      startedAt: Number(clean.startedAt) || 0,
      queue: Number(clean.queue) || 0,
      state: str(clean.state),
      brand: str(clean.brand),
      agentId: str(clean.agentId),
      lastError: str(clean.lastError),
      lastErrorAt: Number(clean.lastErrorAt) || 0,
      lastInboundAt: Number(clean.lastInboundAt) || 0,
    }
    if (typeof clean.hasToken === 'boolean') account.hasToken = clean.hasToken
    if (typeof clean.hasSecret === 'boolean') account.hasSecret = clean.hasSecret
    if (typeof clean.hasAccount === 'boolean') account.hasAccount = clean.hasAccount
    for (const key of [
      'username',
      'phone',
      'maskedAccount',
      'appIdHint',
      'tokenHint',
      'dmPolicy',
      'deniedPreview',
      'hint',
    ] as const) {
      if (typeof clean[key] === 'string') account[key] = clean[key] as string
    }
    if (Array.isArray(clean.allowedUserIds)) {
      account.allowedUserIds = clean.allowedUserIds.filter((item): item is string => typeof item === 'string')
    }
    if (clean.denied !== undefined) {
      const denied = sanitize(clean.denied)
      account.denied = denied && typeof denied === 'object' && !Array.isArray(denied)
        ? (denied as Record<string, unknown>)
        : denied === null
          ? null
          : undefined
    }
    if (clean.setupCheck !== undefined) {
      const setupCheck = sanitize(clean.setupCheck)
      account.setupCheck = setupCheck && typeof setupCheck === 'object' && !Array.isArray(setupCheck)
        ? (setupCheck as Record<string, unknown>)
        : setupCheck === null
          ? null
          : undefined
    }
    accounts.push(account)
  }
  const declared = Number(snapshot?.botCount)
  return {
    channel: id,
    label: labelOf(mod, id),
    caps: sanitize(mod?.caps ?? {}) as Record<string, unknown>,
    enabled: snapshot?.enabled === true,
    connected: accounts.filter((a) => a.connected).length,
    accountCount: accounts.length > 0 ? accounts.length : Number.isFinite(declared) && declared > 0 ? declared : 0,
    outbox: accounts.reduce((n, a) => n + a.queue, 0),
    totalPeers: Number(snapshot?.totalPeers) || 0,
    error,
    accounts,
  }
}

/** Every channel's status + the bindings + the recent diagnostic ring. */
export function channelStatusSnapshot() {
  const current = state
  if (!current) return { enabled: false, channels: [] as ChannelStatusView[], bindings: [] as ChannelBindingRow[], events: [] }
  return {
    enabled: gatewayEnabled(),
    channels: [...current.runtimes.keys()].sort().map((channel) => channelStatus(channel)),
    bindings: listBindings(current.channelsRoot) as ChannelBindingRow[],
    events: (sanitize(readEventRing(current.channelsRoot).slice(-20)) || []) as unknown[],
  }
}

/** The channel this bot answers, or null. */
export function channelBindingForBot(botId: string): ChannelBindingRow | null {
  if (!state) return null
  try {
    return (bindingForBot(state.channelsRoot, botId) as ChannelBindingRow | null) ?? null
  } catch {
    return null
  }
}

/** One bot's channel row: which channel, which account, is it live. No secrets. */
export function channelStatusForBot(botId: string) {
  const rawBinding = channelBindingForBot(botId)
  // A stale binding for a channel that is no longer discovered/shipped reads
  // exactly like an unbound bot instead of crashing or claiming a channel that
  // no runtime can serve.
  const binding = rawBinding && state?.modules.has(rawBinding.channel) ? rawBinding : null
  const view = binding ? channelStatus(binding.channel) : null
  const account = binding && view ? view.accounts.find((a) => a.id === binding.accountId) || null : null
  return {
    botId,
    bound: Boolean(binding),
    channel: binding?.channel ?? '',
    accountId: binding?.accountId ?? '',
    enabled: view?.enabled === true && account?.enabled === true,
    connected: account?.connected === true,
    label: view?.label ?? { zh: '', en: '' },
    accounts: account ? [account] : [],
  }
}

/** Account ids the channel store holds for one channel (no secrets). */
export function channelAccountIds(channel: string): string[] {
  if (!state) return []
  try {
    return readBotIds(state.channelsRoot, channel)
  } catch {
    return []
  }
}

// ── Bind / unbind ───────────────────────────────────────────────────────────

export interface BindChannelInput {
  botId: string
  channel: string
  brand?: string
  /** Adopt the account record the pairing flow already wrote; omit to keep/allocate. */
  accountId?: string
}

/**
 * Binds one host bot to one channel account (replace semantics,
 * transfer-on-rebind — see `channelset.js`).
 */
export async function bindBotChannel(input: BindChannelInput) {
  const current = state
  if (!current) throw new Error('channels: manager is not initialised')
  const botId = assertSafeBotId(str(input?.botId))
  const channel = str(input?.channel).trim()
  if (!channel) throw new Error('请先选择一个渠道')
  const botStore = {
    listBots: () => listBots(current.dataRoot),
    getBot: (id: string) => getBot(current.dataRoot, id),
  }
  const bound = await setBotChannel({
    channelsRoot: current.channelsRoot,
    botId,
    botStore,
    channel,
    brand: str(input.brand).trim() || undefined,
    accountId: str(input.accountId).trim() || undefined,
    infoFor,
    runtimeFor: (id: string) => current.runtimes.get(str(id)) || null,
    warn: current.warn,
  })
  if (current.started) {
    // A freshly bound account begins polling now, not on the next boot.
    try {
      await current.runtimes.get(bound.channel)?.start()
    } catch (e) {
      current.warn(`channel '${bound.channel}' start after bind failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  void backfillTitles(botId)
  return bound
}

/** Unbinds the bot and clears the account + its credentials. */
export async function unbindBotChannel(botId: string) {
  const current = state
  if (!current) throw new Error('channels: manager is not initialised')
  const id = assertSafeBotId(str(botId))
  const botStore = {
    listBots: () => listBots(current.dataRoot),
    getBot: (id2: string) => getBot(current.dataRoot, id2),
  }
  return clearBotChannel({
    channelsRoot: current.channelsRoot,
    botId: id,
    botStore,
    infoFor,
    runtimeFor: (channel: string) => current.runtimes.get(str(channel)) || null,
    warn: current.warn,
  })
}

/**
 * THE `deleteBot` CASCADE HOOK (`disconnect-channels`).
 *
 * Called by `bots/hooks.ts` from `lifecycle.deleteBot`, so deleting a bot stops
 * its channel pollers and PURGES the stored channel credentials. Never throws:
 * a broken channel must not stop a deletion.
 *
 * Two paths, one promise — "a deleted bot leaves no token behind":
 *   * gateway up  → full teardown (`channelset.disconnectBotChannels`: adapter
 *     `botsRemove`, row drop, session-context clear, credential purge);
 *   * gateway down→ no poller can be running, but the bindings still name the
 *     bot, so the same credentials are purged directly.
 */
export async function disconnectBotChannels(botId: string): Promise<string[]> {
  const id = str(botId).trim()
  if (!id) return []
  const current = state
  if (current) {
    try {
      return await tearDownBotChannels({
        channelsRoot: current.channelsRoot,
        botId: id,
        infoFor,
        runtimeFor: (channel: string) => current.runtimes.get(str(channel)) || null,
        warn: current.warn,
      })
    } catch (e) {
      current.warn(`bot '${id}' channel teardown failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return registeredDataRoot ? purgeBotChannelState(registeredDataRoot, id) : []
}

/**
 * Manager-less credential purge, used by the cascade when the gateway was never
 * initialised: drop the bot's binding rows and any account directory they point
 * at, so a deleted bot leaves no token behind.
 */
export function purgeBotChannelState(dataRoot: string, botId: string): string[] {
  const id = str(botId).trim()
  if (!id) return []
  const channelsRoot = channelsRootFor(dataRoot)
  const rows = listBindings(channelsRoot).filter((r: ChannelBindingRow) => r.botId === id)
  for (const row of rows) {
    try {
      rmSync(accountDir(channelsRoot, row.channel, row.accountId), { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
  try {
    unbindBot(channelsRoot, id)
  } catch {
    /* best-effort */
  }
  try {
    clearOnboarding(channelsRoot, id)
  } catch {
    /* best-effort */
  }
  return rows.map((r: ChannelBindingRow) => r.channel)
}

// ── Onboarding (name + identity, one question per turn) ─────────────────────

export interface OnboardingView {
  botId: string
  channel: string
  accountId: string
  done: boolean
  pending: boolean
  step: string
  locale: string
  question: string
  resolution: string[]
  nextQuestion: string
  nextResolution: string[]
  options: string[]
}

// The question copy lives in `onboarding.js` (ONE table, imported at the top).
// These helpers only assemble what a caller needs — no text is duplicated here.

function onboardingView(botId: string, locale: string, channel: string, step: string): OnboardingView {
  const bot = state ? getBot(state.dataRoot, botId) : undefined
  const ctx = { name: bot?.name ?? '', channel }
  const lang = locale === 'en' ? 'en' : 'zh'
  const idx = ONBOARDING_STEPS.indexOf(step as (typeof ONBOARDING_STEPS)[number])
  const next = idx >= 0 && idx + 1 < ONBOARDING_STEPS.length ? ONBOARDING_STEPS[idx + 1] : ''
  return {
    botId,
    channel,
    accountId: channelBindingForBot(botId)?.accountId ?? '',
    done: step === '',
    pending: step !== '',
    step,
    locale: lang,
    question: step === 'name' && !idx ? guidanceText(lang, ctx) : stepQuestion(lang, step || 'name', ctx),
    resolution: stepResolutionLines(lang, step || 'name', ctx),
    nextQuestion: next ? stepQuestion(lang, next, ctx) : '',
    nextResolution: next ? stepResolutionLines(lang, next, ctx) : [],
    options: stepOptionLines(lang, step || 'name', ctx),
  }
}

/** Marks a freshly paired bot pending and returns question 1 (sends nothing). */
export function startChannelOnboarding(botId: string, locale?: string): OnboardingView {
  const current = state
  if (!current) throw new Error('channels: manager is not initialised')
  const id = assertSafeBotId(str(botId))
  if (!getBot(current.dataRoot, id)) throw new Error(`Bot 不存在：${id}`)
  const binding = channelBindingForBot(id)
  if (!binding) throw new Error('这个 Bot 还没有渠道，先选一个渠道并完成绑定')
  const lang = str(locale).trim().toLowerCase().startsWith('en') ? 'en' : 'zh'
  const existing = readOnboardingFor(current.channelsRoot, id)
  if (existing && existing.channel === binding.channel && !existing.done) {
    return onboardingView(id, existing.locale, binding.channel, existing.step)
  }
  startOnboarding(current.channelsRoot, { botId: id, channel: binding.channel, locale: lang })
  return onboardingView(id, lang, binding.channel, 'name')
}

/** The bot's current onboarding state, or a "done" row when there is none. */
export function channelOnboardingState(botId: string): OnboardingView {
  const current = state
  if (!current) throw new Error('channels: manager is not initialised')
  const id = assertSafeBotId(str(botId))
  const binding = channelBindingForBot(id)
  const rec = readOnboardingFor(current.channelsRoot, id)
  const pending = pendingOnboarding(current.channelsRoot, id)
  if (!pending) return onboardingView(id, rec?.locale ?? 'zh', binding?.channel ?? '', '')
  return onboardingView(id, pending.locale, binding?.channel ?? pending.channel, pending.step)
}

export interface OnboardingAnswer {
  botId: string
  name?: string
  /** The identity text; lands in the host bot record's `soul`. */
  persona?: string
}

/**
 * Applies ONE turn of onboarding answers to the HOST bot record. Field presence
 * (not value) marks the step answered, so an empty persona still counts.
 */
export function answerChannelOnboarding(input: OnboardingAnswer) {
  const current = state
  if (!current) throw new Error('channels: manager is not initialised')
  const id = assertSafeBotId(str(input?.botId))
  if (!getBot(current.dataRoot, id)) throw new Error(`Bot 不存在：${id}`)
  const patch: UpdateBotInput = {}
  const steps: string[] = []
  if (typeof input.name === 'string') {
    const name = input.name.trim()
    if (!name) throw new Error('名字不能为空（也可以只答身份那一题，名字保持现在的）')
    if (name.length > BOT_NAME_MAX_CHARS) throw new Error('名字太长了')
    patch.name = name
    steps.push('name')
  }
  if (typeof input.persona === 'string') {
    const persona = input.persona.trim()
    if (persona.length > BOT_SOUL_MAX_CHARS) throw new Error('身份描述太长了')
    // Clearing the identity is a legitimate answer: `null` drops the field.
    patch.soul = persona === '' ? null : persona
    steps.push('persona')
  }
  if (steps.length === 0) throw new Error('至少提供一项：名字（name）或身份（persona）')
  const bot: BotRecord = updateBot(current.dataRoot, id, patch)
  const record = markOnboardingSteps(current.channelsRoot, id, steps)
  if (steps.includes('name')) void backfillTitles(id)
  return {
    bot,
    onboardingDone: record ? record.done === true : false,
    onboardingStep: record ? record.step : '',
    view: channelOnboardingState(id),
  }
}

// ── Titles ──────────────────────────────────────────────────────────────────

/**
 * Re-titles every already-known conversation of one bot (or all of them).
 * Fire-and-forget by design: a title write must never block a run or a bind.
 */
export async function backfillTitles(botId?: string) {
  const current = state
  if (!current) return { considered: 0, changed: 0, failed: 0 }
  try {
    const titler = current.deps?.titler as { backfillBot?: (id: string) => Promise<unknown>; backfillAll?: () => Promise<unknown> } | undefined
    if (!titler) return { considered: 0, changed: 0, failed: 0 }
    if (botId) {
      return (await titler.backfillBot?.(str(botId))) as { considered: number; changed: number; failed: number }
    }
    return (await titler.backfillAll?.()) as { considered: number; changed: number; failed: number }
  } catch (e) {
    current.warn(`title backfill failed: ${e instanceof Error ? e.message : String(e)}`)
    return { considered: 0, changed: 0, failed: 0 }
  }
}

async function backfillAllTitles(): Promise<void> {
  const current = state
  if (!current || current.titlesBackfilled) return
  current.titlesBackfilled = true
  await backfillTitles()
}

// ── Renderer-facing channel service call ────────────────────────────────────

/**
 * PORT A pass-through for the pairing flow (login QR, account add/remove, …).
 *
 * The allowlist is explicit on purpose: a renderer may start/observe a pairing,
 * but it may never call an arbitrary transport method, and the answer is always
 * `sanitize`d, so a `botsList` reply can carry `configured: true` but never the
 * token that made it true.
 */
export const RENDERER_CHANNEL_METHODS: readonly string[] = [
  'status',
  'config',
  'configGet',
  'configSet',
  'globalGet',
  'globalSet',
  'allowlistText',
  'botsList',
  'botsAdd',
  'botsUpdate',
  'botsRemove',
  'botsSetEnabled',
  'botsReconnect',
  'botsAllowPeer',
  'botsVerify',
  'pairStart',
  'pairPoll',
  'pairCancel',
  'pairingResult',
  'loginStart',
  'logout',
  'openLoginUrl',
  'openBotFather',
  'openConsole',
  'openPlatform',
  'testConnection',
  'diagnose',
  'runtimeInstall',
  'runtimeDelete',
  'sync',
  'drainOutbox',
]

export function isRendererChannelMethod(method: string): boolean {
  if (typeof method !== 'string') return false
  return RENDERER_CHANNEL_METHODS.includes(method)
}

export async function callChannelService(channel: string, method: string, args?: unknown) {
  const current = state
  if (!current) throw new Error('channels: manager is not initialised')
  const id = str(channel)
  if (!isRendererChannelMethod(method)) throw new Error(`渠道方法不在允许列表里：${str(method)}`)
  const runtime = current.runtimes.get(id)
  if (!runtime) throw new Error(`渠道未加载：${id}`)
  const result = await runtime.service(str(method), args)
  return sanitize(result)
}

// ── Diagnostics ─────────────────────────────────────────────────────────────

/** Runtime ids currently owned by the manager (the selfcheck reads this). */
export function channelRuntimeIds(): string[] {
  return state ? [...state.runtimes.keys()].sort() : []
}

/** True when `runtime.start()` was called and `stop()` was not. */
export function channelManagerStarted(): boolean {
  return state?.started === true
}

/** The live deps object (selfcheck: prove the inbound seam without a transport). */
export function channelDeps(): unknown {
  return state?.deps ?? null
}