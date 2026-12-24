// bots/channels/ipc.ts — the renderer surface of the merged channel gateway (#251).
//
//   channels:catalog        ()                          → Result<ChannelCatalogRow[]>
//   channels:status         ()                          → Result<ChannelsStatusSnapshot>
//   channels:statusForBot   ({ botId })                 → Result<ChannelBotStatus>
//   channels:accounts       ({ channel })               → Result<{ channel, accounts[] }>
//   channels:bind           ({ botId, channel, brand? }) → Result<Binding>
//   channels:unbind         ({ botId })                 → Result<Binding | empty>
//   channels:setEnabled     ({ enabled })               → Result<{ enabled }>
//   channels:service        ({ channel, method, args? })→ Result<unknown>
//   channels:onboarding     ({ botId })                 → Result<OnboardingView>
//   channels:onboardingStart({ botId, locale? })        → Result<OnboardingView>
//   channels:onboardingAnswer({ botId, name?, persona? })→ Result<{ bot, view, … }>
//
// Same envelope, sender gate and zod params as `bots/ipc.ts`.
//
// TWO NON-NEGOTIABLE RULES live here, because this is the only place a renderer
// can reach a channel at all:
//
//   1. NO RAW SECRET EVER CROSSES. `manager.ts` sanitizes every reply, and this
//      module never forwards an un-sanitized adapter object. A token that a
//      channel needs to remember stays in `bots/channels/<channel>/accounts/<id>/`.
//   2. THE RENDERER MAY NOT CALL AN ARBITRARY TRANSPORT METHOD. `channels:service`
//      is allowlisted (`RENDERER_CHANNEL_METHODS`) — the pairing flow needs
//      login/QR/botsAdd, and that is the whole surface.
//
// This module is also the ONE place that boots the gateway: `registerChannelsIpc`
// installs the host ports (runAgentGoal / ensureSessionDir / setSessionTitleService),
// reads the legacy `agents` pack data (migration) and starts the runtimes.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, ipcMain, shell, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../../ipcSender'
import { runAgentGoal } from '../../agent/runAgentGoal'
import { runRegistry } from '../../agent/runRegistry'
import { ensureSessionDir } from '../../session/store'
import { setSessionTitleService } from '../../session/sessionTitle'
import type { PermissionConfig } from '@fatiao/shared'
import {
  bindBotChannel,
  channelAccountIds,
  channelManagerStarted,
  channelOnboardingState,
  channelStatus,
  channelStatusForBot,
  channelStatusSnapshot,
  callChannelService,
  gatewayEnabled,
  initChannelManager,
  listChannelCatalog,
  channelBindingForBot,
  answerChannelOnboarding,
  registerChannelDataRoot,
  setGatewayEnabled,
  startChannelOnboarding,
  unbindBotChannel,
  type ChannelCatalogRow,
  type ChannelHostPorts,
  type ChannelStatusView,
  type OnboardingView,
} from './manager'
import { migrateLegacyAgents } from '../migrateLegacyAgents'

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

// ── Params ──

const BotIdSchema = z.string().min(1).max(64)
const ChannelSchema = z.string().min(1).max(64)

const BotParamsSchema = z.object({ botId: BotIdSchema }).strict()

const StatusForBotSchema = z.object({ botId: BotIdSchema }).strict()

const AccountsParamsSchema = z.object({ channel: ChannelSchema }).strict()

const BindParamsSchema = z
  .object({
    botId: BotIdSchema,
    channel: ChannelSchema,
    brand: z.string().max(64).optional(),
    accountId: z.string().max(128).optional(),
  })
  .strict()

const SetEnabledSchema = z.object({ enabled: z.boolean() }).strict()

/**
 * `channels:service` — an allowlisted transport call. `args` is intentionally
 * `unknown`: every adapter validates its own input, and this layer's job is the
 * method allowlist + the sanitized reply, not a second copy of five schemas.
 */
const ServiceParamsSchema = z
  .object({
    channel: ChannelSchema,
    method: z.string().min(1).max(64),
    args: z.unknown().optional(),
  })
  .strict()

const OnboardingStartSchema = z
  .object({ botId: BotIdSchema, locale: z.string().max(32).optional() })
  .strict()

const OnboardingAnswerSchema = z
  .object({
    botId: BotIdSchema,
    name: z.string().max(64).optional(),
    persona: z.string().max(32_768).optional(),
  })
  .strict()

function invalidParams(error: z.ZodError): Err {
  const issues = (error.issues as { path: readonly PropertyKey[]; message: string }[])
    .slice(0, 5)
    .map((issue) =>
      issue.path
        .map((part) => (typeof part === 'symbol' ? String(part.description ?? '?') : String(part)))
        .join('.'),
    )
    .join('; ')
  return failure(`拒绝：参数不合法（${issues}）`, 'E_INVALID_PARAMS')
}

/** Channel errors carry actionable text; map the codes the manager/adapters raise. */
function channelFailure(error: unknown): Err {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { fatiaoCode?: string } | null)?.fatiaoCode
  if (code) return failure(message, code)
  if (/E_BOT_NOT_FOUND|Bot 不存在/.test(message)) return failure(message, 'E_BOT_NOT_FOUND')
  if (/E_CHANNEL_NOT_FOUND|未知渠道/.test(message)) return failure(message, 'E_CHANNEL_NOT_FOUND')
  if (/E_CHANNEL_TAKEN|已被 Bot/.test(message)) return failure(message, 'E_CHANNEL_TAKEN')
  if (/not initialised|未加载|not loaded/.test(message)) return failure(message, 'E_CHANNEL_UNAVAILABLE')
  if (/E_BOT_TOKEN|令牌|token/i.test(message)) return failure(message, 'E_CHANNEL_CREDENTIAL')
  return failure(message, 'E_CHANNEL')
}

// ── Host state ──

let getMainWindowFn: (() => BrowserWindow | null) | undefined
let getDataRootFn: (() => string) | undefined
let bootPromise: Promise<void> | null = null

function guard(e: { senderFrame?: unknown; sender?: unknown }): boolean {
  return isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)
}
function guardFailure(): Err {
  return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
}
function currentDataRoot(): string {
  try {
    return getDataRootFn?.() ?? ''
  } catch {
    return ''
  }
}
function noDataRoot(): Err {
  return failure('渠道需要数据根目录，当前不可用', 'E_NO_DATA_ROOT')
}

const MUTATING_CHANNEL_METHODS = new Set([
  'botsAdd',
  'botsUpdate',
  'botsRemove',
  'botsSetEnabled',
  'botsReconnect',
  'botsAllowPeer',
  'pairStart',
  'pairCancel',
  'loginStart',
  'logout',
  'configSet',
  'globalSet',
  'runtimeInstall',
  'runtimeDelete',
])

function notifyChannelsChanged(event: { kind: string; botId?: string; channel?: string }): void {
  const win = getMainWindowFn?.() ?? null
  if (!win || win.isDestroyed()) return
  const payload: { kind: string; botId?: string; channel?: string } = { kind: event.kind }
  if (event.botId) payload.botId = event.botId
  if (event.channel) payload.channel = event.channel
  win.webContents.send('channels:changed', payload)
}

// ── Host ports ──

/**
 * The ports the gateway reaches the host through. Every one of them is a host
 * primitive that already exists — this is the whole point of the merge:
 *
 *   runAgent      → `runAgentGoal`    (same queue + execute path as a chat turn)
 *   cancelAgent   → `runRegistry`     (same abort a Stop button uses)
 *   ensureSession → `ensureSessionDir`(same folder/index an external chat needs)
 *   setSessionTitle → `setSessionTitleService` (same title plumbing)
 *
 * `runAgent` deliberately passes NO `skillPaths`: with `botId` set, the runner
 * resolves the enabled set for THAT bot (`resolveEnabledSkillPaths(dataRoot, botId)`,
 * fail-closed to the bot's own `bots/<id>/skills`), which is what replaced the
 * pack's `reuseFatiaoSkills` shortcut.
 */
function hostPorts(): ChannelHostPorts {
  return {
    runAgent: async (args) => {
      const result = await runAgentGoal({
        sessionId: args.sessionId,
        goal: args.goal,
        botId: args.botId,
        permissionMode: args.permissionMode as PermissionConfig | undefined,
        ...(Array.isArray(args.attachments) && args.attachments.length > 0
          ? { attachments: args.attachments }
          : {}),
        ...(args.channelContext && typeof args.channelContext === 'object'
          ? { channelContext: args.channelContext }
          : {}),
      })
      return result
    },
    cancelAgent: (sessionId) => runRegistry.abortRun(sessionId),
    ensureSession: (args) =>
      ensureSessionDir(args.sessionId, args.firstMessage, undefined, args.botId || undefined),
    setSessionTitle: (args) => setSessionTitleService(args),
    onStateChanged: (event) => notifyChannelsChanged(event),
    hostRequire: async (id) => {
      if (id === 'electron') return { shell }
      throw new Error(`channels: hostRequire('${id}') is not allowed`)
    },
  }
}

/**
 * Where `channels/<id>/index.js` lives on disk.
 *
 * The packaged main process is ONE rollup file, so its own directory never holds
 * an adapter tree; `STATIC_CHANNELS` in `staticChannels.ts` is the bundled
 * fallback. These candidates only exist so a source checkout (and a build that
 * ships `channels/` as an asset) still honours disk auto-discovery.
 */
function channelSourceDir(): string {
  const candidates: string[] = []
  try {
    candidates.push(join(app.getAppPath(), 'src', 'main', 'bots', 'channels'))
    candidates.push(join(__dirname, 'channels'))
  } catch {
    /* app not ready — the static fallback is enough */
  }
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, 'telegram', 'index.js'))) return dir
    } catch {
      /* try the next one */
    }
  }
  return ''
}

// ── Boot ──

/**
 * Idempotent boot: migration FIRST (a legacy `agents` pack install is adopted
 * before any runtime reads the binding store), then the gateway.
 *
 * Fire-and-forget from `registerChannelsIpc`: a channel that cannot start must
 * never keep the window from opening, and every handler re-checks readiness.
 */
function bootChannels(dataRoot: string): Promise<void> {
  if (bootPromise) return bootPromise
  bootPromise = (async () => {
    if (!dataRoot) return
    const migration = await migrateLegacyAgents(dataRoot)
    if (migration.migrated) {
      console.log(
        `[channels] migrated ${migration.bots.length} legacy agent(s) into the host bot store`,
      )
    }
    await initChannelManager({
      dataRoot,
      channelsDir: channelSourceDir(),
      ports: hostPorts(),
      log: (line) => console.log('[channels]', line),
      warn: (line) => console.warn('[channels]', line),
    })
  })().catch((error) => {
    bootPromise = null
    console.error('[channels] boot failed:', error instanceof Error ? error.message : error)
  })
  return bootPromise
}

/** Test/selfcheck seam: forget the boot guard (never called from the app). */
export function __resetChannelBoot(): void {
  bootPromise = null
}

// ── Registration ──

/**
 * Register the channel handlers, adopt a legacy `agents` install and start the
 * gateway. Called from `main/index.ts` right after `registerBotsIpc`.
 */
export function registerChannelsIpc(
  getMainWindow: () => BrowserWindow | null,
  getDataRoot: () => string,
): void {
  getMainWindowFn = getMainWindow
  getDataRootFn = getDataRoot

  const dataRoot = currentDataRoot()
  // The manager-less credential purge (`disconnectBotChannels` with no gateway)
  // needs to know which root a deleted bot belonged to.
  if (dataRoot) registerChannelDataRoot(dataRoot)

  ipcMain.handle('channels:catalog', async (e): Promise<Result<ChannelCatalogRow[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      return success(listChannelCatalog())
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle('channels:status', async (e): Promise<Result<ReturnType<typeof channelStatusSnapshot>>> => {
    try {
      if (!guard(e)) return guardFailure()
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      return success(channelStatusSnapshot())
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle('channels:statusForBot', async (e, params: unknown): Promise<Result<ReturnType<typeof channelStatusForBot>>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = StatusForBotSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      return success(channelStatusForBot(parsed.data.botId))
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle(
    'channels:accounts',
    async (e, params: unknown): Promise<Result<{ channel: string; accounts: ChannelStatusView['accounts'] }>> => {
      try {
        if (!guard(e)) return guardFailure()
        const parsed = AccountsParamsSchema.safeParse(params)
        if (!parsed.success) return invalidParams(parsed.error)
        const root = currentDataRoot()
        if (!root) return noDataRoot()
        await bootChannels(root)
        const view = channelStatus(parsed.data.channel)
        // The ids the channel store knows (a record can exist before its first
        // sign-in, so the status rows alone would hide it).
        const known = new Set(channelAccountIds(parsed.data.channel))
        const accounts = view.accounts.map((row) => ({ ...row, paired: true }))
        for (const id of known) {
          if (!accounts.some((row) => row.id === id)) {
            accounts.push({
              id,
              label: '',
              enabled: false,
              connected: false,
              startedAt: 0,
              queue: 0,
              state: 'untracked',
              brand: '',
              agentId: '',
              lastError: '',
              lastErrorAt: 0,
              lastInboundAt: 0,
              paired: false,
            })
          }
        }
        return success({ channel: parsed.data.channel, accounts })
      } catch (error) {
        return channelFailure(error)
      }
    },
  )

  ipcMain.handle('channels:bind', async (e, params: unknown): Promise<Result<{ botId: string; channel: string; accountId: string }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = BindParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      const bound = await bindBotChannel({
        botId: parsed.data.botId,
        channel: parsed.data.channel,
        brand: parsed.data.brand,
        accountId: parsed.data.accountId,
      })
      notifyChannelsChanged({ kind: 'bind', botId: bound.botId, channel: bound.channel })
      return success({ botId: bound.botId, channel: bound.channel, accountId: bound.accountId })
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle('channels:unbind', async (e, params: unknown): Promise<Result<{ botId: string; channel: string; accountId: string }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = BotParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      const cleared = await unbindBotChannel(parsed.data.botId)
      notifyChannelsChanged({ kind: 'unbind', botId: cleared.botId, channel: cleared.channel })
      return success({ botId: cleared.botId, channel: cleared.channel, accountId: cleared.accountId })
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle('channels:setEnabled', async (e, params: unknown): Promise<Result<{ enabled: boolean }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = SetEnabledSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      const enabled = await setGatewayEnabled(parsed.data.enabled)
      notifyChannelsChanged({ kind: 'setEnabled' })
      return success({ enabled })
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle('channels:service', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = ServiceParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      // `callChannelService` allowlists the method AND sanitizes the reply.
      const result = await callChannelService(parsed.data.channel, parsed.data.method, parsed.data.args)
      if (MUTATING_CHANNEL_METHODS.has(parsed.data.method)) {
        const rawArgs = parsed.data.args && typeof parsed.data.args === 'object'
          ? (parsed.data.args as Record<string, unknown>)
          : {}
        const rawResult = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
        const pick = (value: unknown): string => (typeof value === 'string' ? value : '')
        notifyChannelsChanged({
          kind: parsed.data.method,
          channel: parsed.data.channel,
          botId: pick(rawArgs.botId) || pick(rawArgs.id) || pick(rawResult.botId) || pick(rawResult.id),
        })
      }
      return success(result)
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle('channels:onboarding', async (e, params: unknown): Promise<Result<OnboardingView>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = BotParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      return success(channelOnboardingState(parsed.data.botId))
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle('channels:onboardingStart', async (e, params: unknown): Promise<Result<OnboardingView>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = OnboardingStartSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      return success(startChannelOnboarding(parsed.data.botId, parsed.data.locale))
    } catch (error) {
      return channelFailure(error)
    }
  })

  ipcMain.handle('channels:onboardingAnswer', async (e, params: unknown) => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = OnboardingAnswerSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const root = currentDataRoot()
      if (!root) return noDataRoot()
      await bootChannels(root)
      const { botId, ...answer } = parsed.data
      return success(answerChannelOnboarding({ botId, ...answer }))
    } catch (error) {
      return channelFailure(error)
    }
  })

  if (dataRoot) void bootChannels(dataRoot)
}

/** Diagnostics for the renderer's status page / the selfcheck. */
export function channelBootState(): { started: boolean; enabled: boolean; booted: boolean } {
  return { started: channelManagerStarted(), enabled: gatewayEnabled(), booted: bootPromise !== null }
}

/** Re-exported so a caller does not have to reach into `manager.ts`. */
export { channelBindingForBot }