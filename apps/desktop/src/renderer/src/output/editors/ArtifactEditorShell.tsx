import { Typography, Button, Dropdown } from 'antd'
import { DownloadOutlined, ArrowLeftOutlined, ArrowRightOutlined } from '@ant-design/icons'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useSession } from '../../state/SessionContext'
import { useSettings } from '../../state/SettingsContext'
import { t } from '../../i18n/i18n'
import { formatOf, displayArtifactTitle } from '../formats'
import ArtifactView from '../ArtifactView'
import { getFormatIcon } from '../FormatGlyph'
import { useArtifactDraft } from './useArtifactDraft'
import MarkdownEditor from './MarkdownEditor'
import CsvEditor from './CsvEditor'
import HtmlPageEditor from './HtmlPageEditor'
import WorkspacePanel, { restartCountLabel } from '../WorkspacePanel'
import { workspaceMirrorOf } from '../../state/workspaceMirror'
// Full-workbook (`type:'sheet'`) tab addressing is shared with CsvEditor so the
// header's per-sheet CSV export names the worksheet the editor currently shows.
import { tabNames, clampTabIndex } from './sheetModelView'
import type { ArtifactFormat } from '../../types/session'
import type { ArtifactContent } from './useArtifactDraft'
import { exportMenuItemsFor, type ExportItemKind } from './exportMenu'

const { Text } = Typography

function isPlainTextSource(sourcePath: string | undefined): boolean {
  return /\.(txt|json|js)$/i.test(sourcePath ?? '')
}

/**
 * The `spreadsheet` row cap, TOTAL rows including the header (#158). Mirrors the main-side
 * `CSV_SPREADSHEET_MAX_ROWS` / schema.ts `rows: z.array(...).max(2000)`; duplicated here
 * because the renderer must not import a main-process module (exceljs).
 */
const CSV_ROW_CAP = 2000

/**
 * #158: WHY a sheet-shaped file card has no grid — the one fact `CsvEditor` cannot derive.
 *
 * Returns a notice ONLY when the card really is a non-sheet `file` card (the shell's
 * `case 'file'` .csv/.xlsx branch); a `spreadsheet`/`sheet` draft keeps the grid, and a
 * `file` card with no usable path stays `null` so the editor keeps its true error face
 * (something IS wrong if we can't even name the file). `rows` is omitted: the row count
 * is known by the main process at import time, not stored on the card, so the panel states
 * the limit instead of inventing a number.
 */
export function fileNoticeFor(
  sourcePath: string | undefined,
  draft: ArtifactContent | null,
): { name: string; rows?: number; limit: number } | null {
  const type = (draft as { type?: string } | null)?.type
  if (type === 'spreadsheet' || type === 'sheet') return null
  const draftPath =
    draft && typeof (draft as unknown as { path?: unknown }).path === 'string'
      ? (draft as unknown as { path: string }).path
      : undefined
  const shownName = (() => {
    const n = draft && typeof (draft as unknown as { name?: unknown }).name === 'string' ? (draft as unknown as { name: string }).name : ''
    if (n) return n
    const p = sourcePath || draftPath || ''
    if (!p) return ''
    return p.split(/[\\/]/).pop() ?? ''
  })()
  if (!shownName) return null
  return { name: shownName, limit: CSV_ROW_CAP }
}

/**
 * L4: legacy single-file slide artifacts (`format:'deck'`, i.e. the old HTML deck engine) are
 * deliberately retired under the workspace editor. Copy lives in i18n
 * (`output.workspace.unsupportedArtifact`) — owned by lane L3; while that key is absent, `t()`
 * echoes the key back verbatim, so we fall back to a local constant instead of showing a raw key.
 */
function unsupportedArtifactText(locale: string): string {
  const key = 'output.workspace.unsupportedArtifact'
  const translated = t(locale, key)
  if (translated && translated !== key) return translated
  return locale === 'zh'
    ? '旧的幻灯片产物（单文件 HTML/deck）在新编辑器下不再支持，请用工作台重新生成。'
    : 'Legacy single-file slide artifacts (HTML/deck) are no longer supported in the new editor — please regenerate through the workspace.'
}

function UnsupportedArtifactPanel({ locale }: { locale: string }): JSX.Element {
  return (
    <div className="ft-artifact-view">
      <Text type="secondary" style={{ display: 'block', marginTop: 32 }}>
        {unsupportedArtifactText(locale)}
      </Text>
    </div>
  )
}

/**
 * L4 (temporary wiring): does this artifact path look like it belongs to a slides project?
 *
 * The AUTHORITATIVE project criterion (`protocol.findProjectRoot` over the real filesystem) runs
 * in the MAIN process inside `artifact:openFile` — the renderer has no filesystem access, so it
 * cannot run the same probe. This is a deliberately fs-free UI hint only. TODO(L4/L3): replace
 * with a real workspace artifact kind once L3's OutputPanel / session type work lands.
 */
function looksLikeSlidesProjectPath(sourcePath: string | undefined): boolean {
  if (!sourcePath) return false
  const p = sourcePath.replace(/\\/g, '/')
  return /(?:^|\/)open-slide\.config\.ts$/.test(p) || /(?:^|\/)slides\/[^/]+\/index\.tsx$/.test(p) || p.includes('/slides/')
}

/**
 * Lane E (qa7-8): one project = one tab. Pure dedupe gate.
 *
 * After `workspace:open` resolves with a project root, the artifact tab that
 * launched it must go away and the workspace tab must take its place —
 * otherwise the same slides project shows two tabs (artifact `fatiao-intro` +
 * workspace mirror) and closing one leaves a stale re-opener.
 * Returns true only when there is a resolved root AND the artifact path looks
 * like a slides project path (the fs-free UI hint; the authoritative check
 * runs in main inside `workspace:open`).
 */
export function shouldDedupeArtifactTab(
  sourcePath: string | undefined,
  resolvedRoot: string | null | undefined,
): boolean {
  if (!resolvedRoot) return false
  return looksLikeSlidesProjectPath(sourcePath)
}

/**
 * D3 (lane F): does a failed `workspace:open` deserve a Retry control?
 *
 * A first-open failure used to be a dead end: `ProjectWorkspacePanel` rendered the raw message and
 * stopped — `WorkspacePanel` (which owns the crash/retry surface) is never mounted without a
 * resolved root. Any start/spawn/toolchain failure, or an unlabelled failure, is retryable; the
 * toolchain case is caught by the guidance branch BEFORE this gate so it keeps its instructions.
 */
export function isWorkspaceStartFailure(
  openCode: string | undefined,
  openError: string | null | undefined,
): boolean {
  if (!openError) return false
  return (
    openCode === undefined ||
    openCode === 'E_WORKSPACE_SPAWN_FAILED' ||
    openCode === 'E_WORKSPACE_RESTART_EXHAUSTED' ||
    openCode === 'E_WORKSPACE_TOOLCHAIN_MISSING'
  )
}

/**
 * #192 (lane L3): the `sessionId` carried on every `workspace:*` request.
 *
 * Main (lane L2) turned `sessionId` into an OPTIONAL HINT — a Library-opened project has no
 * session row, so the root is resolved from the path alone. The renderer's typed `window.api`
 * surface (`env.d.ts` + `preload/index.ts`, lane L4's files) still declares it REQUIRED, so this
 * is the ONE place that gap is bridged: the return type promises a `sessionId` and the object
 * may legitimately omit it. When those two signatures widen to `sessionId?: string`, the cast
 * here is what goes away — nothing else does.
 */
type SessionHint = { sessionId: string }

function wsSession(sessionId: string | null | undefined): SessionHint {
  return (sessionId ? { sessionId } : {}) as SessionHint
}

/**
 * The workbench shell for an artifact whose path lies inside an open-slide project.
 *
 * The AUTHORITATIVE project criterion (`protocol.findProjectRoot` over the real filesystem) runs in
 * the MAIN process inside `workspace:open`; this component just asks once and renders the shell with
 * the resolved root. A toolchain miss still renders `WorkspacePanel` — that component shows the
 * "Node.js needed — ask the Agent to install it" notice from its own `workspace:probe`.
 */
function ProjectWorkspacePanel({
  sourcePath,
  artifactId,
  sessionId: sessionIdProp,
  onEnsureOpen,
}: {
  sourcePath: string
  artifactId: string
  /**
   * #192 (lane L3): the tab's OWNER session, threaded from the shell. `undefined` ⇒ a
   * host with no session context (the Library page): the panel resolves the project root
   * from `sourcePath` ALONE and never dispatches the chat-only tab actions
   * (`ui/openWorkspaceTab` / `ui/closeArtifact`) — those are chat-host affordances and a
   * Library mount has no chat tab strip to put a workspace tab into.
   */
  sessionId?: string
  /** AppShell-owned "keep the output overlay open" hook (same shape as the browser-reveal path). */
  onEnsureOpen?: () => void
}): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  // #192 (lane L3): the tab's owner, EXACTLY as the host passed it. Deliberately NOT
  // `store.activeSessionId` as a fallback: the whole point of the prop is that a Library mount
  // has no session context, and silently borrowing the chat's active session would make the
  // Library dispatch chat-host tab actions against an unrelated session.
  const sessionId = sessionIdProp
  // Do not mount WorkspacePanel under `sourcePath` (relative `…/slides/<id>/index.tsx`).
  // `workspace:state` is keyed by the absolute project root; a subscribe that filters
  // `next.root !== root` drops the ready push and the panel stays `starting` forever.
  const [resolvedRoot, setResolvedRoot] = useState<string | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const [openCode, setOpenCode] = useState<string | undefined>(undefined)
  // D3 (lane F): the failed `open` Result carries no `restarts`, so the crash surface asks
  // `workspace:getState` for the live count. Unknown stays undefined — never render an invented 0.
  const [failedRestarts, setFailedRestarts] = useState<number | undefined>(undefined)
  const [retrying, setRetrying] = useState(false)
  // Monotonic run id: a retry (or a path/session change) supersedes an in-flight `open`, so a
  // late failure from the superseded attempt can never overwrite the newer state.
  const runSeq = useRef(0)
  // Same reason as WorkspacePanel: `dispatch` is a new identity each render and
  // must not be an effect dep — here it would re-issue `workspace:open` (which
  // pushes a fresh `starting` state) on every push, closing an IPC-tight loop.
  const dispatchRef = useRef(dispatch)
  dispatchRef.current = dispatch
  const localeRef = useRef(locale)
  localeRef.current = locale
  // AppShell's reveal hook (`handleShowOutput`): stable-identity ref so the resolve
  // effect never re-issues `workspace:open` when a new callback identity arrives.
  const onEnsureOpenRef = useRef(onEnsureOpen)
  onEnsureOpenRef.current = onEnsureOpen
  // Lane E (qa7-8): one project = one tab. Guard the post-open twin dispatch so a
  // re-render / re-push never re-issues it for the same root.
  const dedupedRef = useRef<string | null>(null)
  // The one `workspace:open` call site: mount effect + the Retry button both go through here, so
  // a retry re-issues exactly the same request (`sessionId` + `sourcePath`) as the first attempt.
  // #192 (lane L3): `sessionId` is only a HINT for main (it resolves the jail / finds the
  // session cwd). With no session context (Library) it is simply absent and main resolves the
  // project root from the path alone — the request shape stays one call site.
  const openWorkspace = useCallback(async () => {
    const seq = ++runSeq.current
    setOpenError(null)
    setOpenCode(undefined)
    setFailedRestarts(undefined)
    setRetrying(true)
    try {
      const res = await window.api.workspace.open({
        ...wsSession(sessionId),
        path: sourcePath,
        focus: true,
      })
      if (seq !== runSeq.current) return
      if (res.ok && res.value?.root) {
        const root = res.value.root as string
        setResolvedRoot(root)
        // Mirror the resolved state immediately. `workspace:state` pushes are keyed by the
        // PROJECT root, which is not known until `open` resolves. The mirror lives on a
        // session row, so there is nothing to write without one (Library).
        if (sessionId) {
          dispatchRef.current({
            type: 'ui/updateWorkspaceState',
            sessionId,
            root,
            ...(res.value.status ? { status: res.value.status } : {}),
            ...(res.value.port !== undefined ? { port: res.value.port } : {}),
            ...(res.value.url !== undefined ? { url: res.value.url } : {}),
            ...(res.value.tabId !== undefined ? { tabId: res.value.tabId } : {}),
          })
        }
        // Lane E (qa7-8): one project = one tab. The artifact tab that launched this
        // project must go away and the workspace tab must take its place — otherwise
        // the same slides project shows two tabs and closing one leaves a stale
        // re-opener. Order matters: open first (activates the workspace tab), then
        // close self (wasActive is already false, so activation is untouched).
        // #192 (lane L3): both dispatches are CHAT-HOST affordances — a Library mount (no
        // `sessionId` prop) skips them entirely and just renders the resolved workbench.
        if (sessionId && shouldDedupeArtifactTab(sourcePath, root) && dedupedRef.current !== root) {
          dedupedRef.current = root
          dispatchRef.current({
            type: 'ui/openWorkspaceTab',
            sessionId,
            root,
            ...(res.value.tabId !== undefined ? { tabId: res.value.tabId } : {}),
            ...(res.value.status ? { status: res.value.status } : {}),
            ...(res.value.port !== undefined ? { port: res.value.port } : {}),
            ...(res.value.url !== undefined ? { url: res.value.url } : {}),
          })
          dispatchRef.current({ type: 'ui/closeArtifact', sessionId, artifactId })
          // qa7-8 follow-up: `ui/closeArtifact` clears `activeArtifactId`, and AppShell's
          // `isOpened` is `openedMap[session] || activeArtifactId` — without this the tab swap
          // closes the very overlay the card click opened (flash). Same reveal hook the
          // browser-tab path uses (`browser.onReveal` → handleShowOutput).
          onEnsureOpenRef.current?.()
        }
      } else {
        setOpenError(res.message || t(localeRef.current, 'chat.unknownError'))
        setOpenCode(res.fatiaoCode)
        // The failure Result has no counter; the live state does. A superseded attempt must not
        // write into the newer surface, so re-check the run id after the await.
        const snap = await window.api.workspace.getState({ ...wsSession(sessionId) })
        if (seq !== runSeq.current) return
        const n = snap.ok ? snap.value?.restarts : undefined
        if (typeof n === 'number' && Number.isFinite(n) && n > 0) setFailedRestarts(n)
      }
    } finally {
      if (seq === runSeq.current) setRetrying(false)
    }
  }, [sessionId, sourcePath])
  useEffect(() => {
    setResolvedRoot(null)
    dedupedRef.current = null
    void openWorkspace()
    return () => {
      // Supersede the in-flight attempt on unmount / dep change (the next effect run issues a
      // fresh one and bumps the sequence itself).
      runSeq.current++
    }
  }, [sessionId, sourcePath, openWorkspace])
  // Prefer the mirror (keyed by the resolved root) once a root exists; otherwise fall back to the
  // count captured from `workspace:getState` on the failure branch. `restartCountLabel` returns
  // undefined for a non-number, so an unknown count renders nothing (no `0`, no `NaN`).
  const session = store.sessions.find((s) => s.id === sessionId)
  const mirrorRestarts = resolvedRoot
    ? workspaceMirrorOf(session?.workspaces, resolvedRoot)?.restarts
    : undefined
  const restartsLabel = restartCountLabel(locale, mirrorRestarts ?? failedRestarts, t)
  if (resolvedRoot) return <WorkspacePanel root={resolvedRoot} />
  const toolchainMissing = openCode === 'E_WORKSPACE_TOOLCHAIN_MISSING'
  return (
    <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
      {toolchainMissing ? (
        <>
          <div style={{ fontSize: 15, fontWeight: 600 }}>{t(locale, 'output.workspace.missingToolchain')}</div>
          <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>
            {t(locale, 'output.workspace.missingToolchainBody')}
          </div>
          {openError ? <div>{openError}</div> : null}
        </>
      ) : openError ? (
        <>
          <div style={{ fontSize: 15, fontWeight: 600 }}>{t(locale, 'output.workspace.statusCrashed')}</div>
          <div>{openError}</div>
          {restartsLabel ? <div style={{ opacity: 0.7 }}>{restartsLabel}</div> : null}
          {isWorkspaceStartFailure(openCode, openError) ? (
            <div>
              <Button size="small" type="primary" disabled={retrying} onClick={() => void openWorkspace()}>
                {t(locale, 'output.workspace.retry')}
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <div style={{ fontSize: 15, fontWeight: 600 }}>{t(locale, 'output.workspace.statusStarting')}</div>
      )}
    </div>
  )
}

/**
 * R22: which image-only shape the pptx export produced.
 * `no-text` = the package has no editable text at all; `covered` = it has text objects but a picture
 * per slide on top of them (the wording must not claim there is no text layer in that case).
 */
type ImageOnlyKind = 'no-text' | 'covered'

function imageOnlyNote(kind: ImageOnlyKind, locale: string): string {
  if (kind === 'no-text') {
    return locale === 'zh' ? '（仅图片，无文字层）' : '(image-only, no text layer)'
  }
  return locale === 'zh' ? '（每页含整页图片，可能遮挡文字）' : '(full-page image on every slide, may cover text)'
}

/**
 * P0-B4: fail-open degradations the export reported (fonts not embedded, images dropped, raster/engine
 * fallback). Counted per kind by main; the shell only LABELS them — the export already succeeded and
 * must never be turned into a failure here. Same shape of contract as `imageOnly` above.
 */
type DegradationKind = 'fonts' | 'media' | 'raster' | 'engine'
interface Degradation {
  kind: DegradationKind
  count: number
}

const DEGRADATION_NAMES: Record<DegradationKind, { zh: string; en: string }> = {
  fonts: { zh: '字体未内嵌', en: 'fonts not embedded' },
  media: { zh: '图片缺失', en: 'images missing' },
  raster: { zh: '光栅回退为矢量', en: 'raster fell back to vector' },
  engine: { zh: '渲染降级', en: 'render degraded' },
}

function degradationNote(list: Degradation[], locale: string): string {
  const parts = list
    .filter((d) => d && typeof d.count === 'number' && d.count > 0 && DEGRADATION_NAMES[d.kind])
    .map((d) => {
      const name = DEGRADATION_NAMES[d.kind][locale === 'zh' ? 'zh' : 'en']
      return d.count > 1 ? `${name}×${d.count}` : name
    })
  if (parts.length === 0) return ''
  return locale === 'zh' ? `（部分内容降级：${parts.join('、')}）` : `(degraded: ${parts.join(', ')})`
}

interface ArtifactEditorShellProps {
  artifactId: string
  editable: boolean
  /**
   * #192 (lane L3): the artifact tab's OWNER session, explicit instead of implicit.
   *
   * Artifact tabs are global, so the tab that is showing is no longer necessarily a tab of
   * `store.activeSessionId` — the Library page mounts this shell with a session it picked (or
   * with none at all), and the chat panel passes the id recorded on the tab. Everything inside
   * that still needs a session (the slides-workspace tab actions, the `workspaces` mirror
   * lookup) reads THIS, never `store.activeSessionId`.
   */
  sessionId?: string
  /** AppShell reveal hook, threaded to the slides-workspace shell (qa7-8 follow-up). */
  onEnsureOpen?: () => void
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
  sessionId,
  onEnsureOpen,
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
    <EditableEditor artifactId={artifactId} sessionId={sessionId} locale={locale} onEnsureOpen={onEnsureOpen} />
  )
}

function EditableEditor({
  artifactId,
  sessionId,
  locale,
  onEnsureOpen,
}: {
  artifactId: string
  sessionId?: string
  locale: string
  onEnsureOpen?: () => void
}): JSX.Element {
  const { draft, lastSaved, title, format, sourcePath, fidelityPdfRef, originalRef, dirty, saving, saveError, setDraft, flush, canUndo, canRedo, undo, redo, applyEpoch } =
    useArtifactDraft(artifactId)

  // Engine history of the *active* editor, registered via `onEngineHistory`.
  // null => the shell's draft-store undo/redo is authoritative.
  const [engineHistory, setEngineHistory] = useState<EngineHistoryHandle | null>(null)
  // Host element for an editor-owned toolbar (ported into the header row, beside export).
  const [toolbarHost, setToolbarHost] = useState<HTMLSpanElement | null>(null)
  // Selected worksheet index for `type:'sheet'` artifacts. Lives in the shell
  // (not the editor) because the header's CSV export must name the same sheet.
  const [activeSheetIndex, setActiveSheetIndex] = useState(0)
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

  // A new artifact starts on its first worksheet. Declared AFTER the
  // artifact-change effect above on purpose: ArtifactEditorShell.selfcheck.mjs
  // matches the first `useEffect(..., [artifactId])` and asserts it is the
  // engine-history reset.
  useEffect(() => {
    setActiveSheetIndex(0)
  }, [artifactId])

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
    'idle' | 'exporting' | { done: true; ext?: string; imageOnly?: ImageOnlyKind; degradations?: Degradation[] } | { error: string }
  >('idle')

  const exportMenu = exportMenuItemsFor({ format, sourcePath })
  const downloadable = exportMenu.mode !== 'hidden'

  // One worksheet is one CSV: main's export requires `sheetName` for a
  // multi-sheet workbook (E_ARTIFACT_SHEET_SELECTION_REQUIRED) rather than
  // silently exporting only the first. The editor shows `sheetIndex`, so the
  // export targets exactly that tab.
  const sheetNames = draft != null && draft.type === 'sheet' ? tabNames(draft.sheet) : []
  const sheetIndex = clampTabIndex(activeSheetIndex, sheetNames.length)
  const activeSheetName = sheetNames.length > 0 ? sheetNames[sheetIndex] : undefined

  // Latest dirty/saving view in a ref so flushDraftBeforeExport can poll the
  // settled state without closing over a stale render.
  const draftStateRef = useRef({ dirty, saving })
  draftStateRef.current = { dirty, saving }

  /**
   * Flush the debounced draft save BEFORE export so edits made inside the
   * 900ms debounce window reach disk (and thus the exported file). Blur ONLY the
   * active element inside this editor (so e.g. an open grid cell commits), give
   * that commit one frame to enter the draft store, then await the store's own
   * serialized flush(). If the save failed (still dirty, no longer saving), abort
   * instead of exporting stale disk content after a pointless 5s spin.
   */
  const flushDraftBeforeExport = async (): Promise<boolean> => {
    const active = document.activeElement
    if (active instanceof HTMLElement && editorAreaRef.current?.contains(active)) {
      active.blur()
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    try {
      await flush?.()
    } catch {
      /* the draft store surfaces saveError; the settled-state check decides */
    }
    // Let React commit the final store snapshot before reading draftStateRef.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && draftStateRef.current.saving) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
    }
    const st = draftStateRef.current
    if (st.dirty && !st.saving) return false
    return true
  }

  const handleExport = async (ext?: 'pdf' | 'pptx' | 'docx' | 'md' | 'csv' | 'xlsx') => {
    if (exportState === 'exporting') return
    try {
      setExportState('exporting')
      const flushed = await flushDraftBeforeExport()
      if (!flushed) {
        setExportState({
          error:
            saveError ||
            (locale === 'zh'
              ? '保存失败，已取消导出'
              : 'Save failed — export cancelled'),
        })
        return
      }
      const binary = ext === 'md' || ext === 'csv' ? false : true
      const result: any = await window.api.artifactExport({
        id: artifactId,
        ext: ext as any,
        binary,
        // Per-sheet CSV selector (csv only; xlsx always writes every worksheet).
        // env.d.ts 已补上 sheetName（主进程 zod 也认）；多表时把当前表名带上，避免 CSV 只导第一张。
        ...(ext === 'csv' && activeSheetName ? { sheetName: activeSheetName } : {}),
      })
      if (!result.ok) {
        setExportState({ error: result.message || t(locale, 'chat.unknownError') })
        return
      }
      if (result.value?.canceled) {
        setExportState('idle')
        return
      }
      const value: any = result.value
      setExportState({
        done: true,
        ext: value?.ext,
        // R22 labelling is deliberately conservative (`pictures >= pages` alone labels). Say which
        // shape it was: "no text layer" is a lie when the package has editable text objects.
        imageOnly:
          value?.imageOnly === true
            ? value?.pptxCounts?.textObjects === 0
              ? 'no-text'
              : 'covered'
            : undefined,
        // P0-B4: only a label — main already decided these are non-fatal.
        degradations: Array.isArray(value?.degradations) ? (value.degradations as Degradation[]) : undefined,
      })
    } catch (err: any) {
      setExportState({ error: err?.message || t(locale, 'chat.unknownError') })
    }
  }

  const handleExportCancel = async (): Promise<void> => {
    // issue #154 (c): main answers { canceled: true } (or { canceled: false } when nothing is in
    // flight); either way the awaiting handleExport sees `value.canceled` and falls back to 'idle'.
    // A failed cancel request must not strand the UI in 'exporting' — the export itself still settles.
    try {
      await window.api.artifactExportCancel({ id: artifactId })
    } catch {
      /* the in-flight export settles on its own (timeout / dialog answer) */
    }
  }

  const exportLabel = (kind: ExportItemKind): string => {
    switch (kind) {
      case 'md':
        return locale === 'zh' ? '导出 Markdown' : 'Export Markdown'
      case 'csv':
        // Annotate so a multi-sheet workbook's user knows WHICH worksheet this
        // CSV will contain (main exports one sheet per CSV, by name).
        return activeSheetName
          ? locale === 'zh'
            ? `导出当前表（${activeSheetName}）`
            : `Export current sheet (${activeSheetName})`
          : locale === 'zh'
            ? '导出 CSV'
            : 'Export CSV'
      case 'xlsx':
        return locale === 'zh' ? '导出 Excel' : 'Export Excel'
      case 'pdf':
        return t(locale, 'output.exportPdf')
      case 'pptx':
        return t(locale, 'output.exportPptx')
      case 'docx':
        return locale === 'zh' ? '导出 Docs' : 'Export Docs'
    }
  }

  const exportExtOf = (kind: ExportItemKind): 'pdf' | 'pptx' | 'docx' | 'md' | 'csv' | 'xlsx' | undefined => kind as any

  return (
    <div className="ft-artifact-editor">
      <div className="ft-artifact-editor-header">
        <span className="ft-artifact-editor-glyph">{getFormatIcon(format)}</span>
        <span className="ft-artifact-editor-title">
          {displayArtifactTitle(title, sourcePath) || artifactId}
        </span>
        <span className="ft-artifact-editor-status">
          {/* P1-D1: this card came from somebody else's Office file and the import bypass kept an
              engine render of it. Label it — same "annotate, never fail" shape as the imageOnly note
              below: it is a comparison aid, not the editable source (the md/sheet model IS the SoR)
              and never a promise of pixel equality with the preview. */}
          {fidelityPdfRef && (
            <Text
              type="secondary"
              title={locale === 'zh' ? '含原件保真预览（不可编辑）' : 'Fidelity preview (read-only)'}
              style={{
                fontSize: 11,
                marginRight: 8,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                minWidth: 0,
              }}
            >
              {locale === 'zh' ? '含原件保真预览（不可编辑）' : 'Fidelity preview (read-only)'}
            </Text>
          )}
          {/* P1-D1②: the import kept a copy of somebody else's Office file so a PDF export can re-render
              its ORIGINAL layout with the engine. Same inline zh/en label style as the note above — a
              statement of fact about the card, never a promise of pixel equality. */}
          {originalRef && (
            <Text
              type="secondary"
              title={locale === 'zh' ? '已保留原件（用于导出原件 PDF）' : 'Original kept (for fidelity PDF export)'}
              style={{
                fontSize: 11,
                marginRight: 8,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                minWidth: 0,
              }}
            >
              {locale === 'zh' ? '已保留原件（用于导出原件 PDF）' : 'Original kept (for fidelity PDF export)'}
            </Text>
          )}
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
          {/* Deck (and any future editor) formatting toolbar lives on this row, next to export. */}
          <span className="ft-artifact-editor-toolbar" ref={setToolbarHost} />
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
            {/* issue #154 (c): a long render used to leave nothing to do but wait for the 300s bound.
                Present ONLY while the export is in flight — no second export state is introduced;
                the awaiting handleExport turns `value.canceled` into 'idle'. */}
            {exportState === 'exporting' && (
              <Button
                size="small"
                type="text"
                onClick={() => { void handleExportCancel() }}
                title={t(locale, 'output.exportCancel')}
                aria-label={t(locale, 'output.exportCancel')}
              >
                {t(locale, 'output.exportCancel')}
              </Button>
            )}
            {typeof exportState === 'object' && 'done' in exportState && (
              <Text type="success" style={{ fontSize: 11 }}>
                {exportState.ext
                  ? `${t(locale, 'output.exportDone')} (.${exportState.ext})`
                  : t(locale, 'output.exportDone')}
              </Text>
            )}
            {/* R22: the pptx came out as picture-per-slide. The export succeeded — say plainly which
                shape it was instead of letting the user discover it in PowerPoint. */}
            {typeof exportState === 'object' && 'done' in exportState && exportState.imageOnly && (
              <Text type="warning" style={{ fontSize: 11, marginLeft: 6 }}>
                {imageOnlyNote(exportState.imageOnly, locale)}
              </Text>
            )}
            {/* P0-B4: the export succeeded with a silently-worse result (no embedded fonts, dropped
                images, raster/engine fallback). Label it — never turn it into an error. */}
            {typeof exportState === 'object' &&
              'done' in exportState &&
              Array.isArray(exportState.degradations) &&
              exportState.degradations.length > 0 && (
                <Text type="warning" style={{ fontSize: 11, marginLeft: 6 }}>
                  {degradationNote(exportState.degradations, locale)}
                </Text>
              )}
            {typeof exportState === 'object' && 'error' in exportState && (
              <Text type="danger" style={{ fontSize: 11 }}>
                {exportState.error}
              </Text>
            )}
            {exportMenu.mode === 'menu' ? (
              <Dropdown
                menu={{
                  items: exportMenu.items.map((kind) => ({
                    key: kind,
                    label: exportLabel(kind),
                    onClick: () => handleExport(exportExtOf(kind)),
                  })),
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
          sessionId={sessionId}
          onEngineHistory={registerEngineHistory}
          onUndo={runUndo}
          onRedo={runRedo}
          format={format}
          locale={locale}
          draft={draft}
          lastSaved={lastSaved}
          setDraft={setDraft}
          showCode={false}
          sourcePath={sourcePath}
          applyEpoch={applyEpoch}
          toolbarHost={toolbarHost}
          activeSheetIndex={sheetIndex}
          onSelectSheet={setActiveSheetIndex}
          onEnsureOpen={onEnsureOpen}
        />
      </div>
    </div>
  )
}

function EditorBody({
  artifactId,
  sessionId,
  format,
  locale,
  draft,
  lastSaved,
  setDraft,
  showCode,
  sourcePath,
  applyEpoch,
  onEngineHistory,
  onUndo,
  onRedo,
  toolbarHost,
  activeSheetIndex,
  onSelectSheet,
  onEnsureOpen,
}: {
  artifactId: string
  /** #192 (lane L3): see `ArtifactEditorShellProps.sessionId` — the tab's owner session. */
  sessionId?: string
  format: ArtifactFormat
  locale: string
  draft: ArtifactContent | null
  lastSaved: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  showCode: boolean
  sourcePath: string | undefined
  applyEpoch: number
  onEngineHistory: RegisterEngineHistory
  /** Shell draft-store undo/redo (single history stack) forwarded to MarkdownEditor's toolbar. */
  onUndo?: () => void
  onRedo?: () => void
  toolbarHost?: HTMLElement | null
  activeSheetIndex: number
  onSelectSheet: (index: number) => void
  onEnsureOpen?: () => void
}): JSX.Element {
  // Retired legacy types (doc/word/sheet/office) lazy-convert or read-only fallback
  // parse*/render*/*Ooxml/officeIngest retained; only UI retired.
  void lastSaved
  void applyEpoch
  void onEngineHistory
  // L4: an artifact whose path lies inside a slides project shows the workbench shell
  // instead of a single-file editor (see `looksLikeSlidesProjectPath` for the fs-free caveat).
  // F10b: an imported .pptx deck card keeps sourcePath="*.pptx" while the slides project entry
  // lives at content.path (`sessions/<dir>/slides/<id>/index.tsx`) — probe BOTH (the same
  // dual-field rule the card face uses). The entry-looking field is also what `workspace:open`
  // needs, because `slideRouteUrl` reads `/slides/<id>/` off the path it is given.
  const contentPath =
    draft && typeof (draft as unknown as { path?: unknown }).path === 'string'
      ? (draft as unknown as { path: string }).path
      : undefined
  const slidesProjectPath = [sourcePath, contentPath].find((p) => looksLikeSlidesProjectPath(p))
  if (slidesProjectPath) {
    return (
      <ProjectWorkspacePanel
        sourcePath={slidesProjectPath}
        artifactId={artifactId}
        sessionId={sessionId}
        onEnsureOpen={onEnsureOpen}
      />
    )
  }
  switch (format) {
    case 'document':
    case 'word':
    case 'doc':
      return (
        <MarkdownEditor
          draft={draft}
          setDraft={setDraft}
          locale={locale}
          showCode={false}
          plainText={isPlainTextSource(sourcePath)}
          onUndo={onUndo}
          onRedo={onRedo}
        />
      )
    case 'spreadsheet':
    case 'sheet':
      return (
        <CsvEditor
          draft={draft}
          setDraft={setDraft}
          locale={locale}
          activeSheetIndex={activeSheetIndex}
          onSelectSheet={onSelectSheet}
        />
      )
    case 'html':
      // L6c: a `.html` artifact is a web page (RULING R2) — plain editable page + preview.
      return <HtmlPageEditor draft={draft} setDraft={setDraft} locale={locale} toolbarHost={toolbarHost} />
    case 'deck':
      // Legacy single-file deck artifact — no longer supported by the workspace editor
      // (RULING R1/R4). Render an explicit "unsupported" surface instead of an editor.
      return <UnsupportedArtifactPanel locale={locale} />
    case 'file': {
      const extPath = sourcePath || (draft && (draft as unknown as { path?: string }).path) || ''
      if (/\.(docx|doc)$/i.test(extPath)) {
        return (
          <MarkdownEditor
            draft={draft}
            setDraft={setDraft}
            locale={locale}
            showCode={false}
            plainText={isPlainTextSource(sourcePath)}
            onUndo={onUndo}
            onRedo={onRedo}
          />
        )
      }
      if (/\.xlsx$/i.test(extPath) || /\.csv$/i.test(extPath)) {
        // #158: this branch is reached BOTH by a parsible sheet whose draft hydrated and by a
        // `file` card that was kept on purpose (a .csv over the 2000-row cap). The editor is
        // handed the reason so it can show the informational face instead of "Cannot load
        // sheet" — the true error face stays for a `spreadsheet` draft that is corrupt.
        const notice = fileNoticeFor(sourcePath || extPath, draft)
        return (
          <CsvEditor
            draft={draft}
            setDraft={setDraft}
            locale={locale}
            activeSheetIndex={activeSheetIndex}
            onSelectSheet={onSelectSheet}
            {...(notice ? { fileNotice: notice } : {})}
          />
        )
      }
      if (/\.pptx?$/i.test(extPath)) {
        // L4: the legacy editable pptx→deck path is retired (RULING R1). pptx→TSX conversion is
        // lane L6a (wave 3). Until it lands, keep the artifact READ-ONLY via ArtifactView.
        // TODO(L6a): route to the pptx→TSX pipeline once available.
        return <ArtifactView artifactId={artifactId} sessionId="" />
      }
      if (/\.html?$/i.test(extPath)) {
        // L6c: same web-page editor as `case 'html'` above.
        return <HtmlPageEditor draft={draft} setDraft={setDraft} locale={locale} toolbarHost={toolbarHost} />
      }
      // legacy model hydrate early: draft.type doc/sheet/deck/html still routed above via format; for file fallback keep read-only
      return <ArtifactView artifactId={artifactId} sessionId="" />
    }
    case 'office':
    case 'app':
    case 'pdf':
    case 'image':
    default:
      return <ArtifactView artifactId={artifactId} sessionId="" />
  }
}


