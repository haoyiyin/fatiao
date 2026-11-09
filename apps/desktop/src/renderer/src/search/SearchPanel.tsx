/**
 * search/SearchPanel.tsx — the sidebar's live search surface (issue #233 §3).
 *
 * Behaviour (frozen by `searchPanelWiring.selfcheck.mjs`):
 *   · the input is the first row of LeftSidebar's nav cluster, directly above the
 *     Fatiao (main chat) row, full row width and the same 34px row height; its
 *     clear × sits INSIDE the input's right edge (antd allowClear suffix). Escape/
 *     clear resets it. There is no toggle, and no autoFocus (it would steal focus
 *     on app mount now that the field always renders);
 *   · typing fires a DEBOUNCED `search:query` and renders results live with
 *     loading / empty / error states;
 *   · every result row is a real `<button>` (keyboard reachable, Enter/Space
 *     activates) and Arrow keys move focus inside the list;
 *   · choosing a session selects it, choosing a message selects the session and
 *     sets a jump target (`chat/messageJump`), choosing an artifact seeds the
 *     Library query.
 *
 * The renderer never sees a filesystem path or a SQLite handle. All copy goes
 * through `t(locale, key)`; this file hardcodes no Chinese/English literals.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Input, Spin } from 'antd'
import { CloseOutlined, SearchOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import {
  clampSnippet,
  groupHits,
  hitKey,
  isSearchableQuery,
  nextResultIndex,
  unwrapSearchResult,
  type SearchHit,
  type SearchKind,
} from './searchModel'

/** How long typing settles before one query is sent. */
export const SEARCH_DEBOUNCE_MS = 180

interface SearchPanelProps {
  /** Controlled query — LeftSidebar also filters its own session rows with it. */
  query: string
  onQueryChange: (q: string) => void
  activeSessionId: string | null
  onSelectSession: (sessionId: string) => void
  onSelectMessage: (sessionId: string, messageId: string) => void
  onSelectArtifact: (query: string) => void
  onClose: () => void
}

/** Geometry shared with one `.ft-nav-item` row (App.css): 8px padding × 2 +
 *  13px icon + 1.4 line-height ≈ 34px tall, and the nav cluster's own 8px
 *  horizontal inset supplies the width — so the field is exactly as wide as the
 *  Fatiao row it sits above without a hardcoded pixel width. */
export const SIDEBAR_ROW_HEIGHT_PX = 34

type PanelState = 'idle' | 'loading' | 'ready' | 'error'

export default function SearchPanel({
  query,
  onQueryChange,
  activeSessionId,
  onSelectSession,
  onSelectMessage,
  onSelectArtifact,
  onClose,
}: SearchPanelProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [state, setState] = useState<PanelState>('idle')
  const [items, setItems] = useState<SearchHit[]>([])
  const [truncated, setTruncated] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [expanding, setExpanding] = useState(false)
  const [message, setMessage] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const resultsRef = useRef<HTMLDivElement | null>(null)
  const seqRef = useRef(0)

  const grouped = useMemo(() => groupHits(items), [items])
  const flat = useMemo(
    () => [...grouped.sessions, ...grouped.messages, ...grouped.artifacts],
    [grouped],
  )

  useEffect(() => {
    if (!isSearchableQuery(query)) {
      seqRef.current += 1 // invalidate any in-flight response
      setState('idle')
      setItems([])
      setTruncated(false)
      setHasMore(false)
      setMessage('')
      return
    }
    setState('loading')
    const seq = ++seqRef.current
    const timer = window.setTimeout(() => {
      void window.api
        .searchQuery({ query: query.trim(), kinds: ['session', 'message', 'artifact'] as SearchKind[] })
        .then((res) => {
          if (seq !== seqRef.current) return
          const r = unwrapSearchResult(res)
          if (!r.ok) {
            setState('error')
            setMessage(r.message)
            setItems([])
            return
          }
          setItems(r.value.items)
          setTruncated(r.value.truncated)
          setHasMore(r.value.hasMore === true)
          setState('ready')
        })
        .catch((err: unknown) => {
          if (seq !== seqRef.current) return
          setState('error')
          setMessage(err instanceof Error ? err.message : String(err))
          setItems([])
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [query])

  // A new result list resets keyboard focus to the top row.
  useEffect(() => {
    setActiveIndex(0)
  }, [items])

  const focusRow = useCallback((index: number) => {
    if (index < 0) return
    setActiveIndex(index)
    const rows = resultsRef.current?.querySelectorAll<HTMLElement>('[data-search-result]')
    rows?.[index]?.focus()
  }, [])

  const onInputKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        focusRow(flat.length === 0 ? -1 : 0)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        focusRow(flat.length === 0 ? -1 : flat.length - 1)
      }
    },
    [flat.length, focusRow, onClose],
  )

  const onRowKeyDown = useCallback(
    (e: React.KeyboardEvent, index: number) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        focusRow(nextResultIndex(index, e.key, flat.length))
      }
    },
    [flat.length, focusRow, onClose],
  )

  const choose = useCallback(
    (hit: SearchHit) => {
      if (hit.kind === 'session') onSelectSession(hit.sessionId)
      else if (hit.kind === 'message') onSelectMessage(hit.sessionId, hit.messageId)
      else onSelectArtifact(query.trim())
    },
    [onSelectArtifact, onSelectMessage, onSelectSession, query],
  )

  let rowIndex = -1
  const renderRow = (hit: SearchHit, primary: string, secondary: string): JSX.Element => {
    rowIndex += 1
    const index = rowIndex
    const active = hit.kind === 'message' ? hit.sessionId === activeSessionId : false
    return (
      <button
        key={hitKey(hit)}
        type="button"
        data-search-result=""
        data-kind={hit.kind}
        tabIndex={index === activeIndex ? 0 : -1}
        className={`ft-search-result${active ? ' active' : ''}`}
        aria-label={[primary, secondary].filter(Boolean).join(' — ')}
        onFocus={() => setActiveIndex(index)}
        onKeyDown={(e) => onRowKeyDown(e, index)}
        onClick={() => choose(hit)}
      >
        <span className="ft-search-result-primary" dir="auto">
          {primary}
        </span>
        {secondary ? (
          <span className="ft-search-result-secondary" dir="auto">
            {secondary}
          </span>
        ) : null}
      </button>
    )
  }

  const loadOlder = useCallback(() => {
    if (!hasMore || expanding || !isSearchableQuery(query)) return
    setExpanding(true)
    const seq = ++seqRef.current
    void window.api.searchQuery({
      query: query.trim(),
      kinds: ['session', 'message', 'artifact'] as SearchKind[],
      expand: true,
    }).then((res) => {
      if (seq !== seqRef.current) return
      const r = unwrapSearchResult(res)
      if (r.ok) {
        setItems(r.value.items)
        setTruncated(r.value.truncated)
        setHasMore(r.value.hasMore === true)
      }
    }).finally(() => setExpanding(false))
  }, [expanding, hasMore, query])

  const onResultsScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 24) loadOlder()
  }, [loadOlder])

  const showEmpty = state === 'ready' && flat.length === 0

  return (
    <div className="ft-search-panel" role="search" data-row-height={SIDEBAR_ROW_HEIGHT_PX}>
      <Input
        allowClear={{ clearIcon: <CloseOutlined aria-label={t(locale, 'search.close')} /> }}
        size="small"
        prefix={<SearchOutlined aria-hidden />}
        value={query}
        placeholder={t(locale, 'search.placeholder')}
        aria-label={t(locale, 'search.placeholder')}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={onInputKeyDown}
      />
      <div
        className="ft-search-results"
        ref={resultsRef}
        onScroll={onResultsScroll}
        role="group"
        aria-label={t(locale, 'search.placeholder')}
      >
        {state === 'loading' && flat.length === 0 ? (
          <div className="ft-search-status" role="status">
            <Spin size="small" /> {t(locale, 'search.loading')}
          </div>
        ) : null}
        {state === 'error' ? (
          <div className="ft-search-status ft-search-status-error" role="alert">
            {t(locale, 'search.error', { message })}
          </div>
        ) : null}
        {grouped.sessions.length > 0 ? (
          <div className="ft-search-group" role="group" aria-label={t(locale, 'search.group.sessions')}>
            <div className="ft-search-group-title">{t(locale, 'search.group.sessions')}</div>
            {grouped.sessions.map((h) => renderRow(h, h.title, ''))}
          </div>
        ) : null}
        {grouped.messages.length > 0 ? (
          <div className="ft-search-group" role="group" aria-label={t(locale, 'search.group.messages')}>
            <div className="ft-search-group-title">{t(locale, 'search.group.messages')}</div>
            {grouped.messages.map((h) =>
              renderRow(h, h.sessionTitle || h.sessionId, clampSnippet(h.snippet)),
            )}
          </div>
        ) : null}
        {grouped.artifacts.length > 0 ? (
          <div className="ft-search-group" role="group" aria-label={t(locale, 'search.group.artifacts')}>
            <div className="ft-search-group-title">{t(locale, 'search.group.artifacts')}</div>
            {grouped.artifacts.map((h) =>
              renderRow(h, h.title || h.artifactId, clampSnippet(h.snippet)),
            )}
          </div>
        ) : null}
        {showEmpty ? (
          <div className="ft-search-status" role="status">
            {t(locale, 'search.empty')}
          </div>
        ) : null}
        {hasMore ? (
          <div className="ft-search-status ft-search-more" role="status">
            {expanding ? <Spin size="small" /> : null} {t(locale, 'search.more')}
          </div>
        ) : null}
        {truncated ? (
          <div className="ft-search-status ft-search-more">{t(locale, 'search.truncated')}</div>
        ) : null}
      </div>
    </div>
  )
}
