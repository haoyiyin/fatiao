// bots/ipc.ts — the five bot-registry channels (#248).
//
//   bots:list   ()                 → Result<BotRecord[]>
//   bots:get    ({ botId })        → Result<BotRecord>
//   bots:create ({ input })        → Result<BotRecord>
//   bots:update ({ botId, patch }) → Result<BotRecord>
//   bots:delete ({ botId })        → Result<DeleteBotResult>
//   bots:audit  (filter?)          → Result<BotAuditEntry[]>
//   bots:memoryList   ({ botId })                         → Result<MemorySnapshot>
//   bots:memoryAdd    ({ botId, content, target? })       → Result<unknown>
//   bots:memoryRemove ({ botId, target, content })        → Result<unknown>
//   bots:cronList     ({ botId })                         → Result<BotCronJobView[]>
//   bots:cronUpdate   ({ botId, id, patch })              → Result<BotCronJobView>
//   bots:cronRemove   ({ botId, id })                     → Result<boolean>
//
// #266 — Memory and Schedule are host capabilities now, not standalone packs:
// the stores stay pack-owned, but the per-bot CRUD surface is these channels.: async `ipcMain.handle`,
// the shared `{ ok, value } | { ok: false, message, fatiaoCode }` envelope, the
// main-window sender gate, zod params, try/catch so the renderer never sees a
// thrown handler.
//
// THE HOOK REGISTRY IS THE SEAM. The cascade order lives in `lifecycle.ts` and is
// frozen; the *implementations* live here. Later waves (cron, channels, whatever
// owns per-bot sessions) call `setBotHostHooks({ stopCronJobs, ... })` at boot and
// their hook is used by the very next delete — they never edit `lifecycle.ts`.
//
// Host deps declared by this wave:
//   · cancelRuns     — real: `runRegistry.abortRun` for every session the bot owns
//   · deleteSessions — real: session store index → `deleteSessionDir` (finality)
//   · cleanupSearchAndArtifacts — real: artifact cards + their search rows
//   · stopCronJobs — real: the automation pack's own job store
//   · disconnectChannels — real since #251: `bots/channels/manager` stops the bot's
//     external channels and purges the credentials stored for it

import { mkdirSync } from 'node:fs'
import { dialog, ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../ipcSender'
import {
  DEFAULT_BOT_ID,
  assertSafeBotId,
  type BotRecord,
  type CreateBotInput,
  type DeleteBotResult,
  type UpdateBotInput,
  BOT_AVATAR_MAX_CHARS,
} from './types'
import {
  botDir,
  botMemoryDir,
  botSkillsDir,
  createBot,
  ensureDefaultBot,
  getBot,
  listBots,
  updateBot,
} from './store'
import { deleteBot, type DeleteBotDeps } from './lifecycle'
// #275 — a fresh bot introduces itself once, from the host (never a cron row).
import { sendBotFirstGreeting } from './firstGreeting'
import {
  emitBotChangeEvent,
  readBotAuditEntries,
  setBotApprovalGate,
  setBotChangeBroadcaster,
  type BotAuditEntry,
  type BotAuditFilter,
} from './botTools'

/** Event shape for bot lifecycle changes. */
export type BotChangeEvent = { kind: 'created' | 'updated' | 'deleted'; botId: string }
import { cancelBotRuns, cleanupBotSearchAndArtifacts, deleteBotSessions, disconnectChannels, setBotsDataRoot, stopCronJobs } from './hooks'
import { deleteSessionAssets } from '../artifact/store'
import { setSessionModelOverride } from '../session/store'
import {
  addBotFact,
  addBotMemory,
  forgetBotFact,
  getBotConsolidationStatus,
  getBotFactHistory,
  listBotCron,
  listBotFacts,
  listBotMemory,
  removeBotCron,
  removeBotMemory,
  resolveBotMemorySuggestion,
  runBotConsolidation,
  updateBotCron,
  updateBotFact,
  updateBotMemory,
  type HostMemorySnapshot,
  type HostMemoryTarget,
} from './hostMemoryCron'
import { sanitizeMemoryError } from '../memory/index'
import type { BotCronJobView } from './botTools'
import {
  createBotCredential,
  deleteBotCredential,
  listBotCredentials,
  revealBotCredentialSecret,
  updateBotCredential,
} from './credentials/store'
import type {
  BotCredentialCreateInput,
  BotCredentialMetadata,
  BotCredentialUpdateInput,
} from './credentials/types'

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

const ModelSchema = z
  .object({ providerId: z.string().min(1).max(128), modelId: z.string().min(1).max(256) })
  .strict()

const CreateParamsSchema = z
  .object({
    input: z
      .object({
        id: z.string().min(1).max(64).optional(),
        name: z.string().min(1).max(64),
        avatar: z.string().max(BOT_AVATAR_MAX_CHARS).optional(),
        soul: z.string().max(32_768).optional(),
        defaultModel: ModelSchema.nullable().optional(),
      })
      .strict(),
  })
  .strict()

const UpdateParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    patch: z
      .object({
        name: z.string().min(1).max(64).optional(),
        avatar: z.string().max(BOT_AVATAR_MAX_CHARS).nullable().optional(),
        soul: z.string().max(32_768).nullable().optional(),
        defaultModel: ModelSchema.nullable().optional(),
        touch: z.boolean().optional(),
      })
      .strict(),
  })
  .strict()

const GetParamsSchema = z.object({ botId: z.string().min(1).max(64) }).strict()
const DeleteParamsSchema = z.object({ botId: z.string().min(1).max(64) }).strict()

/** #255 — Activity asks for one bot's (or one caller's) cross-bot history. */
const AuditParamsSchema = z
  .object({
    botId: z.string().min(1).max(64).optional(),
    callerBotId: z.string().min(1).max(64).optional(),
    action: z.string().min(1).max(120).optional(),
    outcome: z.enum(['ok', 'denied', 'error']).optional(),
    limit: z.number().int().min(1).max(2000).optional(),
  })
  .strict()
  .optional()

// #266 — per-bot host Memory/Schedule CRUD. `target` is the memory file;
// `patch.dailyAt` is the same HH:MM gate the UI uses before save.
const BotIdParamsSchema = z.object({ botId: z.string().min(1).max(64) }).strict()
const MemoryAddParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    content: z.string().min(1).max(64_000),
    target: z.enum(['user', 'memory', 'failure']).optional(),
  })
  .strict()
const MemoryRemoveParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    target: z.enum(['user', 'memory', 'failure']),
    content: z.string().min(1).max(64_000),
  })
  .strict()
const CronUpdateParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    id: z.string().min(1).max(128),
    patch: z
      .object({
        goal: z.string().min(1).max(8000).optional(),
        dailyAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
        targetSession: z.enum(['main', 'new']).optional(),
      })
      .strict(),
  })
  .strict()
const CronRemoveParamsSchema = z
  .object({ botId: z.string().min(1).max(64), id: z.string().min(1).max(128) })
  .strict()

// Host memory upgrade: inline edit, structured facts, consolidation.
const MemoryUpdateParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    target: z.enum(['user', 'memory', 'failure']),
    oldContent: z.string().min(1).max(64_000),
    content: z.string().min(1).max(64_000),
  })
  .strict()
const optionalEnum = <T extends [string, ...string[]]>(values: T) =>
  z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    z.enum(values).optional(),
  )
const FactsListParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    query: z.string().max(4000).optional(),
    search: z.string().max(4000).optional(),
    status: optionalEnum(['active', 'ended', 'all']),
    category: optionalEnum(['user_pref', 'project', 'tool', 'general']),
    origin: optionalEnum(['said', 'confirmed', 'inferred', 'unknown']),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .strict()
const FactInputSchema = z
  .object({
    content: z.string().min(1).max(4000),
    category: z.enum(['user_pref', 'project', 'tool', 'general']).optional(),
    origin: z.enum(['said', 'confirmed', 'inferred', 'unknown']).optional(),
    entities: z.array(z.string().max(200)).max(100).optional(),
    keywords: z.array(z.string().max(200)).max(100).optional(),
    tags: z.string().max(2000).optional(),
    validFrom: z.string().max(64).optional(),
  })
  .strict()
const FactsAddParamsSchema = z
  .object({ botId: z.string().min(1).max(64), input: FactInputSchema })
  .strict()
const FactUpdateInputSchema = z
  .object({
    mode: z.enum(['correct', 'end', 'change']).optional(),
    content: z.string().max(4000).optional(),
    category: z.enum(['user_pref', 'project', 'tool', 'general']).optional(),
    origin: z.enum(['said', 'confirmed', 'inferred', 'unknown']).optional(),
    entities: z.array(z.string().max(200)).max(100).optional(),
    keywords: z.array(z.string().max(200)).max(100).optional(),
    validFrom: z.string().max(64).optional(),
    validTo: z.string().max(64).optional(),
    expectVersion: z.number().int().min(1).optional(),
  })
  .strict()
const FactsUpdateParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    factId: z.number().int().min(1),
    input: FactUpdateInputSchema,
  })
  .strict()
const FactIdParamsSchema = z
  .object({ botId: z.string().min(1).max(64), factId: z.number().int().min(1) })
  .strict()
const MemorySuggestionResolveParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    suggestionId: z.number().int().min(1),
    decision: z.enum(['accept', 'dismiss']),
    opts: z
      .object({
        editedContent: z.string().max(64_000).optional(),
        keepFactId: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

// Per-bot encrypted credential vault (#120).
const CredentialAuthSchemeSchema = z.enum(['bearer', 'header', 'basic'])
const CredentialIdSchema = z.string().min(1).max(128)
const VaultBotParamsSchema = z.object({ botId: z.string().min(1).max(64) }).strict()
const VaultCredentialParamsSchema = z
  .object({ botId: z.string().min(1).max(64), id: CredentialIdSchema })
  .strict()
const CredentialCreateInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('login'),
      label: z.string().min(1).max(200),
      domains: z.array(z.string().min(1).max(253)).min(1).max(200),
      username: z.string().min(1).max(512),
      password: z.string().min(1).max(16_384),
      notes: z.string().max(4000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('api_key'),
      label: z.string().min(1).max(200),
      allowedDomains: z.array(z.string().min(1).max(253)).max(200),
      authScheme: CredentialAuthSchemeSchema,
      headerName: z.string().min(1).max(128).optional(),
      envVarName: z.string().min(1).max(128).optional(),
      allowBashEnv: z.boolean().optional(),
      apiKey: z.string().min(1).max(16_384),
      notes: z.string().max(4000).optional(),
    })
    .strict(),
])
const CredentialUpdatePatchSchema = z
  .object({
    label: z.string().min(1).max(200).optional(),
    domains: z.array(z.string().min(1).max(253)).min(1).max(200).optional(),
    username: z.string().min(1).max(512).optional(),
    password: z.string().min(1).max(16_384).optional(),
    allowedDomains: z.array(z.string().min(1).max(253)).max(200).optional(),
    authScheme: CredentialAuthSchemeSchema.optional(),
    headerName: z.string().min(1).max(128).nullable().optional(),
    envVarName: z.string().min(1).max(128).nullable().optional(),
    allowBashEnv: z.boolean().optional(),
    apiKey: z.string().min(1).max(16_384).optional(),
    notes: z.string().max(4000).nullable().optional(),
  })
  .strict()
const CredentialCreateParamsSchema = z
  .object({ botId: z.string().min(1).max(64), input: CredentialCreateInputSchema })
  .strict()
const CredentialUpdateParamsSchema = z
  .object({
    botId: z.string().min(1).max(64),
    id: CredentialIdSchema,
    patch: CredentialUpdatePatchSchema,
  })
  .strict()

function invalidParams(error: z.ZodError): Err {
  const issues = (error.issues as { path: readonly PropertyKey[]; message: string }[])
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path
        .map((part) => (typeof part === 'symbol' ? String(part.description ?? '?') : String(part)))
        .join('.')
      return `${path || '(root)'}: ${issue.message}`
    })
    .join('; ')
  return failure(`拒绝：参数不合法（${issues}）`, 'E_INVALID_PARAMS')
}

/** Store errors carry actionable text but no stable code; map the known ones. */
function storeFailure(error: unknown): Err {
  const message = error instanceof Error ? error.message : String(error)
  if (/reserved|cannot be removed/.test(message)) return failure(message, 'E_BOT_RESERVED')
  if (/does not exist/.test(message)) return failure(message, 'E_BOT_NOT_FOUND')
  if (/already exists/.test(message)) return failure(message, 'E_BOT_EXISTS')
  if (/botId|store: id |must be a string/.test(message)) return failure(message, 'E_BOT_ID_UNSAFE')
  return failure(message, 'E_BOT_STORE')
}

function credentialFailure(error: unknown): Err {
  const message = error instanceof Error ? error.message : String(error)
  return failure(message, 'E_BOT_CREDENTIAL')
}

function memoryFailure(error: unknown, fallback = 'Memory operation failed'): Err {
  return failure(sanitizeMemoryError(error, fallback), 'E_BOT_MEMORY')
}

function mutationFailure(
  result: { ok?: boolean; error?: string; reason?: string } | null | undefined,
  fallback: string,
): Err | null {
  if (!result || result.ok !== false) return null
  return memoryFailure(result.error ?? result.reason ?? fallback, fallback)
}

/** Vault channels are per existing bot (the immutable `default` always counts). */
function vaultBotGuard(dataRoot: string, botId: string): Err | null {
  try {
    assertSafeBotId(botId)
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error), 'E_BOT_ID_UNSAFE')
  }
  if (botId !== DEFAULT_BOT_ID && !getBot(dataRoot, botId)) {
    return failure(`bot "${botId}" does not exist`, 'E_BOT_NOT_FOUND')
  }
  return null
}

// ── Host state (injected at registration, like every other feature module) ──

let getMainWindowFn: (() => BrowserWindow | null) | undefined
let getDataRootFn: (() => string) | undefined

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
  return failure('Bot 管理需要数据根目录，当前不可用', 'E_NO_DATA_ROOT')
}

// ── Hook registry (later waves plug in here, never into lifecycle.ts) ──

export type BotHostHook = (botId: string) => Promise<void> | void

export interface BotHostHooks {
  cancelRuns?: BotHostHook
  stopCronJobs?: BotHostHook
  disconnectChannels?: BotHostHook
  deleteSessions?: BotHostHook
  cleanupSearchAndArtifacts?: BotHostHook
}

let hostHooks: BotHostHooks = {}

/**
 * Merge extra/override cleanup hooks. Additive: a wave that only owns cron can
 * pass `{ stopCronJobs }` and the run/session default hooks stay in place.
 */
export function setBotHostHooks(next: BotHostHooks): void {
  hostHooks = { ...hostHooks, ...next }
}

export function getBotHostHooks(): Readonly<BotHostHooks> {
  return hostHooks
}

/** Notify renderer that a bot changed (created/updated/deleted). */
export function notifyBotsChanged(event: BotChangeEvent): void {
  const win = getMainWindowFn?.() ?? null
  if (!win || win.isDestroyed()) return
  win.webContents.send('bots:changed', event)
}

/** Safe no-op: a hook nobody registered yet must never fail a deletion. */
const noop: BotHostHook = () => {}

function resolveDeps(): DeleteBotDeps {
  return {
    cancelRuns: hostHooks.cancelRuns ?? noop,
    stopCronJobs: hostHooks.stopCronJobs ?? noop,
    disconnectChannels: hostHooks.disconnectChannels ?? noop,
    deleteSessions: hostHooks.deleteSessions ?? noop,
    cleanupSearchAndArtifacts: hostHooks.cleanupSearchAndArtifacts ?? noop,
  }
}

function wireDefaultHostHooks(): void {
  setBotHostHooks({
    // #249 — the three real hooks live in `./hooks` so the plain-node selfcheck
    // drives the SAME code (no electron in that graph).
    cancelRuns: (botId) => {
      const dropped = cancelBotRuns(botId)
      if (dropped.runs + dropped.queued > 0) {
        console.log('[bots] cancelled', dropped.runs, 'run(s) and', dropped.queued, 'queued goal(s) for', botId)
      }
    },

    deleteSessions: async (botId) => {
      await deleteBotSessions(botId)
    },

    cleanupSearchAndArtifacts: (botId) => cleanupBotSearchAndArtifacts(botId),

    // #250 — scheduled tasks are the automation pack's own store + interval
    // (`pluginJobs.json` / 15s tick, no host scheduler), so the host asks the pack
    // to drop this bot's rows. `stopCronJobs` never throws: a missing pack must
    // not fail a bot deletion.
    stopCronJobs: (botId) => stopCronJobs(botId),

    // #251 — the `agents` pack is gone: its five adapters are host code under
    // `bots/channels/`, and this hook is how deleting a bot reaches them. It must
    // be REAL here, not a no-op: a deleted bot's Telegram token cannot survive it.
    // (`hooks.disconnectChannels` never throws, so a broken channel cannot block
    // the cascade.)
    disconnectChannels: (botId) => disconnectChannels(botId),
  })
}

/**
 * Register the five handlers and wire the default host deps.
 *
 * Called from `main/index.ts` next to the other feature modules:
 *
 *   registerBotsIpc(() => mainWindow, () => dataRoot)
 *
 * Also bootstraps the `default` bot: an empty data root and a legacy (pre-#248)
 * data root both end up with exactly one `default` record and no user file moved.
 */
export function registerBotsIpc(
  getMainWindow: () => BrowserWindow | null,
  getDataRoot: () => string,
): void {
  getMainWindowFn = getMainWindow
  getDataRootFn = getDataRoot
  // #253 — `hooks.deleteBotSessions` also drops the bot out of every group; it
  // needs the same data root the rest of this module uses.
  setBotsDataRoot(getDataRoot)

  try {
    const dataRoot = currentDataRoot()
    if (dataRoot) ensureDefaultBot(dataRoot)
  } catch (error) {
    // A registry that cannot be written must not stop the app from booting;
    // `bots:list` retries (and reports) on demand.
    console.error('[bots] bootstrap failed:', error instanceof Error ? error.message : error)
  }

  wireDefaultHostHooks()

  // #255 — live UI sync. Every cross-bot mutation made by an agent tool emits one
  // `bots:changed` event, so the rail / sidebar / bot-config tabs refresh without
  // a reload. A destroyed window is a normal state (app quitting): drop the event.
  setBotChangeBroadcaster((event) => {
    const win = getMainWindowFn?.() ?? null
    if (!win || win.isDestroyed()) return
    win.webContents.send('bots:changed', event)
  })

  // #255 — the human gate `botTools.confirmDestructiveAction` calls for
  // destructive actions. A native confirm on the main window: a tool cannot render
  // a React card, and this is the one surface that states "this deletes data"
  // unambiguously. `attended === false` never reaches this gate (fail-closed).
  setBotApprovalGate(async (req) => {
    const win = getMainWindowFn?.() ?? null
    const options = {
      type: 'warning' as const,
      buttons: ['Cancel', 'Allow'],
      defaultId: 0,
      cancelId: 0,
      title: 'Bot',
      message: req.summary,
      detail: `${req.callerBotId} → ${req.targetBotId}\n${req.action}`,
    }
    try {
      const result = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
      return result.response === 1 ? { approved: true } : { approved: false, reason: 'denied by the user' }
    } catch (error) {
      return { approved: false, reason: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('bots:list', async (e): Promise<Result<BotRecord[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      return success(listBots(dataRoot))
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:get', async (e, params: unknown): Promise<Result<BotRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = GetParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const bot = getBot(dataRoot, parsed.data.botId)
      if (!bot) return failure(`bot "${parsed.data.botId}" does not exist`, 'E_BOT_NOT_FOUND')
      return success(bot)
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:create', async (e, params: unknown): Promise<Result<BotRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = CreateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const record = createBot(dataRoot, parsed.data.input as CreateBotInput)
      // Materialize private folders up front: memory/ + skills/ is what the agent
      // looks at on the FIRST run, and an absent dir there means "no skills"
      // rather than "a bot with no skills yet".
      for (const dir of [
        botDir(dataRoot, record.id),
        botMemoryDir(dataRoot, record.id),
        botSkillsDir(dataRoot, record.id),
      ]) {
        try {
          mkdirSync(dir, { recursive: true })
        } catch {
          /* best-effort: the store already created the bot dir itself */
        }
      }
      // #259 — a bot created outside a modal callback must still reach the rail.
      emitBotChangeEvent({ kind: 'profile', botId: record.id, action: 'bot.create' })
      // #275 — fire-and-forget hello: the modal must close NOW, and a greeting that
      // needs a model call (or has to fall back) must never make `bots:create` slow.
      // `sendBotFirstGreeting` never throws and re-checks the bot before writing.
      void sendBotFirstGreeting(dataRoot, record).catch(() => {})
      return success(record)
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:update', async (e, params: unknown): Promise<Result<BotRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = UpdateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const prevBot = getBot(dataRoot, parsed.data.botId)
      const record = updateBot(dataRoot, parsed.data.botId, parsed.data.patch as UpdateBotInput)
      // Clearing the bot's default model change also clears the bot's main-chat
      // session override so the old per-session pick never masks the new default.
      if (parsed.data.patch.defaultModel !== undefined) {
        const prevModel = prevBot?.defaultModel ?? null
        const nextModel = record.defaultModel ?? null
        const changed =
          !prevModel || !nextModel
            ? prevModel !== nextModel
            : prevModel.providerId !== nextModel.providerId || prevModel.modelId !== nextModel.modelId
        if (changed) {
          const mainSid = record.id === 'default' ? 'main' : `main_${record.id}`
          try {
            setSessionModelOverride(mainSid, null)
          } catch {
            // best-effort: a missing session store must not fail the bot update
          }
        }
      }
      // #259 — keep the rail / sidebar live for updates made outside the modal.
      emitBotChangeEvent({ kind: 'profile', botId: record.id, action: 'bot.update' })
      return success(record)
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:delete', async (e, params: unknown): Promise<Result<DeleteBotResult>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = DeleteParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      // `default` fails closed inside the cascade too; reject it here FIRST so no
      // hook ever runs for the one bot we can never re-create.
      if (parsed.data.botId === DEFAULT_BOT_ID) {
        return failure('默认 Bot 不可删除', 'E_BOT_DEFAULT_IMMUTABLE')
      }
      assertSafeBotId(parsed.data.botId)
      const result = await deleteBot(dataRoot, parsed.data.botId, resolveDeps())
      if (!result.ok) return failure(result.error, result.fatiaoCode)
      // #259 — a delete outside the modal still has to leave the rail immediately.
      emitBotChangeEvent({ kind: 'profile', botId: parsed.data.botId, action: 'bot.delete' })
      return success(result)
    } catch (error) {
      return storeFailure(error)
    }
  })

  // #255 — the audit trail of every cross-bot mutation (ok / denied / error).
  // Read-only, newest-last, bounded; Activity renders it, nothing else writes it.
  ipcMain.handle('bots:audit', async (e, params: unknown): Promise<Result<BotAuditEntry[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = AuditParamsSchema.safeParse(params ?? {})
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      return success(readBotAuditEntries(dataRoot, parsed.data as BotAuditFilter))
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error), 'E_BOT_AUDIT')
    }
  })

  // #266 — Memory tab. The pack owns the markdown store; the host owns the
  // per-bot routing + validation, so the renderer never names a plugin method.
  ipcMain.handle('bots:memoryList', async (e, params: unknown): Promise<Result<HostMemorySnapshot>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = BotIdParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      return success(await listBotMemory(dataRoot, parsed.data.botId))
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:memoryAdd', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = MemoryAddParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await addBotMemory(
        dataRoot,
        parsed.data.botId,
        parsed.data.content,
        parsed.data.target as HostMemoryTarget | undefined,
      )
      emitBotChangeEvent({ kind: 'memory', botId: parsed.data.botId, action: 'bot.memory.add' })
      return success(result)
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:memoryRemove', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = MemoryRemoveParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await removeBotMemory(
        dataRoot,
        parsed.data.botId,
        parsed.data.target as HostMemoryTarget,
        parsed.data.content,
      )
      emitBotChangeEvent({ kind: 'memory', botId: parsed.data.botId, action: 'bot.memory.remove' })
      return success(result)
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:memoryUpdate', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = MemoryUpdateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      assertSafeBotId(parsed.data.botId)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await updateBotMemory(
        dataRoot,
        parsed.data.botId,
        parsed.data.target as HostMemoryTarget,
        parsed.data.oldContent,
        parsed.data.content,
      )
      emitBotChangeEvent({ kind: 'memory', botId: parsed.data.botId, action: 'bot.memory.update' })
      return success(result)
    } catch (error) {
      return memoryFailure(error, 'Failed to update memory')
    }
  })

  ipcMain.handle('bots:factsList', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = FactsListParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const { botId, query, search, status, category, origin, limit, offset } = parsed.data
      return success(
        await listBotFacts(dataRoot, botId, {
          query: query ?? search,
          status: status as 'active' | 'ended' | 'all' | undefined,
          category,
          origin,
          limit,
          offset,
        }),
      )
    } catch (error) {
      return memoryFailure(error, 'Failed to list facts')
    }
  })

  ipcMain.handle('bots:factsAdd', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = FactsAddParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await addBotFact(dataRoot, parsed.data.botId, parsed.data.input)
      const denied = mutationFailure(result, 'Failed to add fact')
      if (denied) return denied
      emitBotChangeEvent({ kind: 'memory', botId: parsed.data.botId, action: 'bot.fact.add' })
      return success(result)
    } catch (error) {
      return memoryFailure(error, 'Failed to add fact')
    }
  })

  ipcMain.handle('bots:factsUpdate', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = FactsUpdateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await updateBotFact(
        dataRoot,
        parsed.data.botId,
        parsed.data.factId,
        parsed.data.input,
      )
      const denied = mutationFailure(result, 'Failed to update fact')
      if (denied) return denied
      emitBotChangeEvent({ kind: 'memory', botId: parsed.data.botId, action: 'bot.fact.update' })
      return success(result)
    } catch (error) {
      return memoryFailure(error, 'Failed to update fact')
    }
  })

  ipcMain.handle('bots:factsForget', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = FactIdParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await forgetBotFact(dataRoot, parsed.data.botId, parsed.data.factId)
      const denied = mutationFailure(result, 'Failed to forget fact')
      if (denied) return denied
      emitBotChangeEvent({ kind: 'memory', botId: parsed.data.botId, action: 'bot.fact.forget' })
      return success(result)
    } catch (error) {
      return memoryFailure(error, 'Failed to forget fact')
    }
  })

  ipcMain.handle('bots:factsHistory', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = FactIdParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      return success(await getBotFactHistory(dataRoot, parsed.data.botId, parsed.data.factId))
    } catch (error) {
      return memoryFailure(error, 'Failed to load fact history')
    }
  })

  ipcMain.handle('bots:memoryConsolidationStatus', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = BotIdParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      return success(await getBotConsolidationStatus(dataRoot, parsed.data.botId))
    } catch (error) {
      return memoryFailure(error, 'Failed to load consolidation status')
    }
  })

  ipcMain.handle('bots:memoryConsolidationRun', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = BotIdParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await runBotConsolidation(dataRoot, parsed.data.botId)
      if (!result || result.ok === false) {
        const reason = result && 'reason' in result ? result.reason : 'consolidation failed'
        return memoryFailure(reason, 'Consolidation run failed')
      }
      emitBotChangeEvent({ kind: 'memory', botId: parsed.data.botId, action: 'bot.memory.consolidate' })
      return success(result)
    } catch (error) {
      return memoryFailure(error, 'Consolidation run failed')
    }
  })

  ipcMain.handle('bots:memorySuggestionResolve', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = MemorySuggestionResolveParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await resolveBotMemorySuggestion(
        dataRoot,
        parsed.data.botId,
        parsed.data.suggestionId,
        parsed.data.decision,
        parsed.data.opts,
      )
      const denied = mutationFailure(result, 'Failed to resolve suggestion')
      if (denied) return denied
      emitBotChangeEvent({
        kind: 'memory',
        botId: parsed.data.botId,
        action: 'bot.memory.suggestion.resolve',
      })
      return success(result)
    } catch (error) {
      return memoryFailure(error, 'Failed to resolve suggestion')
    }
  })

  // #266 — Schedule tab: view/edit/delete only. Creation stays in conversation.
  ipcMain.handle('bots:cronList', async (e, params: unknown): Promise<Result<BotCronJobView[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = BotIdParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      return success(await listBotCron(parsed.data.botId))
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:cronUpdate', async (e, params: unknown): Promise<Result<BotCronJobView>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = CronUpdateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const result = await updateBotCron(parsed.data.botId, parsed.data.id, parsed.data.patch)
      emitBotChangeEvent({ kind: 'cron', botId: parsed.data.botId, action: 'bot.cron.update' })
      return success(result)
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('bots:cronRemove', async (e, params: unknown): Promise<Result<boolean>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = CronRemoveParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const removed = await removeBotCron(parsed.data.botId, parsed.data.id)
      if (removed) emitBotChangeEvent({ kind: 'cron', botId: parsed.data.botId, action: 'bot.cron.remove' })
      return success(removed)
    } catch (error) {
      return storeFailure(error)
    }
  })

  // #120 — per-bot encrypted credential vault (metadata only on list/create/update;
  // reveal is a separate trusted renderer channel and never logs the secret).
  ipcMain.handle('bots:credentialsList', async (e, params: unknown): Promise<Result<BotCredentialMetadata[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = VaultBotParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const denied = vaultBotGuard(dataRoot, parsed.data.botId)
      if (denied) return denied
      return success(listBotCredentials(dataRoot, parsed.data.botId))
    } catch (error) {
      return credentialFailure(error)
    }
  })

  ipcMain.handle('bots:credentialsCreate', async (e, params: unknown): Promise<Result<BotCredentialMetadata>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = CredentialCreateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const denied = vaultBotGuard(dataRoot, parsed.data.botId)
      if (denied) return denied
      const created = createBotCredential(
        dataRoot,
        parsed.data.botId,
        parsed.data.input as BotCredentialCreateInput,
      )
      return success(created)
    } catch (error) {
      return credentialFailure(error)
    }
  })

  ipcMain.handle('bots:credentialsUpdate', async (e, params: unknown): Promise<Result<BotCredentialMetadata>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = CredentialUpdateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const denied = vaultBotGuard(dataRoot, parsed.data.botId)
      if (denied) return denied
      const updated = updateBotCredential(
        dataRoot,
        parsed.data.botId,
        parsed.data.id,
        parsed.data.patch as BotCredentialUpdateInput,
      )
      return success(updated)
    } catch (error) {
      return credentialFailure(error)
    }
  })

  ipcMain.handle('bots:credentialsDelete', async (e, params: unknown): Promise<Result<{ removed: boolean }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = VaultCredentialParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const denied = vaultBotGuard(dataRoot, parsed.data.botId)
      if (denied) return denied
      const removed = deleteBotCredential(dataRoot, parsed.data.botId, parsed.data.id)
      return success({ removed })
    } catch (error) {
      return credentialFailure(error)
    }
  })

  ipcMain.handle('bots:credentialsReveal', async (e, params: unknown): Promise<Result<{ secret: string }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = VaultCredentialParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const denied = vaultBotGuard(dataRoot, parsed.data.botId)
      if (denied) return denied
      const result = revealBotCredentialSecret(dataRoot, parsed.data.botId, parsed.data.id)
      if (!result.ok) return failure(result.error, 'E_BOT_CREDENTIAL')
      return success({ secret: result.secret })
    } catch (error) {
      return credentialFailure(error)
    }
  })
}
