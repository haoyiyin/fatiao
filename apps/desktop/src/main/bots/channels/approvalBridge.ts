// bots/channels/approvalBridge.ts — bridge host approval cards to IM channels.
//
// A channel-originated run is not "desktop attended" (`attended` stays false so
// desktop-only ask/vault prompts remain unavailable), but it can still reach a
// human through this bridge. `approvalUi.ts` remains the single source of truth:
// the same requestId is emitted to the desktop card and to the channel, and an
// answer from either side resolves the pending tool. This module only tracks the
// channel-side routing facts (channel/bot/peer) and parses plain-text replies.

import {
  getPendingApprovalForSession,
  redactApprovalDisplay,
  respondToApproval,
} from '../../agent/approvalUi'
import type { ApprovalChoice, ApprovalRequestView } from '../../agent/types'

export interface ChannelApprovalRegistration {
  sessionId: string
  channel: string
  botId: string
  peerKey: string
  request: ApprovalRequestView
}

export interface ChannelApprovalEntry {
  requestId: string
  sessionId: string
  channel: string
  botId: string
  peerKey: string
  allowSession: boolean
  allowPermanent: boolean
  title: string
  answeredFromChannel: boolean
}

export interface ChannelApprovalReplyArgs {
  sessionId: string
  channel: string
  botId: string
  peerKey: string
  text: string
}

export interface ChannelApprovalReplyResult {
  handled: boolean
  resolved?: boolean
  replyText?: string
}

export type ParsedChannelApprovalReply =
  | { matched: true; choice: ApprovalChoice; reason?: string }
  | { matched: false }

const entries = new Map<string, ChannelApprovalEntry>()
const queues = new Map<string, string[]>()

export function registerChannelApproval(input: ChannelApprovalRegistration): void {
  const request = input?.request
  const requestId = typeof request?.requestId === 'string' ? request.requestId : ''
  const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
  if (!requestId || !sessionId) return
  if (entries.has(requestId)) return
  const entry: ChannelApprovalEntry = {
    requestId,
    sessionId,
    channel: String(input.channel || ''),
    botId: String(input.botId || ''),
    peerKey: String(input.peerKey || ''),
    allowSession: request.allowSession === true,
    allowPermanent: request.allowPermanent === true,
    title: String(request.title || request.toolName || ''),
    answeredFromChannel: false,
  }
  entries.set(requestId, entry)
  const queue = queues.get(sessionId) || []
  queue.push(requestId)
  queues.set(sessionId, queue)
}

export function clearChannelApproval(
  requestId: string,
): { answeredFromChannel: boolean } | null {
  const key = String(requestId || '')
  const entry = entries.get(key)
  if (!entry) return null
  entries.delete(key)
  const queue = queues.get(entry.sessionId)
  if (queue) {
    const idx = queue.indexOf(key)
    if (idx >= 0) queue.splice(idx, 1)
    if (queue.length === 0) queues.delete(entry.sessionId)
  }
  return { answeredFromChannel: entry.answeredFromChannel }
}

export function clearSessionChannelApprovals(sessionId: string): void {
  const key = String(sessionId || '')
  const queue = queues.get(key)
  if (!queue) return
  for (const requestId of queue) entries.delete(requestId)
  queues.delete(key)
}

export function __resetChannelApprovalBridgeForTest(): void {
  entries.clear()
  queues.clear()
}

function singleLine(text: string, maxChars: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, Math.max(0, maxChars - 1))}…`
}

export function formatChannelApprovalPrompt(request: ApprovalRequestView): string {
  const toolName = singleLine(redactApprovalDisplay(request?.toolName || ''), 120)
  const title = singleLine(redactApprovalDisplay(request?.title || request?.toolName || ''), 120)
  const operationRaw =
    typeof request?.command === 'string' && request.command.trim()
      ? request.command
      : typeof request?.target === 'string'
        ? request.target
        : ''
  const operation = singleLine(redactApprovalDisplay(operationRaw), 220)
  const reasonRaw =
    typeof request?.oneShotReason === 'string' && request.oneShotReason.trim()
      ? request.oneShotReason
      : typeof request?.guardianReason === 'string'
        ? request.guardianReason
        : ''
  const reason = singleLine(redactApprovalDisplay(reasonRaw), 220)

  const lines: string[] = []
  lines.push(`需要审批：${title || toolName || '操作'}`)
  if (toolName) lines.push(`工具：${toolName}`)
  if (operation) lines.push(`操作：${operation}`)
  if (reason) lines.push(`说明：${reason}`)
  lines.push('请回复：')
  lines.push('1 或 允许 — 仅本次允许')
  if (request?.allowSession === true) lines.push('2 或 本会话允许 — 本会话内允许')
  if (request?.allowPermanent === true) lines.push('3 或 始终允许 — 加入永久允许')
  lines.push('0 或 拒绝 — 拒绝（可附原因，如：拒绝 不要修改）')
  lines.push('也可在发条桌面端弹窗中点击处理（超时将自动拒绝）。')
  return lines.join('\n')
}

const ONCE_REPLIES = new Set([
  '1',
  '允许',
  '本次允许',
  '允许一次',
  '同意',
  '批准',
  '通过',
  '放行',
  '确认',
  '好',
  '好的',
  '可以',
  '行',
  'y',
  'yes',
  'ok',
  'allow',
  'approve',
  '/approve',
  '/allow',
  '/yes',
])

const SESSION_REPLIES = new Set([
  '2',
  '本会话允许',
  '会话允许',
  '本会话',
  '本次会话允许',
  'session',
  '/approve session',
  '/session',
  'approve session',
])

const ALWAYS_REPLIES = new Set([
  '3',
  '始终允许',
  '永久允许',
  '总是允许',
  'always',
  '/approve always',
  '/always',
  'approve always',
])

const DENY_REPLIES = new Set([
  '0',
  '拒绝',
  '不同意',
  '不允许',
  '不通过',
  '否',
  '不',
  '取消',
  'n',
  'no',
  'deny',
  'reject',
  '/deny',
  '/reject',
  '/no',
])

const DENY_PREFIXES = [
  '不同意',
  '不允许',
  '不通过',
  '拒绝',
  '取消',
  '否',
  '不',
  '/deny',
  '/reject',
  '/no',
  'deny',
  'reject',
  'no',
  'n',
  '0',
].sort((a, b) => b.length - a.length)

export function parseChannelApprovalReply(
  text: string,
  opts: { allowSession: boolean; allowPermanent: boolean },
): ParsedChannelApprovalReply {
  void opts
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!normalized) return { matched: false }
  const lower = normalized.toLowerCase()
  const candidate = lower.replace(/[。.!！?？,，;；]+$/u, '').trim()

  if (SESSION_REPLIES.has(candidate)) return { matched: true, choice: 'session' }
  if (ALWAYS_REPLIES.has(candidate)) return { matched: true, choice: 'always' }
  if (DENY_REPLIES.has(candidate)) return { matched: true, choice: 'deny' }
  if (ONCE_REPLIES.has(candidate)) return { matched: true, choice: 'once' }

  for (const prefix of DENY_PREFIXES) {
    if (!lower.startsWith(prefix)) continue
    const rest = normalized.slice(prefix.length)
    const m = /^[\s：:]+(.*)$/u.exec(rest)
    if (!m) continue
    const reason = m[1].trim()
    return { matched: true, choice: 'deny', ...(reason ? { reason } : {}) }
  }
  return { matched: false }
}

function earliestEntry(sessionId: string): ChannelApprovalEntry | null {
  const queue = queues.get(sessionId)
  if (!queue || queue.length === 0) return null
  for (const requestId of queue) {
    const entry = entries.get(requestId)
    if (entry) return entry
  }
  return null
}

export function tryHandleChannelApprovalReply(
  args: ChannelApprovalReplyArgs,
): ChannelApprovalReplyResult {
  const sessionId = String(args?.sessionId || '')
  if (!sessionId) return { handled: false }
  const entry = earliestEntry(sessionId)
  if (!entry) return { handled: false }

  const pending = getPendingApprovalForSession(sessionId)
  if (!pending || pending.requestId !== entry.requestId) {
    clearChannelApproval(entry.requestId)
    return { handled: false }
  }

  if (
    entry.channel !== String(args.channel || '') ||
    entry.botId !== String(args.botId || '') ||
    entry.peerKey !== String(args.peerKey || '')
  ) {
    return { handled: false }
  }

  const text = String(args.text ?? '')
  const trimmed = text.trim()
  if (!trimmed) return { handled: false }
  const command = trimmed.toLowerCase().split(/\s+/)[0]
  if (['/stop', '/help', '/status', '/new', '/reset'].includes(command)) {
    return { handled: false }
  }

  const parsed = parseChannelApprovalReply(text, {
    allowSession: entry.allowSession,
    allowPermanent: entry.allowPermanent,
  })
  if (parsed.matched) {
    entry.answeredFromChannel = true
    const res = respondToApproval({
      requestId: entry.requestId,
      choice: parsed.choice,
      ...(parsed.reason ? { reason: parsed.reason } : {}),
    })
    if (res.ok) {
      const effectiveChoice: ApprovalChoice =
        parsed.choice === 'session' && !entry.allowSession
          ? 'once'
          : parsed.choice === 'always' && !entry.allowPermanent
            ? 'once'
            : parsed.choice
      const replyText =
        effectiveChoice === 'deny'
          ? '已拒绝该操作，已通知继续处理。'
          : effectiveChoice === 'session'
            ? '已允许（本会话），继续执行。'
            : effectiveChoice === 'always'
              ? '已加入始终允许，继续执行。'
              : '已允许（本次），继续执行。'
      return { handled: true, resolved: true, replyText }
    }
    return { handled: true, resolved: false, replyText: '该审批已失效，请重新发起操作。' }
  }

  return {
    handled: true,
    resolved: false,
    replyText:
      '当前有待审批操作，请先回复 1（允许）或 0（拒绝），也可在发条桌面端弹窗中处理，或发送 /stop 取消。',
  }
}
