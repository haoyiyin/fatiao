/**
 * In-chat A2A collaboration / handoff thread shown above a bot reply.
 *
 * Collapsed it is one compact bar (participant avatars, title, preview, hop
 * count, status badge and total duration). Expanded it becomes an inline
 * dialogue thread: each hop shows the ask turn (dashed bubble) and the reply
 * turn (solid bubble), with nested relays indented and live progress visible.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { RightOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { formatToolDuration } from '../chat/toolDisplay'
import { avatarPresetOf, normalizeRenderableAvatarImage } from './BotAvatar'
import {
  a2aParticipantBotIds,
  a2aTracePreview,
  overallA2aStatus,
  sortA2aTurnTraces,
  totalA2aDurationMs,
} from './a2aTurnTraces'

export interface A2aTraceRefLike {
  id: string
  callerBotId: string
  targetBotId: string
  hopDepth: number
  status: string
  durationMs?: number
  summary?: string
  requestSummary?: string
  createdAt?: number
  parentSessionId?: string
}

export interface A2aBotLike {
  id: string
  name?: string
  avatar?: string
}

const STATUS_KEY: Record<string, string> = {
  running: 'a2a.status.running',
  ok: 'a2a.status.ok',
  failed: 'a2a.status.failed',
  timeout: 'a2a.status.timeout',
  cancelled: 'a2a.status.cancelled',
  cycle: 'a2a.status.cycle',
  'max-hops': 'a2a.status.maxHops',
  'not-found': 'a2a.status.notFound',
  deleting: 'a2a.status.deleting',
}

const ERROR_STATUSES = new Set([
  'failed',
  'cycle',
  'not-found',
  'deleting',
  'timeout',
  'max-hops',
  'cancelled',
])

const MENTION_SOURCE_CHARS = /[.*+?^${}()|[\]\\]/g

function escapeRegExp(value: string): string {
  return value.replace(MENTION_SOURCE_CHARS, '\\$&')
}

function statusKey(status: string): string | null {
  return STATUS_KEY[status] ?? null
}

function initialOf(name: string): string {
  const clean = name.replace(/^@+/, '').trim()
  return clean.length > 0 ? clean.slice(0, 1).toUpperCase() : '?'
}

function boundText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function paletteIndex(botId: string): 0 | 1 | 2 | 3 {
  let hash = 0
  for (const ch of botId) {
    hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0
  }
  return (hash % 4) as 0 | 1 | 2 | 3
}

function renderMentionNodes(text: string, botNames: readonly string[]): ReactNode {
  const names = Array.from(
    new Set(botNames.map((name) => name.trim()).filter((name) => name.length > 0)),
  ).sort((a, b) => b.length - a.length)
  if (!text || names.length === 0) return text
  const re = new RegExp(`@(?:${names.map(escapeRegExp).join('|')})`, 'gi')
  const out: ReactNode[] = []
  let last = 0
  let key = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1
      continue
    }
    if (match.index > last) out.push(text.slice(last, match.index))
    out.push(
      <span key={`mention-${key++}`} className="ft-a2a-trace-mention">
        {match[0]}
      </span>,
    )
    last = match.index + match[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out.length > 0 ? out : text
}

function renderAskVerb(verb: string, targetToken: string): ReactNode {
  const at = verb.indexOf(targetToken)
  if (at < 0) return verb
  return (
    <>
      {verb.slice(0, at)}
      <span className="ft-a2a-trace-mention">{targetToken}</span>
      {verb.slice(at + targetToken.length)}
    </>
  )
}

function AvatarBadge({
  botId,
  label,
  meta,
}: {
  botId: string
  label: string
  meta: A2aBotLike | undefined
}): JSX.Element {
  const stored = typeof meta?.avatar === 'string' ? meta.avatar.trim() : ''
  const imageSrc = normalizeRenderableAvatarImage(stored)
  if (imageSrc) {
    return <img className="ft-a2a-trace-avatar" src={imageSrc} alt="" />
  }
  const preset = avatarPresetOf(stored)
  if (preset) {
    return (
      <span className="ft-a2a-trace-avatar ft-a2a-trace-avatar--preset" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
          focusable="false"
        >
          {preset.shapes.map((shape, i) =>
            shape.t === 'circle' ? (
              <circle key={i} cx={shape.cx} cy={shape.cy} r={shape.r} />
            ) : (
              <path key={i} d={shape.d} />
            ),
          )}
        </svg>
      </span>
    )
  }
  const index = paletteIndex(botId)
  return (
    <span
      className={`ft-a2a-trace-avatar ft-a2a-trace-initial ft-a2a-trace-initial--${index}`}
      aria-hidden="true"
    >
      {initialOf(label)}
    </span>
  )
}

export function A2aTraceRow({
  traces,
  locale,
  botName,
  bots,
  defaultOpen,
}: {
  traces: readonly A2aTraceRefLike[] | undefined | null
  locale: string
  /** Resolves an id to a display name; unknown ids fall back to the id itself. */
  botName?: (botId: string) => string | undefined
  /** Optional bot metadata for display names and compact avatar/initial badges. */
  bots?: readonly A2aBotLike[]
  /** Initial expansion for tests/static renders; runtime still auto-expands on running. */
  defaultOpen?: boolean
}): JSX.Element | null {
  const rows = sortA2aTurnTraces(Array.isArray(traces) ? traces : [])
  const anyRunning = rows.some((row) => row.status === 'running')
  const [open, setOpen] = useState(anyRunning || defaultOpen === true)
  const wasRunningRef = useRef(anyRunning)
  useEffect(() => {
    if (wasRunningRef.current === anyRunning) return
    wasRunningRef.current = anyRunning
    setOpen(anyRunning)
  }, [anyRunning])
  if (rows.length === 0) return null

  const botById = new Map<string, A2aBotLike>()
  for (const bot of bots ?? []) {
    if (bot && typeof bot.id === 'string') botById.set(bot.id, bot)
  }
  const metaOf = (id: string): A2aBotLike | undefined => {
    const stripped = id.startsWith('@') ? id.slice(1) : id
    return botById.get(id) ?? botById.get(stripped)
  }
  const name = (id: string): string => {
    const meta = metaOf(id)
    const stripped = id.startsWith('@') ? id.slice(1) : id
    const resolved = botName?.(id) ?? botName?.(stripped) ?? meta?.name
    if (typeof resolved === 'string' && resolved.trim().length > 0) return resolved.trim()
    return id
  }
  const statusLabel = (status: string): string => {
    const key = statusKey(status)
    return key ? t(locale, key) : status
  }
  const knownNames: string[] = []
  const rememberName = (value: string | undefined): void => {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed && !knownNames.includes(trimmed)) knownNames.push(trimmed)
  }
  for (const bot of bots ?? []) rememberName(bot?.name)
  for (const row of rows) {
    rememberName(name(row.callerBotId))
    rememberName(name(row.targetBotId))
  }
  const preview = a2aTracePreview(rows, name)
  const overall = overallA2aStatus(rows)
  const worst = rows.find((row) => row.status !== 'ok')
  const badgeStatus = overall === 'error' && worst ? worst.status : overall
  const badgeLabel = overall === 'running' ? t(locale, 'a2a.status.running') : statusLabel(badgeStatus)
  const totalMs = totalA2aDurationMs(rows)
  const participants = a2aParticipantBotIds(rows, 3)

  return (
    <div
      className={`ft-a2a-trace${open ? ' open' : ''}${anyRunning ? ' ft-a2a-trace--running' : ''}`}
      data-a2a-status={overall}
    >
      <button
        type="button"
        className="ft-a2a-trace-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ft-a2a-trace-head-main">
          <RightOutlined className="ft-a2a-trace-caret" aria-hidden="true" />
          {participants.length > 0 ? (
            <span className="ft-a2a-trace-avatars">
              {participants.map((id) => (
                <span key={id} className="ft-a2a-trace-avatar-slot">
                  <AvatarBadge botId={id} label={name(id)} meta={metaOf(id)} />
                </span>
              ))}
            </span>
          ) : null}
          <span className="ft-a2a-trace-title">{t(locale, 'a2a.trace')}</span>
          {preview ? <span className="ft-a2a-trace-preview">{preview}</span> : null}
          <span className="ft-a2a-trace-count">{t(locale, 'a2a.hops', { count: rows.length })}</span>
        </span>
        <span className="ft-a2a-trace-head-meta">
          {anyRunning && <span className="ft-a2a-trace-live-dot" aria-hidden="true" />}
          <span className={`ft-a2a-trace-badge ft-a2a-trace-status ft-a2a-trace-status--${badgeStatus}`}>
            {badgeLabel}
          </span>
          {totalMs !== undefined && (
            <span className="ft-a2a-trace-duration">{formatToolDuration(totalMs)}</span>
          )}
        </span>
      </button>
      {open ? (
        <ul className="ft-a2a-trace-list">
          {rows.map((trace, idx) => {
            const caller = name(trace.callerBotId)
            const target = name(trace.targetBotId)
            const callerMeta = metaOf(trace.callerBotId)
            const targetMeta = metaOf(trace.targetBotId)
            const hopDepth =
              typeof trace.hopDepth === 'number' && trace.hopDepth > 0 ? trace.hopDepth : 0
            const rawRequest =
              typeof trace.requestSummary === 'string' ? trace.requestSummary.trim() : ''
            const requestText = rawRequest ? boundText(rawRequest, 400) : ''
            const rawReply = typeof trace.summary === 'string' ? trace.summary.trim() : ''
            const replyText = rawReply ? boundText(rawReply, 400) : ''
            const hasRequest = requestText.length > 0
            const isRunning = trace.status === 'running'
            const isError = ERROR_STATUSES.has(trace.status)
            const showStatus = trace.status !== 'ok'
            const durationLabel =
              typeof trace.durationMs === 'number' && trace.durationMs >= 0
                ? formatToolDuration(trace.durationMs)
                : null
            const targetToken = `@${target}`
            const askVerb = t(locale, 'a2a.askTo', { target: targetToken })
            return (
              <li
                key={trace.id}
                className={`ft-a2a-trace-item${hopDepth > 0 ? ' ft-a2a-trace-item--nested' : ''}`}
                style={
                  hopDepth > 0
                    ? { marginInlineStart: `${Math.min(hopDepth, 4) * 14}px` }
                    : undefined
                }
              >
                {hasRequest ? (
                  <div className="ft-a2a-trace-turn ft-a2a-trace-turn--ask">
                    <AvatarBadge botId={trace.callerBotId} label={caller} meta={callerMeta} />
                    <div className="ft-a2a-trace-turn-body">
                      <div className="ft-a2a-trace-turn-head">
                        <span className="ft-a2a-trace-bot-name" title={caller}>
                          {caller}
                        </span>
                        <span className="ft-a2a-trace-verb">
                          {renderAskVerb(askVerb, targetToken)}
                        </span>
                        <span className="ft-a2a-trace-hop">#{idx + 1}</span>
                      </div>
                      <div className="ft-a2a-trace-bubble ft-a2a-trace-bubble--ask">
                        {renderMentionNodes(requestText, knownNames)}
                      </div>
                    </div>
                  </div>
                ) : null}
                <div className="ft-a2a-trace-turn ft-a2a-trace-turn--reply">
                  <AvatarBadge botId={trace.targetBotId} label={target} meta={targetMeta} />
                  <div className="ft-a2a-trace-turn-body">
                    <div className="ft-a2a-trace-turn-head">
                      {hasRequest ? (
                        <>
                          <span className="ft-a2a-trace-bot-name" title={target}>
                            {target}
                          </span>
                          <span className="ft-a2a-trace-verb">{t(locale, 'a2a.replied')}</span>
                        </>
                      ) : (
                        <>
                          <span className="ft-a2a-trace-bot-name" title={caller}>
                            {caller}
                          </span>
                          <span className="ft-a2a-trace-arrow" aria-hidden="true">
                            →
                          </span>
                          <span className="ft-a2a-trace-bot-name" title={target}>
                            {target}
                          </span>
                          <span className="ft-a2a-trace-hop">#{idx + 1}</span>
                        </>
                      )}
                      {showStatus ? (
                        <span
                          className={`ft-a2a-trace-status ft-a2a-trace-status--${trace.status}`}
                        >
                          {statusLabel(trace.status)}
                        </span>
                      ) : null}
                      {durationLabel !== null ? (
                        <span className="ft-a2a-trace-duration">{durationLabel}</span>
                      ) : null}
                    </div>
                    {replyText || isRunning ? (
                      <div
                        className={`ft-a2a-trace-bubble ft-a2a-trace-bubble--reply${
                          isError ? ' ft-a2a-trace-bubble--error' : ''
                        }${isRunning ? ' ft-a2a-trace-bubble--running' : ''}`}
                      >
                        {replyText
                          ? renderMentionNodes(replyText, knownNames)
                          : t(locale, 'a2a.working')}
                      </div>
                    ) : null}
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

export default A2aTraceRow
