// bots/groups.ts — multi-bot group chats (#253) and unified participants (#256).
//
// A group is a NAMED membership list, not a new kind of agent: every reply is
// still one participant running in its own context (`a2a.ts`), and the group
// only decides WHO speaks and in what order.
//
//   `<dataRoot>/bots/groups.json`                     membership (atomic rewrite)
//   `<dataRoot>/bots/groups/<groupId>/messages.jsonl` transcript (append-only)
//
// #256 makes the membership list UNIFIED. A participant is one of:
//   · `user` — the human (always at least `user:local`; `@You` yields the turn)
//   · `bot`  — an in-process agent seat (#248), run through `defaultA2aRunTarget`
//   · `cli`  — an external coding CLI (claude/codex/pi/custom) run through
//     `cliA2aAdapter` inside its own git worktree (`cliWorktree`)
//
// Two routing modes, both bounded:
//   · `mention` (default) — only the participants the user @-mentioned answer, in
//     the order they were mentioned. Zero mentions ⇒ zero runs. That is the whole
//     anti-spam rule: a group must never turn one message into N bills.
//   · `auto` — the coordinator (or the first bot) answers, and may hand the
//     conversation on by @-mentioning participants; `MAX_GROUP_AUTO_TURNS`
//     replies is a hard budget for the whole user turn. A `cli` participant is
//     NEVER auto-selected: only an explicit @mention (by the user or a peer)
//     makes an external process run.
//
// Deleting a bot (via the #249 cascade) removes it from every membership but
// NEVER from the transcript: "Bot X said this" is history, not membership.
//
// ELECTRON-FREE (plain node fs) so `groups.selfcheck.mjs` drives the real code.

import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { assertSafeBotId } from './types'
import { botsRootDir, getBot } from './store'
import {
  type A2aRunTargetFn,
  type A2aTraceRef,
  GROUP_USER_CALLER,
  invokeA2a,
  parseParticipantMentions,
  traceRef,
} from './a2a'
import {
  CLI_DRIVER_KINDS,
  CLI_DEFAULT_TIMEOUT_MS,
  type CliDriverKind,
  type CliPermissionMode,
  type CliProgressEvent,
  type CliTurnRequest,
  type CliTurnResult,
  resetCliSessionHandle,
  runCliTurn,
} from './cliA2aAdapter'
import {
  type CliIsolationMode,
  type TeardownWorktreeResult,
  provisionCliWorkdir,
  teardownCliWorktree,
  withWorkdirMutex,
} from './cliWorktree'

export const GROUPS_FILE_NAME = 'groups.json'
export const GROUPS_DIR_NAME = 'groups'
export const GROUP_MESSAGES_FILE_NAME = 'messages.jsonl'
export const GROUPS_STORE_VERSION = 1

/**
 * #268 — live-sync sink for `groups:changed`. Injected by `groupsIpc.ts` (the only
 * module that owns a BrowserWindow) so the electron-free bot-delete cascade in
 * `bots/hooks.ts` can announce membership changes through the SAME push every
 * member-editing IPC uses. Absent sink = plain-node harness: a no-op, never a throw.
 */
export type GroupsChangedListener = (payload: { groupId?: string; mentionedUser?: boolean }) => void

let groupsChangedListener: GroupsChangedListener | undefined

export function setGroupsChangedListener(listener: GroupsChangedListener | undefined): void {
  groupsChangedListener = listener
}

function emitGroupsChanged(payload: { groupId?: string }): void {
  try {
    groupsChangedListener?.(payload)
  } catch {
    /* the mutation result is the contract; the push is decoration */
  }
}

/** Group names are UI labels; the id is generated and never user-controlled. */
export const GROUP_NAME_MAX_CHARS = 64
export const GROUP_TEXT_MAX_CHARS = 32_768
export const GROUP_MIN_MEMBERS = 2
export const GROUP_MAX_MEMBERS = 32
const MAX_GROUPS = 100
const MAX_READ_MESSAGES = 500
const INDEX_FILE_MAX_BYTES = 1024 * 1024
const PARTICIPANT_NAME_MAX_CHARS = 64
const PARTICIPANT_PATH_MAX_CHARS = 4096
const PARTICIPANT_FIELD_MAX_CHARS = 512

/**
 * Hard budget on agent replies for ONE `auto` user turn. Everything the
 * participants say to each other past this is refused by the A2A hop guard
 * anyway.
 */
export const MAX_GROUP_AUTO_TURNS = 3

/** A group turn is a user turn, not an agent turn: it is the trace's caller id. */
export { GROUP_USER_CALLER }

export type GroupRoutingMode = 'mention' | 'auto'

export type ParticipantKind = 'user' | 'bot' | 'cli'

/** The human seat every group always has. `@You` addresses it. */
export const LOCAL_USER_PARTICIPANT_ID = 'user:local'

/**
 * Everything the host needs to run one external CLI turn without re-reading its
 * config. `permissionMode` is NOT optional: `readonly` is the only safe default
 * and a stored record must state it explicitly.
 */
export interface CliParticipantMeta {
  driver: CliDriverKind
  workdir: string
  effectiveWorkdir?: string
  repoRoot?: string
  worktreePath?: string
  branch?: string
  baseCommit?: string
  isolationMode?: CliIsolationMode
  isolationNotice?: string
  sessionHandle?: string
  permissionMode: CliPermissionMode
  modelOverride?: string
  customCommand?: string
  lastSeenMessageId?: string
}

export interface GroupParticipant {
  id: string
  kind: ParticipantKind
  displayName: string
  avatar?: string
  cli?: CliParticipantMeta
}

export interface GroupMention {
  id: string
  kind: ParticipantKind
  displayName: string
}

export interface GroupRecord {
  id: string
  name: string
  /**
   * #253 compatibility field — ALWAYS derived from `participants` (the bot
   * members, in participant order). Never write it independently.
   */
  memberBotIds: string[]
  /** #256 — the unified membership: users, bots and external CLIs. */
  participants: GroupParticipant[]
  routingMode: GroupRoutingMode
  createdAt: number
  updatedAt: number
}

export interface GroupMessage {
  id: string
  groupId: string
  /** Legacy attribution, still populated for every message. */
  senderType: 'user' | 'bot' | 'cli'
  /** #256 — the participant that spoke (`user:local`, a bot id, a `cli:` id). */
  senderId: string
  /** #256 — mirrors `senderType`; kept so a row needs no id-prefix guessing. */
  senderKind: ParticipantKind
  /** Legacy bot attribution — present only for `senderType: "bot"`. */
  senderBotId?: string
  /** #256 — resolved `@` targets, in textual order. */
  mentions?: GroupMention[]
  /** #256 — streamed progress of a CLI turn (bounded by the adapter). */
  cliProgress?: CliProgressEvent[]
  /** #256 — which CLI (and where) produced this row. */
  cliMeta?: {
    driver: CliDriverKind
    workdir: string
    worktreePath?: string
    permissionMode: CliPermissionMode
  }
  text: string
  a2aTraces?: A2aTraceRef[]
  createdAt: number
}

export type GroupResult<T> = { ok: true; value: T } | { ok: false; message: string; fatiaoCode?: string }

// ── Paths ───────────────────────────────────────────────────────────────────

function assertDataRoot(dataRoot: string): string {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    throw new Error('groups: dataRoot must be a non-empty string')
  }
  return dataRoot
}

export function groupsFilePath(dataRoot: string): string {
  return join(botsRootDir(dataRoot), GROUPS_FILE_NAME)
}

export function groupDir(dataRoot: string, groupId: string): string {
  return join(botsRootDir(dataRoot), GROUPS_DIR_NAME, assertSafeGroupId(groupId))
}

export function groupMessagesPath(dataRoot: string, groupId: string): string {
  return join(groupDir(dataRoot, groupId), GROUP_MESSAGES_FILE_NAME)
}

const GROUP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** Fail-closed: a group id becomes a directory name, so it is never free text. */
export function assertSafeGroupId(id: string): string {
  if (typeof id !== 'string' || !GROUP_ID_PATTERN.test(id) || id.includes('..')) {
    throw new Error(`groups: unsafe group id ${JSON.stringify(id)}`)
  }
  return id
}

/**
 * A participant id is a bot id, `user:<slug>` or `cli:<driver>:<short8>`. It is
 * never joined into a path by itself (the CLI worktree uses the participant id
 * as one segment, sanitized by `cliWorktree`), but it is still validated
 * fail-closed so a hand-edited `groups.json` cannot smuggle a separator.
 */
const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9_:-]{1,80}$/

export function assertSafeParticipantId(id: string): string {
  if (typeof id !== 'string' || id.length === 0 || id.length > 80 || !PARTICIPANT_ID_PATTERN.test(id) || id.includes('..')) {
    throw new Error(`groups: unsafe participant id ${JSON.stringify(id)}`)
  }
  return id
}

// ── Errors with stable codes ────────────────────────────────────────────────

export const E_GROUP_INVALID = 'E_GROUP_INVALID'
export const E_GROUP_NOT_FOUND = 'E_GROUP_NOT_FOUND'
export const E_GROUP_EXISTS = 'E_GROUP_EXISTS'

/** Thrown errors carry the code the IPC envelope reports; text stays readable. */
function codedError(code: string, message: string): Error {
  const error = new Error(`${code}: ${message}`)
  ;(error as Error & { fatiaoCode?: string }).fatiaoCode = code
  return error
}

/** The `fatiaoCode` of a thrown store error (absent ⇒ the caller maps the text). */
export function groupErrorCode(error: unknown): string | undefined {
  const code = (error as { fatiaoCode?: unknown } | undefined)?.fatiaoCode
  return typeof code === 'string' && code !== '' ? code : undefined
}

// ── Validation ──────────────────────────────────────────────────────────────

function cleanName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('groups: name must be a string')
  const name = value.trim()
  if (name === '') throw new Error('groups: name must not be empty')
  if (name.length > GROUP_NAME_MAX_CHARS) {
    throw new Error(`groups: name is longer than ${GROUP_NAME_MAX_CHARS} characters`)
  }
  if (name.includes('\0')) throw new Error('groups: name must not contain NUL')
  return name
}

function cleanDisplayName(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  const name = text === '' ? fallback : text
  if (name.includes('\0')) throw new Error('groups: displayName must not contain NUL')
  return name.slice(0, PARTICIPANT_NAME_MAX_CHARS)
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string') throw new Error('groups: text must be a string')
  if (value.trim() === '') throw new Error('groups: text must not be empty')
  const text = value.slice(0, GROUP_TEXT_MAX_CHARS)
  return text
}

function cleanMode(value: unknown, fallback: GroupRoutingMode = 'mention'): GroupRoutingMode {
  if (value === undefined || value === null) return fallback
  if (value === 'mention' || value === 'auto') return value
  throw new Error(`groups: routingMode must be "mention" or "auto", got ${JSON.stringify(value)}`)
}

function cleanParticipantKind(value: unknown): ParticipantKind | undefined {
  return value === 'user' || value === 'bot' || value === 'cli' ? value : undefined
}

function cleanPermissionMode(value: unknown): CliPermissionMode {
  return value === 'edit' ? 'edit' : 'readonly'
}

function cleanDriver(value: unknown): CliDriverKind | undefined {
  return CLI_DRIVER_KINDS.includes(value as CliDriverKind) ? (value as CliDriverKind) : undefined
}

function cleanOptionalText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.includes('\0')) return undefined
  return text.slice(0, max)
}

function cleanPathText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim().replace(/\0/g, '')
  if (text === '') return undefined
  return text.slice(0, PARTICIPANT_PATH_MAX_CHARS)
}

/** Unique, id-safe member ids. Existence is checked by the caller (it reads the registry once). */
function cleanMembers(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('groups: memberBotIds must be an array')
  const out: string[] = []
  for (const raw of value) {
    const id = assertSafeBotId(String(raw))
    if (!out.includes(id)) out.push(id)
  }
  if (out.length > GROUP_MAX_MEMBERS) {
    throw new Error(`groups: at most ${GROUP_MAX_MEMBERS} members are supported`)
  }
  return out
}

function assertMembersExist(dataRoot: string, memberBotIds: readonly string[]): void {
  for (const id of memberBotIds) {
    if (!getBot(dataRoot, id)) throw new Error(`groups: bot "${id}" does not exist`)
  }
}

function localUser(creatorUserId?: string, creatorDisplayName?: string): GroupParticipant {
  const id = creatorUserId === undefined || creatorUserId.trim() === '' ? LOCAL_USER_PARTICIPANT_ID : creatorUserId.trim()
  assertSafeParticipantId(id)
  return { id, kind: 'user', displayName: cleanDisplayName(creatorDisplayName, 'You') }
}

function botParticipant(dataRoot: string, botId: string): GroupParticipant {
  const bot = getBot(dataRoot, botId)
  if (!bot) throw new Error(`groups: bot "${botId}" does not exist`)
  return { id: bot.id, kind: 'bot', displayName: cleanDisplayName(bot.name, bot.id) }
}

function deriveMemberBotIds(participants: readonly GroupParticipant[]): string[] {
  return participants.filter((p) => p.kind === 'bot').map((p) => p.id)
}

function agentCount(participants: readonly GroupParticipant[]): number {
  return participants.filter((p) => p.kind !== 'user').length
}

// ── CLI participant input ───────────────────────────────────────────────────

export interface AddCliMemberInput {
  driver: CliDriverKind
  displayName?: string
  workdir: string
  permissionMode?: CliPermissionMode
  modelOverride?: string
  customCommand?: string
  /** Unit tests: skip `git worktree add` (no repo needed) while keeping the shape. */
  skipWorktreeProvision?: boolean
}

const CLI_DISPLAY_NAMES: Record<CliDriverKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  custom: 'Custom CLI',
}

interface CleanedCliInput {
  driver: CliDriverKind
  displayName: string
  workdir: string
  permissionMode: CliPermissionMode
  modelOverride?: string
  customCommand?: string
  skipWorktreeProvision: boolean
}

function cleanCliInput(input: AddCliMemberInput): CleanedCliInput {
  const driver = cleanDriver(input?.driver)
  if (!driver) {
    throw codedError(E_GROUP_INVALID, `groups: unsupported CLI driver ${JSON.stringify(input?.driver)}`)
  }
  const workdir = cleanPathText(input?.workdir)
  if (!workdir) throw codedError(E_GROUP_INVALID, 'groups: a CLI participant needs an existing workdir')
  const customCommand = cleanOptionalText(input?.customCommand, PARTICIPANT_FIELD_MAX_CHARS)
  if (driver === 'custom' && !customCommand) {
    throw codedError(E_GROUP_INVALID, 'groups: the custom driver requires customCommand')
  }
  const cleaned: CleanedCliInput = {
    driver,
    displayName: cleanDisplayName(input?.displayName, CLI_DISPLAY_NAMES[driver]),
    workdir,
    permissionMode: cleanPermissionMode(input?.permissionMode),
    skipWorktreeProvision: input?.skipWorktreeProvision === true,
  }
  const modelOverride = cleanOptionalText(input?.modelOverride, PARTICIPANT_FIELD_MAX_CHARS)
  if (modelOverride) cleaned.modelOverride = modelOverride
  if (customCommand) cleaned.customCommand = customCommand
  return cleaned
}

/** `cli:<driver>:<short8>` — stable, human-readable and unique inside a group. */
function newCliParticipantId(driver: CliDriverKind, taken: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const id = `cli:${driver}:${randomBytes(4).toString('hex')}`
    if (!taken.has(id)) return id
  }
  return `cli:${driver}:${randomUUID().replace(/-/g, '').slice(0, 8)}`
}

/**
 * Provision the worktree (or mutex boundary) and return the stored participant.
 * A provisioning failure leaves nothing behind: the caller either had no record
 * yet, or keeps the old one.
 */
async function buildCliParticipant(
  dataRoot: string,
  groupId: string,
  input: AddCliMemberInput,
  taken: ReadonlySet<string>,
): Promise<GroupParticipant> {
  const cleaned = cleanCliInput(input)
  const id = newCliParticipantId(cleaned.driver, taken)
  const meta: CliParticipantMeta = {
    driver: cleaned.driver,
    workdir: cleaned.workdir,
    permissionMode: cleaned.permissionMode,
  }
  if (cleaned.modelOverride) meta.modelOverride = cleaned.modelOverride
  if (cleaned.customCommand) meta.customCommand = cleaned.customCommand

  if (cleaned.skipWorktreeProvision) {
    meta.isolationMode = 'mutex'
    meta.effectiveWorkdir = cleaned.workdir
    return {
      id,
      kind: 'cli',
      displayName: cleaned.displayName,
      cli: meta,
    }
  }

  const provisioned = await provisionCliWorkdir({
    dataRoot,
    groupId,
    participantId: id,
    workdir: cleaned.workdir,
  })
  meta.isolationMode = provisioned.mode
  meta.effectiveWorkdir = provisioned.effectiveWorkdir
  if (provisioned.notice) meta.isolationNotice = provisioned.notice
  if (provisioned.repoRoot) meta.repoRoot = provisioned.repoRoot
  if (provisioned.worktreePath) meta.worktreePath = provisioned.worktreePath
  if (provisioned.branch) meta.branch = provisioned.branch
  if (provisioned.baseCommit) meta.baseCommit = provisioned.baseCommit
  return {
    id,
    kind: 'cli',
    displayName: cleaned.displayName,
    cli: meta,
  }
}

/** Best-effort teardown of worktrees provisioned before a later step failed. */
async function discardProvisioned(participants: readonly GroupParticipant[]): Promise<void> {
  for (const participant of participants) {
    const meta = participant.cli
    if (participant.kind !== 'cli' || !meta?.worktreePath || !meta.repoRoot) continue
    try {
      await teardownCliWorktree({
        worktreePath: meta.worktreePath,
        repoRoot: meta.repoRoot,
        ...(meta.branch ? { branch: meta.branch } : {}),
        ...(meta.baseCommit ? { baseCommit: meta.baseCommit } : {}),
      })
    } catch {
      /* the group was never written; a preserved worktree is the safe outcome */
    }
  }
}

// ── Index I/O ───────────────────────────────────────────────────────────────

let writeCounter = 0

/** Same crash-atomic contract as `bots/store.ts`: wx temp in the same dir + rename. */
function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${++writeCounter}`
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600, flag: 'wx' })
    // rename AFTER the temp exists, so a crash can never leave a partial index
    renameSync(tmp, file)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* best-effort */
    }
    throw error
  }
}

function normalizeCliMeta(raw: unknown): CliParticipantMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const driver = cleanDriver(rec.driver)
  if (!driver) return undefined
  const workdir = cleanPathText(rec.workdir)
  if (!workdir) return undefined
  const meta: CliParticipantMeta = {
    driver,
    workdir,
    permissionMode: cleanPermissionMode(rec.permissionMode),
  }
  const effectiveWorkdir = cleanPathText(rec.effectiveWorkdir)
  if (effectiveWorkdir) meta.effectiveWorkdir = effectiveWorkdir
  const repoRoot = cleanPathText(rec.repoRoot)
  if (repoRoot) meta.repoRoot = repoRoot
  const worktreePath = cleanPathText(rec.worktreePath)
  if (worktreePath) meta.worktreePath = worktreePath
  const branch = cleanOptionalText(rec.branch, PARTICIPANT_FIELD_MAX_CHARS)
  if (branch) meta.branch = branch
  const baseCommit = cleanOptionalText(rec.baseCommit, PARTICIPANT_FIELD_MAX_CHARS)
  if (baseCommit) meta.baseCommit = baseCommit
  if (rec.isolationMode === 'worktree' || rec.isolationMode === 'mutex') meta.isolationMode = rec.isolationMode
  const isolationNotice = cleanOptionalText(rec.isolationNotice, 1_024)
  if (isolationNotice) meta.isolationNotice = isolationNotice
  const sessionHandle = cleanOptionalText(rec.sessionHandle, PARTICIPANT_FIELD_MAX_CHARS)
  if (sessionHandle) meta.sessionHandle = sessionHandle
  const modelOverride = cleanOptionalText(rec.modelOverride, PARTICIPANT_FIELD_MAX_CHARS)
  if (modelOverride) meta.modelOverride = modelOverride
  const customCommand = cleanOptionalText(rec.customCommand, PARTICIPANT_FIELD_MAX_CHARS)
  if (customCommand) meta.customCommand = customCommand
  const lastSeenMessageId = cleanOptionalText(rec.lastSeenMessageId, PARTICIPANT_FIELD_MAX_CHARS)
  if (lastSeenMessageId) meta.lastSeenMessageId = lastSeenMessageId
  return meta
}

function normalizeParticipant(raw: unknown): GroupParticipant | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const kind = cleanParticipantKind(rec.kind)
  if (!kind) return null
  let id: string
  try {
    id = assertSafeParticipantId(String(rec.id ?? ''))
  } catch {
    return null
  }
  // A bot participant's id is a REAL bot id (it is passed to `getBot`).
  if (kind === 'bot') {
    try {
      assertSafeBotId(id)
    } catch {
      return null
    }
  }
  const participant: GroupParticipant = {
    id,
    kind,
    displayName: cleanDisplayName(rec.displayName, id),
  }
  const avatar = typeof rec.avatar === 'string' && rec.avatar !== '' ? rec.avatar : undefined
  if (avatar) participant.avatar = avatar
  if (kind === 'cli') {
    const cli = normalizeCliMeta(rec.cli)
    if (!cli) return null
    participant.cli = cli
  }
  return participant
}

/**
 * Legacy (#253) records only had `memberBotIds`. #256 records have a
 * `participants` array. Both normalize to the same shape, and `memberBotIds` is
 * ALWAYS re-derived so the two can never disagree on disk.
 */
function normalizeGroup(raw: unknown, botNameFor?: (id: string) => string | undefined): GroupRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.id !== 'string') return null
  let id: string
  try {
    id = assertSafeGroupId(rec.id)
  } catch {
    return null
  }
  let name: string
  let routingMode: GroupRoutingMode
  let legacyMemberBotIds: string[] = []
  try {
    name = cleanName(rec.name)
    routingMode = cleanMode(rec.routingMode)
    legacyMemberBotIds = cleanMembers(Array.isArray(rec.memberBotIds) ? rec.memberBotIds : [])
  } catch {
    return null
  }

  const stored = Array.isArray(rec.participants) ? rec.participants : []
  const participants: GroupParticipant[] = []
  const seen = new Set<string>()
  for (const item of stored) {
    const participant = normalizeParticipant(item)
    if (!participant || seen.has(participant.id)) continue
    seen.add(participant.id)
    participants.push(participant)
  }
  if (participants.length === 0) {
    // Legacy migration: the human seat is implicit in every #253 group, and the
    // bot names come from the registry when it is readable.
    participants.push({ id: LOCAL_USER_PARTICIPANT_ID, kind: 'user', displayName: 'You' })
    for (const botId of legacyMemberBotIds) {
      participants.push({ id: botId, kind: 'bot', displayName: cleanDisplayName(botNameFor?.(botId), botId) })
    }
  } else if (!participants.some((p) => p.kind === 'user')) {
    // A #256 record hand-edited (or written by an early build) without a user:
    // a group always has a human, so restore the local seat instead of failing.
    participants.unshift({ id: LOCAL_USER_PARTICIPANT_ID, kind: 'user', displayName: 'You' })
  }

  const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : createdAt
  return {
    id,
    name,
    memberBotIds: deriveMemberBotIds(participants),
    participants,
    routingMode,
    createdAt,
    updatedAt,
  }
}

function readGroups(dataRoot: string): GroupRecord[] {
  const file = groupsFilePath(assertDataRoot(dataRoot))
  let text: string
  try {
    if (statSync(file).size > INDEX_FILE_MAX_BYTES) return []
    text = readFileSync(file, 'utf-8')
  } catch {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const list = (parsed as { groups?: unknown })?.groups
  if (!Array.isArray(list)) return []
  // One registry read, only if a legacy row actually needs a bot NAME.
  let names: Map<string, string> | undefined
  const botNameFor = (botId: string): string | undefined => {
    if (!names) {
      names = new Map()
      for (const id of legacyBotIdsOf(list)) {
        const bot = getBot(dataRoot, id)
        if (bot) names.set(id, bot.name)
      }
    }
    return names.get(botId)
  }
  const seen = new Set<string>()
  const out: GroupRecord[] = []
  for (const item of list.slice(0, MAX_GROUPS)) {
    const group = normalizeGroup(item, botNameFor)
    if (!group || seen.has(group.id)) continue
    seen.add(group.id)
    out.push(group)
  }
  return out
}

/** Every bot id referenced by a legacy (participants-less) row. */
function legacyBotIdsOf(list: readonly unknown[]): string[] {
  const ids = new Set<string>()
  for (const item of list) {
    const rec = item as { participants?: unknown; memberBotIds?: unknown } | null
    if (!rec || Array.isArray(rec.participants)) continue
    if (!Array.isArray(rec.memberBotIds)) continue
    for (const raw of rec.memberBotIds) {
      try {
        ids.add(assertSafeBotId(String(raw)))
      } catch {
        /* invalid ids are dropped by normalizeGroup anyway */
      }
    }
  }
  return [...ids]
}

function writeGroups(dataRoot: string, groups: GroupRecord[]): void {
  // `memberBotIds` is derived ON WRITE too, so a caller cannot persist drift.
  const normalized = groups.map((group) => ({
    ...group,
    memberBotIds: deriveMemberBotIds(group.participants),
  }))
  writeJsonAtomic(groupsFilePath(assertDataRoot(dataRoot)), { version: GROUPS_STORE_VERSION, groups: normalized })
}

function findGroup(dataRoot: string, groupId: string): GroupRecord | undefined {
  const id = assertSafeGroupId(groupId)
  return readGroups(dataRoot).find((g) => g.id === id)
}

/** Read → mutate → write a group row, keeping `memberBotIds` in sync. */
function mutateGroup(
  dataRoot: string,
  groupId: string,
  mutate: (group: GroupRecord) => GroupRecord | undefined,
): GroupRecord | undefined {
  const id = assertSafeGroupId(groupId)
  const groups = readGroups(dataRoot)
  const at = groups.findIndex((g) => g.id === id)
  if (at === -1) return undefined
  const next = mutate(groups[at] as GroupRecord)
  if (!next) return groups[at]
  groups[at] = next
  writeGroups(dataRoot, groups)
  return next
}

// ── CRUD ────────────────────────────────────────────────────────────────────

export interface CreateGroupInput {
  name: string
  memberBotIds?: string[]
  routingMode?: GroupRoutingMode
  creatorUserId?: string
  creatorDisplayName?: string
  id?: string
}

export interface CreateGroupWithParticipantsInput extends CreateGroupInput {
  cliMembers?: AddCliMemberInput[]
}

function prepareGroupRecord(
  dataRoot: string,
  input: CreateGroupInput,
  cliParticipants: readonly GroupParticipant[],
): GroupRecord {
  const name = cleanName(input?.name)
  const memberBotIds = cleanMembers(input?.memberBotIds ?? [])
  assertMembersExist(dataRoot, memberBotIds)
  const participants: GroupParticipant[] = [localUser(input?.creatorUserId, input?.creatorDisplayName)]
  for (const botId of memberBotIds) participants.push(botParticipant(dataRoot, botId))
  for (const participant of cliParticipants) participants.push(participant)
  if (agentCount(participants) < GROUP_MIN_MEMBERS) {
    throw codedError(
      E_GROUP_INVALID,
      `groups: a group needs at least ${GROUP_MIN_MEMBERS} agent members (bots + CLIs); add another participant`,
    )
  }
  if (agentCount(participants) > GROUP_MAX_MEMBERS) {
    throw codedError(E_GROUP_INVALID, `groups: at most ${GROUP_MAX_MEMBERS} members are supported`)
  }
  const routingMode = cleanMode(input?.routingMode)
  const groups = readGroups(dataRoot)
  if (groups.length >= MAX_GROUPS) throw new Error(`groups: at most ${MAX_GROUPS} groups are supported`)
  const id = input?.id === undefined ? `grp-${randomUUID()}` : assertSafeGroupId(input.id)
  if (groups.some((g) => g.id === id)) throw codedError(E_GROUP_EXISTS, `groups: group "${id}" already exists`)
  const now = Date.now()
  return {
    id,
    name,
    memberBotIds: deriveMemberBotIds(participants),
    participants,
    routingMode,
    createdAt: now,
    updatedAt: now,
  }
}

function persistNewGroup(dataRoot: string, group: GroupRecord): GroupRecord {
  const groups = readGroups(dataRoot)
  if (groups.some((g) => g.id === group.id)) {
    throw codedError(E_GROUP_EXISTS, `groups: group "${group.id}" already exists`)
  }
  writeGroups(dataRoot, [...groups, group])
  mkdirSync(groupDir(dataRoot, group.id), { recursive: true })
  return group
}

/**
 * The classic (#253) synchronous creation path: bots only, because a CLI member
 * needs an async worktree provision. Use `createGroupWithParticipants` for CLIs.
 *
 * @throws when the membership is invalid (< 2 unique EXISTING bots, unknown id).
 * `routingMode` defaults to `mention`: the silent-safe mode.
 */
export function createGroup(dataRoot: string, input: CreateGroupInput): GroupRecord {
  const group = prepareGroupRecord(dataRoot, input, [])
  return persistNewGroup(dataRoot, group)
}

/**
 * #256 — create a group that may contain external CLI members. Every worktree is
 * provisioned BEFORE the group record is written; a failure tears down what was
 * already provisioned so a half-created group can never be left behind.
 */
export async function createGroupWithParticipants(
  dataRoot: string,
  input: CreateGroupWithParticipantsInput,
): Promise<GroupRecord> {
  const cliInputs = input?.cliMembers ?? []
  if (!Array.isArray(cliInputs)) throw codedError(E_GROUP_INVALID, 'groups: cliMembers must be an array')
  const memberBotIds = cleanMembers(input?.memberBotIds ?? [])
  assertMembersExist(dataRoot, memberBotIds)
  if (memberBotIds.length + cliInputs.length < GROUP_MIN_MEMBERS) {
    throw codedError(
      E_GROUP_INVALID,
      `groups: a group needs at least ${GROUP_MIN_MEMBERS} agent members (bots + CLIs); add another participant`,
    )
  }
  if (memberBotIds.length + cliInputs.length > GROUP_MAX_MEMBERS) {
    throw codedError(E_GROUP_INVALID, `groups: at most ${GROUP_MAX_MEMBERS} members are supported`)
  }
  // Validate everything that can fail cheaply BEFORE touching the filesystem.
  const cleanedCli = cliInputs.map((cli) => cleanCliInput(cli))
  const name = cleanName(input?.name)
  const routingMode = cleanMode(input?.routingMode)
  const groups = readGroups(dataRoot)
  if (groups.length >= MAX_GROUPS) throw new Error(`groups: at most ${MAX_GROUPS} groups are supported`)
  const groupId = input?.id === undefined ? `grp-${randomUUID()}` : assertSafeGroupId(input.id)
  if (groups.some((g) => g.id === groupId)) {
    throw codedError(E_GROUP_EXISTS, `groups: group "${groupId}" already exists`)
  }

  const cliParticipants: GroupParticipant[] = []
  const taken = new Set<string>()
  try {
    for (const cleaned of cleanedCli) {
      const participant = await buildCliParticipant(dataRoot, groupId, cleaned, taken)
      taken.add(participant.id)
      cliParticipants.push(participant)
    }
  } catch (error) {
    await discardProvisioned(cliParticipants)
    throw error
  }

  const now = Date.now()
  const participants: GroupParticipant[] = [localUser(input?.creatorUserId, input?.creatorDisplayName)]
  for (const botId of memberBotIds) participants.push(botParticipant(dataRoot, botId))
  for (const participant of cliParticipants) participants.push(participant)
  const group: GroupRecord = {
    id: groupId,
    name,
    memberBotIds: deriveMemberBotIds(participants),
    participants,
    routingMode,
    createdAt: now,
    updatedAt: now,
  }
  try {
    return persistNewGroup(dataRoot, group)
  } catch (error) {
    await discardProvisioned(cliParticipants)
    throw error
  }
}

export function listGroups(dataRoot: string): GroupRecord[] {
  return readGroups(dataRoot)
}

export function getGroup(dataRoot: string, groupId: string): GroupRecord | undefined {
  return findGroup(dataRoot, groupId)
}

export function updateGroup(
  dataRoot: string,
  groupId: string,
  patch: { name?: string; routingMode?: GroupRoutingMode },
): GroupRecord {
  const groups = readGroups(dataRoot)
  const at = groups.findIndex((g) => g.id === assertSafeGroupId(groupId))
  if (at === -1) throw codedError(E_GROUP_NOT_FOUND, `groups: group "${groupId}" does not exist`)
  const next: GroupRecord = { ...groups[at] }
  let changed = false
  if (patch?.name !== undefined) {
    next.name = cleanName(patch.name)
    changed = true
  }
  if (patch?.routingMode !== undefined) {
    next.routingMode = cleanMode(patch.routingMode)
    changed = true
  }
  if (!changed) return groups[at]
  next.updatedAt = Date.now()
  groups[at] = next
  writeGroups(dataRoot, groups)
  return next
}

export function addGroupMember(dataRoot: string, groupId: string, botId: string): GroupRecord {
  const id = assertSafeGroupId(groupId)
  const memberId = assertSafeBotId(botId)
  if (!getBot(dataRoot, memberId)) throw new Error(`groups: bot "${memberId}" does not exist`)
  const groups = readGroups(dataRoot)
  const at = groups.findIndex((g) => g.id === id)
  if (at === -1) throw codedError(E_GROUP_NOT_FOUND, `groups: group "${id}" does not exist`)
  const group = groups[at] as GroupRecord
  if (group.participants.some((p) => p.id === memberId)) return group
  if (agentCount(group.participants) >= GROUP_MAX_MEMBERS) {
    throw new Error(`groups: at most ${GROUP_MAX_MEMBERS} members are supported`)
  }
  const participants = [...group.participants, botParticipant(dataRoot, memberId)]
  const next: GroupRecord = {
    ...group,
    participants,
    memberBotIds: deriveMemberBotIds(participants),
    updatedAt: Date.now(),
  }
  groups[at] = next
  writeGroups(dataRoot, groups)
  return next
}

/**
 * #256 — add an external CLI participant. The participant id is generated here
 * (`cli:<driver>:<short8>`), never supplied by the caller, and the worktree is
 * provisioned before the record is written. `skipWorktreeProvision` is a test
 * seam only.
 */
export async function addCliGroupMember(
  dataRoot: string,
  groupId: string,
  input: AddCliMemberInput,
): Promise<GroupRecord> {
  const id = assertSafeGroupId(groupId)
  const group = findGroup(dataRoot, id)
  if (!group) throw codedError(E_GROUP_NOT_FOUND, `groups: group "${id}" does not exist`)
  if (agentCount(group.participants) >= GROUP_MAX_MEMBERS) {
    throw codedError(E_GROUP_INVALID, `groups: at most ${GROUP_MAX_MEMBERS} members are supported`)
  }
  const taken = new Set(group.participants.map((p) => p.id))
  const participant = await buildCliParticipant(dataRoot, id, input, taken)
  const updated = mutateGroup(dataRoot, id, (current) => {
    if (current.participants.some((p) => p.id === participant.id)) return current
    const participants = [...current.participants, participant]
    return { ...current, participants, memberBotIds: deriveMemberBotIds(participants), updatedAt: Date.now() }
  })
  if (!updated) {
    await discardProvisioned([participant])
    throw codedError(E_GROUP_NOT_FOUND, `groups: group "${id}" does not exist`)
  }
  return updated
}

/**
 * Manual bot removal keeps the "a group is a conversation between at least two
 * agents" invariant. A bot DELETION goes through `handleBotDeletedInGroups`
 * instead, which is allowed to leave a one-member group behind (the group is
 * history).
 */
export function removeGroupMember(dataRoot: string, groupId: string, botId: string): GroupRecord {
  const id = assertSafeGroupId(groupId)
  const memberId = assertSafeBotId(botId)
  const groups = readGroups(dataRoot)
  const at = groups.findIndex((g) => g.id === id)
  if (at === -1) throw codedError(E_GROUP_NOT_FOUND, `groups: group "${id}" does not exist`)
  const group = groups[at] as GroupRecord
  if (!group.memberBotIds.includes(memberId)) return group
  const keptParticipants = group.participants.filter((p) => !(p.kind === 'bot' && p.id === memberId))
  const kept = deriveMemberBotIds(keptParticipants)
  if (kept.length < GROUP_MIN_MEMBERS) {
    // Removing this one would leave a group nothing can ever answer from. The
    // user's other options are create-a-group with the remaining members, or
    // delete the group.
    throw new Error(
      `groups: a group needs at least ${GROUP_MIN_MEMBERS} bots — add another bot before removing "${memberId}"`,
    )
  }
  const next: GroupRecord = {
    ...group,
    participants: keptParticipants,
    memberBotIds: kept,
    updatedAt: Date.now(),
  }
  groups[at] = next
  writeGroups(dataRoot, groups)
  return next
}

export interface RemoveParticipantResult {
  group: GroupRecord
  /** Present when a dirty/unmerged worktree was kept on disk instead of deleted. */
  preservedWorktree?: TeardownWorktreeResult
}

/**
 * #256 — remove ANY participant. The last human seat is refused (`E_GROUP_INVALID`):
 * a group with no user is a runaway loop with no one to yield to. A CLI
 * participant's worktree is torn down through `cliWorktree`, which PRESERVES
 * dirty/unmerged work and reports it — this function never `rm -rf`s a worktree.
 */
export async function removeGroupParticipant(
  dataRoot: string,
  groupId: string,
  participantId: string,
): Promise<RemoveParticipantResult> {
  const id = assertSafeGroupId(groupId)
  const participantKey = assertSafeParticipantId(participantId)
  const group = findGroup(dataRoot, id)
  if (!group) throw codedError(E_GROUP_NOT_FOUND, `groups: group "${id}" does not exist`)
  const participant = group.participants.find((p) => p.id === participantKey)
  if (!participant) {
    throw codedError(E_GROUP_INVALID, `groups: participant "${participantKey}" is not a member of "${id}"`)
  }
  if (participant.kind === 'user' && group.participants.filter((p) => p.kind === 'user').length <= 1) {
    throw codedError(
      E_GROUP_INVALID,
      `groups: cannot remove the only user "${participant.displayName}" — a group needs a human to yield to`,
    )
  }

  let preservedWorktree: TeardownWorktreeResult | undefined
  const meta = participant.cli
  if (participant.kind === 'cli' && meta?.worktreePath && meta.repoRoot) {
    const teardown = await teardownCliWorktree({
      worktreePath: meta.worktreePath,
      repoRoot: meta.repoRoot,
      ...(meta.branch ? { branch: meta.branch } : {}),
      ...(meta.baseCommit ? { baseCommit: meta.baseCommit } : {}),
    })
    if (teardown.preserved === true) preservedWorktree = teardown
  }

  const updated = mutateGroup(dataRoot, id, (current) => {
    const participants = current.participants.filter((p) => p.id !== participantKey)
    return { ...current, participants, memberBotIds: deriveMemberBotIds(participants), updatedAt: Date.now() }
  })
  if (!updated) throw codedError(E_GROUP_NOT_FOUND, `groups: group "${id}" does not exist`)
  return preservedWorktree ? { group: updated, preservedWorktree } : { group: updated }
}

/** Disband: the index row goes first, then the transcript folder. */
export function deleteGroup(dataRoot: string, groupId: string): { removed: boolean } {
  const id = assertSafeGroupId(groupId)
  const groups = readGroups(dataRoot)
  const kept = groups.filter((g) => g.id !== id)
  const removed = kept.length !== groups.length
  if (removed) writeGroups(dataRoot, kept)
  try {
    rmSync(groupDir(dataRoot, id), { recursive: true, force: true })
  } catch (error) {
    console.error('[groups] failed to remove transcript dir', id, error)
  }
  return { removed }
}

export interface DeleteGroupWithCleanupResult {
  removed: boolean
  preservedWorktrees: TeardownWorktreeResult[]
}

/**
 * #256 — disband a group whose CLI members own worktrees. Every worktree is
 * torn down first and any DIRTY / UNMERGED one is reported back instead of being
 * destroyed; the group record is deleted either way (the index is not the data).
 */
export async function deleteGroupWithCleanup(
  dataRoot: string,
  groupId: string,
): Promise<DeleteGroupWithCleanupResult> {
  const id = assertSafeGroupId(groupId)
  const group = findGroup(dataRoot, id)
  const preservedWorktrees: TeardownWorktreeResult[] = []
  if (group) {
    for (const participant of group.participants) {
      const meta = participant.cli
      if (participant.kind !== 'cli' || !meta?.worktreePath || !meta.repoRoot) continue
      try {
        const teardown = await teardownCliWorktree({
          worktreePath: meta.worktreePath,
          repoRoot: meta.repoRoot,
          ...(meta.branch ? { branch: meta.branch } : {}),
          ...(meta.baseCommit ? { baseCommit: meta.baseCommit } : {}),
        })
        if (teardown.preserved === true) preservedWorktrees.push(teardown)
      } catch (error) {
        // A teardown that could not even be attempted must keep the files.
        preservedWorktrees.push({
          removed: false,
          preserved: true,
          reason: 'error',
          path: meta.worktreePath,
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  const { removed } = deleteGroup(dataRoot, id)
  return { removed, preservedWorktrees }
}

/**
 * The bot-deletion hook (#249 cascade). Drops the bot from every membership but
 * leaves every message — including the ones it wrote — byte-identical.
 *
 * A group may end up with only its human seat: it is kept on purpose. It is a
 * transcript of a conversation that really happened, and silently deleting the
 * user's history because a bot went away is the worse failure.
 */
export function handleBotDeletedInGroups(dataRoot: string, botId: string): { updated: string[] } {
  const updated: string[] = []
  try {
    const id = assertSafeBotId(String(botId))
    const groups = readGroups(dataRoot)
    let changed = false
    const next = groups.map((g) => {
      if (!g.memberBotIds.includes(id)) return g
      changed = true
      updated.push(g.id)
      const participants = g.participants.filter((p) => !(p.kind === 'bot' && p.id === id))
      return {
        ...g,
        participants,
        memberBotIds: deriveMemberBotIds(participants),
        updatedAt: Date.now(),
      }
    })
    if (changed) {
      writeGroups(dataRoot, next)
      // #268 — push AFTER the write, one event per changed group: the renderer
      // re-lists immediately and would otherwise redraw the stale member (2x2
      // avatar grid, member count, `@` candidates) until the next manual reload.
      for (const groupId of updated) emitGroupsChanged({ groupId })
    }
  } catch (error) {
    // Never fail a bot deletion over the group index; log so it is not silent.
    console.error('[groups] failed to update groups after bot delete', botId, error)
  }
  return { updated }
}

/**
 * #256 — forget a CLI's resume handle. The next turn starts a fresh CLI session
 * while keeping the participant, its worktree and its delta cursor.
 */
export function resetCliMemberSession(dataRoot: string, groupId: string, participantId: string): GroupRecord {
  const id = assertSafeGroupId(groupId)
  const participantKey = assertSafeParticipantId(participantId)
  const group = findGroup(dataRoot, id)
  if (!group) throw codedError(E_GROUP_NOT_FOUND, `groups: group "${id}" does not exist`)
  const participant = group.participants.find((p) => p.id === participantKey)
  if (!participant) {
    throw codedError(E_GROUP_INVALID, `groups: participant "${participantKey}" is not a member of "${id}"`)
  }
  if (participant.kind !== 'cli' || !participant.cli) {
    throw codedError(E_GROUP_INVALID, `groups: participant "${participantKey}" is not a CLI member`)
  }
  const updated = mutateGroup(dataRoot, id, (current) => {
    const participants = current.participants.map((p) =>
      p.id === participantKey && p.kind === 'cli' && p.cli ? { ...p, cli: resetCliSessionHandle(p.cli) } : p,
    )
    return { ...current, participants, memberBotIds: deriveMemberBotIds(participants), updatedAt: Date.now() }
  })
  if (!updated) throw codedError(E_GROUP_NOT_FOUND, `groups: group "${id}" does not exist`)
  return updated
}

// ── Transcript ──────────────────────────────────────────────────────────────

function normalizeMention(raw: unknown): GroupMention | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const kind = cleanParticipantKind(rec.kind)
  if (!kind || typeof rec.id !== 'string') return null
  try {
    assertSafeParticipantId(rec.id)
  } catch {
    return null
  }
  return { id: rec.id, kind, displayName: cleanDisplayName(rec.displayName, rec.id) }
}

function normalizeProgress(raw: unknown): CliProgressEvent[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: CliProgressEvent[] = []
  for (const item of raw.slice(0, 200)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const kind = rec.kind
    if (kind !== 'status' && kind !== 'tool' && kind !== 'thought' && kind !== 'delta') continue
    out.push({
      kind,
      summary: typeof rec.summary === 'string' ? rec.summary.slice(0, 200) : '',
      timestamp: typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp) ? rec.timestamp : 0,
    })
  }
  return out.length > 0 ? out : undefined
}

function normalizeMessage(raw: unknown): GroupMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.id !== 'string' || typeof rec.groupId !== 'string') return null
  if (rec.senderType !== 'user' && rec.senderType !== 'bot' && rec.senderType !== 'cli') return null
  if (typeof rec.text !== 'string') return null
  const senderType = rec.senderType
  const senderBotId =
    typeof rec.senderBotId === 'string' && rec.senderBotId !== '' ? rec.senderBotId : undefined
  // Backfill #256 fields from the #253 shape (and never trust a mismatched pair).
  const senderKind: ParticipantKind =
    cleanParticipantKind(rec.senderKind) ?? (senderType === 'cli' ? 'cli' : senderType)
  let senderId: string
  if (typeof rec.senderId === 'string' && rec.senderId !== '') {
    senderId = rec.senderId
  } else if (senderType === 'user') {
    senderId = LOCAL_USER_PARTICIPANT_ID
  } else if (senderBotId) {
    senderId = senderBotId
  } else {
    senderId = senderType === 'bot' ? `bot:unknown` : 'cli:unknown'
  }
  const message: GroupMessage = {
    id: rec.id,
    groupId: rec.groupId,
    senderType,
    senderId,
    senderKind,
    text: rec.text,
    createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
  }
  if (senderBotId) message.senderBotId = senderBotId
  if (Array.isArray(rec.mentions)) {
    const mentions: GroupMention[] = []
    for (const item of rec.mentions) {
      const mention = normalizeMention(item)
      if (mention) mentions.push(mention)
    }
    if (mentions.length > 0) message.mentions = mentions
  }
  const progress = normalizeProgress(rec.cliProgress)
  if (progress) message.cliProgress = progress
  if (rec.cliMeta && typeof rec.cliMeta === 'object') {
    const cliRecord = rec.cliMeta as Record<string, unknown>
    const driver = cleanDriver(cliRecord.driver)
    const workdir = cleanPathText(cliRecord.workdir)
    if (driver && workdir) {
      const cliMeta: NonNullable<GroupMessage['cliMeta']> = {
        driver,
        workdir,
        permissionMode: cleanPermissionMode(cliRecord.permissionMode),
      }
      const worktreePath = cleanPathText(cliRecord.worktreePath)
      if (worktreePath) cliMeta.worktreePath = worktreePath
      message.cliMeta = cliMeta
    }
  }
  if (Array.isArray(rec.a2aTraces)) message.a2aTraces = rec.a2aTraces as A2aTraceRef[]
  return message
}

/** Tail-bounded read: a long-lived group must not become an unbounded read. */
export function readGroupMessages(dataRoot: string, groupId: string, limit = MAX_READ_MESSAGES): GroupMessage[] {
  let text = ''
  try {
    text = readFileSync(groupMessagesPath(dataRoot, groupId), 'utf-8')
  } catch {
    return []
  }
  const rows: GroupMessage[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const msg = normalizeMessage(JSON.parse(line))
      if (msg) rows.push(msg)
    } catch {
      /* torn line: skip, never fail the read */
    }
  }
  return rows.slice(-Math.max(1, Math.min(limit, MAX_READ_MESSAGES)))
}

function appendMessages(dataRoot: string, groupId: string, messages: readonly GroupMessage[]): void {
  if (messages.length === 0) return
  const file = groupMessagesPath(dataRoot, groupId)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, messages.map((m) => `${JSON.stringify(m)}\n`).join(''), {
    encoding: 'utf-8',
    mode: 0o600,
  })
}

// ── Turn routing ────────────────────────────────────────────────────────────

export interface SendGroupMessageOpts {
  text: string
  /** `auto` mode only: who answers first. Omitted ⇒ the first bot member. */
  coordinatorBotId?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** Test / pack seam for the per-bot run (see `A2aRunTargetFn`). */
  runTargetFn?: A2aRunTargetFn
  /** Test seam for the external CLI run (the real one is `runCliTurn`). */
  runCliFn?: (req: CliTurnRequest) => Promise<CliTurnResult>
  /** Live progress of a CLI turn (forwarded to the renderer over IPC). */
  onCliProgress?: (ev: { groupId: string; participantId: string; event: CliProgressEvent }) => void
  /** Test seam: lower the `auto` reply budget (`MAX_GROUP_AUTO_TURNS` ceiling). */
  maxAutoTurns?: number
}

export type SendGroupMessageResult =
  | {
      ok: true
      /** Legacy name (#253): every addressed participant id, bots AND CLIs. */
      addressedBotIds: string[]
      /** #256 — the CLI participants addressed by this turn. */
      addressedCliIds: string[]
      /** #256 — true when a reply handed the turn back to the human. */
      yieldedToUser: boolean
      messages: GroupMessage[]
      group: GroupRecord
    }
  | { ok: false; message: string; fatiaoCode?: string }

function newMessage(input: Omit<GroupMessage, 'id' | 'createdAt'>): GroupMessage {
  return { ...input, id: `msg-${randomUUID()}`, createdAt: Date.now() }
}

function participantName(participants: readonly GroupParticipant[], id: string): string {
  return participants.find((p) => p.id === id)?.displayName ?? id
}

/**
 * The host-authored block every participant sees. It is what makes `@You` and a
 * CLI's own workdir addressable instead of magic strings the model has to guess.
 */
export function buildParticipantDirectory(participants: readonly GroupParticipant[]): string {
  const lines: string[] = ['--- host: group participants (address one with @DisplayName) ---']
  for (const participant of participants) {
    let role: string
    if (participant.kind === 'user') {
      role = 'user — the human. @mention them to hand the turn back'
    } else if (participant.kind === 'bot') {
      role = 'bot — an in-process agent seat'
    } else {
      const cli = participant.cli
      const bits = [cli?.driver ?? 'cli']
      if (cli?.permissionMode) bits.push(cli.permissionMode)
      const where = cli?.effectiveWorkdir ?? cli?.workdir
      if (where) bits.push(`workdir ${where}`)
      role = `cli — an external coding agent (${bits.join(', ')})`
    }
    lines.push(`- @${participant.displayName} — ${participant.kind} (${role})`)
  }
  lines.push('Do not @mention a participant you do not need an answer from.')
  return lines.join('\n')
}

function describeSender(participants: readonly GroupParticipant[], message: GroupMessage): string {
  const known = participants.find((p) => p.id === message.senderId)
  const name = known?.displayName ?? message.senderBotId ?? message.senderId
  return `${message.senderKind}: ${name}`
}

/**
 * #256 — the delta a CLI participant missed. `lastSeenMessageId` is the cursor
 * persisted on the participant; the triggering message is always included
 * because it was appended before this runs.
 */
function buildDeltaContext(
  dataRoot: string,
  group: GroupRecord,
  participant: GroupParticipant,
): { text: string; seenThroughId?: string } {
  const messages = readGroupMessages(dataRoot, group.id)
  const sinceId = participant.cli?.lastSeenMessageId
  let start = 0
  if (sinceId) {
    const at = messages.findIndex((m) => m.id === sinceId)
    if (at >= 0) start = at + 1
  }
  const slice = messages.slice(start)
  const lines = slice.map((m) => `[${describeSender(group.participants, m)}] ${m.text}`)
  const header = `--- host: ${slice.length} group message(s) since your last turn ---`
  return {
    text: `${header}\n${lines.length > 0 ? lines.join('\n') : '(no new messages)'}`,
    ...(slice.length > 0 ? { seenThroughId: (slice[slice.length - 1] as GroupMessage).id } : {}),
  }
}

/** Persist one CLI participant's turn state, re-reading first (no lost writes). */
function persistCliTurnState(
  dataRoot: string,
  groupId: string,
  participantId: string,
  patch: { sessionHandle?: string; lastSeenMessageId?: string },
): void {
  try {
    mutateGroup(dataRoot, groupId, (current) => {
      const at = current.participants.findIndex((p) => p.id === participantId && p.kind === 'cli')
      if (at === -1) return current
      const participant = current.participants[at] as GroupParticipant
      if (!participant.cli) return current
      const meta: CliParticipantMeta = { ...participant.cli }
      if (patch.sessionHandle !== undefined) meta.sessionHandle = patch.sessionHandle
      if (patch.lastSeenMessageId !== undefined) meta.lastSeenMessageId = patch.lastSeenMessageId
      const participants = [...current.participants]
      participants[at] = { ...participant, cli: meta }
      return { ...current, participants, memberBotIds: deriveMemberBotIds(participants), updatedAt: Date.now() }
    })
  } catch (error) {
    // The transcript row already records the turn; failing the whole send over a
    // cursor write would lose the user's message.
    console.error('[groups] failed to persist CLI turn state', participantId, error)
  }
}

async function invokeCliParticipant(input: {
  dataRoot: string
  group: GroupRecord
  participant: GroupParticipant
  prompt: string
  hopChain: string[]
  opts: SendGroupMessageOpts
  runCliFn: (req: CliTurnRequest) => Promise<CliTurnResult>
}): Promise<{ reply: string; progress: CliProgressEvent[]; sessionHandle?: string }> {
  const { participant, group, opts } = input
  const meta = participant.cli as CliParticipantMeta
  const progress: CliProgressEvent[] = []
  let lastResult: CliTurnResult | undefined

  const runTargetFn: A2aRunTargetFn = async (req) => {
    const turn: CliTurnRequest = {
      participantId: participant.id,
      driver: meta.driver,
      prompt: req.message,
      workdir: meta.effectiveWorkdir ?? meta.workdir,
      permissionMode: meta.permissionMode,
      ...(meta.sessionHandle ? { sessionHandle: meta.sessionHandle } : {}),
      ...(meta.modelOverride ? { modelOverride: meta.modelOverride } : {}),
      ...(meta.customCommand ? { customCommand: meta.customCommand } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      signal: req.signal,
      onProgress: (event) => {
        progress.push(event)
        try {
          opts.onCliProgress?.({ groupId: group.id, participantId: participant.id, event })
        } catch {
          /* a throwing sink must not kill the turn */
        }
      },
    }
    let result: CliTurnResult
    try {
      const workdir = turn.workdir
      result =
        meta.isolationMode === 'mutex'
          ? await withWorkdirMutex(workdir, () => input.runCliFn(turn))
          : await input.runCliFn(turn)
    } catch (error) {
      result = {
        ok: false,
        code: 'E_CLI_FAILED',
        message: error instanceof Error ? error.message : String(error),
        progress,
      }
    }
    lastResult = result
    for (const event of result.progress) {
      if (!progress.includes(event)) progress.push(event)
    }
    return result.ok
      ? { ok: true, text: result.reply }
      : { ok: false, message: `${result.code}: ${result.message}` }
  }

  const res = await invokeA2a({
    dataRoot: input.dataRoot,
    callerBotId: input.hopChain.length > 0 ? (input.hopChain[input.hopChain.length - 1] as string) : GROUP_USER_CALLER,
    targetBotId: participant.id,
    targetKind: 'cli',
    targetDisplayName: participant.displayName,
    message: input.prompt,
    hopChain: input.hopChain,
    // A CLI turn is slower than an in-process bot turn; both stay under the
    // A2A hard ceiling.
    timeoutMs: opts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS,
    ...(opts.signal ? { signal: opts.signal } : {}),
    runTargetFn,
  })

  const reply = res.ok ? res.reply : `${res.code}: ${res.message}`
  return {
    reply,
    progress,
    ...(lastResult && lastResult.ok && lastResult.sessionHandle ? { sessionHandle: lastResult.sessionHandle } : {}),
  }
}

/**
 * Append the user turn, then run the participants this group's routing mode
 * selects.
 *
 * `mention` (default): only @-mentioned MEMBERS reply, in mention order; a
 * non-member mention resolves to nothing (the parser is given the participants
 * only).
 * `auto`: the coordinator (or first bot) replies and may @-mention participants
 * to continue, bounded by `MAX_GROUP_AUTO_TURNS` replies for the whole user
 * turn. A CLI is only ever run when explicitly mentioned — never auto-selected.
 *
 * Returns `{ok:true}` even when nobody was addressed — "no participant was
 * named" is a normal outcome, not an error (`addressedBotIds: []`).
 */
export async function sendGroupMessage(
  dataRoot: string,
  groupId: string,
  opts: SendGroupMessageOpts,
): Promise<SendGroupMessageResult> {
  const group = findGroup(dataRoot, groupId)
  if (!group) return { ok: false, message: `groups: group "${groupId}" does not exist`, fatiaoCode: E_GROUP_NOT_FOUND }
  let text: string
  try {
    text = cleanText(opts?.text)
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      fatiaoCode: E_GROUP_INVALID,
    }
  }

  const participants = group.participants
  const directory = buildParticipantDirectory(participants)
  const runCliFn = opts.runCliFn ?? runCliTurn

  // EVERY message carries structured mentions, the user's included: the renderer
  // highlights `@` without re-parsing text, and the routing reads the same list.
  const userMentions = parseParticipantMentions(text, participants)
  const userMessage = newMessage({
    groupId: group.id,
    senderType: 'user',
    senderKind: 'user',
    senderId: LOCAL_USER_PARTICIPANT_ID,
    text,
    ...(userMentions.length > 0 ? { mentions: userMentions } : {}),
  })
  appendMessages(dataRoot, group.id, [userMessage])

  const replies: GroupMessage[] = []
  const addressed: string[] = []
  const addressedCli: string[] = []
  let yieldedToUser = false

  const runAgentTurn = async (
    participant: GroupParticipant,
    message: string,
    hopChain: string[],
  ): Promise<{ ok: boolean; text: string; message: GroupMessage }> => {
    if (participant.kind === 'cli') {
      const delta = buildDeltaContext(dataRoot, group, participant)
      const prompt = `${directory}\n\n${delta.text}`
      const out = await invokeCliParticipant({
        dataRoot,
        group,
        participant,
        prompt,
        hopChain,
        opts,
        runCliFn,
      })
      const meta = participant.cli as CliParticipantMeta
      const mentions = parseParticipantMentions(out.reply, participants, participant.id)
      // The cursor moves to the newest message the CLI was SHOWN, so the next
      // turn starts exactly where this one ended.
      persistCliTurnState(dataRoot, group.id, participant.id, {
        ...(out.sessionHandle ? { sessionHandle: out.sessionHandle } : {}),
        ...(delta.seenThroughId ? { lastSeenMessageId: delta.seenThroughId } : {}),
      })
      const messageRow = newMessage({
        groupId: group.id,
        senderType: 'cli',
        senderKind: 'cli',
        senderId: participant.id,
        text: out.reply,
        ...(mentions.length > 0 ? { mentions } : {}),
        ...(out.progress.length > 0 ? { cliProgress: out.progress } : {}),
        cliMeta: {
          driver: meta.driver,
          workdir: meta.effectiveWorkdir ?? meta.workdir,
          ...(meta.worktreePath ? { worktreePath: meta.worktreePath } : {}),
          permissionMode: meta.permissionMode,
        },
        ...(out.reply.startsWith('E_') ? {} : {}),
      })
      return { ok: !/^E_[A-Z_]+:/.test(out.reply), text: out.reply, message: messageRow }
    }

    const res = await invokeA2a({
      dataRoot,
      callerBotId: hopChain.length > 0 ? (hopChain[hopChain.length - 1] as string) : GROUP_USER_CALLER,
      targetBotId: participant.id,
      targetDisplayName: participant.displayName,
      message,
      hopChain,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.runTargetFn ? { runTargetFn: opts.runTargetFn } : {}),
    })
    if (!res.ok) {
      // A refused/failed turn is still an event in the conversation: it gets a
      // row (attributed to the participant that was asked, with its trace
      // status) so the user sees WHY nobody answered instead of a silent void.
      return {
        ok: false,
        text: res.message,
        message: newMessage({
          groupId: group.id,
          senderType: 'bot',
          senderKind: 'bot',
          senderId: participant.id,
          senderBotId: participant.id,
          text: `${res.code}: ${res.message}`,
          ...(res.trace ? { a2aTraces: [traceRef(res.trace)] } : {}),
        }),
      }
    }
    const mentions = parseParticipantMentions(res.reply, participants, participant.id)
    return {
      ok: true,
      text: res.reply,
      message: newMessage({
        groupId: group.id,
        senderType: 'bot',
        senderKind: 'bot',
        senderId: participant.id,
        senderBotId: participant.id,
        text: res.reply,
        ...(mentions.length > 0 ? { mentions } : {}),
        a2aTraces: [traceRef(res.trace)],
      }),
    }
  }

  const remember = (participant: GroupParticipant, row: GroupMessage): void => {
    addressed.push(participant.id)
    if (participant.kind === 'cli') addressedCli.push(participant.id)
    replies.push(row)
    appendMessages(dataRoot, group.id, [row])
  }

  const participantsById = new Map(participants.map((p) => [p.id, p]))
  const agentMentionsOf = (row: GroupMessage): GroupParticipant[] => {
    const mentions = row.mentions ?? []
    const out: GroupParticipant[] = []
    for (const mention of mentions) {
      if (mention.kind === 'user') continue
      const participant = participantsById.get(mention.id)
      if (participant) out.push(participant)
    }
    return out
  }
  const mentionsUser = (row: GroupMessage): boolean =>
    (row.mentions ?? []).some((mention) => mention.kind === 'user')

  if (group.routingMode === 'auto') {
    const budget = Math.max(1, Math.min(opts.maxAutoTurns ?? MAX_GROUP_AUTO_TURNS, MAX_GROUP_AUTO_TURNS))
    type Turn = { participant: GroupParticipant; text: string; hopChain: string[] }
    const queue: Turn[] = []
    const explicit = userMentions
      .map((mention) => participantsById.get(mention.id))
      .filter((p): p is GroupParticipant => p !== undefined && p.kind !== 'user')
    if (explicit.length > 0) {
      // An explicit @ wins over the coordinator — and it is the ONLY way a CLI
      // can ever run in auto mode.
      for (const participant of explicit) queue.push({ participant, text, hopChain: [] })
    } else {
      const coordinator =
        opts.coordinatorBotId && group.memberBotIds.includes(opts.coordinatorBotId)
          ? participantsById.get(opts.coordinatorBotId)
          : participants.find((p) => p.kind === 'bot')
      // No bot member ⇒ nobody is auto-selected (CLIs need an explicit @).
      if (coordinator && coordinator.kind === 'bot') queue.push({ participant: coordinator, text, hopChain: [] })
    }

    const spoke = new Set<string>()
    while (queue.length > 0 && replies.length < budget) {
      const turn = queue.shift() as Turn
      if (spoke.has(turn.participant.id)) continue
      spoke.add(turn.participant.id)
      const out = await runAgentTurn(turn.participant, turn.text, turn.hopChain)
      remember(turn.participant, out.message)
      // An errored turn ends the chain: continuing would talk to participants
      // about a failure the user has to see first.
      if (!out.ok) break
      const followed = agentMentionsOf(out.message).filter((p) => !spoke.has(p.id))
      // Turn-yielding: a reply that names ONLY the human hands the turn back and
      // stops the autonomous chain — the user decides what happens next.
      if (mentionsUser(out.message) && followed.length === 0) {
        yieldedToUser = true
        break
      }
      for (const participant of followed) {
        queue.push({
          participant,
          text: out.text,
          hopChain: [...turn.hopChain, turn.participant.id],
        })
      }
    }
  } else {
    const targets = userMentions
      .map((mention) => participantsById.get(mention.id))
      .filter((p): p is GroupParticipant => p !== undefined && p.kind !== 'user')
    for (const participant of targets) {
      const out = await runAgentTurn(participant, `${directory}\n\n${text}`, [])
      remember(participant, out.message)
    }
  }

  const latest = findGroup(dataRoot, group.id) ?? group
  return {
    ok: true,
    addressedBotIds: addressed,
    addressedCliIds: addressedCli,
    yieldedToUser,
    messages: [userMessage, ...replies],
    group: latest,
  }
}
