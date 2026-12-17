/**
 * search/SearchPanel.tsx — the sidebar's live search surface (issue #233 §3).
 *
 * Behaviour (frozen by `searchPanelWiring.selfcheck.mjs`):
 *   · the input is the first row of LeftSidebar's nav cluster, directly above the
 *     Fatiao (main chat) row, full row width and the same 34px row height. Escape/
 *     clear resets it. There is no toggle, and no autoFocus (it would steal focus
 *     on app mount now that the field always renders);
 *   · issue #239: ONE state-aware control sits at the input's LEFT edge (the
 *     prefix), never on the right. Empty query → magnifying glass, accessible
 *     name `search.open`, action = put the caret in the field. Non-empty query →
 *     ×, accessible name `search.clear`, action = clear the query and keep the
 *     caret in the field. It is a real `<button type="button">` (Tab reaches it,
 *     Enter/Space activate it) so the name and the action always agree; antd's
 *     `allowClear` suffix is deliberately NOT used because it would paint a
 *     second × on the right edge;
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
import { Input, Spin, type InputRef } from 'antd'
import { CloseOutlined, SearchOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { subscribeArtifactChanged } from '../state/artifactEvents'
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
  const [refreshTick, setRefreshTick] = useState(0)
  const resultsRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<InputRef | null>(null)
  const seqRef = useRef(0)
  const searching = isSearchableQuery(query)

  const grouped = useMemo(() => groupHits(items), [items])
  const flat = useMemo(
    () => [...grouped.sessions, ...grouped.messages, ...grouped.artifacts],
    [grouped],
  )

  useEffect(() => {
    if (!searching) {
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
  }, [query, refreshTick, searching])

  // Live invalidation: a deleted session or artifact must not stay as a stale
  // hit. Only subscribe while a query is active, and debounce the re-query.
  useEffect(() => {
    if (!searching) return
    let timer: number | null = null
    const scheduleRefresh = (): void => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        setRefreshTick((n) => n + 1)
      }, SEARCH_DEBOUNCE_MS)
    }
    const offSessions =
      typeof window.api?.onSessionsChanged === 'function'
        ? window.api.onSessionsChanged(scheduleRefresh)
        : undefined
    const offArtifacts = subscribeArtifactChanged(scheduleRefresh)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      if (typeof offSessions === 'function') offSessions()
      offArtifacts()
    }
  }, [searching])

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

  /** Anything typed, including whitespace — the icon follows what is IN the box,
   *  while `searchActive` (trimmed) decides whether a query is worth sending. */
  const hasText = query.length > 0
  /** The × action: drop the query and leave the caret where the user can type. */
  const clearQuery = useCallback((): void => {
    onQueryChange('')
    inputRef.current?.focus()
  }, [onQueryChange])
  /** One button, two truths: non-empty clears; empty hands the caret over. */
  const onStateButtonClick = useCallback((): void => {
    if (hasText) clearQuery()
    else inputRef.current?.focus()
  }, [clearQuery, hasText])
  const onInputKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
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
      if (!r.ok) {
        setHasMore(false)
        setState('error')
        setMessage(r.message)
        return
      }
      setItems(r.value.items)
      setTruncated(r.value.truncated)
      setHasMore(r.value.hasMore === true)
    }).catch((err: unknown) => {
      if (seq !== seqRef.current) return
      setHasMore(false)
      setState('error')
      setMessage(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (seq === seqRef.current) setExpanding(false)
    })
  }, [expanding, hasMore, query])

  const onResultsScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 24) loadOlder()
  }, [loadOlder])

  const showEmpty = state === 'ready' && flat.length === 0

  return (
    <div className="ft-search-panel" role="search" data-row-height={SIDEBAR_ROW_HEIGHT_PX}>
      <Input
        ref={inputRef}
        size="small"
        prefix={
          <button
            type="button"
            className="ft-search-state-btn"
            data-search-state={hasText ? 'clear' : 'search'}
            aria-label={hasText ? t(locale, 'search.clear') : t(locale, 'search.open')}
            title={hasText ? t(locale, 'search.clear') : t(locale, 'search.open')}
            onClick={onStateButtonClick}
            /* Keep the caret in the field on a mouse click: without this the
               browser would focus the button first and the field would blur
               and refocus (a visible ring flicker). antd's own clear button
               guards the same way. Keyboard activation (Enter/Space) is
               untouched — it never fires mousedown. */
            onMouseDown={(e) => e.preventDefault()}
          >
            {hasText ? <CloseOutlined aria-hidden /> : <SearchOutlined aria-hidden />}
          </button>
        }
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
