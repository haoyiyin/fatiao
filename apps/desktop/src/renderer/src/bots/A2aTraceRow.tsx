/**
 * In-chat A2A collaboration / handoff strip shown above a bot reply.
 *
 * Collapsed it is one compact line (title, participating bot preview, hop count,
 * status badge and total duration). Expanded it lists every hop with resolved
 * bot display names, hop number (indented for nested relays), status pill and
 * duration. Live runs auto-expand so multi-bot progress is visible immediately.
 */
import { useEffect, useRef, useState } from 'react'
import { RightOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { formatToolDuration } from '../chat/toolDisplay'
import { a2aTracePreview, overallA2aStatus, sortA2aTurnTraces, totalA2aDurationMs } from './a2aTurnTraces'

export interface A2aTraceRefLike {
  id: string
  callerBotId: string
  targetBotId: string
  hopDepth: number
  status: string
  durationMs?: number
  summary?: string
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

function statusKey(status: string): string | null {
  return STATUS_KEY[status] ?? null
}

function safeAvatar(avatar: string | undefined): string | undefined {
  if (typeof avatar !== 'string' || avatar.length === 0) return undefined
  if (/^data:image\/(png|jpeg|webp|gif);base64,/i.test(avatar)) return avatar
  if (/^https?:\/\//i.test(avatar)) return avatar
  return undefined
}

function initialOf(name: string): string {
  const clean = name.replace(/^@+/, '').trim()
  return clean.length > 0 ? clean.slice(0, 1).toUpperCase() : '?'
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
  const preview = a2aTracePreview(rows, name)
  const overall = overallA2aStatus(rows)
  const worst = rows.find((row) => row.status !== 'ok')
  const badgeStatus = overall === 'error' && worst ? worst.status : overall
  const badgeLabel = overall === 'running' ? t(locale, 'a2a.status.running') : statusLabel(badgeStatus)
  const totalMs = totalA2aDurationMs(rows)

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
        <RightOutlined className="ft-a2a-trace-caret" aria-hidden="true" />
        <span className="ft-a2a-trace-title">{t(locale, 'a2a.trace')}</span>
        {preview ? <span className="ft-a2a-trace-preview">{preview}</span> : null}
        <span className="ft-a2a-trace-count">{t(locale, 'a2a.hops', { count: rows.length })}</span>
        {anyRunning && <span className="ft-a2a-trace-live-dot" aria-hidden="true" />}
        <span className={`ft-a2a-trace-badge ft-a2a-trace-status ft-a2a-trace-status--${badgeStatus}`}>
          {badgeLabel}
        </span>
        {totalMs !== undefined && (
          <span className="ft-a2a-trace-duration">{formatToolDuration(totalMs)}</span>
        )}
      </button>
      {open ? (
        <ul className="ft-a2a-trace-list">
          {rows.map((trace) => {
            const caller = name(trace.callerBotId)
            const target = name(trace.targetBotId)
            const callerMeta = metaOf(trace.callerBotId)
            const targetMeta = metaOf(trace.targetBotId)
            const callerAvatar = safeAvatar(callerMeta?.avatar)
            const targetAvatar = safeAvatar(targetMeta?.avatar)
            const depth = typeof trace.hopDepth === 'number' && trace.hopDepth > 0 ? trace.hopDepth : 0
            const summary =
              typeof trace.summary === 'string' && trace.summary.trim().length > 0
                ? trace.summary.trim()
                : undefined
            const boundedSummary =
              summary && summary.length > 120 ? `${summary.slice(0, 119)}…` : summary
            return (
              <li
                key={trace.id}
                className={`ft-a2a-trace-item${depth > 0 ? ' ft-a2a-trace-item--nested' : ''}`}
                style={depth > 0 ? { paddingInlineStart: `${Math.min(depth, 4) * 12}px` } : undefined}
              >
                <span className="ft-a2a-trace-hop">#{trace.hopDepth + 1}</span>
                <span className="ft-a2a-trace-bot" title={caller}>
                  {callerAvatar ? (
                    <img className="ft-a2a-trace-avatar" src={callerAvatar} alt="" />
                  ) : (
                    <span className="ft-a2a-trace-avatar ft-a2a-trace-initial" aria-hidden="true">
                      {initialOf(caller)}
                    </span>
                  )}
                  <span className="ft-a2a-trace-bot-name">{caller}</span>
                </span>
                <span className="ft-a2a-trace-arrow" aria-hidden="true">
                  →
                </span>
                <span className="ft-a2a-trace-bot" title={target}>
                  {targetAvatar ? (
                    <img className="ft-a2a-trace-avatar" src={targetAvatar} alt="" />
                  ) : (
                    <span className="ft-a2a-trace-avatar ft-a2a-trace-initial" aria-hidden="true">
                      {initialOf(target)}
                    </span>
                  )}
                  <span className="ft-a2a-trace-bot-name">{target}</span>
                </span>
                <span className={`ft-a2a-trace-status ft-a2a-trace-status--${trace.status}`}>
                  {statusLabel(trace.status)}
                </span>
                {typeof trace.durationMs === 'number' && trace.durationMs >= 0 && (
                  <span className="ft-a2a-trace-duration">
                    {formatToolDuration(trace.durationMs)}
                  </span>
                )}
                {boundedSummary && (
                  <span className="ft-a2a-trace-summary" title={summary}>
                    {boundedSummary}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

export default A2aTraceRow
