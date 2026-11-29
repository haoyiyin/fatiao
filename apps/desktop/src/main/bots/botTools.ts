// bots/botTools.ts — cross-bot management as agent tools (#255).
//
// #248–#253 gave the host a real bot entity: a registry, per-bot memory /
// skills / sessions, external channels, group chats and an A2A bus. Every one of
// those was reachable from the RENDERER only. This module is the agent's half:
// any bot may inspect, create, configure and delete OTHER bots during a run.
//
// THE FIVE GUARDS — every mutating tool runs them in this order:
//
//   1. id safety        `assertSafeBotId` before any id becomes a path, and the
//                       target must exist in the registry
//   2. protected target `default` is immutable (E_BOT_DEFAULT_IMMUTABLE) and a
//                       bot may never delete itself (E_BOT_SELF_DELETE_FORBIDDEN)
//   3. approval         destructive actions need a human. An UNATTENDED run
//                       (cron fire, channel inbound) fails closed with
//                       E_BOT_APPROVAL_UNATTENDED — "allow because nobody
//                       objected" is exactly the silent delete this gate exists
//                       to prevent, and it is not a substitute for attendance
//   4. quota            per-run / short-window / global caps on creation
//                       (E_BOT_QUOTA_EXCEEDED); a recursive bot that spawns bots
//                       must hit a wall, not the disk
//   5. audit            one line per mutation — ok, denied AND error — in
//                       `<dataRoot>/bots/audit.jsonl`
//
// SECRETS. No tool here returns a channel token, a cookie or an API key. Channel
// rows are rebuilt from an explicit field allowlist and then pass through
// `channels/manager.ts#sanitize` (deny-by-key, recursive) — the same authority
// the renderer channel UI uses, so a NEW secret field is dropped rather than
// leaked. Free text (a soul) additionally has secret-SHAPED tokens redacted.
//
// ELECTRON-FREE. `botTools.selfcheck.mjs` drives this exact code under plain
// node. The three things that need the app — the delete cascade hooks, the
// automation pack's job store and the channel gateway — are injectable ports
// (`setBotToolPorts`) whose defaults resolve them lazily, so neither the module
// graph nor the selfcheck pays for them.

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { Observation, ToolDef } from '../tools/types'
import { register } from '../tools/registry'
import { getCurrentAgentRunId, getCurrentAgentSessionId } from '../agent/runContext'
import { isRunAttended } from '../agent/toolApproval'
import { deleteSessionDir, ensureSessionDir, listIndexEntries, sessionBotId } from '../session/store'
import { deleteSessionAssets } from '../artifact/store'
import { isMainChatId } from '../session/paths'
import { isSafeSlug, listSkills, removeSkill, setSkillEnabled, skillsRoot } from '../skillsStore'
import { summarizeSoul } from './a2a'
import { sanitize } from './channels/manager'
import {
  addGroupMember,
  createGroup,
  deleteGroup,
  getGroup,
  listGroups,
  removeGroupMember,
  updateGroup,
  type GroupRecord,
  type GroupRoutingMode,
} from './groups'
import {
  E_BOT_DEFAULT_IMMUTABLE,
  E_BOT_NOT_FOUND,
  deleteBot as cascadeDeleteBot,
  type DeleteBotDeps,
} from './lifecycle'
import {
  botDir,
  botMemoryDir,
  botSkillsDir,
  botsRootDir,
  createBot,
  getBot,
  listBots,
  updateBot,
} from './store'
import { DEFAULT_BOT_ID, assertSafeBotId, type BotRecord, type DeleteBotResult } from './types'

export { E_BOT_DEFAULT_IMMUTABLE, E_BOT_NOT_FOUND }

// ── Deterministic codes (the UI packs/tests map these, never the message) ────

export const E_BOT_APPROVAL_UNATTENDED = 'E_BOT_APPROVAL_UNATTENDED'
export const E_BOT_APPROVAL_DENIED = 'E_BOT_APPROVAL_DENIED'
export const E_BOT_SELF_DELETE_FORBIDDEN = 'E_BOT_SELF_DELETE_FORBIDDEN'
export const E_BOT_QUOTA_EXCEEDED = 'E_BOT_QUOTA_EXCEEDED'
export const E_BOT_MEMORY_REJECTED = 'E_BOT_MEMORY_REJECTED'
export const E_BOT_TOOL_INVALID = 'E_BOT_TOOL_INVALID'
export const E_BOT_TOOL_FAILED = 'E_BOT_TOOL_FAILED'
export const E_BOT_ACTION_UNKNOWN = 'E_BOT_ACTION_UNKNOWN'
export const E_BOT_PACK_MISSING = 'E_BOT_PACK_MISSING'

// ── Bounds ───────────────────────────────────────────────────────────────────

/** One run may create at most this many bots (recursion wall #1). */
export const MAX_BOTS_CREATED_PER_RUN = 3
/** …and the whole process at most this many per window (recursion wall #2). */
export const MAX_BOTS_CREATED_PER_WINDOW = 5
export const BOT_CREATE_WINDOW_MS = 60_000
/** …and the data root never holds more than this (recursion wall #3). */
export const MAX_TOTAL_BOTS = 32

export const BOT_SKILL_CONTENT_MAX_CHARS = 100_000
export const BOT_MEMORY_DEFAULT_TARGET = 'memory'
export const BOT_MEMORY_TARGETS = ['user', 'memory', 'failure'] as const
export const BOT_CLEAR_SESSIONS_DEFAULT_DAYS = 30

type MemoryTarget = (typeof BOT_MEMORY_TARGETS)[number]

// ── Call context ────────────────────────────────────────────────────────────

/**
 * Everything a bot tool needs to know about WHO is calling. Resolved from the
 * run context for agent calls; passed explicitly by the selfcheck, so the tests
 * exercise the same code the model does.
 */
export interface BotToolCtx {
  dataRoot: string
  /** The bot whose run is calling. Never the target of a self-delete. */
  callerBotId: string
  runId?: string
  /**
   * Run attendance. Omitted ⇒ derived from `isRunAttended(runId)` (fail-closed:
   * an unknown run is unattended).
   */
  attended?: boolean
}

export class BotToolError extends Error {
  readonly fatiaoCode: string
  constructor(fatiaoCode: string, message: string) {
    super(message)
    this.name = 'BotToolError'
    this.fatiaoCode = fatiaoCode
  }
}

// ── Secret boundary ─────────────────────────────────────────────────────────

/**
 * Secret-SHAPED tokens inside free text (a soul, a memory entry, a goal).
 * Mirrors `a2a.ts`'s redaction so the same key is redacted the same way on both
 * cross-bot paths. Values, never keys: `stripSecrets` handles the key side.
 */
const SECRET_LIKE =
  /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g

export function redactSecretText(text: string): string {
  return String(text ?? '').replace(SECRET_LIKE, '[redacted]')
}

/**
 * Deep copy with every secret-looking KEY removed (`token`, `cookie`,
 * `apiKey`, `password`, …). `channels/manager.ts#sanitize` is the one authority
 * for that judgement — this is only the bot-tool entry point to it.
 */
export function stripSecrets(value: unknown): unknown {
  return sanitize(value)
}

// ── Audit trail ─────────────────────────────────────────────────────────────

export const BOT_AUDIT_FILE_NAME = 'audit.jsonl'
export const BOT_AUDIT_KEEP_ROWS = 2_000
const AUDIT_FILE_MAX_BYTES = 1024 * 1024

export type BotAuditOutcome = 'ok' | 'denied' | 'error'

export interface BotAuditEntry {
  id: string
  callerBotId: string
  targetBotId: string
  action: string
  toolName: string
  outcome: BotAuditOutcome
  errorCode?: string
  summary: string
  createdAt: number
}

export interface BotAuditFilter {
  botId?: string
  callerBotId?: string
  action?: string
  outcome?: BotAuditOutcome
  limit?: number
}

export function botAuditPath(dataRoot: string): string {
  return join(botsRootDir(dataRoot), BOT_AUDIT_FILE_NAME)
}

function compactAuditIfHuge(file: string): void {
  try {
    if (statSync(file).size <= AUDIT_FILE_MAX_BYTES) return
    const rows = readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim() !== '')
    writeFileSync(file, `${rows.slice(-BOT_AUDIT_KEEP_ROWS).join('\n')}\n`, { encoding: 'utf-8', mode: 0o600 })
  } catch {
    /* compaction is housekeeping — never fail a tool call over it */
  }
}

/** Append one audit row. Never throws: the mutation already happened. */
export function appendBotAuditEntry(
  dataRoot: string,
  entry: Omit<BotAuditEntry, 'id' | 'createdAt'> & { createdAt?: number },
): BotAuditEntry {
  const row: BotAuditEntry = {
    id: randomUUID(),
    callerBotId: entry.callerBotId,
    targetBotId: entry.targetBotId,
    action: entry.action,
    toolName: entry.toolName,
    outcome: entry.outcome,
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    summary: String(entry.summary ?? '').slice(0, 400),
    createdAt: entry.createdAt ?? Date.now(),
  }
  try {
    const file = botAuditPath(dataRoot)
    mkdirSync(botsRootDir(dataRoot), { recursive: true })
    compactAuditIfHuge(file)
    appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf-8', mode: 0o600 })
  } catch (error) {
    console.error('[bots] failed to append audit row:', error instanceof Error ? error.message : error)
  }
  return row
}

/** Newest-last. A torn line is skipped, never a crash. */
export function readBotAuditEntries(dataRoot: string, filter: BotAuditFilter = {}): BotAuditEntry[] {
  const limit = Math.max(1, Math.min(filter.limit ?? 200, BOT_AUDIT_KEEP_ROWS))
  let text = ''
  try {
    text = readFileSync(botAuditPath(dataRoot), 'utf-8')
  } catch {
    return []
  }
  const rows: BotAuditEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let parsed: BotAuditEntry
    try {
      parsed = JSON.parse(line) as BotAuditEntry
    } catch {
      continue
    }
    if (!parsed || typeof parsed.id !== 'string') continue
    if (filter.botId && parsed.callerBotId !== filter.botId && parsed.targetBotId !== filter.botId) continue
    if (filter.callerBotId && parsed.callerBotId !== filter.callerBotId) continue
    if (filter.action && parsed.action !== filter.action) continue
    if (filter.outcome && parsed.outcome !== filter.outcome) continue
    rows.push(parsed)
  }
  return rows.slice(-limit)
}

// ── Live UI sync ────────────────────────────────────────────────────────────

export type BotChangeKind = 'profile' | 'skills' | 'memory' | 'cron' | 'channels' | 'groups' | 'sessions'

export interface BotChangeEvent {
  kind: BotChangeKind
  botId?: string
  action: string
  ts: number
}

export type BotChangeBroadcaster = (event: BotChangeEvent) => void

let broadcaster: BotChangeBroadcaster | null = null

/** Install the host broadcaster (renderer `bots:changed`) or detach with null. */
export function setBotChangeBroadcaster(fn: BotChangeBroadcaster | null): void {
  broadcaster = fn
}

/** Emit one change event. A broken broadcaster must never fail a mutation. */
export function emitBotChangeEvent(event: { kind: BotChangeKind; botId?: string; action: string }): BotChangeEvent {
  const payload: BotChangeEvent = { kind: event.kind, action: event.action, ts: Date.now(), ...(event.botId ? { botId: event.botId } : {}) }
  try {
    broadcaster?.(payload)
  } catch (error) {
    console.error('[bots] change broadcaster failed:', error instanceof Error ? error.message : error)
  }
  return payload
}

// ── Approval gate ───────────────────────────────────────────────────────────

export interface BotApprovalRequest {
  toolName: string
  action: string
  callerBotId: string
  targetBotId: string
  /** One human sentence naming the affected resources. */
  summary: string
  runId?: string
}

export interface BotApprovalDecision {
  approved: boolean
  reason?: string
}

export type BotApprovalGate = (req: BotApprovalRequest) => BotApprovalDecision | Promise<BotApprovalDecision>

/** Destructive / high-impact actions. Everything else is reversible config. */
export const DESTRUCTIVE_BOT_ACTIONS: ReadonlySet<string> = new Set([
  'bot.delete',
  'bot.memory.clear',
  'bot.channels.unbind',
  'bot.sessions_groups.clear_inactive_sessions',
  'bot.sessions_groups.group_delete',
])

let approvalGate: BotApprovalGate | null = null

/** Replace the human gate (host: native confirm dialog; tests: a stub). */
export function setBotApprovalGate(gate: BotApprovalGate | null): void {
  approvalGate = gate
}

/**
 * The default gate: one native confirm dialog on the main window. Loaded lazily
 * so this module stays electron-free; if Electron is absent (plain node, a
 * headless seat) the answer is DENY, never allow.
 */
const dialogApprovalGate: BotApprovalGate = async (req) => {
  try {
    const electron = await import('electron')
    const dialog = (electron as unknown as { dialog?: { showMessageBox: (opts: unknown) => Promise<{ response: number }> } }).dialog
    if (!dialog) return { approved: false, reason: 'no dialog available' }
    const result = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Cancel', 'Allow'],
      defaultId: 0,
      cancelId: 0,
      title: 'Bot',
      message: req.summary,
      detail: `${req.callerBotId} → ${req.targetBotId}\n${req.action}`,
    })
    return result.response === 1 ? { approved: true } : { approved: false, reason: 'denied by the user' }
  } catch {
    return { approved: false, reason: 'approval dialog unavailable' }
  }
}

function isAttended(ctx: BotToolCtx): boolean {
  return typeof ctx.attended === 'boolean' ? ctx.attended : isRunAttended(ctx.runId)
}

/**
 * The one approval entry point (`confirmDestructiveAction`).
 *
 * Attendance is checked FIRST and independently of the gate: an unattended run
 * has nobody to answer the dialog, and a gate that "auto-approves when nobody
 * is watching" is the failure mode this code exists to prevent.
 */
export async function confirmDestructiveAction(
  ctx: BotToolCtx,
  req: Omit<BotApprovalRequest, 'callerBotId' | 'runId'>,
): Promise<void> {
  if (!isAttended(ctx)) {
    throw new BotToolError(
      E_BOT_APPROVAL_UNATTENDED,
      `${req.action} needs a human: this run is unattended (cron / channel inbound), so destructive bot actions are refused`,
    )
  }
  const gate = approvalGate ?? dialogApprovalGate
  let decision: BotApprovalDecision
  try {
    decision = await gate({ ...req, callerBotId: ctx.callerBotId, ...(ctx.runId ? { runId: ctx.runId } : {}) })
  } catch (error) {
    throw new BotToolError(
      E_BOT_APPROVAL_DENIED,
      `${req.action} refused: the approval gate failed (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  if (decision?.approved !== true) {
    throw new BotToolError(E_BOT_APPROVAL_DENIED, `${req.action} refused: ${decision?.reason ?? 'not approved'}`)
  }
}

// ── Injectable host ports ───────────────────────────────────────────────────

export interface BotCronJobView {
  id: string
  botId: string
  name?: string
  goal?: string
  targetSession?: 'main' | 'new'
  schedule?: unknown
  enabled: boolean
  lastRunAt?: number | null
  lastStatus?: string | null
}

/** The automation pack's job store (`pluginJobs.json`), one row per cron job. */
export interface BotCronPort {
  list(botId: string): Promise<BotCronJobView[]>
  get(id: string): Promise<BotCronJobView | null>
  create(input: Record<string, unknown>): Promise<BotCronJobView>
  update(id: string, patch: Record<string, unknown>): Promise<BotCronJobView | null>
  setEnabled(id: string, enabled: boolean): Promise<BotCronJobView | null>
  trigger(id: string): Promise<unknown>
  remove(id: string): Promise<boolean>
}

export interface BotChannelAccountView {
  id: string
  label: string
  enabled: boolean
  connected: boolean
  state: string
  brand: string
}

export interface BotChannelSummary {
  bound: boolean
  channel: string
  accountId: string
  enabled: boolean
  connected: boolean
  accountCount: number
  accounts: BotChannelAccountView[]
}

export interface BotChannelsPort {
  status(botId: string): Promise<BotChannelSummary>
  unbind(botId: string): Promise<unknown>
}

export interface BotToolPorts {
  /** Ordered cascade deletion (`lifecycle.deleteBot` + the real hooks). */
  deleteBot?: (dataRoot: string, botId: string) => Promise<DeleteBotResult>
  cron?: BotCronPort
  channels?: BotChannelsPort
}

let ports: BotToolPorts = {}

/** Merge host ports. Additive: a host that only wires cron leaves the rest live. */
export function setBotToolPorts(patch: BotToolPorts): void {
  ports = { ...ports, ...patch }
}

export function getBotToolPorts(): Readonly<BotToolPorts> {
  return ports
}

/** The real cascade: `DELETE_BOT_STEPS` order with the host hooks (#249–#251). */
async function defaultDeleteBot(dataRoot: string, botId: string): Promise<DeleteBotResult> {
  const hooks = await import('./hooks')
  const deps: DeleteBotDeps = {
    cancelRuns: async (id) => {
      hooks.cancelBotRuns(id)
    },
    stopCronJobs: (id) => hooks.stopCronJobs(id),
    disconnectChannels: (id) => hooks.disconnectChannels(id),
    deleteSessions: async (id) => {
      await hooks.deleteBotSessions(id, dataRoot)
    },
    cleanupSearchAndArtifacts: (id) => hooks.cleanupBotSearchAndArtifacts(id),
  }
  return cascadeDeleteBot(dataRoot, botId, deps)
}

async function callAutomation(name: string, args: unknown): Promise<unknown> {
  const { invokePluginService } = await import('../plugins/hostBridge')
  return invokePluginService('automation', name, args)
}

function cronJobView(raw: unknown): BotCronJobView | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  if (typeof row.id !== 'string') return null
  const botId = typeof row.botId === 'string' && row.botId ? row.botId : DEFAULT_BOT_ID
  const targetSession = row.targetSession === 'new' ? 'new' : row.targetSession === 'main' ? 'main' : undefined
  return {
    id: row.id,
    botId,
    ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
    ...(typeof row.goal === 'string' ? { goal: row.goal } : {}),
    ...(targetSession ? { targetSession } : {}),
    ...(row.schedule !== undefined ? { schedule: row.schedule } : {}),
    enabled: row.enabled === true,
    lastRunAt: typeof row.lastRunAt === 'number' ? row.lastRunAt : null,
    lastStatus: typeof row.lastStatus === 'string' ? row.lastStatus : null,
  }
}

/** Host-created cron rows belong to the pack that fires them. */
const HOST_CRON_OWNER_SLUG = 'automation'

const automationCronPort: BotCronPort = {
  async list(botId) {
    const rows = await callAutomation('listPluginJobs', { botId })
    if (!Array.isArray(rows)) return []
    const out: BotCronJobView[] = []
    for (const raw of rows) {
      const view = cronJobView(raw)
      if (view && view.botId === botId) out.push(view)
    }
    return out
  },
  async get(id) {
    return cronJobView(await callAutomation('getPluginJob', { id }))
  },
  async create(input) {
    const job = await callAutomation('upsertPluginJob', { kind: 'agent', pluginSlug: HOST_CRON_OWNER_SLUG, ...input })
    const view = cronJobView(job)
    if (!view) throw new BotToolError(E_BOT_TOOL_FAILED, 'the automation pack returned no job row')
    return view
  },
  async update(id, patch) {
    return cronJobView(await callAutomation('patchPluginJob', { id, patch }))
  },
  async setEnabled(id, enabled) {
    return cronJobView(await callAutomation('setJobEnabled', { id, enabled }))
  },
  async trigger(id) {
    return callAutomation('runJobNow', { id })
  },
  async remove(id) {
    const result = await callAutomation('removePluginJob', { id })
    return result === true
  },
}

/** Rebuild one channel row from an EXPLICIT field list — never a spread. */
function channelSummary(raw: unknown): BotChannelSummary {
  const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const accounts = Array.isArray(row.accounts) ? (row.accounts as unknown[]) : []
  const out: BotChannelAccountView[] = []
  for (const account of accounts) {
    if (!account || typeof account !== 'object') continue
    const a = stripSecrets(account) as Record<string, unknown>
    out.push({
      id: typeof a.id === 'string' ? a.id : '',
      label: typeof a.label === 'string' ? a.label : '',
      enabled: a.enabled === true,
      connected: a.connected === true,
      state: typeof a.state === 'string' ? a.state : '',
      brand: typeof a.brand === 'string' ? a.brand : '',
    })
  }
  return {
    bound: row.bound === true,
    channel: typeof row.channel === 'string' ? row.channel : '',
    accountId: typeof row.accountId === 'string' ? row.accountId : '',
    enabled: row.enabled === true,
    connected: row.connected === true,
    accountCount: out.length,
    accounts: out,
  }
}

const managerChannelsPort: BotChannelsPort = {
  async status(botId) {
    const manager = await import('./channels/manager')
    return channelSummary(manager.channelStatusForBot(botId))
  },
  async unbind(botId) {
    const manager = await import('./channels/manager')
    const result = await manager.unbindBotChannel(botId)
    return stripSecrets(result)
  },
}

function cronPort(): BotCronPort {
  return ports.cron ?? automationCronPort
}

/** The live cron store seam (host IPC uses the same port as `bot.cron`). */
export function getBotCronPort(): BotCronPort {
  return cronPort()
}

function channelsPort(): BotChannelsPort {
  return ports.channels ?? managerChannelsPort
}

// ── Runtime state (quotas) ──────────────────────────────────────────────────

const createdPerRun = new Map<string, number>()
let createWindow: number[] = []

/** Test seam: forget per-run counters and the rolling create window. */
export function __resetBotToolState(): void {
  createdPerRun.clear()
  createWindow = []
}

function assertCreateQuota(dataRoot: string, runId: string | undefined): void {
  const runKey = runId ?? 'no-run'
  const perRun = createdPerRun.get(runKey) ?? 0
  if (perRun >= MAX_BOTS_CREATED_PER_RUN) {
    throw new BotToolError(E_BOT_QUOTA_EXCEEDED, `at most ${MAX_BOTS_CREATED_PER_RUN} bots may be created in one run`)
  }
  const now = Date.now()
  createWindow = createWindow.filter((ts) => now - ts < BOT_CREATE_WINDOW_MS)
  if (createWindow.length >= MAX_BOTS_CREATED_PER_WINDOW) {
    throw new BotToolError(
      E_BOT_QUOTA_EXCEEDED,
      `at most ${MAX_BOTS_CREATED_PER_WINDOW} bots may be created per ${Math.round(BOT_CREATE_WINDOW_MS / 1000)}s`,
    )
  }
  if (listBots(dataRoot).length >= MAX_TOTAL_BOTS) {
    throw new BotToolError(E_BOT_QUOTA_EXCEEDED, `at most ${MAX_TOTAL_BOTS} bots are supported`)
  }
}

function noteBotCreated(runId: string | undefined): void {
  const runKey = runId ?? 'no-run'
  createdPerRun.set(runKey, (createdPerRun.get(runKey) ?? 0) + 1)
  createWindow.push(Date.now())
}

// ── Shared helpers ──────────────────────────────────────────────────────────

/** User-supplied id → a typed refusal (`E_BOT_TOOL_INVALID`), not a bare throw. */
function safeBotId(id: string): string {
  try {
    return assertSafeBotId(id)
  } catch (error) {
    throw new BotToolError(E_BOT_TOOL_INVALID, error instanceof Error ? error.message : String(error))
  }
}

async function requireBot(dataRoot: string, botId: string): Promise<BotRecord> {
  const id = safeBotId(botId)
  const bot = getBot(dataRoot, id)
  if (!bot) throw new BotToolError(E_BOT_NOT_FOUND, `bot "${id}" does not exist`)
  return bot
}

function materializeBotDirs(dataRoot: string, botId: string): void {
  for (const dir of [botDir(dataRoot, botId), botMemoryDir(dataRoot, botId), botSkillsDir(dataRoot, botId)]) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* best-effort: the registry row already exists */
    }
  }
}

/** One-line profile card: no secrets, no full soul. */
export interface BotListRow {
  id: string
  name: string
  avatar?: string
  soulSummary: string
  defaultModel: { providerId: string; modelId: string } | null
  skills: { count: number; names: string[] }
  cron: { count: number; names: string[]; available: boolean }
  channels: BotChannelSummary
  groups: { id: string; name: string }[]
}

export interface BotDetail extends BotListRow {
  soul: string
  createdAt: number
  updatedAt: number
  skillsDetailed: { slug: string; name: string; description?: string; enabled: boolean }[]
  cronJobs: BotCronJobView[]
}

async function summariseCron(botId: string): Promise<{ jobs: BotCronJobView[]; available: boolean }> {
  try {
    return { jobs: await cronPort().list(botId), available: true }
  } catch {
    // A disabled / not-yet-loaded automation pack is not an error: the bot has
    // no scheduled work, and saying so honestly beats failing the listing.
    return { jobs: [], available: false }
  }
}

async function summariseChannels(botId: string): Promise<BotChannelSummary> {
  try {
    return await channelsPort().status(botId)
  } catch {
    return { bound: false, channel: '', accountId: '', enabled: false, connected: false, accountCount: 0, accounts: [] }
  }
}

function groupsOf(dataRoot: string, botId: string): { id: string; name: string }[] {
  try {
    return listGroups(dataRoot)
      .filter((group) => group.memberBotIds.includes(botId))
      .map((group) => ({ id: group.id, name: group.name }))
  } catch {
    return []
  }
}

function skillRows(dataRoot: string, botId: string): { slug: string; name: string; description?: string; enabled: boolean }[] {
  try {
    return listSkills(dataRoot, botId).map((row) => ({
      slug: row.slug,
      name: row.name,
      ...(row.description ? { description: row.description } : {}),
      enabled: row.enabled,
    }))
  } catch {
    return []
  }
}

async function botListRowFor(dataRoot: string, bot: BotRecord): Promise<BotListRow> {
  const skills = skillRows(dataRoot, bot.id)
  const cron = await summariseCron(bot.id)
  const row: BotListRow = {
    id: bot.id,
    name: bot.name,
    // A LIST row gets the FIRST LINE only: the full folded soul of a short soul
    // is still the soul, and a peer list does not need the persona body.
    soulSummary: summarizeSoul(String(bot.soul ?? '').split('\n')[0]),
    defaultModel: bot.defaultModel ?? null,
    skills: { count: skills.length, names: skills.slice(0, 50).map((s) => s.slug) },
    cron: { count: cron.jobs.length, names: cron.jobs.slice(0, 50).map((j) => j.name ?? j.id), available: cron.available },
    channels: await summariseChannels(bot.id),
    groups: groupsOf(dataRoot, bot.id),
  }
  if (bot.avatar) row.avatar = bot.avatar
  return row
}

/** Mutations funnel through here: audit ok/deny/error + one live change event. */
async function mutate<T>(
  ctx: BotToolCtx,
  meta: { toolName: string; action: string; targetBotId: string; summary: string; kind: BotChangeKind },
  body: () => Promise<T> | T,
): Promise<T> {
  try {
    const value = await body()
    appendBotAuditEntry(ctx.dataRoot, {
      callerBotId: ctx.callerBotId,
      targetBotId: meta.targetBotId,
      action: meta.action,
      toolName: meta.toolName,
      outcome: 'ok',
      summary: meta.summary,
    })
    emitBotChangeEvent({ kind: meta.kind, botId: meta.targetBotId, action: meta.action })
    return value
  } catch (error) {
    const code = error instanceof BotToolError ? error.fatiaoCode : undefined
    appendBotAuditEntry(ctx.dataRoot, {
      callerBotId: ctx.callerBotId,
      targetBotId: meta.targetBotId,
      action: meta.action,
      toolName: meta.toolName,
      outcome: code === E_BOT_APPROVAL_DENIED || code === E_BOT_APPROVAL_UNATTENDED ? 'denied' : 'error',
      ...(code ? { errorCode: code } : {}),
      summary: meta.summary,
    })
    throw error
  }
}

// ── Memory pack (the pack owns the store; the host never re-implements it) ───

interface MemoryPackModules {
  addMemoryEntry: (dir: string, target: MemoryTarget, content: string, opts?: unknown) => { ok: boolean; reason?: string; message?: string }
  listMemoryEntries: (dir: string) => { entries: { target: MemoryTarget; content: string; preview: string }[]; counts: Record<MemoryTarget, number> }
  removeMemoryEntry: (dir: string, target: MemoryTarget, content: string) => { removed: boolean }
  replaceMemoryEntry: (dir: string, target: MemoryTarget, content: string, newText: string) => unknown
  rewriteMemoryTarget: (dir: string, target: MemoryTarget, entries: string[]) => number
  scanMemoryContent: (text: string) => { ok: boolean; reason?: string }
}

const packModuleCache = new Map<string, Promise<MemoryPackModules>>()

function packRootCandidates(): string[] {
  const out: string[] = []
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (typeof resourcesPath === 'string' && resourcesPath) out.push(join(resourcesPath, 'plugins'))
  // Dev checkout: the pack ships at `apps/desktop/resources/plugins`, and a run
  // may start from that directory, the repo root or a built `out/main`.
  let cur = resolve(process.cwd())
  for (let i = 0; i < 6; i += 1) {
    out.push(join(cur, 'resources', 'plugins'))
    out.push(join(cur, 'apps', 'desktop', 'resources', 'plugins'))
    const parent = resolve(cur, '..')
    if (parent === cur) break
    cur = parent
  }
  return out
}

async function memoryPack(dataRoot: string): Promise<MemoryPackModules> {
  const installed = join(dataRoot, 'agent', 'plugins', 'memory')
  const candidates = [installed, ...packRootCandidates().map((root) => join(root, 'memory'))]
  const dir = candidates.find((candidate) => existsSync(join(candidate, 'memoryStore.js')))
  if (!dir) throw new BotToolError(E_BOT_PACK_MISSING, 'the memory pack is not installed in this data root')
  let pending = packModuleCache.get(dir)
  if (!pending) {
    pending = (async () => {
      const store = (await import(pathToFileURL(join(dir, 'memoryStore.js')).href)) as Record<string, unknown>
      const scanner = (await import(pathToFileURL(join(dir, 'contentScanner.js')).href)) as Record<string, unknown>
      return { ...store, scanMemoryContent: scanner.scanMemoryContent } as unknown as MemoryPackModules
    })()
    packModuleCache.set(dir, pending)
  }
  return pending
}

/**
 * The bot's memory directory. Mirrors `memoryStore.js#memoryDirForBot`:
 * `default` keeps the pack's pre-#250 data dir, every other bot owns
 * `<dataRoot>/bots/<id>/memory`. A botId becomes a path in exactly two places —
 * here and `botMemoryDir` — and both validate it.
 */
export function botMemoryStoreDir(dataRoot: string, botId: string): string {
  const id = assertSafeBotId(botId)
  if (id === DEFAULT_BOT_ID) return join(resolve(dataRoot), 'agent', 'plugins', 'memory', 'data')
  return botMemoryDir(dataRoot, id)
}

function memoryTarget(value: unknown): MemoryTarget {
  if (value === undefined || value === null || value === '') return BOT_MEMORY_DEFAULT_TARGET
  if (typeof value !== 'string' || !BOT_MEMORY_TARGETS.includes(value as MemoryTarget)) {
    throw new BotToolError(E_BOT_TOOL_INVALID, `target must be one of: ${BOT_MEMORY_TARGETS.join(', ')}`)
  }
  return value as MemoryTarget
}

function assertMemoryContent(pack: MemoryPackModules, text: unknown, field: string): string {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new BotToolError(E_BOT_TOOL_INVALID, `${field} must be a non-empty string`)
  }
  const verdict = pack.scanMemoryContent(text)
  if (!verdict.ok) {
    throw new BotToolError(E_BOT_MEMORY_REJECTED, `${field} refused by the memory scanner: ${verdict.reason ?? 'unsafe content'}`)
  }
  return text
}

// ── Skills (per-bot directory, one writer for create + update) ──────────────

function skillFrontmatter(name: string, description?: string): string {
  const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()
  const lines = ['---', `name: ${oneLine(name)}`]
  if (description && description.trim()) lines.push(`description: ${oneLine(description)}`)
  lines.push('---', '')
  return `${lines.join('\n')}\n`
}

function writeSkillMarkdown(
  dataRoot: string,
  botId: string,
  slug: string,
  body: string,
  name: string,
  description?: string,
): string {
  if (!isSafeSlug(slug)) throw new BotToolError(E_BOT_TOOL_INVALID, `slug must look like "my-skill" (got "${slug}")`)
  if (typeof body !== 'string' || body.trim() === '') {
    throw new BotToolError(E_BOT_TOOL_INVALID, 'content must be a non-empty markdown string')
  }
  if (body.length > BOT_SKILL_CONTENT_MAX_CHARS) {
    throw new BotToolError(E_BOT_TOOL_INVALID, `content is longer than ${BOT_SKILL_CONTENT_MAX_CHARS} characters`)
  }
  const dir = join(skillsRoot(dataRoot, botId), slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `${skillFrontmatter(name, description)}${body.trim()}\n`, 'utf-8')
  return dir
}

// ── Sessions ────────────────────────────────────────────────────────────────

function newSessionId(): string {
  return `s-${Date.now().toString(36)}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
}

/** Last activity we can prove for a row: first message, else creation. */
function lastActivityOf(entry: { firstMessageAt?: number; createdAt?: number }): number {
  return entry.firstMessageAt ?? entry.createdAt ?? 0
}

// ── Argument schemas ────────────────────────────────────────────────────────

const BotIdSchema = z.string().min(1).max(64)
const ModelSchema = z
  .object({ providerId: z.string().min(1).max(128), modelId: z.string().min(1).max(256) })
  .strict()

const ListArgsSchema = z.object({}).strict()

const GetArgsSchema = z.object({ botId: BotIdSchema }).strict()

const CreateArgsSchema = z
  .object({
    name: z.string().min(1).max(64),
    soul: z.string().max(32_768).optional(),
    avatar: z.string().max(4096).optional(),
    defaultModel: ModelSchema.nullable().optional(),
  })
  .strict()

const UpdateArgsSchema = z
  .object({
    botId: BotIdSchema,
    name: z.string().min(1).max(64).optional(),
    soul: z.string().max(32_768).nullable().optional(),
    avatar: z.string().max(4096).nullable().optional(),
    defaultModel: ModelSchema.nullable().optional(),
  })
  .strict()

const DeleteArgsSchema = z.object({ botId: BotIdSchema }).strict()

const SkillsArgsSchema = z
  .object({
    botId: BotIdSchema,
    action: z.enum(['list', 'create', 'update', 'set_enabled', 'remove']),
    slug: z.string().min(1).max(64).optional(),
    name: z.string().min(1).max(64).optional(),
    description: z.string().max(1024).optional(),
    content: z.string().max(BOT_SKILL_CONTENT_MAX_CHARS).optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

const MemoryArgsSchema = z
  .object({
    botId: BotIdSchema,
    action: z.enum(['list', 'add', 'update', 'delete', 'clear']),
    target: z.enum(BOT_MEMORY_TARGETS).optional(),
    content: z.string().min(1).max(64_000).optional(),
    oldText: z.string().min(1).max(64_000).optional(),
    newText: z.string().min(1).max(64_000).optional(),
  })
  .strict()

const ScheduleSchema = z
  .object({ kind: z.enum(['interval', 'daily', 'once', 'weekly']) })
  .passthrough()

const CronArgsSchema = z
  .object({
    botId: BotIdSchema,
    action: z.enum(['list', 'create', 'update', 'set_enabled', 'trigger', 'delete']),
    id: z.string().min(1).max(128).optional(),
    name: z.string().min(1).max(64).optional(),
    goal: z.string().min(1).max(8000).optional(),
    schedule: ScheduleSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

const ChannelsArgsSchema = z
  .object({ botId: BotIdSchema, action: z.enum(['status', 'unbind']) })
  .strict()

const SessionsGroupsArgsSchema = z
  .object({
    botId: BotIdSchema,
    action: z.enum([
      'create_session',
      'clear_inactive_sessions',
      'group_create',
      'group_add_member',
      'group_remove_member',
      'group_update',
      'group_delete',
    ]),
    title: z.string().min(1).max(200).optional(),
    olderThanDays: z.number().int().min(1).max(3650).optional(),
    groupId: z.string().min(1).max(64).optional(),
    memberBotId: z.string().min(1).max(64).optional(),
    memberBotIds: z.array(z.string().min(1).max(64)).max(32).optional(),
    name: z.string().min(1).max(64).optional(),
    routingMode: z.enum(['mention', 'auto']).optional(),
  })
  .strict()

function requireArg<T>(value: T | undefined, field: string): T {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    throw new BotToolError(E_BOT_TOOL_INVALID, `${field} is required for this action`)
  }
  return value
}

function unknownAction(toolName: string, action: string): never {
  throw new BotToolError(E_BOT_ACTION_UNKNOWN, `${toolName}: unknown action "${action}"`)
}

function groupArg(args: { groupId?: string }): string {
  return requireArg(args.groupId, 'groupId')
}

/**
 * Scope guard for group actions: the target bot must already be a member —
 * with two deliberate exceptions so a bot can join or leave a group it was
 * just told about (add itself / remove itself). Everything else is out of scope.
 */
function assertGroupScope(group: GroupRecord, botId: string, action: string, memberId: string): void {
  if (group.memberBotIds.includes(botId)) return
  const joinsSelf = action === 'group_add_member' && memberId === botId
  const leavesSelf = action === 'group_remove_member' && memberId === botId
  if (joinsSelf || leavesSelf) return
  throw new BotToolError(
    E_BOT_TOOL_INVALID,
    `group "${group.id}" is out of scope for bot "${botId}": it is not a member`,
  )
}

// ── Lifecycle + profile ops ─────────────────────────────────────────────────

async function opList(ctx: BotToolCtx): Promise<{ bots: BotListRow[] }> {
  const rows: BotListRow[] = []
  for (const bot of listBots(ctx.dataRoot)) rows.push(await botListRowFor(ctx.dataRoot, bot))
  return { bots: rows }
}

async function opGet(ctx: BotToolCtx, args: z.infer<typeof GetArgsSchema>): Promise<BotDetail> {
  const bot = await requireBot(ctx.dataRoot, args.botId)
  const base = await botListRowFor(ctx.dataRoot, bot)
  const cron = await summariseCron(bot.id)
  return {
    ...base,
    soul: redactSecretText(bot.soul ?? ''),
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
    skillsDetailed: skillRows(ctx.dataRoot, bot.id),
    cronJobs: cron.jobs,
  }
}

async function opCreate(ctx: BotToolCtx, args: z.infer<typeof CreateArgsSchema>): Promise<{ ok: true; botId: string; bot: BotListRow }> {
  assertCreateQuota(ctx.dataRoot, ctx.runId)
  // The audit row and the `bots:changed` event must name the CREATED bot, not the
  // placeholder — `mutate` reads the id after the body has run.
  const meta = {
    toolName: 'bot.create',
    action: 'bot.create',
    targetBotId: 'new',
    summary: `create bot "${args.name}"`,
    kind: 'profile' as BotChangeKind,
  }
  const bot = await mutate(ctx, meta, () => {
    const record = createBot(ctx.dataRoot, {
      name: args.name,
      ...(args.soul !== undefined ? { soul: args.soul } : {}),
      ...(args.avatar !== undefined ? { avatar: args.avatar } : {}),
      ...(args.defaultModel !== undefined ? { defaultModel: args.defaultModel } : {}),
    })
    materializeBotDirs(ctx.dataRoot, record.id)
    noteBotCreated(ctx.runId)
    meta.targetBotId = record.id
    return record
    },
  )
  return { ok: true, botId: bot.id, bot: await botListRowFor(ctx.dataRoot, bot) }
}

async function opUpdate(ctx: BotToolCtx, args: z.infer<typeof UpdateArgsSchema>): Promise<{ ok: true; bot: BotDetail }> {
  const target = await requireBot(ctx.dataRoot, args.botId)
  const patch: Record<string, unknown> = {}
  if (args.name !== undefined) patch.name = args.name
  if (args.soul !== undefined) patch.soul = args.soul
  if (args.avatar !== undefined) patch.avatar = args.avatar
  if (args.defaultModel !== undefined) patch.defaultModel = args.defaultModel
  if (Object.keys(patch).length === 0) {
    throw new BotToolError(E_BOT_TOOL_INVALID, 'bot.update needs at least one of: name, soul, avatar, defaultModel')
  }
  await mutate(
    ctx,
    {
      toolName: 'bot.update',
      action: 'bot.update',
      targetBotId: target.id,
      summary: `update bot "${target.name}" (${Object.keys(patch).join(', ')})`,
      kind: 'profile',
    },
    () => updateBot(ctx.dataRoot, target.id, patch),
  )
  return { ok: true, bot: await opGet(ctx, { botId: target.id }) }
}

async function opDelete(ctx: BotToolCtx, args: z.infer<typeof DeleteArgsSchema>): Promise<DeleteBotResult> {
  const targetBotId = safeBotId(args.botId)
  // Guard order is the spec: protected targets are refused BEFORE any prompt or
  // hook runs, so a refused delete cannot ask the user for permission first.
  if (targetBotId === DEFAULT_BOT_ID) {
    throw new BotToolError(E_BOT_DEFAULT_IMMUTABLE, 'the default bot is every pre-#248 install and cannot be deleted')
  }
  if (targetBotId === ctx.callerBotId) {
    throw new BotToolError(E_BOT_SELF_DELETE_FORBIDDEN, `bot "${ctx.callerBotId}" may not delete itself`)
  }
  const target = await requireBot(ctx.dataRoot, targetBotId)
  return mutate(
    ctx,
    {
      toolName: 'bot.delete',
      action: 'bot.delete',
      targetBotId,
      summary: `Delete bot "${target.name}" (${targetBotId}). Its sessions, memory, skills, cron jobs and channel bindings go with it.`,
      kind: 'profile',
    },
    async () => {
      await confirmDestructiveAction(ctx, {
        toolName: 'bot.delete',
        action: 'bot.delete',
        targetBotId,
        summary: `Delete bot "${target.name}" (${targetBotId}) and everything it owns (sessions, memory, skills, cron jobs, channel credentials). This cannot be undone.`,
      })
      const result = await (ports.deleteBot ?? defaultDeleteBot)(ctx.dataRoot, targetBotId)
      if (!result.ok) throw new BotToolError(result.fatiaoCode ?? E_BOT_TOOL_FAILED, result.error)
      return result
    },
  )
}

// ── Skills ──────────────────────────────────────────────────────────────────

async function opSkills(ctx: BotToolCtx, args: z.infer<typeof SkillsArgsSchema>): Promise<unknown> {
  const bot = await requireBot(ctx.dataRoot, args.botId)
  const action = args.action
  if (action === 'list') {
    return { botId: bot.id, skills: skillRows(ctx.dataRoot, bot.id) }
  }
  const slug = requireArg(args.slug, 'slug')
  if (action === 'create' || action === 'update') {
    const content = requireArg(args.content, 'content')
    const dir = await mutate(
      ctx,
      {
        toolName: 'bot.skills',
        action: `bot.skills.${action}`,
        targetBotId: bot.id,
        summary: `${action} skill "${slug}" of bot "${bot.name}"`,
        kind: 'skills',
      },
      () => {
        const existing = existsSync(join(skillsRoot(ctx.dataRoot, bot.id), slug))
        if (action === 'create' && existing) {
          throw new BotToolError(E_BOT_TOOL_INVALID, `skill "${slug}" already exists in bot "${bot.id}" (use action "update")`)
        }
        if (action === 'update' && !existing) {
          throw new BotToolError(E_BOT_NOT_FOUND, `skill "${slug}" does not exist in bot "${bot.id}" (use action "create")`)
        }
        return writeSkillMarkdown(ctx.dataRoot, bot.id, slug, content, args.name ?? slug, args.description)
      },
    )
    return { botId: bot.id, slug, dir, skills: skillRows(ctx.dataRoot, bot.id) }
  }
  if (action === 'set_enabled') {
    const enabled = requireArg(args.enabled, 'enabled')
    const result = await mutate(
      ctx,
      {
        toolName: 'bot.skills',
        action: 'bot.skills.set_enabled',
        targetBotId: bot.id,
        summary: `${enabled ? 'enable' : 'disable'} skill "${slug}" of bot "${bot.name}"`,
        kind: 'skills',
      },
      () => setSkillEnabled(ctx.dataRoot, slug, enabled, bot.id),
    )
    if (!result.ok) throw new BotToolError(E_BOT_NOT_FOUND, result.message ?? `skill "${slug}" not found`)
    return { botId: bot.id, slug, enabled, skills: skillRows(ctx.dataRoot, bot.id) }
  }
  if (action === 'remove') {
    const result = await mutate(
      ctx,
      {
        toolName: 'bot.skills',
        action: 'bot.skills.remove',
        targetBotId: bot.id,
        summary: `remove skill "${slug}" of bot "${bot.name}"`,
        kind: 'skills',
      },
      () => {
        // #265 — a Marketplace skill belongs to the shared catalog; removing it
        // here is removing it from the catalog. `removeSkill` drops the entry too.
        return removeSkill(ctx.dataRoot, slug, bot.id)
      },
    )
    if (!result.removed) throw new BotToolError(E_BOT_NOT_FOUND, result.message ?? `skill "${slug}" not found`)
    return { botId: bot.id, slug, removed: true, skills: skillRows(ctx.dataRoot, bot.id) }
  }
  return unknownAction('bot.skills', action)
}

// ── Memory ──────────────────────────────────────────────────────────────────

async function opMemory(ctx: BotToolCtx, args: z.infer<typeof MemoryArgsSchema>): Promise<unknown> {
  const bot = await requireBot(ctx.dataRoot, args.botId)
  const pack = await memoryPack(ctx.dataRoot)
  const dir = botMemoryStoreDir(ctx.dataRoot, bot.id)
  const target = memoryTarget(args.target)
  const action = args.action

  if (action === 'list') {
    const listed = pack.listMemoryEntries(dir)
    return {
      botId: bot.id,
      dir,
      counts: listed.counts,
      entries: listed.entries.map((entry) => ({ target: entry.target, preview: entry.preview, content: redactSecretText(entry.content) })),
    }
  }
  if (action === 'add') {
    const content = assertMemoryContent(pack, args.content, 'content')
    const result = await mutate(
      ctx,
      {
        toolName: 'bot.memory',
        action: 'bot.memory.add',
        targetBotId: bot.id,
        summary: `add a ${target} memory entry to bot "${bot.name}"`,
        kind: 'memory',
      },
      () => pack.addMemoryEntry(dir, target, content, { metadata: { created: new Date().toISOString() } }),
    )
    if (!result.ok) throw new BotToolError(E_BOT_MEMORY_REJECTED, result.message ?? 'memory entry refused')
    return { botId: bot.id, target, added: true, counts: pack.listMemoryEntries(dir).counts }
  }
  if (action === 'update') {
    const oldText = assertMemoryContent(pack, args.oldText, 'oldText')
    const newText = assertMemoryContent(pack, args.newText, 'newText')
    await mutate(
      ctx,
      {
        toolName: 'bot.memory',
        action: 'bot.memory.update',
        targetBotId: bot.id,
        summary: `update a ${target} memory entry of bot "${bot.name}"`,
        kind: 'memory',
      },
      () => pack.replaceMemoryEntry(dir, target, oldText, newText),
    )
    return { botId: bot.id, target, updated: true, counts: pack.listMemoryEntries(dir).counts }
  }
  if (action === 'delete') {
    const content = requireArg(args.content, 'content')
    await mutate(
      ctx,
      {
        toolName: 'bot.memory',
        action: 'bot.memory.delete',
        targetBotId: bot.id,
        summary: `delete a ${target} memory entry of bot "${bot.name}"`,
        kind: 'memory',
      },
      () => pack.removeMemoryEntry(dir, target, content),
    )
    return { botId: bot.id, target, removed: true, counts: pack.listMemoryEntries(dir).counts }
  }
  if (action === 'clear') {
    const before = pack.listMemoryEntries(dir)
    const victims = args.target === undefined ? [...BOT_MEMORY_TARGETS] : [target]
    const total = victims.reduce((sum, item) => sum + (before.counts[item] ?? 0), 0)
    const cleared = await mutate(
      ctx,
      {
        toolName: 'bot.memory',
        action: 'bot.memory.clear',
        targetBotId: bot.id,
        summary: `clear ${total} memory entr${total === 1 ? 'y' : 'ies'} (${victims.join(', ')}) of bot "${bot.name}"`,
        kind: 'memory',
      },
      async () => {
        await confirmDestructiveAction(ctx, {
          toolName: 'bot.memory',
          action: 'bot.memory.clear',
          targetBotId: bot.id,
          summary: `Clear ${total} memory entr${total === 1 ? 'y' : 'ies'} (${victims.join(', ')}) of bot "${bot.name}". This cannot be undone.`,
        })
        const counts: Record<string, number> = {}
        for (const item of victims) {
          // `rewriteMemoryTarget` returns what is LEFT; report what was removed.
          const remaining = pack.rewriteMemoryTarget(dir, item, [])
          counts[item] = Math.max(0, (before.counts[item] ?? 0) - remaining)
        }
        return counts
      },
    )
    return { botId: bot.id, cleared, counts: pack.listMemoryEntries(dir).counts }
  }
  return unknownAction('bot.memory', action)
}

/** Renderer-facing memory rows (raw content is needed to remove an exact entry). */
export interface BotMemoryUiSnapshot {
  entries: { target: MemoryTarget; content: string; preview: string }[]
  counts: Record<string, number>
}

export async function listBotMemoryForUi(dataRoot: string, botId: string): Promise<BotMemoryUiSnapshot> {
  const id = assertSafeBotId(botId)
  const pack = await memoryPack(dataRoot)
  return pack.listMemoryEntries(botMemoryStoreDir(dataRoot, id))
}

export async function addBotMemoryForUi(
  dataRoot: string,
  botId: string,
  target: MemoryTarget,
  content: string,
): Promise<{ counts: Record<string, number> }> {
  const id = assertSafeBotId(botId)
  const pack = await memoryPack(dataRoot)
  const dir = botMemoryStoreDir(dataRoot, id)
  const text = assertMemoryContent(pack, content, 'content')
  const result = await pack.addMemoryEntry(dir, memoryTarget(target), text, {
    metadata: { created: new Date().toISOString() },
  })
  if (!result.ok) {
    throw new BotToolError(E_BOT_MEMORY_REJECTED, result.message ?? result.reason ?? 'memory entry refused')
  }
  return { counts: pack.listMemoryEntries(dir).counts }
}

export async function removeBotMemoryForUi(
  dataRoot: string,
  botId: string,
  target: MemoryTarget,
  content: string,
): Promise<{ removed: boolean; counts: Record<string, number> }> {
  const id = assertSafeBotId(botId)
  const pack = await memoryPack(dataRoot)
  const dir = botMemoryStoreDir(dataRoot, id)
  pack.removeMemoryEntry(dir, memoryTarget(target), content)
  return { removed: true, counts: pack.listMemoryEntries(dir).counts }
}

// ── Cron ────────────────────────────────────────────────────────────────────

/** A cron row is only in scope when it belongs to the target bot. */
async function requireCronJob(botId: string, id: string): Promise<BotCronJobView> {
  const job = await cronPort().get(id)
  if (!job) throw new BotToolError(E_BOT_NOT_FOUND, `cron job "${id}" does not exist`)
  if (job.botId !== botId) {
    throw new BotToolError(E_BOT_NOT_FOUND, `cron job "${id}" belongs to bot "${job.botId}", not "${botId}"`)
  }
  return job
}

async function opCron(ctx: BotToolCtx, args: z.infer<typeof CronArgsSchema>): Promise<unknown> {
  const bot = await requireBot(ctx.dataRoot, args.botId)
  const action = args.action
  const port = cronPort()

  if (action === 'list') {
    const jobs = await port.list(bot.id)
    return { botId: bot.id, jobs }
  }
  if (action === 'create') {
    const goal = requireArg(args.goal, 'goal')
    const schedule = requireArg(args.schedule, 'schedule')
    const job = await mutate(
      ctx,
      {
        toolName: 'bot.cron',
        action: 'bot.cron.create',
        targetBotId: bot.id,
        summary: `create a scheduled task for bot "${bot.name}"`,
        kind: 'cron',
      },
      () =>
        port.create({
          botId: bot.id,
          goal,
          schedule,
          ...(args.name !== undefined ? { name: args.name } : {}),
          enabled: args.enabled === true,
        }),
    )
    return { botId: bot.id, job }
  }
  const id = requireArg(args.id, 'id')
  const job = await requireCronJob(bot.id, id)

  if (action === 'update') {
    const patch: Record<string, unknown> = {}
    if (args.goal !== undefined) patch.goal = args.goal
    if (args.schedule !== undefined) patch.schedule = args.schedule
    if (args.name !== undefined) patch.name = args.name
    if (Object.keys(patch).length === 0) {
      throw new BotToolError(E_BOT_TOOL_INVALID, 'bot.cron update needs at least one of: goal, schedule, name')
    }
    const next = await mutate(
      ctx,
      {
        toolName: 'bot.cron',
        action: 'bot.cron.update',
        targetBotId: bot.id,
        summary: `update cron job "${job.id}" of bot "${bot.name}"`,
        kind: 'cron',
      },
      () => port.update(job.id, patch),
    )
    return { botId: bot.id, job: next }
  }
  if (action === 'set_enabled') {
    const enabled = requireArg(args.enabled, 'enabled')
    const next = await mutate(
      ctx,
      {
        toolName: 'bot.cron',
        action: 'bot.cron.set_enabled',
        targetBotId: bot.id,
        summary: `${enabled ? 'enable' : 'disable'} cron job "${job.id}" of bot "${bot.name}"`,
        kind: 'cron',
      },
      () => port.setEnabled(job.id, enabled),
    )
    return { botId: bot.id, job: next }
  }
  if (action === 'trigger') {
    const started = await mutate(
      ctx,
      {
        toolName: 'bot.cron',
        action: 'bot.cron.trigger',
        targetBotId: bot.id,
        summary: `trigger cron job "${job.id}" of bot "${bot.name}" now`,
        kind: 'cron',
      },
      () => port.trigger(job.id),
    )
    return { botId: bot.id, job: job.id, triggered: true, result: started }
  }
  if (action === 'delete') {
    const removed = await mutate(
      ctx,
      {
        toolName: 'bot.cron',
        action: 'bot.cron.delete',
        targetBotId: bot.id,
        summary: `delete cron job "${job.id}" of bot "${bot.name}"`,
        kind: 'cron',
      },
      () => port.remove(job.id),
    )
    if (!removed) throw new BotToolError(E_BOT_NOT_FOUND, `cron job "${job.id}" does not exist`)
    return { botId: bot.id, id: job.id, removed: true }
  }
  return unknownAction('bot.cron', action)
}

// ── Channels ────────────────────────────────────────────────────────────────

async function opChannels(ctx: BotToolCtx, args: z.infer<typeof ChannelsArgsSchema>): Promise<unknown> {
  const bot = await requireBot(ctx.dataRoot, args.botId)
  const port = channelsPort()
  if (args.action === 'status') {
    return { botId: bot.id, channel: await port.status(bot.id) }
  }
  if (args.action === 'unbind') {
    const current = await port.status(bot.id)
    const result = await mutate(
      ctx,
      {
        toolName: 'bot.channels',
        action: 'bot.channels.unbind',
        targetBotId: bot.id,
        summary: `unbind bot "${bot.name}" from ${current.channel || 'its channel'}`,
        kind: 'channels',
      },
      async () => {
        await confirmDestructiveAction(ctx, {
          toolName: 'bot.channels',
          action: 'bot.channels.unbind',
          targetBotId: bot.id,
          summary: `Unbind bot "${bot.name}" from ${current.channel || 'its channel'} and delete the stored channel credentials (the bot stops receiving messages there).`,
        })
        return port.unbind(bot.id)
      },
    )
    return { botId: bot.id, unbind: result, channel: await port.status(bot.id) }
  }
  return unknownAction('bot.channels', args.action)
}

// ── Sessions + groups ───────────────────────────────────────────────────────

async function opSessionsGroups(ctx: BotToolCtx, args: z.infer<typeof SessionsGroupsArgsSchema>): Promise<unknown> {
  const bot = await requireBot(ctx.dataRoot, args.botId)
  const action = args.action

  if (action === 'create_session') {
    return mutate(
      ctx,
      {
        toolName: 'bot.sessions_groups',
        action: 'bot.sessions_groups.create_session',
        targetBotId: bot.id,
        summary: `create a session for bot "${bot.name}"`,
        kind: 'sessions',
      },
      () => {
        const sessionId = newSessionId()
        // ponytail: a first-message is what makes a session real (an attach-only
        // row is a hidden draft and gets swept). One neutral default until the
        // tool takes a message.
        const result = ensureSessionDir(sessionId, args.title ?? 'New session', undefined, bot.id)
        return { botId: bot.id, sessionId: result.sessionId, relativeDir: result.relativeDir, absolutePath: result.absolutePath }
      },
    )
  }

  if (action === 'clear_inactive_sessions') {
    const days = args.olderThanDays ?? BOT_CLEAR_SESSIONS_DEFAULT_DAYS
    const cutoff = Date.now() - days * 86_400_000
    const all = listIndexEntries(bot.id)
    const victims = all.filter((entry) => !isMainChatId(entry.sessionId) && lastActivityOf(entry) < cutoff)
    const removed = await mutate(
      ctx,
      {
        toolName: 'bot.sessions_groups',
        action: 'bot.sessions_groups.clear_inactive_sessions',
        targetBotId: bot.id,
        summary: `delete ${victims.length} inactive session(s) of bot "${bot.name}" older than ${days} day(s)`,
        kind: 'sessions',
      },
      async () => {
        await confirmDestructiveAction(ctx, {
          toolName: 'bot.sessions_groups',
          action: 'bot.sessions_groups.clear_inactive_sessions',
          targetBotId: bot.id,
          summary: `Delete ${victims.length} inactive session(s) of bot "${bot.name}" with no activity for ${days} day(s). Their messages and artifacts are removed; the bot's main chat is kept.`,
        })
        const ids: string[] = []
        for (const entry of victims) {
          const result = deleteSessionDir(entry.sessionId, entry.relativeDir)
          try {
            await deleteSessionAssets(entry.sessionId, result)
          } catch {
            /* artifact cleanup is best-effort; the session is gone either way */
          }
          ids.push(entry.sessionId)
        }
        return ids
      },
    )
    return { botId: bot.id, removed, scanned: all.length, days, cutoff }
  }

  if (action === 'group_create') {
    const memberIds = [
      ...new Set([...(args.memberBotIds ?? []), bot.id, ctx.callerBotId]),
    ].filter((id) => {
      try {
        return Boolean(getBot(ctx.dataRoot, assertSafeBotId(id)))
      } catch {
        return false
      }
    })
    if (memberIds.length < 2) {
      throw new BotToolError(E_BOT_TOOL_INVALID, 'a group needs at least two existing bots')
    }
    const name = requireArg(args.name, 'name')
    const group = await mutate(
      ctx,
      {
        toolName: 'bot.sessions_groups',
        action: 'bot.sessions_groups.group_create',
        targetBotId: bot.id,
        summary: `create group "${name}" with ${memberIds.length} member(s) including bot "${bot.name}"`,
        kind: 'groups',
      },
      () =>
        createGroup(ctx.dataRoot, {
          name,
          memberBotIds: memberIds,
          ...(args.routingMode ? { routingMode: args.routingMode } : {}),
        }),
    )
    return { botId: bot.id, group }
  }

  const groupId = groupArg(args)
  const group = getGroup(ctx.dataRoot, groupId)
  if (!group) throw new BotToolError(E_BOT_NOT_FOUND, `group "${groupId}" does not exist`)
  const memberId = args.memberBotId ?? bot.id
  assertGroupScope(group, bot.id, action, safeBotId(memberId))

  if (action === 'group_add_member') {
    const next = await mutate(
      ctx,
      {
        toolName: 'bot.sessions_groups',
        action: 'bot.sessions_groups.group_add_member',
        targetBotId: bot.id,
        summary: `add bot "${memberId}" to group "${group.name}"`,
        kind: 'groups',
      },
      () => addGroupMember(ctx.dataRoot, group.id, memberId),
    )
    return { botId: bot.id, group: next }
  }
  if (action === 'group_remove_member') {
    const next = await mutate(
      ctx,
      {
        toolName: 'bot.sessions_groups',
        action: 'bot.sessions_groups.group_remove_member',
        targetBotId: bot.id,
        summary: `remove bot "${memberId}" from group "${group.name}"`,
        kind: 'groups',
      },
      () => removeGroupMember(ctx.dataRoot, group.id, memberId),
    )
    return { botId: bot.id, group: next }
  }
  if (action === 'group_update') {
    const patch: { name?: string; routingMode?: GroupRoutingMode } = {}
    if (args.name !== undefined) patch.name = args.name
    if (args.routingMode !== undefined) patch.routingMode = args.routingMode
    if (Object.keys(patch).length === 0) {
      throw new BotToolError(E_BOT_TOOL_INVALID, 'group_update needs name and/or routingMode')
    }
    const next = await mutate(
      ctx,
      {
        toolName: 'bot.sessions_groups',
        action: 'bot.sessions_groups.group_update',
        targetBotId: bot.id,
        summary: `update group "${group.name}"`,
        kind: 'groups',
      },
      () => updateGroup(ctx.dataRoot, group.id, patch),
    )
    return { botId: bot.id, group: next }
  }
  if (action === 'group_delete') {
    const result = await mutate(
      ctx,
      {
        toolName: 'bot.sessions_groups',
        action: 'bot.sessions_groups.group_delete',
        targetBotId: bot.id,
        summary: `delete group "${group.name}" (${group.memberBotIds.length} members)`,
        kind: 'groups',
      },
      async () => {
        await confirmDestructiveAction(ctx, {
          toolName: 'bot.sessions_groups',
          action: 'bot.sessions_groups.group_delete',
          targetBotId: bot.id,
          summary: `Delete group "${group.name}" with ${group.memberBotIds.length} member(s). Its message history is removed with it.`,
        })
        return deleteGroup(ctx.dataRoot, group.id)
      },
    )
    return { botId: bot.id, groupId: group.id, removed: result.removed }
  }
  return unknownAction('bot.sessions_groups', action)
}

// ── Dispatch ────────────────────────────────────────────────────────────────

type ArgsSchema = z.ZodType<unknown>

interface BotToolSpec {
  name: string
  description: string
  schema: ArgsSchema
  run: (ctx: BotToolCtx, args: unknown) => Promise<unknown>
}

function parseArgs<T extends ArgsSchema>(spec: BotToolSpec, schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw ?? {})
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 4)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new BotToolError(E_BOT_TOOL_INVALID, `${spec.name}: invalid arguments (${issues})`)
  }
  return parsed.data as z.infer<T>
}

const NO_DATA_ROOT = 'bots: the data root is not available in this seat'
const NO_CALLER = 'bots: the calling bot could not be resolved in this run'

export const BOT_TOOL_SPECS: readonly BotToolSpec[] = [
  {
    name: 'bot.list',
    description:
      'List every bot on this machine with a SAFE summary (id, name, avatar, soulSummary, defaultModel, skill/cron counts, channel binding and group memberships). Never returns a soul, a token or any secret. Use it to discover peers and their capabilities before bot.get.',
    schema: ListArgsSchema,
    run: (ctx) => opList(ctx),
  },
  {
    name: 'bot.get',
    description:
      'Inspect ONE bot: profile (soul with secret-shaped tokens redacted, model, timestamps), every skill, every cron job, its channel binding WITHOUT credentials, and its group memberships. Read-only.',
    schema: GetArgsSchema,
    run: (ctx, args) => opGet(ctx, args as z.infer<typeof GetArgsSchema>),
  },
  {
    name: 'bot.create',
    description:
      'Create a new bot (name, optional soul / avatar / defaultModel) via the host registry. Quota-guarded: at most 3 per run, 5 per 60s, 32 in total — over the cap returns E_BOT_QUOTA_EXCEEDED. Returns { ok, botId, bot }.',
    schema: CreateArgsSchema,
    run: (ctx, args) => opCreate(ctx, args as z.infer<typeof CreateArgsSchema>),
  },
  {
    name: 'bot.update',
    description:
      'Update one bot’s metadata: name, soul (null clears), avatar (null clears), defaultModel (null = follow the host default). Reversible; audited.',
    schema: UpdateArgsSchema,
    run: (ctx, args) => opUpdate(ctx, args as z.infer<typeof UpdateArgsSchema>),
  },
  {
    name: 'bot.delete',
    description:
      'Delete a non-default bot through the host ordered cascade (cancel runs → stop cron → disconnect channels → delete sessions → sweep search/artifacts → remove dir + record). DESTRUCTIVE: needs a human approval; unattended runs get E_BOT_APPROVAL_UNATTENDED. Refuses `default` (E_BOT_DEFAULT_IMMUTABLE) and self-deletion (E_BOT_SELF_DELETE_FORBIDDEN).',
    schema: DeleteArgsSchema,
    run: (ctx, args) => opDelete(ctx, args as z.infer<typeof DeleteArgsSchema>),
  },
  {
    name: 'bot.skills',
    description:
      'Read or write ONE bot’s skill directory (`bots/<botId>/skills/`), actions: list | create | update | set_enabled | remove. create/update write SKILL.md (slug must look like "my-skill"). Scoped: it can never touch another bot’s skills.',
    schema: SkillsArgsSchema,
    run: (ctx, args) => opSkills(ctx, args as z.infer<typeof SkillsArgsSchema>),
  },
  {
    name: 'bot.memory',
    description:
      'Read or write ONE bot’s memory partition, actions: list | add | update | delete | clear. add/update go through the memory pack’s contentScanner (secrets and prompt-injection are rejected with E_BOT_MEMORY_REJECTED). clear is DESTRUCTIVE and needs a human approval; unattended runs are refused (E_BOT_APPROVAL_UNATTENDED).',
    schema: MemoryArgsSchema,
    run: (ctx, args) => opMemory(ctx, args as z.infer<typeof MemoryArgsSchema>),
  },
  {
    name: 'bot.cron',
    description:
      'Manage ONE bot’s scheduled tasks (the automation pack’s own job store), actions: list | create | update | set_enabled | trigger | delete. Rows are scoped to the target bot; a job that belongs to another bot is refused.',
    schema: CronArgsSchema,
    run: (ctx, args) => opCron(ctx, args as z.infer<typeof CronArgsSchema>),
  },
  {
    name: 'bot.channels',
    description:
      'Inspect or unbind ONE bot’s external channel. status returns the channel, account ids and live flags with EVERY token/cookie/secret stripped. unbind is DESTRUCTIVE (it deletes the stored channel credentials) and needs a human approval; unattended runs get E_BOT_APPROVAL_UNATTENDED.',
    schema: ChannelsArgsSchema,
    run: (ctx, args) => opChannels(ctx, args as z.infer<typeof ChannelsArgsSchema>),
  },
  {
    name: 'bot.sessions_groups',
    description:
      'Manage ONE bot’s sessions and its group chats, actions: create_session | clear_inactive_sessions (DESTRUCTIVE, approval-gated) | group_create | group_add_member | group_remove_member | group_update | group_delete (DESTRUCTIVE, approval-gated). Every group action is confined to groups the target bot belongs to (or that add the target bot).',
    schema: SessionsGroupsArgsSchema,
    run: (ctx, args) => opSessionsGroups(ctx, args as z.infer<typeof SessionsGroupsArgsSchema>),
  },
]

/** Registry names (dots). The model sees them as `bot_list`, `bot_skills`, … */
export const BOT_TOOL_NAMES = BOT_TOOL_SPECS.map((spec) => spec.name)

const specByName = new Map(BOT_TOOL_SPECS.map((spec) => [spec.name, spec]))

/**
 * The one entry point. `ctx` is explicit so the selfcheck drives the SAME code
 * the model does (no ALS, no Electron, no fake globals).
 */
export async function invokeBotTool(toolName: string, rawArgs: unknown, ctx: BotToolCtx): Promise<Observation> {
  const spec = specByName.get(toolName)
  if (!spec) return { ok: false, message: `${E_BOT_ACTION_UNKNOWN}: unknown bot tool "${toolName}"`, fatiaoCode: E_BOT_ACTION_UNKNOWN }
  const dataRoot = String(ctx.dataRoot ?? '').trim()
  if (!dataRoot) return { ok: false, message: NO_DATA_ROOT, fatiaoCode: E_BOT_TOOL_FAILED }
  const callerBotId = String(ctx.callerBotId ?? '').trim()
  if (!callerBotId) return { ok: false, message: NO_CALLER, fatiaoCode: E_BOT_TOOL_FAILED }
  const active: BotToolCtx = { ...ctx, dataRoot, callerBotId }
  try {
    const args = parseArgs(spec, spec.schema, rawArgs)
    return { ok: true, value: await spec.run(active, args) }
  } catch (error) {
    if (error instanceof BotToolError) {
      return { ok: false, message: `${error.fatiaoCode}: ${error.message}`, fatiaoCode: error.fatiaoCode }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `${E_BOT_TOOL_FAILED}: ${message}`, fatiaoCode: E_BOT_TOOL_FAILED }
  }
}

// ── Agent tools ─────────────────────────────────────────────────────────────

/** Data root of this seat (same convention as the A2A tools). */
function toolDataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

/** The bot whose run is calling: session row first, `main_<botId>` shape next. */
function callerBotIdForTools(): string {
  const sessionId = getCurrentAgentSessionId()
  if (!sessionId) return DEFAULT_BOT_ID
  try {
    return sessionBotId(sessionId)
  } catch {
    return DEFAULT_BOT_ID
  }
}

function ctxForTools(): BotToolCtx {
  const runId = getCurrentAgentRunId() ?? undefined
  return {
    dataRoot: toolDataRoot(),
    callerBotId: callerBotIdForTools(),
    ...(runId ? { runId, attended: isRunAttended(runId) } : {}),
  }
}

/**
 * pi calls `fn(args)`; the registry also passes the run context as a second
 * argument. Only the args matter here — ctxForTools() re-reads the same ALS
 * context, so a bridged (sandbox) call and an in-process call agree.
 */
export const BOT_TOOLS: ToolDef[] = BOT_TOOL_SPECS.map((spec) => ({
  name: spec.name,
  description: spec.description,
  schema: spec.schema,
  fn: ((args: unknown) => invokeBotTool(spec.name, args, ctxForTools())) as ToolDef['fn'],
}))

export function createBotTools(): ToolDef[] {
  return [...BOT_TOOLS]
}

/**
 * Boot registration — same slot as `registerA2aTools()`. Idempotent: a second
 * call is a no-op, so a re-registering host does not throw.
 */
export function registerBotTools(): void {
  for (const def of BOT_TOOLS) {
    try {
      register(def)
    } catch {
      /* already registered */
    }
  }
}
