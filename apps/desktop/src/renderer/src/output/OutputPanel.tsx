import {
  useMemo,
  type DragEvent,
} from 'react'
import { Button, Empty, Typography, App } from 'antd'
import { ExpandOutlined, CompressOutlined, MenuFoldOutlined, FileAddOutlined, GlobalOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Artifact } from '../types/session'
import ArtifactEditorShell from './editors/ArtifactEditorShell'
import BrowserPanel from './BrowserPanel'
import { getFormatIcon } from './FormatGlyph'

const { Text } = Typography

interface OutputPanelProps {
  expanded: boolean
  onToggleExpand: () => void
  onCollapse: () => void
}

export default function OutputPanel({ expanded, onToggleExpand, onCollapse }: OutputPanelProps): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const { message: msg } = App.useApp()

  const session = store.sessions.find((s) => s.id === store.activeSessionId)

  const handleImportOffice = async (): Promise<void> => {
    if (!store.activeSessionId) return
    try {
      const res = (await window.api.officeImportFile({ sessionId: store.activeSessionId })) as {
        ok?: boolean
        message?: string
      }
      if (!res?.ok) {
        msg.error(res?.message || t(locale, 'output.importOfficeFail'))
      }
    } catch {
      msg.error(t(locale, 'output.importOfficeFail'))
    }
  }

  const OFFICE_DROP_EXTS = new Set(['.docx', '.xlsx', '.pptx'])

  const handleDrop = async (e: DragEvent<HTMLDivElement>): Promise<void> => {
    e.preventDefault()
    if (!store.activeSessionId) return
    const file = e.dataTransfer.files[0]
    if (!file) return
    const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase()
    if (!OFFICE_DROP_EXTS.has(ext)) {
      msg.error(t(locale, 'output.dropImportBad'))
      return
    }
    const absPath = window.api.getPathForFile(file)
    if (!absPath) {
      msg.error(t(locale, 'output.importOfficeFail'))
      return
    }
    try {
      const res = (await window.api.officeImportFile({
        sessionId: store.activeSessionId,
        absPath,
      })) as { ok?: boolean; message?: string }
      if (!res?.ok) {
        msg.error(res?.message || t(locale, 'output.importOfficeFail'))
      }
    } catch {
      msg.error(t(locale, 'output.importOfficeFail'))
    }
  }

  const activeArtifactId: string | null = session?.activeArtifactId ?? null
  const activeBrowserTab: boolean = session?.activeBrowserTab ?? false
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

  const openedTabs = artifactList.filter((a) => (session?.openedArtifactIds ?? []).includes(a.id))

  return (
    <div
      className="ft-output"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
      title={t(locale, 'output.dropImportHint')}
    >
      <div className="ft-output-header">
        <div className="ft-output-header-left">
          {/* artifact-only: no workflow controls */}
        </div>
        <div className="ft-output-header-right">
          <Button
            type="text"
            size="small"
            icon={<FileAddOutlined />}
            onClick={handleImportOffice}
            title={t(locale, 'output.importOffice')}
            aria-label={t(locale, 'output.importOffice')}
          />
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
      <div className="ft-output-tab-bar">
        <button
          className={`ft-output-tab${activeBrowserTab ? ' ft-output-tab-active' : ''}`}
          onClick={() => {
            if (store.activeSessionId) {
              dispatch({ type: 'ui/selectBrowserTab', sessionId: store.activeSessionId })
            }
          }}
        >
          <span className="ft-output-tab-icon">
            <GlobalOutlined />
          </span>
          <span className="ft-output-tab-label">{t(locale, 'output.browserTab')}</span>
          <span
            className="ft-output-tab-close"
            role="button"
            title={t(locale, 'output.browserClose')}
            aria-label={t(locale, 'output.browserClose')}
            onClick={(e) => {
              e.stopPropagation()
              if (store.activeSessionId) {
                dispatch({ type: 'ui/closeBrowserTab', sessionId: store.activeSessionId })
              }
            }}
          >
            ×
          </span>
        </button>
        {openedTabs.map((a) => (
            <button
              key={a.id}
              className={`ft-output-tab${activeArtifactId === a.id ? ' ft-output-tab-active' : ''}`}
              onClick={() => setActiveArtifactId(a.id)}
            >
              <span className="ft-output-tab-icon">{getFormatIcon(a.format)}</span>
              <span className="ft-output-tab-label">{a.title}</span>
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
          ))}
      </div>
      <div className="ft-output-body">
        {activeBrowserTab ? (
          <BrowserPanel />
        ) : activeArtifactId ? (
          <ArtifactEditorShell
            artifactId={activeArtifactId}
            editable={artifactList.find((a) => a.id === activeArtifactId)?.editable !== false}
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
