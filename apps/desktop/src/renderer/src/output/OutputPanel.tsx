import { useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Empty } from 'antd'
import { ExpandOutlined, CompressOutlined, MenuFoldOutlined, DesktopOutlined, FolderOpenOutlined, GlobalOutlined } from '@ant-design/icons'
import { artifactTabsOf, useSession } from '../state/SessionContext'
import { DEFAULT_BOT_ID, botIdFromMainChatId } from '../state/mainChat'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Artifact } from '../types/session'
import ArtifactEditorShell from './editors/ArtifactEditorShell'
import DesktopViewPanel from './DesktopViewPanel'
import WorkspacePanel, { workspaceRootBasename } from './WorkspacePanel'
import { getFormatIcon } from './FormatGlyph'
import { displayArtifactTitle } from './formats'

interface OutputPanelProps {
  expanded: boolean
  onToggleExpand: () => void
  onCollapse: () => void
  onEnsureOpen: () => void
}

export default function OutputPanel({ expanded, onToggleExpand, onCollapse, onEnsureOpen }: OutputPanelProps): JSX.Element {
  const creatingRef = useRef(false)
  const creatingBrowserTabRef = useRef(false)
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const { message } = App.useApp()

  const session = store.sessions.find((s) => s.id === store.activeSessionId)
  const activeBotId = botIdFromMainChatId(session?.id) ?? session?.botId ?? store.activeBotId ?? DEFAULT_BOT_ID

  // #192 (lane L3): computer available state moved out of IIFE to satisfy React hooks rules
  const [computerAvailable, setComputerAvailable] = useState(false)
  useEffect(() => {
    let mounted = true
    void window.fatiao?.desktopView?.containerStatus({ botId: activeBotId }).then((res) => {
      if (mounted) setComputerAvailable(Boolean(res.ok && res.value?.dockerAvailable))
    })
    return () => { mounted = false }
  }, [activeBotId])

  // #192 (lane L3): ONE GLOBAL artifact tab strip. The ids live on the store, not on the
  // session row, so they survive `session/select` / `session/clearActive` and only disappear
  // when a tab is closed or its OWNER session is deleted. Each tab remembers which session
  // owns it (`ArtifactTab.sessionId`) purely as a label + the id handed to the editor.
  const artifactTabs = artifactTabsOf(store)
  const activeArtifactTabId: string | null = store.activeArtifactTabId ?? null
  const activeBrowserTabId: string | null = session?.activeBrowserTabId ?? null
  const activeWorkspaceRoot: string | null = session?.activeWorkspaceRoot ?? null
  const openedComputerBotId: string | null = session?.openedComputerBotId ?? null
  const activeComputerTab: boolean = Boolean(session?.activeComputerTab)
  const browserTabs = session?.openedBrowserTabs ?? []
  const workspaces = session?.workspaces ?? {}
  /** The session that owns a global artifact tab (its label, and the `ui/*` action's owner). */
  const ownerOf = (artifactId: string): string => artifactTabs.find((t) => t.id === artifactId)?.sessionId ?? ''
  const setActiveArtifactId = (id: string | null) => {
    if (id) {
      // Owner comes from the tab, so selecting a tab that belongs to another session does not
      // pretend the current session owns it.
      dispatch({ type: 'ui/selectArtifact', sessionId: ownerOf(id) || (store.activeSessionId as string), artifactId: id })
    } else if (store.activeSessionId) {
      dispatch({ type: 'ui/closeArtifact', sessionId: store.activeSessionId })
    }
  }

  // Artifacts with format = new-format entries only, INDEXED ACROSS EVERY SESSION — the active
  // tab may belong to a session that is not the one on screen, and its card metadata
  // (title/format/editable) lives on its own row.
  const artifactById = useMemo(() => {
    const m = new Map<string, Artifact>()
    for (const s of store.sessions) {
      for (const a of s.artifacts) {
        if (a.format == null) continue
        // Owner row wins; a foreign id is only picked up if no other row claims it.
        if (!m.has(a.id)) m.set(a.id, a)
      }
    }
    return m
  }, [store.sessions])
  const browserById = useMemo(() => {
    const m = new Map<string, (typeof browserTabs)[number]>()
    for (const t of browserTabs) m.set(t.id, t)
    return m
  }, [browserTabs])

  // Subscribe to browser state changes and dispatch updates when tab title/url changes
  useEffect(() => {
    if (browserTabs.length === 0) return
    let mounted = true
    const offState = window.api.browser.onState((state) => {
      if (mounted) {
        // Update ANY tab in browserTabs matching state.tabId, not only activeBrowserTabId
        const matchingTab = browserTabs.find((t) => t.id === state.tabId)
        if (matchingTab) {
          dispatch({ type: 'ui/updateBrowserTab', sessionId: store.activeSessionId as string, tabId: state.tabId, title: state.title, url: state.url })
        }
      }
    })
    return () => { mounted = false; offState() }
  }, [browserTabs, store.activeSessionId])

  // Single ordered tab list (left-to-right by open order): the ACTIVE session's mixed order
  // (artifacts of that session + its browsers + its workspaces, from `workspaceTabOrder`, the
  // same combined order the reducer maintains), then the global artifact tabs owned by OTHER
  // sessions — appended, never grouped, so the strip stays one row of tabs. Stale ids skipped at render.
  const ownOrder =
    session?.workspaceTabOrder && session.workspaceTabOrder.length > 0
      ? session.workspaceTabOrder
      : [
          ...artifactTabs.filter((t) => t.sessionId === session?.id).map((t) => ({ kind: 'artifact' as const, id: t.id })),
          ...browserTabs.map((t) => ({ kind: 'browser' as const, id: t.id })),
          ...(session?.openedComputerBotId ? [{ kind: 'computer' as const, id: session.openedComputerBotId }] : []),
          ...Object.keys(workspaces).map((id) => ({ kind: 'workspace' as const, id })),
        ]
  const foreignArtifactTabs = artifactTabs.filter(
    (t) => t.sessionId !== session?.id && !ownOrder.some((e) => e.kind === 'artifact' && e.id === t.id),
  )
  const tabOrder: { kind: 'artifact' | 'browser' | 'workspace' | 'computer'; id: string }[] = [
    ...ownOrder,
    ...foreignArtifactTabs.map((t) => ({ kind: 'artifact' as const, id: t.id })),
  ]
  // A browser/workspace/tab of the session on screen wins over the global artifact tab (same
  // precedence the body uses) — otherwise the strip would highlight a tab that is not showing.
  const showingArtifact = !activeWorkspaceRoot && !activeBrowserTabId && !activeComputerTab && activeArtifactTabId !== null
  const hasTabs = tabOrder.length > 0

  return (
    <div className="ft-output">
      <div className="ft-output-header">
        <div className="ft-output-header-left">
          {/* Browser button */}
          <Button
            size="small"
            type="text"
            icon={<GlobalOutlined />}
            className="ft-output-browser-btn"
            disabled={store.activeSessionId === null}
            onClick={() => {
              // NewTaskPage (no active session): creating a browser tab would leak an
              // orphan main-process WebContentsView with no session to own/dispatch it.
              if (store.activeSessionId === null) return
              if (creatingBrowserTabRef.current) return
              if (browserTabs.length >= 8) {
                message.warning(t(locale, 'output.browserTabCap'))
                return
              }
              creatingBrowserTabRef.current = true
              onEnsureOpen()
              void window.api.browser.create({ botId: activeBotId }).then((res) => {
                if (!res.ok) {
                  message.warning(res.message || t(locale, 'chat.unknownError'))
                  return
                }
                const tabId = res.value?.tabId
                if (!tabId) return
                dispatch({
                  type: 'ui/openBrowserTab',
                  sessionId: store.activeSessionId as string,
                  tab: { id: tabId, title: res.value?.state?.title ?? '', url: res.value?.state?.url ?? '' },
                })
              }).finally(() => {
                creatingBrowserTabRef.current = false
              })
            }}
            title={t(locale, 'output.browserNewTab')}
            aria-label={t(locale, 'output.browserNewTab')}
          />
          {/* Computer button */}
          <Button
            size="small"
            type="text"
            icon={<DesktopOutlined />}
            className="ft-output-computer-btn"
            disabled={!computerAvailable || store.activeSessionId === null}
            onClick={() => {
              if (store.activeSessionId === null) return
              if (creatingRef.current) return
              creatingRef.current = true
              onEnsureOpen()
              dispatch({ type: 'ui/openComputerTab', sessionId: store.activeSessionId as string, botId: activeBotId })
              setTimeout(() => { creatingRef.current = false }, 0)
            }}
            title={computerAvailable ? t(locale, 'output.computerNewTab') : t(locale, 'output.computerUnavailable')}
            aria-label={computerAvailable ? t(locale, 'output.computerNewTab') : t(locale, 'output.computerUnavailable')}
          />
        </div>
        <div className="ft-output-header-right">
          <Button
            type="text"
            size="small"
            icon={<MenuFoldOutlined />}
            onClick={onCollapse}
            title={t(locale, 'output.collapse')}
            aria-label={t(locale, 'output.collapse')}
          />
          <Button
            type="text"
            size="small"
            icon={expanded ? <CompressOutlined /> : <ExpandOutlined />}
            onClick={onToggleExpand}
            title={expanded ? t(locale, 'output.restore') : t(locale, 'output.expand')}
            aria-label={expanded ? t(locale, 'output.restore') : t(locale, 'output.expand')}
          />
        </div>
      </div>
      {hasTabs && (
      <div className="ft-output-tab-bar">
        {tabOrder.map((entry) => {
          if (entry.kind === 'artifact') {
            const a = artifactById.get(entry.id)
            const owner = ownerOf(entry.id)
            const ownerRow = store.sessions.find((s) => s.id === owner)
            // Stale id (the owner row exists and no longer has this artifact, e.g. the card was
            // replaced) ⇒ skip, exactly as before. But a tab whose OWNER SESSION is not in the
            // store at all (issue #192 §4.1: artifacts outlive their session; the cap can also
            // drop a row) is still a real, openable tab — render it by id so the user can see
            // which one is showing and close it.
            if (!a && ownerRow) return null
            const label = a ? displayArtifactTitle(a.title, a.path) : entry.id
            const isActiveArtifact = showingArtifact && activeArtifactTabId === entry.id
            return (
              <div
                key={entry.id}
                className={`ft-output-tab${isActiveArtifact ? ' ft-output-tab-active' : ''}`}
                role="tab"
                aria-selected={isActiveArtifact}
                // #192 (lane L3): one global strip, so a tab can belong to a session that is not
                // the one on screen. The owner is a TOOLTIP, never a separate group — the strip
                // stays a single row of peers.
                title={ownerRow ? `${label} — ${ownerRow.title}` : undefined}
              >
                <button
                  type="button"
                  className="ft-output-tab-select"
                  onClick={() => setActiveArtifactId(entry.id)}
                >
                  <span className="ft-output-tab-icon">{getFormatIcon(a?.format)}</span>
                  <span className="ft-output-tab-label">{label}</span>
                </button>
                <button
                  type="button"
                  className="ft-output-tab-close"
                  title={t(locale, 'output.tabArtifactClose')}
                  aria-label={t(locale, 'output.tabArtifactClose')}
                  onClick={(e) => {
                    e.stopPropagation()
                    dispatch({
                      type: 'ui/closeArtifact',
                      sessionId: owner || (store.activeSessionId as string),
                      artifactId: entry.id,
                    })
                  }}
                >
                  ×
                </button>
              </div>
            )
          }
          if (entry.kind === 'workspace') {
            const ws = workspaces[entry.id]
            if (!ws) return null
            const isActiveWorkspace = activeWorkspaceRoot === entry.id
            return (
              <div
                key={entry.id}
                className={`ft-output-tab${isActiveWorkspace ? ' ft-output-tab-active' : ''}`}
                role="tab"
                aria-selected={isActiveWorkspace}
              >
                <button
                  type="button"
                  className="ft-output-tab-select"
                  onClick={() => {
                    onEnsureOpen()
                    dispatch({ type: 'ui/selectWorkspaceTab', sessionId: store.activeSessionId as string, root: entry.id })
                    void window.api.workspace.open({ sessionId: store.activeSessionId as string, path: entry.id, focus: true })
                  }}
                >
                  <span className="ft-output-tab-icon"><FolderOpenOutlined /></span>
                  <span className="ft-output-tab-label">{workspaceRootBasename(entry.id) || t(locale, 'output.workspace.title')}</span>
                </button>
                <button
                  type="button"
                  className="ft-output-tab-close"
                  title={t(locale, 'output.browserClose')}
                  aria-label={t(locale, 'output.browserClose')}
                  onClick={(e) => {
                    e.stopPropagation()
                    void window.api.workspace.close({ sessionId: store.activeSessionId as string, path: entry.id })
                    dispatch({ type: 'ui/closeWorkspaceTab', sessionId: store.activeSessionId as string, root: entry.id })
                  }}
                >×</button>
              </div>
            )
          }
          if (entry.kind === 'computer') {
            const isActiveComputer = activeComputerTab && openedComputerBotId === entry.id
            return (
              <div
                key={entry.id}
                className={`ft-output-tab${isActiveComputer ? ' ft-output-tab-active' : ''}`}
                role="tab"
                aria-selected={isActiveComputer}
              >
                <button
                  type="button"
                  className="ft-output-tab-select"
                  onClick={() => {
                    onEnsureOpen()
                    dispatch({ type: 'ui/selectComputerTab', sessionId: store.activeSessionId as string, botId: entry.id })
                  }}
                >
                  <span className="ft-output-tab-icon"><DesktopOutlined /></span>
                  <span className="ft-output-tab-label">{t(locale, 'output.computerTab')}</span>
                </button>
                <button
                  type="button"
                  className="ft-output-tab-close"
                  title={t(locale, 'output.browserClose')}
                  aria-label={t(locale, 'output.browserClose')}
                  onClick={(e) => {
                    e.stopPropagation()
                    dispatch({ type: 'ui/closeComputerTab', sessionId: store.activeSessionId as string, botId: entry.id })
                  }}
                >×</button>
              </div>
            )
          }
          const tab = browserById.get(entry.id)
          if (!tab) return null
          const isActiveBrowser = activeBrowserTabId === tab.id
          return (
            <div
              key={tab.id}
              className={`ft-output-tab${isActiveBrowser ? ' ft-output-tab-active' : ''}`}
              role="tab"
              aria-selected={isActiveBrowser}
            >
              <button
                type="button"
                className="ft-output-tab-select"
                onClick={() => {
                  onEnsureOpen()
                  dispatch({ type: 'ui/selectBrowserTab', sessionId: store.activeSessionId as string, tabId: tab.id })
                  void window.api.browser.focus({ tabId: tab.id })
                }}
              >
                <span className="ft-output-tab-icon"><GlobalOutlined /></span>
                <span className="ft-output-tab-label">{tab.title && tab.title !== 'New Tab' && tab.title !== '新标签页' ? tab.title : t(locale, 'output.browserTab')}</span>
              </button>
              <button
                type="button"
                className="ft-output-tab-close"
                title={t(locale, 'output.browserClose')}
                aria-label={t(locale, 'output.browserClose')}
                onClick={(e) => {
                  e.stopPropagation()
                  void window.api.browser.close({ tabId: tab.id })
                  dispatch({ type: 'ui/closeBrowserTab', sessionId: store.activeSessionId as string, tabId: tab.id })
                }}
              >×</button>
            </div>
          )
        })}
      </div>
      )}
      <div className="ft-output-body">
        {activeWorkspaceRoot ? (
          <WorkspacePanel key={activeWorkspaceRoot} root={activeWorkspaceRoot} />
        ) : activeComputerTab && openedComputerBotId ? (
          <DesktopViewPanel key={'computer:' + openedComputerBotId} mode="linux" source="virtual-desktop" botId={openedComputerBotId} />
        ) : activeBrowserTabId ? (
          <DesktopViewPanel key={'browser:' + activeBrowserTabId} mode="mirror" source={`browser:${activeBrowserTabId}`} botId={activeBotId} />
        ) : showingArtifact && activeArtifactTabId ? (
          <ArtifactEditorShell
            key={activeArtifactTabId}
            artifactId={activeArtifactTabId}
            // The tab's OWNER session, explicitly — not "whichever chat is on screen".
            sessionId={ownerOf(activeArtifactTabId)}
            editable={artifactById.get(activeArtifactTabId)?.editable !== false}
            onEnsureOpen={onEnsureOpen}
          />
        ) : (
          <Empty
            description={t(locale, 'output.empty')}
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            style={{ marginTop: 32 }}
          />
        )}
      </div>
    </div>
  )
}
