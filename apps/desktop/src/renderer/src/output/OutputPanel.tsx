import { useMemo, useRef } from 'react'
import { App, Button, Empty } from 'antd'
import { ExpandOutlined, CompressOutlined, MenuFoldOutlined, GlobalOutlined, FolderOpenOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Artifact } from '../types/session'
import ArtifactEditorShell from './editors/ArtifactEditorShell'
import BrowserPanel from './BrowserPanel'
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
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const { message } = App.useApp()

  const session = store.sessions.find((s) => s.id === store.activeSessionId)

  const activeArtifactId: string | null = session?.activeArtifactId ?? null
  const activeBrowserTabId: string | null = session?.activeBrowserTabId ?? null
  const activeWorkspaceRoot: string | null = session?.activeWorkspaceRoot ?? null
  const browserTabs = session?.openedBrowserTabs ?? []
  const workspaces = session?.workspaces ?? {}
  const setActiveArtifactId = (id: string | null) => {
    if (!store.activeSessionId) return
    if (id) {
      dispatch({ type: 'ui/selectArtifact', sessionId: store.activeSessionId, artifactId: id })
    } else {
      dispatch({ type: 'ui/closeArtifact', sessionId: store.activeSessionId })
    }
  }

  // Artifacts with format = new-format entries only
  const artifactList: Artifact[] = useMemo(() => {
    if (!session) return []
    return session.artifacts.filter((a) => a.format != null)
  }, [session])

  // Single ordered tab list (left-to-right by open order). Reconstruct artifacts-then-
  // browsers-then-workspaces if workspaceTabOrder is missing (legacy mid-run state). Stale ids skipped at render.
  const tabOrder: { kind: 'artifact' | 'browser' | 'workspace'; id: string }[] =
    session?.workspaceTabOrder && session.workspaceTabOrder.length > 0
      ? session.workspaceTabOrder
      : [
          ...(session?.openedArtifactIds ?? []).map((id) => ({ kind: 'artifact' as const, id })),
          ...(session?.openedBrowserTabs ?? []).map((t) => ({ kind: 'browser' as const, id: t.id })),
          ...Object.keys(workspaces).map((id) => ({ kind: 'workspace' as const, id })),
        ]
  const artifactById = useMemo(() => {
    const m = new Map<string, Artifact>()
    for (const a of artifactList) m.set(a.id, a)
    return m
  }, [artifactList])
  const browserById = useMemo(() => {
    const m = new Map<string, (typeof browserTabs)[number]>()
    for (const t of browserTabs) m.set(t.id, t)
    return m
  }, [browserTabs])
  const hasTabs = tabOrder.length > 0

  return (
    <div className="ft-output">
      <div className="ft-output-header">
        <div className="ft-output-header-left">
          <Button
            size="small"
            type="text"
            icon={<GlobalOutlined />}
            onClick={async () => {
              if (!store.activeSessionId) return
              // Overlay must stay open even if this click would have cleared activeArtifactId
              onEnsureOpen()
              if (browserTabs.length >= 8) {
                message.warning(t(locale, 'output.browserTabCap'))
                const last = browserTabs[browserTabs.length - 1]
                if (last) {
                  dispatch({ type: 'ui/selectBrowserTab', sessionId: store.activeSessionId, tabId: last.id })
                  void window.api.browser.focus({ tabId: last.id })
                }
                return
              }
              // In-flight guard: a fast double-click must not create a 2nd tab
              // past the cap 8 while the first create() is still resolving.
              if (creatingRef.current) return
              creatingRef.current = true
              try {
                const sid = store.activeSessionId
                const res = await window.api.browser.create()
                if (!res.ok) {
                  message.warning(res.message || t(locale, 'chat.unknownError'))
                  return
                }
                const tabId = res.value?.tabId
                if (!tabId) return
                dispatch({
                  type: 'ui/openBrowserTab',
                  sessionId: sid,
                  tab: { id: tabId, title: res.value?.state?.title ?? '', url: res.value?.state?.url ?? '' },
                })
              } finally {
                creatingRef.current = false
              }
            }}
            title={t(locale, 'output.browserNewTab')}
            aria-label={t(locale, 'output.browserNewTab')}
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
            if (!a) return null
            return (
              <button
                key={a.id}
                className={`ft-output-tab${activeArtifactId === a.id ? ' ft-output-tab-active' : ''}`}
                onClick={() => setActiveArtifactId(a.id)}
              >
                <span className="ft-output-tab-icon">{getFormatIcon(a.format)}</span>
                <span className="ft-output-tab-label">{displayArtifactTitle(a.title, a.path)}</span>
                <span
                  className="ft-output-tab-close"
                  role="button"
                  title={t(locale, 'output.tabArtifactClose')}
                  aria-label={t(locale, 'output.tabArtifactClose')}
                  onClick={(e) => {
                    e.stopPropagation()
                    dispatch({
                      type: 'ui/closeArtifact',
                      sessionId: store.activeSessionId as string,
                      artifactId: a.id,
                    })
                  }}
                >
                  ×
                </span>
              </button>
            )
          }
          if (entry.kind === 'workspace') {
            const ws = workspaces[entry.id]
            if (!ws) return null
            return (
              <button
                key={entry.id}
                className={`ft-output-tab${activeWorkspaceRoot === entry.id ? ' ft-output-tab-active' : ''}`}
                onClick={() => {
                  onEnsureOpen()
                  dispatch({ type: 'ui/selectWorkspaceTab', sessionId: store.activeSessionId as string, root: entry.id })
                  void window.api.workspace.open({ sessionId: store.activeSessionId as string, path: entry.id, focus: true })
                }}
              >
                <span className="ft-output-tab-icon"><FolderOpenOutlined /></span>
                <span className="ft-output-tab-label">{workspaceRootBasename(entry.id) || t(locale, 'output.workspace.title')}</span>
                <span className="ft-output-tab-close" role="button"
                  title={t(locale, 'output.browserClose')}
                  aria-label={t(locale, 'output.browserClose')}
                  onClick={(e) => {
                    e.stopPropagation()
                    void window.api.workspace.close({ sessionId: store.activeSessionId as string, path: entry.id })
                    dispatch({ type: 'ui/closeWorkspaceTab', sessionId: store.activeSessionId as string, root: entry.id })
                  }}
                >×</span>
              </button>
            )
          }
          const tab = browserById.get(entry.id)
          if (!tab) return null
          return (
            <button
              key={tab.id}
              className={`ft-output-tab${activeBrowserTabId === tab.id ? ' ft-output-tab-active' : ''}`}
              onClick={() => {
                onEnsureOpen()
                dispatch({ type: 'ui/selectBrowserTab', sessionId: store.activeSessionId as string, tabId: tab.id })
                void window.api.browser.focus({ tabId: tab.id })
              }}
            >
              <span className="ft-output-tab-icon"><GlobalOutlined /></span>
              <span className="ft-output-tab-label">{tab.title || t(locale, 'output.browserTab')}</span>
              <span className="ft-output-tab-close" role="button"
                title={t(locale, 'output.browserClose')}
                aria-label={t(locale, 'output.browserClose')}
                onClick={(e) => {
                  e.stopPropagation()
                  void window.api.browser.close({ tabId: tab.id })
                  dispatch({ type: 'ui/closeBrowserTab', sessionId: store.activeSessionId as string, tabId: tab.id })
                }}
              >×</span>
            </button>
          )
        })}
      </div>
      )}
      <div className="ft-output-body">
        {activeWorkspaceRoot ? (
          <WorkspacePanel key={activeWorkspaceRoot} root={activeWorkspaceRoot} />
        ) : activeBrowserTabId ? (
          <BrowserPanel key={activeBrowserTabId} tabId={activeBrowserTabId} />
        ) : activeArtifactId ? (
          <ArtifactEditorShell
            key={activeArtifactId}
            artifactId={activeArtifactId}
            editable={artifactList.find((a) => a.id === activeArtifactId)?.editable !== false}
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
