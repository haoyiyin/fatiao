/**
 * proactiveMessage.ts — #165 主动消息在渲染端的**纯映射**（不 import React/electron）。
 *
 * 主进程投过来的是 §1 的 `ProactiveMessage`（`agent:proactive` channel）：
 *   { id, sessionId:'main', title, body, reason, evidence:[{kind,id,label}], at }
 *
 * 渲染端要做两件事，都在这里（纯函数）：
 *   1. 把它翻成一条 `message/append` 用的 `Message`（role assistant + `proactive:true`
 *      + 标题/理由/证据），`SessionContext` 的 onProactive 订阅只负责 dispatch；
 *   2. 把 `evidence[]` 翻成**可点**的行：session ⇒ 切到那个会话，artifact ⇒ 打开产物
 *      面板，其余 kind（run / kb / plugin）在气泡里只作为标签显示（没有宿主可跳的
 *      目标，点了也没地方去 —— 不许渲染成假按钮）。
 *
 * 为什么单独一个文件：`MessageBubble.tsx` / `SessionContext.tsx` 是 JSX，纯 node
 * 打不了；把「payload 形状 → 消息 / 证据行」这段抽出来，`proactiveMessage.selfcheck.mjs`
 * 就能用 plain node 把每条 kind 都打一遍（§0 规则 5）。
 *
 * 注意 `Message` 上的 `proactive*` 字段是**可选**的新字段：本模块用一处集中 cast
 * 写入它们（`types/session.ts` 属于共享类型文件，不在本 lane 的改动清单里，
 * 所以不改它 —— 见报告 deviations）。
 */
import type { Message } from '../types/session'

/** §1 的证据 kind（`kb` / `plugin` 目前没有可跳转的宿主视图）。 */
export type ProactiveEvidenceKind = 'session' | 'artifact' | 'run' | 'kb' | 'plugin'

export interface ProactiveEvidence {
  kind: ProactiveEvidenceKind
  id: string
  label: string
}

/** §1 的 reason 枚举。 */
export type ProactiveReason =
  | 'time_sensitive'
  | 'changed'
  | 'requested'
  | 'ready_for_decision'
  | 'new_opportunity'

/** §1 的 `agent:proactive` payload（渲染端视角，全部字段都按 unknown 校验过）。 */
export interface ProactivePayload {
  id: string
  sessionId: string
  title: string
  body: string
  reason: ProactiveReason
  evidence: ProactiveEvidence[]
  at: number
}

/** 主 chat 的固定 id（与 `state/mainChat.ts#MAIN_CHAT_ID` 同值；这里不 import 免得成环）。 */
const MAIN_CHAT = 'main'

const REASONS: readonly ProactiveReason[] = [
  'time_sensitive',
  'changed',
  'requested',
  'ready_for_decision',
  'new_opportunity',
]
const KINDS: readonly ProactiveEvidenceKind[] = ['session', 'artifact', 'run', 'kb', 'plugin']

export interface ProactiveMeta {
  title: string
  reason: ProactiveReason
  evidence: ProactiveEvidence[]
}

/**
 * 校验 + 规整一个不可信 payload（IPC 来的都是 unknown）。**不抛**：
 * 形状不对就返回 null，调用方丢弃（fail-closed，绝不往 chat 里塞垃圾）。
 */
export function normalizeProactivePayload(raw: unknown): ProactivePayload | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const id = typeof o.id === 'string' ? o.id.trim() : ''
  const body = typeof o.body === 'string' ? o.body : ''
  if (id === '' || body.trim() === '') return null
  const title = typeof o.title === 'string' && o.title.trim() !== '' ? o.title.trim() : ''
  if (title === '') return null
  const reason = (REASONS as readonly string[]).includes(String(o.reason))
    ? (o.reason as ProactiveReason)
    : 'changed'
  const evidence: ProactiveEvidence[] = []
  if (Array.isArray(o.evidence)) {
    const seen = new Set<string>()
    for (const item of o.evidence) {
      if (evidence.length >= 5) break
      if (item === null || typeof item !== 'object') continue
      const e = item as Record<string, unknown>
      const kind = String(e.kind ?? '') as ProactiveEvidenceKind
      if (!(KINDS as readonly string[]).includes(kind)) continue
      const eid = typeof e.id === 'string' ? e.id.trim() : ''
      if (eid === '') continue
      const key = `${kind}:${eid}`
      if (seen.has(key)) continue
      seen.add(key)
      const label = typeof e.label === 'string' && e.label.trim() !== '' ? e.label.trim() : eid
      evidence.push({ kind, id: eid, label: label.slice(0, 200) })
    }
  }
  const at = typeof o.at === 'number' && Number.isFinite(o.at) && o.at > 0 ? o.at : Date.now()
  return {
    id,
    // 主 chat 是唯一合法落点（产品决定 §0：主动消息发主 chat）。
    sessionId: typeof o.sessionId === 'string' && o.sessionId !== '' ? o.sessionId : MAIN_CHAT,
    title: title.slice(0, 200),
    body,
    reason,
    evidence,
    at,
  }
}

/**
 * payload → `message/append` 的 Message。`proactive:true` 是卡片标签的开关
 * （`t(locale,'proactive.cardLabel')`），标题/理由/证据一起落在行上，重启后由
 * ui-event 投影还原。
 */
export function toProactiveChatMessage(payload: ProactivePayload): Message {
  const message = {
    id: payload.id,
    role: 'assistant' as const,
    content: payload.body,
    createdAt: payload.at,
    proactive: true,
    proactiveTitle: payload.title,
    proactiveReason: payload.reason,
    evidence: payload.evidence,
  }
  // 一处集中 cast：Message 上的 proactive* 字段是可选的扩展字段（见文件头注释）。
  return message as unknown as Message
}

/** 这条消息是不是主动消息（卡片标签 / 证据行的开关）。 */
export function isProactiveMessage(message: unknown): boolean {
  if (message === null || typeof message !== 'object') return false
  return (message as { proactive?: unknown }).proactive === true
}

/** 读回卡片要显示的东西；不是主动消息 / 字段缺失时给出的值都是安全的。 */
export function proactiveMeta(message: unknown): ProactiveMeta {
  const m = (message ?? {}) as Record<string, unknown>
  const title = typeof m.proactiveTitle === 'string' ? m.proactiveTitle : ''
  const reason = (REASONS as readonly string[]).includes(String(m.proactiveReason))
    ? (m.proactiveReason as ProactiveReason)
    : 'changed'
  const evidence = Array.isArray(m.evidence)
    ? (m.evidence as ProactiveEvidence[]).filter(
        (e) => e && typeof e === 'object' && (KINDS as readonly string[]).includes(String(e.kind)) && typeof e.id === 'string' && e.id !== '',
      )
    : []
  return { title, reason, evidence }
}

/** 证据行能不能点、点了干什么。未知 kind / 空 id ⇒ `{ clickable:false }`（不抛）。 */
export type EvidenceTarget =
  | { clickable: false }
  | { clickable: true; action: 'open-session'; sessionId: string }
  | { clickable: true; action: 'open-artifact'; artifactId: string }

export function evidenceTarget(evidence: unknown): EvidenceTarget {
  if (evidence === null || typeof evidence !== 'object') return { clickable: false }
  const e = evidence as Record<string, unknown>
  const id = typeof e.id === 'string' ? e.id.trim() : ''
  if (id === '') return { clickable: false }
  if (e.kind === 'session') return { clickable: true, action: 'open-session', sessionId: id }
  if (e.kind === 'artifact') return { clickable: true, action: 'open-artifact', artifactId: id }
  // run / kb / plugin / 未知 kind：气泡里只显示标签，不做假按钮。
  return { clickable: false }
}
