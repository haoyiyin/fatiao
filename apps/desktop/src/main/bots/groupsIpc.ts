// bots/groupsIpc.ts — group chats + the A2A bus, on the wire (#253, #256).
//
//   groups:list        ()                              → Result<GroupRecord[]>
//   groups:get         ({ groupId })                   → Result<GroupRecord>
//   groups:create      ({ name, memberBotIds, routingMode? }) → Result<GroupRecord>
//   groups:update      ({ groupId, patch })            → Result<GroupRecord>
//   groups:addMember   ({ groupId, botId })            → Result<GroupRecord>
//   groups:removeMember({ groupId, botId })            → Result<GroupRecord>
//   groups:delete      ({ groupId })                   → Result<{ removed: boolean }>
//   groups:messages    ({ groupId, limit? })           → Result<GroupMessage[]>
//   groups:send        ({ groupId, text, … })          → Result<SendGroupMessageResult>
//   a2a:traces         ({ limit?, botId? })            → Result<A2aTrace[]>
//   a2a:invoke         ({ callerBotId, targetBotId, … }) → Result<…>
//
// #256 — external CLI participants are group members like bots are:
//   groups:probeCli           ({ driver?, customCommand? })    → Result<CliProbeResult[]>
//   groups:createWithParticipants ({ name, memberBotIds?, cliMembers?, … }) → Result<GroupRecord>
//   groups:addCliMember       ({ groupId, driver, workdir, … }) → Result<GroupRecord>
//   groups:removeParticipant  ({ groupId, participantId })      → Result<{ group, preservedWorktree? }>
//   groups:deleteWithCleanup  ({ groupId })                      → Result<{ removed, preservedWorktrees }>
//   groups:resetCliSession    ({ groupId, participantId })      → Result<GroupRecord>
//   groups:cancelCliTurn      ({ participantId })               → Result<{ cancelled: boolean }>
//   push groups:cliProgress   ({ groupId, participantId, event })  live CLI progress
//   push groups:changed      ({ groupId, mentionedUser? })       live list + @user badge
//
// Shape copied from `bots/ipc.ts`: async `ipcMain.handle`, the shared
// `{ ok, value } | { ok: false, message, fatiaoCode }` envelope, the main-window
// sender gate, zod params, try/catch so the renderer never sees a thrown handler.
//
// `groups:send` and `a2a:invoke` START RUNS (up to 3 participant turns each). They
// are gated exactly like `agent:run` — trusted main window only — and the guards
// that make that safe (hops, cycles, budgets) live in `a2a.ts`, not here.

import { ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../ipcSender'
import {
  type A2aTrace,
  A2A_DEFAULT_TIMEOUT_MS,
  MAX_A2A_HOPS,
  invokeA2a,
  readA2aTraces,
} from './a2a'
import {
  type AddCliMemberInput,
  type CliParticipantMeta,
  type GroupMessage,
  type GroupRecord,
  type SendGroupMessageResult,
  addCliGroupMember,
  addGroupMember,
  createGroup,
  createGroupWithParticipants,
  deleteGroup,
  deleteGroupWithCleanup,
  getGroup,
  groupErrorCode,
  listGroups,
  readGroupMessages,
  removeGroupMember,
  removeGroupParticipant,
  resetCliMemberSession,
  sendGroupMessage,
  setGroupsChangedListener,
  updateGroup,
} from './groups'
import {
  type CliDriverKind,
  type CliPermissionMode,
  type CliProgressEvent,
  type CliProbeResult,
  CLI_DRIVER_KINDS,
  cancelCliTurn,
  probeAllCliDrivers,
  probeCliDriver,
} from './cliA2aAdapter'

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

/** #256 — a stored CLI participant rides `groups.json` as `{ driver, worktree… }`. */
export type StoredCliParticipant = GroupRecord['participants'][number]

/** #256 — the shape the wire accepts for a new CLI member (worktree NOT included). */
export type CliMemberInput = Pick<AddCliMemberInput, 'driver' | 'workdir'> &
  Partial<
    Pick<AddCliMemberInput, 'displayName' | 'permissionMode' | 'modelOverride' | 'customCommand'>
  >

function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

const RoutingModeSchema = z.enum(['mention', 'auto'])
const GroupIdSchema = z.string().min(1).max(64)
const BotIdSchema = z.string().min(1).max(64)

const ListParamsSchema = z.object({}).strict().optional()
const GetParamsSchema = z.object({ groupId: GroupIdSchema }).strict()
const CreateParamsSchema = z
  .object({
    name: z.string().min(1).max(64),
    memberBotIds: z.array(BotIdSchema).min(1).max(32),
    routingMode: RoutingModeSchema.optional(),
  })
  .strict()
const UpdateParamsSchema = z
  .object({
    groupId: GroupIdSchema,
    patch: z
      .object({ name: z.string().min(1).max(64).optional(), routingMode: RoutingModeSchema.optional() })
      .strict(),
  })
  .strict()
const MemberParamsSchema = z.object({ groupId: GroupIdSchema, botId: BotIdSchema }).strict()
const DeleteParamsSchema = z.object({ groupId: GroupIdSchema }).strict()
const MessagesParamsSchema = z
  .object({ groupId: GroupIdSchema, limit: z.number().int().min(1).max(500).optional() })
  .strict()
const SendParamsSchema = z
  .object({
    groupId: GroupIdSchema,
    text: z.string().min(1).max(32_768),
    coordinatorBotId: BotIdSchema.optional(),
    timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  })
  .strict()
const TracesParamsSchema = z
  .object({ limit: z.number().int().min(1).max(2_000).optional(), botId: BotIdSchema.optional() })
  .strict()
  .optional()

// ── #256 — unified participants (external CLI members) ────────────────────────

const ParticipantIdSchema = z.string().min(1).max(80)
const DriverSchema = z.enum(['claude-code', 'codex', 'pi', 'custom'])
const PermissionModeSchema = z.enum(['readonly', 'edit'])
const WorkdirSchema = z.string().min(1).max(4096)

const CliMemberSchema = z
  .object({
    driver: DriverSchema,
    displayName: z.string().min(1).max(64).optional(),
    workdir: WorkdirSchema,
    permissionMode: PermissionModeSchema.optional(),
    modelOverride: z.string().min(1).max(512).optional(),
    customCommand: z.string().min(1).max(512).optional(),
  })
  .strict()

const ProbeCliParamsSchema = z
  .object({ driver: DriverSchema.optional(), customCommand: z.string().max(512).optional() })
  .strict()
  .optional()

const CreateWithParticipantsParamsSchema = z
  .object({
    name: z.string().min(1).max(64),
    memberBotIds: z.array(BotIdSchema).max(32).optional(),
    cliMembers: z.array(CliMemberSchema).max(32).optional(),
    routingMode: RoutingModeSchema.optional(),
    creatorUserId: z.string().min(1).max(80).optional(),
    creatorDisplayName: z.string().min(1).max(64).optional(),
  })
  .strict()

const AddCliMemberParamsSchema = z
  .object({
    groupId: GroupIdSchema,
    driver: DriverSchema,
    displayName: z.string().min(1).max(64).optional(),
    workdir: WorkdirSchema,
    permissionMode: PermissionModeSchema.optional(),
    modelOverride: z.string().min(1).max(512).optional(),
    customCommand: z.string().min(1).max(512).optional(),
  })
  .strict()

const RemoveParticipantParamsSchema = z
  .object({ groupId: GroupIdSchema, participantId: ParticipantIdSchema })
  .strict()
const ResetCliSessionParamsSchema = z
  .object({ groupId: GroupIdSchema, participantId: ParticipantIdSchema })
  .strict()
const CancelCliTurnParamsSchema = z.object({ participantId: ParticipantIdSchema }).strict()
const InvokeParamsSchema = z
  .object({
    callerBotId: BotIdSchema,
    targetBotId: BotIdSchema,
    message: z.string().min(1).max(32_768),
    parentSessionId: z.string().min(1).max(128).optional(),
    hopChain: z.array(BotIdSchema).max(8).optional(),
    maxHops: z.number().int().min(1).max(8).optional(),
    timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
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
  const coded = groupErrorCode(error)
  if (coded) return failure(error instanceof Error ? error.message : String(error), coded)
  const message = error instanceof Error ? error.message : String(error)
  if (/does not exist/.test(message)) return failure(message, 'E_GROUP_NOT_FOUND')
  if (/already exists/.test(message)) return failure(message, 'E_GROUP_EXISTS')
  if (/unsafe group id|botId|must be a string/.test(message)) return failure(message, 'E_BOT_ID_UNSAFE')
  return failure(message, 'E_GROUP_STORE')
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
  return failure('群聊需要数据根目录，当前不可用', 'E_NO_DATA_ROOT')
}

/** #259 — one live-sync push for every group mutation and mention-producing send. */
export interface GroupsChangedEvent {
  groupId?: string
  mentionedUser?: boolean
}

/**
 * Best-effort renderer push: the mutation result is the contract, the list refresh
 * is decoration. A destroyed window is normal while quitting, so it is skipped.
 */
function broadcastGroupsChanged(payload: GroupsChangedEvent): void {
  const win = getMainWindowFn?.() ?? null
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send('groups:changed', payload)
  } catch {
    /* never fail a mutation because the UI could not be notified */
  }
}

/** Did any non-user reply name the human? That is the unfocused `@user` badge. */
function repliesMentionUser(sent: SendGroupMessageResult): boolean {
  if (!sent.ok) return false
  return sent.messages.some(
    (message) =>
      message.senderKind !== 'user' &&
      message.senderType !== 'user' &&
      (message.mentions ?? []).some((mention) => mention.kind === 'user'),
  )
}

/**
 * Default per-bot run for a group turn: the real A2A target runner. Not imported
 * eagerly — `a2a.ts` loads the agent graph lazily inside the function, and this
 * module is loaded at boot.
 */
const DEFAULT_TIMEOUT_MS = A2A_DEFAULT_TIMEOUT_MS
const DEFAULT_MAX_HOPS = MAX_A2A_HOPS

/** Trim the optional strings off a parsed CLI member before it reaches the store. */
export function parseCliMember(input: CliMemberInput): AddCliMemberInput {
  const pick = (value: string | undefined): string | undefined => {
    const text = value?.trim()
    return text === undefined || text === '' ? undefined : text
  }
  const displayName = pick(input.displayName)
  const modelOverride = pick(input.modelOverride)
  const customCommand = pick(input.customCommand)
  return {
    driver: input.driver,
    workdir: input.workdir.trim(),
    ...(displayName ? { displayName } : {}),
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    ...(modelOverride ? { modelOverride } : {}),
    ...(customCommand ? { customCommand } : {}),
  }
}

export function registerGroupsIpc(
  getMainWindow: () => BrowserWindow | null,
  getDataRoot: () => string,
): void {
  getMainWindowFn = getMainWindow
  getDataRootFn = getDataRoot
  // #268 — `groups.handleBotDeletedInGroups` runs inside the bot-delete cascade
  // (`bots/hooks.ts`, no electron in that graph) and pushes through this sink, so a
  // deleted bot leaves the open group's member list / avatar grid immediately.
  setGroupsChangedListener(broadcastGroupsChanged)

  ipcMain.handle('groups:list', async (e, params: unknown): Promise<Result<GroupRecord[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = ListParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      return { ok: true, value: listGroups(dataRoot) }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('groups:get', async (e, params: unknown): Promise<Result<GroupRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = GetParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const group = getGroup(dataRoot, parsed.data.groupId)
      if (!group) return failure(`群聊 "${parsed.data.groupId}" 不存在`, 'E_GROUP_NOT_FOUND')
      return { ok: true, value: group }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('groups:create', async (e, params: unknown): Promise<Result<GroupRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = CreateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const group = createGroup(dataRoot, parsed.data)
      broadcastGroupsChanged({ groupId: group.id })
      return { ok: true, value: group }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('groups:update', async (e, params: unknown): Promise<Result<GroupRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = UpdateParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const group = updateGroup(dataRoot, parsed.data.groupId, parsed.data.patch)
      broadcastGroupsChanged({ groupId: group.id })
      return { ok: true, value: group }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('groups:addMember', async (e, params: unknown): Promise<Result<GroupRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = MemberParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const group = addGroupMember(dataRoot, parsed.data.groupId, parsed.data.botId)
      broadcastGroupsChanged({ groupId: group.id })
      return { ok: true, value: group }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('groups:removeMember', async (e, params: unknown): Promise<Result<GroupRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = MemberParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const group = removeGroupMember(dataRoot, parsed.data.groupId, parsed.data.botId)
      broadcastGroupsChanged({ groupId: group.id })
      return { ok: true, value: group }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('groups:delete', async (e, params: unknown): Promise<Result<{ removed: boolean }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = DeleteParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const deleted = deleteGroup(dataRoot, parsed.data.groupId)
      broadcastGroupsChanged({ groupId: parsed.data.groupId })
      return { ok: true, value: deleted }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('groups:messages', async (e, params: unknown): Promise<Result<GroupMessage[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = MessagesParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      if (!getGroup(dataRoot, parsed.data.groupId)) {
        return failure(`群聊 "${parsed.data.groupId}" 不存在`, 'E_GROUP_NOT_FOUND')
      }
      return {
        ok: true,
        value: readGroupMessages(dataRoot, parsed.data.groupId, parsed.data.limit ?? 500),
      }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('groups:send', async (e, params: unknown): Promise<Result<SendGroupMessageResult>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = SendParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const sent = await sendGroupMessage(dataRoot, parsed.data.groupId, {
        text: parsed.data.text,
        ...(parsed.data.coordinatorBotId ? { coordinatorBotId: parsed.data.coordinatorBotId } : {}),
        ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
        // #256 — live CLI progress goes to the window that started the turn, as
        // it happens. Progress is decoration: a destroyed sender must never fail
        // the run, so the whole push is best-effort.
        onCliProgress: (ev) => {
          try {
            if (e.sender.isDestroyed()) return
            e.sender.send('groups:cliProgress', {
              groupId: ev.groupId,
              participantId: ev.participantId,
              event: ev.event,
            })
          } catch {
            /* the turn's result is the contract; the stream is not */
          }
        },
      })
      if (sent.ok) {
        // #259 — every send re-lists the group (unread watermark), and a reply
        // that names the human lights the unfocused `@` badge in rail + sidebar.
        broadcastGroupsChanged({ groupId: parsed.data.groupId, mentionedUser: repliesMentionUser(sent) })
      }
      return sent.ok ? { ok: true, value: sent } : { ok: false, message: sent.message, ...(sent.fatiaoCode ? { fatiaoCode: sent.fatiaoCode } : {}) }
    } catch (error) {
      return storeFailure(error)
    }
  })

  // ── #256 — external CLI participants ──

  ipcMain.handle('groups:probeCli', async (e, params: unknown): Promise<Result<CliProbeResult[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = ProbeCliParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const driver: CliDriverKind | undefined = parsed.data?.driver
      if (driver) {
        const res = await probeCliDriver(driver, {
          ...(parsed.data?.customCommand ? { customCommand: parsed.data.customCommand } : {}),
        })
        return { ok: true, value: [res] }
      }
      const customCommand = parsed.data?.customCommand?.trim()
      const all = await probeAllCliDrivers()
      if (!customCommand) return { ok: true, value: all }
      const custom = await probeCliDriver('custom', { customCommand })
      return { ok: true, value: [...all.filter((row) => row.driver !== 'custom'), custom] }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle(
    'groups:createWithParticipants',
    async (e, params: unknown): Promise<Result<GroupRecord>> => {
      try {
        if (!guard(e)) return guardFailure()
        const dataRoot = currentDataRoot()
        if (!dataRoot) return noDataRoot()
        const parsed = CreateWithParticipantsParamsSchema.safeParse(params)
        if (!parsed.success) return invalidParams(parsed.error)
        const p = parsed.data
        const group = await createGroupWithParticipants(dataRoot, {
          name: p.name,
          ...(p.memberBotIds ? { memberBotIds: p.memberBotIds } : {}),
          ...(p.cliMembers
            ? {
                cliMembers: p.cliMembers.map(
                  (cli): AddCliMemberInput => ({
                    driver: cli.driver,
                    workdir: cli.workdir,
                    ...(cli.displayName ? { displayName: cli.displayName } : {}),
                    ...(cli.permissionMode ? { permissionMode: cli.permissionMode } : {}),
                    ...(cli.modelOverride ? { modelOverride: cli.modelOverride } : {}),
                    ...(cli.customCommand ? { customCommand: cli.customCommand } : {}),
                  }),
                ),
              }
            : {}),
          ...(p.routingMode ? { routingMode: p.routingMode } : {}),
          ...(p.creatorUserId ? { creatorUserId: p.creatorUserId } : {}),
          ...(p.creatorDisplayName ? { creatorDisplayName: p.creatorDisplayName } : {}),
        })
        broadcastGroupsChanged({ groupId: group.id })
        return { ok: true, value: group }
      } catch (error) {
        return storeFailure(error)
      }
    },
  )

  ipcMain.handle('groups:addCliMember', async (e, params: unknown): Promise<Result<GroupRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = AddCliMemberParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const group = await addCliGroupMember(dataRoot, parsed.data.groupId, parseCliMember(parsed.data))
      broadcastGroupsChanged({ groupId: group.id })
      return { ok: true, value: group }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle(
    'groups:removeParticipant',
    async (e, params: unknown): Promise<Result<{ group: GroupRecord; preservedWorktree?: unknown }>> => {
      try {
        if (!guard(e)) return guardFailure()
        const dataRoot = currentDataRoot()
        if (!dataRoot) return noDataRoot()
        const parsed = RemoveParticipantParamsSchema.safeParse(params)
        if (!parsed.success) return invalidParams(parsed.error)
        const removed = await removeGroupParticipant(dataRoot, parsed.data.groupId, parsed.data.participantId)
        broadcastGroupsChanged({ groupId: parsed.data.groupId })
        return {
          ok: true,
          value: removed,
        }
      } catch (error) {
        return storeFailure(error)
      }
    },
  )

  ipcMain.handle(
    'groups:deleteWithCleanup',
    async (e, params: unknown): Promise<Result<{ removed: boolean; preservedWorktrees: unknown[] }>> => {
      try {
        if (!guard(e)) return guardFailure()
        const dataRoot = currentDataRoot()
        if (!dataRoot) return noDataRoot()
        const parsed = DeleteParamsSchema.safeParse(params)
        if (!parsed.success) return invalidParams(parsed.error)
        const deleted = await deleteGroupWithCleanup(dataRoot, parsed.data.groupId)
        broadcastGroupsChanged({ groupId: parsed.data.groupId })
        return { ok: true, value: deleted }
      } catch (error) {
        return storeFailure(error)
      }
    },
  )

  ipcMain.handle('groups:resetCliSession', async (e, params: unknown): Promise<Result<GroupRecord>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = ResetCliSessionParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      return {
        ok: true,
        value: resetCliMemberSession(dataRoot, parsed.data.groupId, parsed.data.participantId),
      }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle(
    'groups:cancelCliTurn',
    async (e, params: unknown): Promise<Result<{ cancelled: boolean }>> => {
      try {
        if (!guard(e)) return guardFailure()
        const parsed = CancelCliTurnParamsSchema.safeParse(params)
        if (!parsed.success) return invalidParams(parsed.error)
        return { ok: true, value: { cancelled: cancelCliTurn(parsed.data.participantId) } }
      } catch (error) {
        return storeFailure(error)
      }
    },
  )

  // ── A2A ──

  ipcMain.handle('a2a:traces', async (e, params: unknown): Promise<Result<A2aTrace[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = TracesParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      return { ok: true, value: readA2aTraces(dataRoot, parsed.data ?? {}) }
    } catch (error) {
      return storeFailure(error)
    }
  })

  ipcMain.handle('a2a:invoke', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = InvokeParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const p = parsed.data
      const res = await invokeA2a({
        dataRoot,
        callerBotId: p.callerBotId,
        targetBotId: p.targetBotId,
        message: p.message,
        ...(p.parentSessionId ? { parentSessionId: p.parentSessionId } : {}),
        ...(p.hopChain ? { hopChain: p.hopChain } : {}),
        ...(p.maxHops !== undefined ? { maxHops: p.maxHops } : { maxHops: DEFAULT_MAX_HOPS }),
        ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : { timeoutMs: DEFAULT_TIMEOUT_MS }),
      })
      return res.ok
        ? { ok: true, value: { reply: res.reply, targetBotId: res.targetBotId, trace: res.trace } }
        : { ok: false, message: res.message, fatiaoCode: res.code }
    } catch (error) {
      return storeFailure(error)
    }
  })
}
