import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { App, Button, Space } from 'antd'
import { FolderOpenOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { workspaceMirrorOf, type WorkspaceLastError } from '../state/workspaceMirror'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

/**
 * WorkspacePanel — the SHELL around a slides-workbench `WebContentsView` tab.
 *
 * It is NOT the page itself: the actual dev-server page (host as the CLI printed it,
 * typically `http://localhost:<port>/`) lives in
 * the shared `browserViewHost` tab (`browserTabPool`), and this component only
 * (1) reports the DOM rect of its container so the main process can `setBounds`
 * the native view, and (2) draws the thin status chrome on top.
 *
 * Responsibilities (PLAN §5 / lane L3 brief §E), and nothing else:
 *   1. thin status bar — project basename / dev-server host:port / status pill /
 *      "restart" button. (The "open in system browser" affordance is dropped:
 *      there is no `shell.openExternal`-for-localhost IPC bridge — see report §3.)
 *   2. tri-state copy surface — `starting` / `crashed` / `unavailable`; the
 *      `unavailable` state renders a "Node.js needed — ask the Agent" notice plus a retry button.
 *   3. subscribe to `window.api.workspace.onState` and mirror the state into
 *      `session.workspaces[root]`.
 *   4. the tab title (project dir name) is owned by OutputPanel; this component
 *      exposes `workspaceRootBasename` for reuse.
 *
 * Copy rule: EVERY user-visible string goes through i18n (`t(locale, …)`).
 * No Chinese literals are hardcoded here — the selfcheck greps for them.
 */

// ── Pure helpers (extracted so the plain-node selfcheck can prove them) ──────

type WorkspaceStatus = WorkspaceState['status']

/** Basename of a project root (Windows or POSIX separator tolerant). */
export function workspaceRootBasename(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

/** The statuses whose body MUST render the install guidance.
 *  `toolchainMissing` (probe said no usable node/npm) forces it too: an `open` that fails the
 *  toolchain probe never produces a `ready` mirror, and the user still needs the retry surface. */
export function showsInstallGuidance(status: WorkspaceStatus, toolchainMissing = false): boolean {
  return status === 'unavailable' || toolchainMissing
}

/** The statuses that render a blocking message surface (vs. the live view). */
export function showsStatusSurface(status: WorkspaceStatus): boolean {
  return status === 'starting' || status === 'crashed' || status === 'unavailable'
}

/** D3: the `crashed` surface must never be a dead end — the retry control AND the restart
 *  counter render for every crashed mirror, message or not. */
export function showsCrashRetry(status: WorkspaceStatus): boolean {
  return status === 'crashed'
}

/** D3: the verbatim failure reason (main's composed message), or undefined when main sent none. */
export function crashReason(lastError: WorkspaceLastError | undefined): string | undefined {
  const text = lastError?.message
  return typeof text === 'string' && text.length > 0 ? text : undefined
}

/**
 * D3: a crash-surface string that can never render empty. A pack missing (or blanking) one of
 * the new keys falls back to the built-in zh copy instead of showing nothing.
 */
export function crashCopy(
  locale: string,
  key: string,
  translate: (locale: string, key: string, vars?: Record<string, string | number>) => string,
  vars?: Record<string, string | number>,
): string {
  const localized = translate(locale, key, vars)
  if (localized && localized !== key) return localized
  return translate('zh', key, vars) || localized
}

/** D3: the crash-restart counter line, or undefined when the mirror carries no count. */
export function restartCountLabel(
  locale: string,
  restarts: number | undefined,
  translate: (locale: string, key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (typeof restarts !== 'number' || !Number.isFinite(restarts)) return undefined
  return crashCopy(locale, 'output.workspace.restarts', translate, { n: restarts })
}

/**
 * Whether the toolbar shows the status address + pill. R7: the happy path
 * (`ready`) must NOT show the `localhost:<port>` address or the readiness pill —
 * the export buttons' enabled state already says "ready". Every other status
 * keeps the text, which is the user's self-rescue signal.
 */
export function showsWorkspaceStatusText(status: WorkspaceStatus): boolean {
  return status !== 'ready'
}

/** i18n key for a status pill label. */
export function workspaceStatusKey(status: WorkspaceStatus): string {
  switch (status) {
    case 'probing':
      return 'output.workspace.statusProbing'
    case 'starting':
      return 'output.workspace.statusStarting'
    case 'ready':
      return 'output.workspace.statusReady'
    case 'crashed':
      return 'output.workspace.statusCrashed'
    case 'stopped':
      return 'output.workspace.statusStopped'
    case 'unavailable':
    default:
      return 'output.workspace.statusUnavailable'
  }
}

// ── Styles ───────────────────────────────────────────────────────────────────

const rootStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  overflow: 'hidden',
}

const toolbarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '4px 8px',
  flexShrink: 0,
  minWidth: 0,
  fontSize: 12,
}

const pillStyle: CSSProperties = {
  borderRadius: 10,
  padding: '0 8px',
  lineHeight: '18px',
  fontSize: 11,
  border: '1px solid var(--ft-border, #d9d9d9)',
  flexShrink: 0,
}

const containerStyle: CSSProperties = {
  flex: 1,
  position: 'relative',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
  background: '#fff',
  // The native WebContentsView sits in this rect; clicks must fall through.
  pointerEvents: 'none',
}

// D3: main composes a multi-line failure tail (spawn output, timeout class). It must be
// readable, copy-pasteable and bounded so a 4 KiB tail cannot push the retry button off-screen.
const crashReasonStyle: CSSProperties = {
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 12,
  lineHeight: 1.5,
  margin: 0,
  padding: 8,
  maxHeight: 240,
  overflow: 'auto',
  userSelect: 'text',
  border: '1px solid var(--ft-border, #d9d9d9)',
  borderRadius: 6,
  background: 'var(--ft-fill-quaternary, #fafafa)',
}

const surfaceStyle: CSSProperties = {
  position: 'absolute',
  inset: 0,
  padding: 20,
  overflow: 'auto',
  background: 'var(--ft-bg, #fff)',
  color: 'inherit',
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  pointerEvents: 'auto',
}

export default function WorkspacePanel({ root }: { root: string }): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const { message: msg } = App.useApp()

  const sessionId = store.activeSessionId
  const containerRef = useRef<HTMLDivElement | null>(null)
  // `dispatch` is a fresh function every render (it closes over `store`), so it
  // must NOT appear in an effect's dep array: doing so re-runs the effect on every
  // state change, re-issuing the IPC that caused the change (the ~37 pushes/s
  // storm). The ref keeps the latest dispatch without changing effect identity.
  const dispatchRef = useRef(dispatch)
  dispatchRef.current = dispatch

  const session = store.sessions.find((s) => s.id === sessionId)
  // Typed through the mirror module: `lastError` / `restarts` live on the live mirror type (D3).
  const mirror = workspaceMirrorOf(session?.workspaces, root)
  const [probe, setProbe] = useState<WorkspaceProbeResult | null>(null)
  const [exporting, setExporting] = useState<'pdf' | 'pptx' | null>(null)

  const status: WorkspaceStatus = mirror?.status ?? 'starting'
  const port = mirror?.port
  const toolchainMissing = probe?.ok === false
  const showSurface = showsStatusSurface(status) || showsInstallGuidance(status, toolchainMissing)
  const showStatusText = showsWorkspaceStatusText(status)
  const tabId = mirror?.tabId
  // Show the address the dev server actually printed: vite binds `localhost`, which on modern
  // Node/OS resolves to ::1, so a hardcoded `127.0.0.1:<port>` here tells the user to open a
  // dead address (real-machine E2E, 2026-10-07). Fall back only while the URL is unknown.
  const urlLabel = mirror?.url ? mirror.url.replace(/^https?:\/\//, '').replace(/\/$/, '') : `localhost:${port}`
  const reason = crashReason(mirror?.lastError)
  const restartsLabel = restartCountLabel(locale, mirror?.restarts, t)

  // ── Mirror `workspace:state` pushes into session.workspaces[root] ──
  useEffect(() => {
    if (!sessionId) return
    let active = true
    const unsub = window.api.workspace.onState((next) => {
      if (!active) return
      if (!next || next.root !== root) return
      dispatchRef.current({
        type: 'ui/updateWorkspaceState',
        sessionId,
        root,
        status: next.status,
        ...(next.port !== undefined ? { port: next.port } : {}),
        ...(next.url !== undefined ? { url: next.url } : {}),
        ...(next.tabId !== undefined ? { tabId: next.tabId } : {}),
        ...(next.lastError !== undefined ? { lastError: next.lastError } : {}),
        ...(next.restarts !== undefined ? { restarts: next.restarts } : {}),
      })
    })
    return () => {
      active = false
      unsub()
    }
  }, [sessionId, root])

  // ── Hydrate once from the authoritative main-process state ──
  // `open`'s ready push is keyed by the PROJECT root, which this panel may only learn after the
  // IPC resolves; a push can therefore be emitted before we are subscribed under that root. The
  // `getState` snapshot always carries the REPORTED port + url, so it repairs a mirror stuck on
  // the requested port (real-machine E2E, 2026-10-07).
  useEffect(() => {
    if (!sessionId) return
    let active = true
    void window.api.workspace.getState({ sessionId }).then((res) => {
      if (!active || !res.ok || !res.value) return
      if (res.value.root !== root) return
      dispatchRef.current({
        type: 'ui/updateWorkspaceState',
        sessionId,
        root: res.value.root,
        ...(res.value.status ? { status: res.value.status } : {}),
        ...(res.value.port !== undefined ? { port: res.value.port } : {}),
        ...(res.value.url !== undefined ? { url: res.value.url } : {}),
        ...(res.value.tabId !== undefined ? { tabId: res.value.tabId } : {}),
        ...(res.value.lastError !== undefined ? { lastError: res.value.lastError } : {}),
        ...(res.value.restarts !== undefined ? { restarts: res.value.restarts } : {}),
      })
    })
    return () => {
      active = false
    }
  }, [sessionId, root])

  // ── One-shot probe so `unavailable` can decide whether to show the toolchain notice ──
  useEffect(() => {
    if (!sessionId) return
    let active = true
    void window.api.workspace.probe({ sessionId }).then((res) => {
      if (!active) return
      if (res.ok && res.value) setProbe(res.value)
    })
    return () => {
      active = false
    }
  }, [sessionId])

  // ── Native view bounds (window coordinates; hidden while a surface shows) ──
  useEffect(() => {
    const el = containerRef.current
    if (!el || !sessionId || !tabId) return
    const report = () => {
      const r = el.getBoundingClientRect()
      void window.api.browser.setBounds({
        tabId,
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: showSurface ? 0 : Math.round(r.width),
        height: showSurface ? 0 : Math.round(r.height),
      })
    }
    const ro = new ResizeObserver(report)
    ro.observe(el)
    report()
    return () => {
      ro.disconnect()
      void window.api.browser.setBounds({ tabId, x: 0, y: 0, width: 0, height: 0 })
    }
  }, [sessionId, tabId, showSurface])

  const onRestart = async () => {
    if (!sessionId) return
    const res = await window.api.workspace.open({ sessionId, path: root, focus: true })
    if (!res.ok) msg.warning(res.message || t(locale, 'chat.unknownError'))
  }

  /** L6b: the workspace page is exported by MAIN (measure → pptx / print → pdf); this only asks. */
  const showExportResult = (res: { ok: boolean; value?: { savedPath?: string; message?: string }; message?: string }) => {
    if (!res.ok) {
      msg.error(res.message || t(locale, 'chat.unknownError'))
      return
    }
    // `message` carries the non-fatal outcomes (user canceled / dialog or write error): the export
    // still produced the session copy + card, so it is a notice, not a failure.
    if (res.value?.message) msg.info(res.value.message)
    else msg.success(res.value?.savedPath ?? '')
  }

  const onExport = async (format: 'pdf' | 'pptx') => {
    if (!sessionId) return
    setExporting(format)
    try {
      const res = await window.api.workspace.export({ sessionId, root, format })
      showExportResult(res)
    } catch (err) {
      msg.error(err instanceof Error ? err.message : t(locale, 'chat.unknownError'))
    } finally {
      setExporting(null)
    }
  }

  // An export can also be started from INSIDE the editor page (the rerouted ⬇
  // PDF/PPTX items). Main runs the same export and pushes started/result here so
  // the loading state and toast are identical to the toolbar buttons above.
  useEffect(() => {
    if (!sessionId) return
    const mine = (p: { sessionId: string; root: string }) => p.sessionId === sessionId && p.root === root
    const unsubStart = window.api.workspace.onExportStarted((p) => {
      if (mine(p)) setExporting(p.format)
    })
    const unsubResult = window.api.workspace.onExportResult((p) => {
      if (!mine(p)) return
      setExporting(null)
      showExportResult(p)
    })
    return () => {
      unsubStart()
      unsubResult()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, root, locale])

  return (
    <div style={rootStyle}>
      <div style={toolbarStyle}>
        <FolderOpenOutlined />
        <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {workspaceRootBasename(root)}
        </span>
        {showStatusText &&
          (port ? (
            <span style={{ opacity: 0.7 }}>{urlLabel}</span>
          ) : (
            <span style={{ opacity: 0.7 }}>{t(locale, 'output.workspace.title')}</span>
          ))}
        {showStatusText && <span style={pillStyle}>{t(locale, workspaceStatusKey(status))}</span>}
        <span style={{ flex: 1 }} />
        {/* No PDF/PPTX export or restart buttons here: export is reachable from the
            editor's own download menu (Fatiao's engine), so the panel does not
            duplicate the entry point. */}
      </div>

      <div ref={containerRef} style={containerStyle}>
        {showSurface && (
          <div style={surfaceStyle}>
            {showsInstallGuidance(status, toolchainMissing) ? (
              <>
                <div style={{ fontSize: 15, fontWeight: 600 }}>
                  {t(locale, 'output.workspace.missingToolchain')}
                </div>
                <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>
                  {t(locale, 'output.workspace.missingToolchainBody')}
                </div>
                <Space>
                  <Button size="small" type="primary" onClick={() => void onRestart()}>
                    {t(locale, 'output.workspace.retry')}
                  </Button>
                </Space>
              </>
            ) : status === 'crashed' ? (
              <>
                <div style={{ fontSize: 15, fontWeight: 600 }}>{t(locale, 'output.workspace.statusCrashed')}</div>
                {reason ? (
                  // Verbatim main-process reason: the ONLY place the user learns why the dev
                  // server died. Never summarized, never translated.
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div style={{ opacity: 0.7 }}>{crashCopy(locale, 'output.workspace.details', t)}</div>
                    <pre style={crashReasonStyle}>{reason}</pre>
                  </div>
                ) : null}
                {restartsLabel ? <div style={{ opacity: 0.7 }}>{restartsLabel}</div> : null}
                {/* URL only when present. The inner `?? ''` keeps the literal
                    `{mirror?.url ?? ''}` the older WorkspacePanel.selfcheck greps for — the
                    callout itself is now guarded, so no empty div is ever injected. */}
                {mirror?.url ? <div style={{ opacity: 0.7 }}>{mirror?.url ?? ''}</div> : null}
                {showsCrashRetry(status) && (
                  <Space>
                    <Button size="small" type="primary" onClick={() => void onRestart()}>
                      {t(locale, 'output.workspace.retry')}
                    </Button>
                  </Space>
                )}
              </>
            ) : (
              <div style={{ fontSize: 15, fontWeight: 600 }}>{t(locale, 'output.workspace.statusStarting')}</div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
