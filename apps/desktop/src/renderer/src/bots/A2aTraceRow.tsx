/**
 * #253 / #252 — the compact, collapsible A2A trace row that sits ABOVE a bot
 * reply. One row per message: closed it is a single line ("A2A trace · 2"), open
 * it lists caller → target, hop depth and status.
 *
 * Why a component instead of inline JSX in two places: the group chat and the
 * single-bot bubble both show the SAME trace shape, and a second copy is exactly
 * where the two surfaces start disagreeing.
 */
import { useState } from 'react'
import { RightOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'

export interface A2aTraceRefLike {
  id: string
  callerBotId: string
  targetBotId: string
  hopDepth: number
  status: string
}

export function A2aTraceRow({
  traces,
  locale,
  botName,
}: {
  traces: readonly A2aTraceRefLike[] | undefined | null
  locale: string
  /** Resolves an id to a display name; unknown ids fall back to the id itself. */
  botName?: (botId: string) => string
}): JSX.Element | null {
  const [open, setOpen] = useState(false)
  const rows = Array.isArray(traces) ? traces : []
  if (rows.length === 0) return null
  const name = (id: string): string => {
    const resolved = botName?.(id)
    return resolved && resolved.length > 0 ? resolved : id
  }
  return (
    <div className={`ft-a2a-trace${open ? ' open' : ''}`}>
      <button
        type="button"
        className="ft-a2a-trace-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <RightOutlined className="ft-a2a-trace-caret" aria-hidden="true" />
        <span>{t(locale, 'a2a.trace')}</span>
        <span className="ft-a2a-trace-count">{rows.length}</span>
      </button>
      {open ? (
        <ul className="ft-a2a-trace-list">
          {rows.map((trace) => (
            <li key={trace.id} className="ft-a2a-trace-item">
              <span className="ft-a2a-trace-hop">#{trace.hopDepth}</span>
              <span>
                {name(trace.callerBotId)} → {name(trace.targetBotId)}
              </span>
              <span className="ft-a2a-trace-status">{trace.status}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export default A2aTraceRow
