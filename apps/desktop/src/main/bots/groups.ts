// bots/groups.ts — multi-bot group chats (#253).
//
// A group is a NAMED membership list over the existing bots, not a new kind of
// agent: every reply is still one bot running in its own context (`a2a.ts`), and
// the group only decides WHO speaks and in what order.
//
//   `<dataRoot>/bots/groups.json`                     membership (atomic rewrite)
//   `<dataRoot>/bots/groups/<groupId>/messages.jsonl` transcript (append-only)
//
// Two routing modes, both bounded:
//   · `mention` (default) — only the members the user @-mentioned answer, in the
//     order they were mentioned. Zero mentions ⇒ zero runs. That is the whole
//     anti-spam rule: a group must never turn one message into N bills.
//   · `auto` — the coordinator (or the first member) answers, and may hand the
//     conversation on by @-mentioning members; `MAX_GROUP_AUTO_TURNS` bot replies
//     is a hard budget for the whole user turn.
//
// Deleting a bot (via the #249 cascade) removes it from every membership but
// NEVER from the transcript: "Bot X said this" is history, not membership.
//
// ELECTRON-FREE (plain node fs) so `groups.selfcheck.mjs` drives the real code.

import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertSafeBotId } from './types'
import { botsRootDir, getBot } from './store'
import {
  type A2aRunTargetFn,
  type A2aTraceRef,
  invokeA2a,
  parseBotMentions,
  traceRef,
} from './a2a'

export const GROUPS_FILE_NAME = 'groups.json'
export const GROUPS_DIR_NAME = 'groups'
export const GROUP_MESSAGES_FILE_NAME = 'messages.jsonl'
export const GROUPS_STORE_VERSION = 1

/** Group names are UI labels; the id is generated and never user-controlled. */
export const GROUP_NAME_MAX_CHARS = 64
export const GROUP_TEXT_MAX_CHARS = 32_768
export const GROUP_MIN_MEMBERS = 2
export const GROUP_MAX_MEMBERS = 32
const MAX_GROUPS = 100
const MAX_READ_MESSAGES = 500
const INDEX_FILE_MAX_BYTES = 1024 * 1024

/**
 * Hard budget on bot replies for ONE `auto` user turn. Everything the bots say
 * to each other past this is refused by the A2A hop guard anyway.
 */
export const MAX_GROUP_AUTO_TURNS = 3

/** A group turn is a user turn, not a bot turn: it is the trace's caller id. */
export const GROUP_USER_CALLER = 'user'

export type GroupRoutingMode = 'mention' | 'auto'

export interface GroupRecord {
  id: string
  name: string
  memberBotIds: string[]
  routingMode: GroupRoutingMode
  createdAt: number
  updatedAt: number
}

export interface GroupMessage {
  id: string
  groupId: string
  senderType: 'user' | 'bot'
  senderBotId?: string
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

function normalizeGroup(raw: unknown): GroupRecord | null {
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
  let memberBotIds: string[]
  let routingMode: GroupRoutingMode
  try {
    name = cleanName(rec.name)
    memberBotIds = cleanMembers(rec.memberBotIds)
    routingMode = cleanMode(rec.routingMode)
  } catch {
    return null
  }
  const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : createdAt
  return { id, name, memberBotIds, routingMode, createdAt, updatedAt }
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
  const seen = new Set<string>()
  const out: GroupRecord[] = []
  for (const item of list.slice(0, MAX_GROUPS)) {
    const group = normalizeGroup(item)
    if (!group || seen.has(group.id)) continue
    seen.add(group.id)
    out.push(group)
  }
  return out
}

function writeGroups(dataRoot: string, groups: GroupRecord[]): void {
  writeJsonAtomic(groupsFilePath(assertDataRoot(dataRoot)), { version: GROUPS_STORE_VERSION, groups })
}

function findGroup(dataRoot: string, groupId: string): GroupRecord | undefined {
  const id = assertSafeGroupId(groupId)
  return readGroups(dataRoot).find((g) => g.id === id)
}

// ── CRUD ────────────────────────────────────────────────────────────────────

/**
 * @throws when the membership is invalid (< 2 unique EXISTING bots, unknown id).
 * `routingMode` defaults to `mention`: the silent-safe mode.
 */
export function createGroup(
  dataRoot: string,
  input: { name: string; memberBotIds: string[]; routingMode?: GroupRoutingMode; id?: string },
): GroupRecord {
  const name = cleanName(input?.name)
  const memberBotIds = cleanMembers(input?.memberBotIds)
  if (memberBotIds.length < GROUP_MIN_MEMBERS) {
    throw new Error(`groups: a group needs at least ${GROUP_MIN_MEMBERS} bots`)
  }
  assertMembersExist(dataRoot, memberBotIds)
  const routingMode = cleanMode(input?.routingMode)
  const groups = readGroups(dataRoot)
  if (groups.length >= MAX_GROUPS) throw new Error(`groups: at most ${MAX_GROUPS} groups are supported`)
  const id = input?.id === undefined ? `grp-${randomUUID()}` : assertSafeGroupId(input.id)
  if (groups.some((g) => g.id === id)) throw new Error(`groups: group "${id}" already exists`)

  const now = Date.now()
  const group: GroupRecord = { id, name, memberBotIds, routingMode, createdAt: now, updatedAt: now }
  writeGroups(dataRoot, [...groups, group])
  mkdirSync(groupDir(dataRoot, id), { recursive: true })
  return group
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
  if (at === -1) throw new Error(`groups: group "${groupId}" does not exist`)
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
  if (at === -1) throw new Error(`groups: group "${id}" does not exist`)
  const group = groups[at]
  if (group.memberBotIds.includes(memberId)) return group
  if (group.memberBotIds.length >= GROUP_MAX_MEMBERS) {
    throw new Error(`groups: at most ${GROUP_MAX_MEMBERS} members are supported`)
  }
  const next: GroupRecord = {
    ...group,
    memberBotIds: [...group.memberBotIds, memberId],
    updatedAt: Date.now(),
  }
  groups[at] = next
  writeGroups(dataRoot, groups)
  return next
}

/**
 * Manual removal keeps the "a group is a conversation between at least two bots"
 * invariant. A bot DELETION goes through `handleBotDeletedInGroups` instead,
 * which is allowed to leave a one-member group behind (the group is history).
 */
export function removeGroupMember(dataRoot: string, groupId: string, botId: string): GroupRecord {
  const id = assertSafeGroupId(groupId)
  const memberId = assertSafeBotId(botId)
  const groups = readGroups(dataRoot)
  const at = groups.findIndex((g) => g.id === id)
  if (at === -1) throw new Error(`groups: group "${id}" does not exist`)
  const group = groups[at]
  if (!group.memberBotIds.includes(memberId)) return group
  const kept = group.memberBotIds.filter((m) => m !== memberId)
  if (kept.length < GROUP_MIN_MEMBERS) {
    // Removing this one would leave a group nothing can ever answer from. The
    // user's other options are create-a-group with the remaining members, or
    // delete the group.
    throw new Error(
      `groups: a group needs at least ${GROUP_MIN_MEMBERS} bots — add another bot before removing "${memberId}"`,
    )
  }
  const next: GroupRecord = { ...group, memberBotIds: kept, updatedAt: Date.now() }
  groups[at] = next
  writeGroups(dataRoot, groups)
  return next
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

/**
 * The bot-deletion hook (#249 cascade). Drops the bot from every membership but
 * leaves every message — including the ones it wrote — byte-identical.
 *
 * A group may end up with 0 or 1 members: it is kept on purpose. It is a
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
      return { ...g, memberBotIds: g.memberBotIds.filter((m) => m !== id), updatedAt: Date.now() }
    })
    if (changed) writeGroups(dataRoot, next)
  } catch (error) {
    // Never fail a bot deletion over the group index; log so it is not silent.
    console.error('[groups] failed to update groups after bot delete', botId, error)
  }
  return { updated }
}

// ── Transcript ──────────────────────────────────────────────────────────────

function normalizeMessage(raw: unknown): GroupMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.id !== 'string' || typeof rec.groupId !== 'string') return null
  if (rec.senderType !== 'user' && rec.senderType !== 'bot') return null
  if (typeof rec.text !== 'string') return null
  const message: GroupMessage = {
    id: rec.id,
    groupId: rec.groupId,
    senderType: rec.senderType,
    text: rec.text,
    createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
  }
  if (typeof rec.senderBotId === 'string' && rec.senderBotId !== '') message.senderBotId = rec.senderBotId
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
  /** `auto` mode only: who answers first. Omitted ⇒ the first member. */
  coordinatorBotId?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** Test / pack seam for the per-bot run (see `A2aRunTargetFn`). */
  runTargetFn?: A2aRunTargetFn
  /** Test seam: lower the `auto` reply budget (`MAX_GROUP_AUTO_TURNS` ceiling). */
  maxAutoTurns?: number
}

export type SendGroupMessageResult =
  | { ok: true; addressedBotIds: string[]; messages: GroupMessage[]; group: GroupRecord }
  | { ok: false; message: string; fatiaoCode?: string }

const E_GROUP_NOT_FOUND = 'E_GROUP_NOT_FOUND'
const E_GROUP_INVALID = 'E_GROUP_INVALID'

function newMessage(input: Omit<GroupMessage, 'id' | 'createdAt'>): GroupMessage {
  return { ...input, id: `msg-${randomUUID()}`, createdAt: Date.now() }
}

/**
 * Append the user turn, then run the bots this group's routing mode selects.
 *
 * `mention` (default): only @-mentioned MEMBERS reply, in mention order; a
 * non-member mention resolves to nothing (the parser is given member bots only).
 * `auto`: the coordinator replies and may @-mention members to continue, bounded
 * by `MAX_GROUP_AUTO_TURNS` bot replies for the whole user turn.
 *
 * Returns `{ok:true}` even when nobody was addressed — "no bot was named" is a
 * normal outcome, not an error (`addressedBotIds: []`).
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

  const userMessage = newMessage({ groupId: group.id, senderType: 'user', text })
  appendMessages(dataRoot, group.id, [userMessage])

  // Membership is the ONLY source of addressable bots here.
  const memberBots = group.memberBotIds
    .map((id) => getBot(dataRoot, id))
    .filter((b): b is NonNullable<typeof b> => b !== undefined)

  const runOne = async (
    botId: string,
    message: string,
    hopChain: string[],
  ): Promise<{ message: GroupMessage; ok: boolean; text: string }> => {
    const res = await invokeA2a({
      dataRoot,
      callerBotId: hopChain.length === 0 ? GROUP_USER_CALLER : hopChain[hopChain.length - 1],
      targetBotId: botId,
      message,
      hopChain,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.runTargetFn ? { runTargetFn: opts.runTargetFn } : {}),
    })
    if (!res.ok) {
      // A refused/failed turn is still an event in the conversation: it gets a
      // row (attributed to the bot that was asked, with its trace status) so the
      // user sees WHY nobody answered instead of a silent void.
      return {
        ok: false,
        text: res.message,
        message: newMessage({
          groupId: group.id,
          senderType: 'bot',
          senderBotId: botId,
          text: `${res.code}: ${res.message}`,
          ...(res.trace ? { a2aTraces: [traceRef(res.trace)] } : {}),
        }),
      }
    }
    return {
      ok: true,
      text: res.reply,
      message: newMessage({
        groupId: group.id,
        senderType: 'bot',
        senderBotId: botId,
        text: res.reply,
        a2aTraces: [traceRef(res.trace)],
      }),
    }
  }

  const replies: GroupMessage[] = []
  const addressed: string[] = []

  if (group.routingMode === 'auto') {
    const budget = Math.max(1, Math.min(opts.maxAutoTurns ?? MAX_GROUP_AUTO_TURNS, MAX_GROUP_AUTO_TURNS))
    const first =
      opts.coordinatorBotId && group.memberBotIds.includes(opts.coordinatorBotId)
        ? opts.coordinatorBotId
        : memberBots[0]?.id
    type Turn = { botId: string; text: string; hopChain: string[] }
    const queue: Turn[] = first ? [{ botId: first, text, hopChain: [] }] : []
    const spoke = new Set<string>()
    while (queue.length > 0 && replies.length < budget) {
      const turn = queue.shift() as Turn
      if (spoke.has(turn.botId)) continue
      spoke.add(turn.botId)
      const out = await runOne(turn.botId, turn.text, turn.hopChain)
      addressed.push(turn.botId)
      replies.push(out.message)
      // An errored turn ends the chain: continuing would talk to bots about a
      // failure the user has to see first.
      if (!out.ok) break
      // Follow-ups: members this reply @-mentioned, never the speaker, never
      // someone who already had a turn (the A2A hop guard would refuse it).
      for (const nextId of parseBotMentions(out.text, memberBots, turn.botId)) {
        if (spoke.has(nextId)) continue
        queue.push({ botId: nextId, text: out.text, hopChain: [...turn.hopChain, turn.botId] })
      }
    }
  } else {
    const mentioned = parseBotMentions(text, memberBots)
    for (const botId of mentioned) {
      const out = await runOne(botId, text, [])
      addressed.push(botId)
      replies.push(out.message)
    }
  }

  appendMessages(dataRoot, group.id, replies)
  return {
    ok: true,
    addressedBotIds: addressed,
    messages: [userMessage, ...replies],
    group,
  }
}
