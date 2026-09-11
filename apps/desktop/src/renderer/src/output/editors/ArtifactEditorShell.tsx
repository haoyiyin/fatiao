import { Typography, Button, Dropdown } from 'antd'
import { DownloadOutlined, ArrowLeftOutlined, ArrowRightOutlined, CodeOutlined, EyeOutlined } from '@ant-design/icons'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useSettings } from '../../state/SettingsContext'
import { t } from '../../i18n/i18n'
import { formatOf, displayArtifactTitle } from '../formats'
import ArtifactView from '../ArtifactView'
import { getFormatIcon } from '../FormatGlyph'
import { useArtifactDraft } from './useArtifactDraft'
import MarkdownEditor from './MarkdownEditor'
import WordEditor from './WordEditor'
import HtmlEditor from './HtmlEditor'
import PresentationEditor from './PresentationEditor'
import SheetEditor from './SheetEditor'
import SpreadsheetEditor from './SpreadsheetEditor'
import DeckEditor from './DeckEditor'
import DocEditor from './DocEditor'
import type { ArtifactFormat } from '../../types/session'
import type { ArtifactContent } from './useArtifactDraft'

const { Text } = Typography

function isPlainTextSource(sourcePath: string | undefined): boolean {
  return /\.(txt|json|js)$/i.test(sourcePath ?? '')
}

interface ArtifactEditorShellProps {
  artifactId: string
  editable: boolean
}

/**
 * One history rule for the whole app: an editor that owns its own engine-level
 * history (Lexical, Monaco, a canvas engine, ...) registers it here, and both
 * the Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y keys and the header buttons then drive that
 * handle. Editors that do not register fall back to the shell's draft store.
 * `null` = "I own nothing" (unregister). The shell never reaches into an editor
 * module to build this: the editor hands it over, so the shell stays generic.
 */
export interface EngineHistoryHandle {
  undo(): void
  redo(): void
}

/** Registration contract handed to the active editor as `onEngineHistory`. */
export type RegisterEngineHistory = (handle: EngineHistoryHandle | null) => void

/** Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z and Ctrl/Cmd+Y — app-level undo/redo keys. */
function historyKeyOf(e: KeyboardEvent): 'undo' | 'redo' | null {
  if (!(e.ctrlKey || e.metaKey)) return null
  const key = e.key.toLowerCase()
  if (key === 'z') return e.shiftKey ? 'redo' : 'undo'
  if (key === 'y') return 'redo'
  return null
}

export default function ArtifactEditorShell({
  artifactId,
  editable,
}: ArtifactEditorShellProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings

  if (!editable) {
    // Read-only path — reuse ArtifactView as-is
    return (
      <ArtifactView
        artifactId={artifactId}
        sessionId=""
        /* sessionId not needed for render-only path */ />
    )
  }

  return (
    <EditableEditor artifactId={artifactId} locale={locale} />
  )
}

function EditableEditor({
  artifactId,
  locale,
}: {
  artifactId: string
  locale: string
}): JSX.Element {
  const { draft, lastSaved, title, format, sourcePath, dirty, saving, saveError, setDraft, canUndo, canRedo, undo, redo, applyEpoch } =
    useArtifactDraft(artifactId)

  const [showCode, setShowCode] = useState(false)

  // Engine history of the *active* editor, registered via `onEngineHistory`.
  // null => the shell's draft-store undo/redo is authoritative.
  const [engineHistory, setEngineHistory] = useState<EngineHistoryHandle | null>(null)
  const engineHistoryRef = useRef<EngineHistoryHandle | null>(null)

  const registerEngineHistory = useCallback<RegisterEngineHistory>((handle) => {
    engineHistoryRef.current = handle
    // Bail out on re-registration of an identical handle so a sloppy editor
    // effect cannot cause a render loop.
    setEngineHistory((prev) => (prev === handle ? prev : handle))
  }, [])

  const hasEngineHistory = engineHistory !== null

  // A dead editor's callback must never be invoked: drop the handle whenever the
  // active artifact changes, and on unmount. Child effects run BEFORE parent
  // effects, so the mount pass must not clear — that would wipe the handle the
  // child just registered. Only a real artifact switch clears.
  const prevArtifactIdRef = useRef(artifactId)
  useEffect(() => {
    if (prevArtifactIdRef.current === artifactId) return
    prevArtifactIdRef.current = artifactId
    engineHistoryRef.current = null
    setEngineHistory(null)
  }, [artifactId])

  useEffect(() => () => {
    engineHistoryRef.current = null
  }, [])

  /** One dispatch path for both the keys and the header buttons. */
  const runUndo = useCallback(() => {
    const handle = engineHistoryRef.current
    if (handle) handle.undo()
    else undo()
  }, [undo])

  const runRedo = useCallback(() => {
    const handle = engineHistoryRef.current
    if (handle) handle.redo()
    else redo()
  }, [redo])

  const editorAreaRef = useRef<HTMLDivElement | null>(null)

  // Capture-phase handler on the editor area only (never `window`):
  // one undo rule for the app — engine history when the editor registered one,
  // shell history otherwise. preventDefault() is unconditional for these keys,
  // even with an empty stack, because a native textarea/iframe undo can step
  // back past a re-seed and desync the controlled draft. Dialogs and menus live
  // outside this container, so their native undo is untouched.
  useEffect(() => {
    const el = editorAreaRef.current
    if (!el) return
    const onKeyDown = (e: KeyboardEvent) => {
      const action = historyKeyOf(e)
      if (!action) return
      e.preventDefault()
      if (action === 'undo') runUndo()
      else runRedo()
    }
    el.addEventListener('keydown', onKeyDown, { capture: true })
    return () => el.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [runUndo, runRedo])

  const [exportState, setExportState] = useState<
    'idle' | 'exporting' | { done: true; ext?: string } | { error: string }
  >('idle')

  const downloadable = format !== 'app' && format !== 'image'

  const fromDocx =
    typeof sourcePath === 'string' && /\.(docx|doc)$/i.test(sourcePath)
  const htmlFromPptx = format === 'html' && typeof sourcePath === 'string' && /\.pptx?$/i.test(sourcePath)
  // format stays 'file' after hydrate, but content is html/spreadsheet; sourcePath
  // still points at original office file — treat as office for export UX.
  const officeFile = format === 'file' && /\.(docx|xlsx|pptx)$/i.test(sourcePath ?? '')
  const showCodeToggle =
    (format === 'document' && !isPlainTextSource(sourcePath)) ||
    (format === 'html' && !fromDocx && !htmlFromPptx)

  const handleExport = async (ext?: 'pdf' | 'pptx' | 'docx') => {
    if (exportState === 'exporting') return
    try {
      setExportState('exporting')
      const result: any = await window.api.artifactExport({ id: artifactId, ext })
      if (!result.ok) {
        setExportState({ error: result.message || t(locale, 'chat.unknownError') })
        return
      }
      if (result.value?.canceled) {
        setExportState('idle')
        return
      }
      setExportState({ done: true, ext: result.value?.ext })
    } catch (err: any) {
      setExportState({ error: err?.message || t(locale, 'chat.unknownError') })
    }
  }

  return (
    <div className="ft-artifact-editor">
      <div className="ft-artifact-editor-header">
        <span className="ft-artifact-editor-glyph">{getFormatIcon(format)}</span>
        <span className="ft-artifact-editor-title">
          {displayArtifactTitle(title, sourcePath) || artifactId}
        </span>
        <span className="ft-artifact-editor-status">
          {saving && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              {t(locale, 'output.saving')}
            </Text>
          )}
          {!saving && dirty && (
            <span className="ft-artifact-editor-dirty">
              <span className="ft-artifact-editor-dirty-dot">●</span>
              <Text type="secondary" style={{ fontSize: 11 }}>
                {t(locale, 'output.dirty')}
              </Text>
            </span>
          )}
          {!saving && !dirty && draft && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              {t(locale, 'output.saved')}
            </Text>
          )}
          {saveError && (
            <Text type="danger" style={{ fontSize: 11, marginLeft: 8 }}>
              {saveError}
            </Text>
          )}
        </span>
        <span className="ft-artifact-editor-actions">
          {showCodeToggle && (
            <Button
              size="small"
              type="text"
              icon={showCode ? <EyeOutlined /> : <CodeOutlined />}
              onClick={() => setShowCode((v) => !v)}
              title={t(locale, showCode ? 'output.showPreview' : 'output.showCode')}
              aria-label={t(locale, showCode ? 'output.showPreview' : 'output.showCode')}
              aria-pressed={showCode}
            />
          )}
          <Button
            size="small"
            type="text"
            icon={<ArrowLeftOutlined />}
            disabled={!hasEngineHistory && !canUndo}
            onClick={runUndo}
            title={t(locale, 'output.undo')}
            aria-label={t(locale, 'output.undo')}
          />
          <Button
            size="small"
            type="text"
            icon={<ArrowRightOutlined />}
            disabled={!hasEngineHistory && !canRedo}
            onClick={runRedo}
            title={t(locale, 'output.redo')}
            aria-label={t(locale, 'output.redo')}
          />
          {downloadable && (
          <span className="ft-artifact-editor-export">
            {exportState === 'exporting' && (
              <Text type="secondary" style={{ fontSize: 11 }}>
                {t(locale, 'output.exporting')}
              </Text>
            )}
            {typeof exportState === 'object' && 'done' in exportState && (
              <Text type="success" style={{ fontSize: 11 }}>
                {exportState.ext
                  ? `${t(locale, 'output.exportDone')} (.${exportState.ext})`
                  : t(locale, 'output.exportDone')}
              </Text>
            )}
            {typeof exportState === 'object' && 'error' in exportState && (
              <Text type="danger" style={{ fontSize: 11 }}>
                {exportState.error}
              </Text>
            )}
            {officeFile && /\.xlsx$/i.test(sourcePath ?? '') ? (
              <Button
                size="small"
                type="text"
                icon={<DownloadOutlined />}
                loading={exportState === 'exporting'}
                onClick={() => handleExport(undefined)}
                title={t(locale, 'output.download')}
                aria-label={t(locale, 'output.download')}
              />
            ) : format === 'deck' ? (
              <Dropdown
                menu={{
                  items: [
                    {
                      key: 'pptx',
                      label: t(locale, 'output.exportPptx'),
                      onClick: () => handleExport('pptx' as const),
                    },
                    {
                      key: 'pdf',
                      label: t(locale, 'output.exportPdf'),
                      onClick: () => handleExport('pdf'),
                    },
                  ],
                }}
                trigger={['click']}
              >
                <Button
                  size="small"
                  type="text"
                  icon={<DownloadOutlined />}
                  loading={exportState === 'exporting'}
                  title={t(locale, 'output.download')}
                  aria-label={t(locale, 'output.download')}
                />
              </Dropdown>
            ) : format === 'html' || officeFile ? (
              <Dropdown
                menu={{
                  items: (() => {
                    const sp = sourcePath ?? ''
                    const isPptx = /\.pptx?$/i.test(sp)
                    const isDocx = /\.(docx|doc)$/i.test(sp)
                    if (officeFile) {
                      if (isPptx)
                        return [
                          {
                            key: 'pptx',
                            label: t(locale, 'output.exportPptx'),
                            onClick: () => handleExport('pptx' as const),
                          },
                          {
                            key: 'pdf',
                            label: t(locale, 'output.exportPdf'),
                            onClick: () => handleExport('pdf'),
                          },
                        ]
                      if (isDocx)
                        return [
                          {
                            key: 'docx',
                            label: locale === 'zh' ? '导出 Word' : 'Export Word',
                            onClick: () => handleExport('docx' as const),
                          },
                          {
                            key: 'pdf',
                            label: t(locale, 'output.exportPdf'),
                            onClick: () => handleExport('pdf'),
                          },
                        ]
                    }
                    return [
                      {
                        key: 'html',
                        label: t(locale, 'output.exportHtml'),
                        onClick: () => handleExport(undefined),
                      },
                      {
                        key: 'pdf',
                        label: t(locale, 'output.exportPdf'),
                        onClick: () => handleExport('pdf'),
                      },
                      ...(isPptx
                        ? [
                            {
                              key: 'pptx',
                              label: t(locale, 'output.exportPptx'),
                              onClick: () => handleExport('pptx' as const),
                            },
                          ]
                        : [
                            {
                              key: 'docx',
                              label: locale === 'zh' ? '导出 Word' : 'Export Word',
                              onClick: () => handleExport('docx' as const),
                            },
                          ]),
                    ]
                  })(),
                }}
                trigger={['click']}
              >
                <Button
                  size="small"
                  type="text"
                  icon={<DownloadOutlined />}
                  loading={exportState === 'exporting'}
                  title={t(locale, 'output.download')}
                  aria-label={t(locale, 'output.download')}
                />
              </Dropdown>
            ) : (
              <Button
                size="small"
                type="text"
                icon={<DownloadOutlined />}
                loading={exportState === 'exporting'}
                onClick={() => handleExport(undefined)}
                title={t(locale, 'output.download')}
                aria-label={t(locale, 'output.download')}
              />
            )}
          </span>
          )}
        </span>
      </div>
      <div className="ft-artifact-editor-body" ref={editorAreaRef}>
        <EditorBody
          artifactId={artifactId}
          onEngineHistory={registerEngineHistory}
          format={format}
          locale={locale}
          draft={draft}
          lastSaved={lastSaved}
          setDraft={setDraft}
          showCode={showCode}
          sourcePath={sourcePath}
          applyEpoch={applyEpoch}
        />
      </div>
    </div>
  )
}

function EditorBody({
  artifactId,
  format,
  locale,
  draft,
  lastSaved,
  setDraft,
  showCode,
  sourcePath,
  applyEpoch,
  onEngineHistory,
}: {
  artifactId: string
  format: ArtifactFormat
  locale: string
  draft: ArtifactContent | null
  lastSaved: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  showCode: boolean
  sourcePath: string | undefined
  applyEpoch: number
  onEngineHistory: RegisterEngineHistory
}): JSX.Element {
  switch (format) {
    case 'document':
      return (
        <MarkdownEditor
          draft={draft}
          setDraft={setDraft}
          locale={locale}
          showCode={showCode}
          plainText={isPlainTextSource(sourcePath)}
        />
      )
    case 'word':
      return (
        <WordEditor draft={draft} setDraft={setDraft} locale={locale} applyEpoch={applyEpoch} />
      )
    case 'html':
      if (typeof sourcePath === 'string' && /\.pptx?$/i.test(sourcePath)) {
        return <PresentationEditor draft={draft} setDraft={setDraft} locale={locale} />
      }
      return (
        <HtmlEditor draft={draft} setDraft={setDraft} locale={locale} showCode={showCode} applyEpoch={applyEpoch} />
      )
    case 'doc':
      return <DocEditor draft={draft} setDraft={setDraft} locale={locale} applyEpoch={applyEpoch} onEngineHistory={onEngineHistory} />
    case 'deck':
      return <DeckEditor draft={draft} setDraft={setDraft} locale={locale} artifactId={artifactId} />
    case 'sheet':
      return <SheetEditor draft={draft} savedDraft={lastSaved} setDraft={setDraft} locale={locale} />
    case 'spreadsheet':
      return (
        <SpreadsheetEditor draft={draft} setDraft={setDraft} locale={locale} />
      )
    case 'office':
    case 'app':
      // App format stays read-only
      return (
        <ArtifactView
          artifactId={artifactId}
          sessionId=""
        />
      )
    case 'pdf':
      // PDF stays read-only
      return (
        <ArtifactView
          artifactId={artifactId}
          sessionId=""
        />
      )
    case 'image':
      // Image stays read-only (chat + output preview only, no edit)
      return (
        <ArtifactView
          artifactId={artifactId}
          sessionId=""
        />
      )
    case 'file': {
      // ponytail: hydrate sets draft.type to doc/sheet/deck while document.format stays 'file'
      if (draft?.type === 'doc') return <DocEditor draft={draft} setDraft={setDraft} locale={locale} applyEpoch={applyEpoch} onEngineHistory={onEngineHistory} />
      if (draft?.type === 'sheet') return <SheetEditor draft={draft} savedDraft={lastSaved} setDraft={setDraft} locale={locale} />
      if (draft?.type === 'deck') return <DeckEditor draft={draft} setDraft={setDraft} locale={locale} artifactId={artifactId} />
      const extPath =
        sourcePath || (draft && draft.type === 'file' ? draft.path : '') || ''
      if (/\.xlsx$/i.test(extPath) && draft?.type === 'spreadsheet')
        return <SpreadsheetEditor draft={draft} setDraft={setDraft} locale={locale} />
      if (/\.csv$/i.test(extPath) && draft?.type === 'spreadsheet')
        return <SpreadsheetEditor draft={draft} setDraft={setDraft} locale={locale} />
      if (/\.pptx?$/i.test(extPath) && draft?.type === 'html')
        return <PresentationEditor draft={draft} setDraft={setDraft} locale={locale} />
      if (/\.(docx|doc)$/i.test(extPath) && draft?.type === 'html')
        return (
          <HtmlEditor draft={draft} setDraft={setDraft} locale={locale} showCode={false} applyEpoch={applyEpoch} />
        )
      // file+office doc with previewHtml already mapped to type html above; if
      // draft is still file (3b not yet done), keep read-only until hydrated.
      return <ArtifactView artifactId={artifactId} sessionId="" />
    }
    default:
      return <></>
  }
}


