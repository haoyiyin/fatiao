/**
 * DesktopViewPanel.tsx — Issue #254: the right sidebar is a LIVE desktop viewport.
 *
 * Observe by default (the agent drives; this is a mirror), Take Over to drive with
 * the real mouse / keyboard / clipboard, Hand Back to return it. Every user input
 * event is normalized to desktop VIEWPORT coordinates before it leaves the renderer,
 * so a big screen and a small panel map to the same pixel.
 *
 * The observe-mode guard is enforced twice, on purpose:
 *   - here: no listener is bound at all unless `state.status === 'takeover'`
 *     (a stray hover cannot even produce a call), and
 *   - in main: `DesktopViewController#sendInput` drops anything not in takeover.
 * The main-side half is the contract (`desktopView.selfcheck.mjs` pins it); this one
 * keeps the renderer from chattering.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Button, App } from 'antd'
import { LinkOutlined, LoadingOutlined, MonitorOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'

const toolbarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '4px 8px',
  flexShrink: 0,
  minWidth: 0,
  // #273: a 276px panel cannot fit "Virtual desktop" + "Take over" on one line; wrapping
  // beats clipping the right-hand button off the edge.
  flexWrap: 'wrap',
}

/**
 * #273: `container.reason` is English diagnostics (often verbatim docker stderr) — the card
 * shows one of these keys instead, so a zh UI never reads as a bilingual card.
 * `docker_unavailable` is absent on purpose: `desktopView.virtual.needDocker` already says it.
 */
const REASON_KEYS: Partial<Record<NonNullable<DesktopViewContainerStatus['reasonCode']>, MessageKey>> = {
  image_building: 'desktopView.virtual.building',
  container_exited: 'desktopView.virtual.reason.exited',
  waiting_port: 'desktopView.virtual.reason.waitingPort',
  port_not_loopback: 'desktopView.virtual.reason.portNotLoopback',
  build_failed: 'desktopView.virtual.reason.buildFailed',
  run_failed: 'desktopView.virtual.reason.runFailed',
  stop_failed: 'desktopView.virtual.reason.stopFailed',
  unsupported: 'desktopView.virtual.reason.unsupported',
}

const badgeStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  padding: '2px 8px',
  borderRadius: 999,
  border: '1px solid var(--ft-border, #d9d9d9)',
  fontSize: 12,
  lineHeight: '18px',
  whiteSpace: 'nowrap',
}

const ownerStyle: CSSProperties = {
  fontSize: 12,
  color: 'var(--ft-text-secondary, #8c8c8c)',
  whiteSpace: 'nowrap',
}

const addressStyle: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 80,
  width: 0,
  height: 24,
  margin: 0,
  border: '1px solid var(--ft-border, #d9d9d9)',
  borderRadius: 4,
  padding: '0 8px',
  fontSize: 12,
  lineHeight: '22px',
  background: 'transparent',
  color: 'inherit',
  outline: 'none',
}

const imageStyle: CSSProperties = {
  maxWidth: '100%',
  maxHeight: '100%',
  objectFit: 'contain',
  display: 'block',
  userSelect: 'none',
  pointerEvents: 'none',
}

const emptyDetailStyle: CSSProperties = {
  maxWidth: 320,
  fontSize: 12,
  color: 'var(--ft-text-secondary, #8c8c8c)',
  wordBreak: 'break-word',
}

/** Take Over paints a 2px inset accent border (the only non-hairline in the panel). */
function surfaceStyle(inControl: boolean): CSSProperties {
  return {
    flex: '1 1 auto',
    minHeight: 0,
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    outline: 'none',
    boxShadow: 'inset 0 0 0 ' + (inControl ? '2px' : '1px') + ' var(--ft-desktop-view-edge, rgba(0,0,0,0.08))',
  }
}

/** #273: the noVNC iframe is a DOM element inside the panel — never a native overlay. */
function viewerStyle(inControl: boolean): CSSProperties {
  return {
    width: '100%',
    height: '100%',
    border: 0,
    display: 'block',
    background: '#000',
    // Observe means the agent owns the desktop: the viewer still paints, but a stray
    // click cannot reach the container. Take Over is what makes it interactive.
    pointerEvents: inControl ? 'auto' : 'none',
  }
}

/** In-panel status/action card (Docker missing, desktop not started yet). */
const cardStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 6,
  maxWidth: 360,
  padding: 16,
  textAlign: 'center',
}

const rootStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
  overflow: 'hidden',
}

type Modifiers = { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean }

/** Read a key event's modifiers into the transport's shape (CDP bit order lives in main). */
function modifiersOf(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): Modifiers {
  return { alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey }
}

/**
 * Panel pixels -> desktop viewport pixels. The viewport is letterboxed (`objectFit:
 * 'contain'`), so the offset of the painted box has to come off first: without it a
 * click near the edge of a 4:3 screen shown in a tall panel lands tens of pixels off.
 */
export function toViewportPoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  viewport: { width: number; height: number },
): { x: number; y: number } | null {
  const vw = viewport.width
  const vh = viewport.height
  if (!(vw > 0) || !(vh > 0) || !(rect.width > 0) || !(rect.height > 0)) return null
  const scale = Math.min(rect.width / vw, rect.height / vh)
  if (!(scale > 0)) return null
  const shownW = vw * scale
  const shownH = vh * scale
  const offsetX = (rect.width - shownW) / 2
  const offsetY = (rect.height - shownH) / 2
  const x = (clientX - rect.left - offsetX) / scale
  const y = (clientY - rect.top - offsetY) / scale
  // Clamp into the surface: an edge click is still a click on the edge pixel, never
  // a "negative coordinate" the OS would reject.
  return { x: Math.round(Math.min(vw, Math.max(0, x))), y: Math.round(Math.min(vh, Math.max(0, y))) }
}

const statusKey: Record<string, string> = {
  disconnected: 'desktopView.status.disconnected',
  connecting: 'desktopView.status.connecting',
  observing: 'desktopView.status.observing',
  takeover: 'desktopView.status.takeover',
}

export default function DesktopViewPanel({
  source = 'desktop',
  botId,
}: {
  /** `desktop` = the live screen; `browser:<tabId>` = that tab's CDP surface. */
  source?: string
  /** Optional botId for per-bot desktop isolation. Defaults to 'default'. */
  botId?: string
}): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const { message } = App.useApp()

  const sessionId = store.activeSessionId
  const api = window.fatiao.desktopView

  const [state, setState] = useState<DesktopViewState>(() => ({
    sessionId,
    status: 'disconnected',
    controlOwner: 'none',
    width: 0,
    height: 0,
    fps: 2,
    lastFrameAt: null,
  }))
  const [frame, setFrame] = useState<DesktopViewFrame | null>(null)
  const [url, setUrl] = useState('')
  // #273: the Linux desktop mode. `mirror` is the pre-existing CDP/screen mirror;
  // `linux` embeds the loopback noVNC viewer of the container desktop.
  const [mode, setMode] = useState<'mirror' | 'linux'>('mirror')
  const effectiveBotId = botId ?? 'default'
  const [container, setContainer] = useState<DesktopViewContainerStatus | null>(null)
  const [containerBusy, setContainerBusy] = useState(false)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  /** The address bar mirrors the live URL, but never while the user is typing in it. */
  const addressFocused = useRef(false)

  // #254: `state.browserUrl` changes on navigation, reconnect and initial connect; the
  // bar used to stay empty forever because nothing copied it across.
  useEffect(() => {
    if (state.browserUrl === undefined || addressFocused.current) return
    setUrl(state.browserUrl)
  }, [state.browserUrl])

  const live = state.status === 'observing' || state.status === 'takeover'
  const inControl = state.status === 'takeover' && state.controlOwner === 'user'
  const viewerUrl = container?.running ? container.viewerUrl : null
  /**
   * #273: the container viewer takes clicks while the panel is not streaming another
   * surface's control. While the mirror IS live (`observing`), Take Over is what grants
   * input — same `inputMutex` gate as the mirror, so the agent is never driven over.
   */
  const viewerInteractive = mode === 'linux' ? inControl || !live : inControl
  // The busy line already names the build; the code path must not say it twice.
  const reasonKey = container?.reasonCode ? REASON_KEYS[container.reasonCode] : undefined
  const reasonText =
    reasonKey && !(containerBusy && reasonKey === 'desktopView.virtual.building') ? t(locale, reasonKey) : null

  // Subscribe + connect once per panel mount. Unmount disconnects, which releases the
  // agent's parked input in main even if the user was mid-Take-Over.
  useEffect(() => {
    let active = true
    const offState = api.onState((next) => {
      if (active) setState(next)
    })
    const offFrame = api.onFrame((next) => {
      if (active) setFrame(next)
    })
    void api.getState().then((res) => {
      if (active && res.ok && res.value) setState(res.value)
    })
    const tabId = source?.startsWith('browser:') && source !== 'browser:active' ? source.slice('browser:'.length) : null
    const ready = tabId ? window.api.browser.focus({ tabId }).catch(() => undefined) : Promise.resolve()
    void ready.then(() => {
      if (!active) return undefined
      return api.connect({ sessionId: sessionId ?? undefined, source })
    }).then((res) => {
      if (!active || !res) return
      if (res.ok && res.value) setState(res.value)
      else if (res.message) message.error(res.message)
    })
    return () => {
      active = false
      offState()
      offFrame()
      void api.disconnect({ sessionId: sessionId ?? undefined })
    }
  }, [sessionId, source])

  // #273: ask the host whether the containerized Linux desktop can be offered. A host
  // without Docker answers `state:'unavailable'` + a reason — a status card in the
  // panel, never an error dialog. If the container is already up we land on it.
  useEffect(() => {
    let active = true
    void api.containerStatus({ sessionId: sessionId ?? undefined, botId: effectiveBotId }).then((res) => {
      if (!active) return
      const next = res.ok ? res.value ?? null : null
      setContainer(next)
      // Do NOT auto-switch into linux mode on mount; always start in mirror mode and
      // enter linux when user clicks Desktop button.
    })
    return () => {
      active = false
    }
  }, [sessionId, effectiveBotId])

  const prevBotIdRef = useRef(effectiveBotId)
  const lastClipAtRef = useRef<{ copy: number; cut: number; paste: number }>({ copy: 0, cut: 0, paste: 0 })
  const claimClip = (kind: 'copy' | 'cut' | 'paste'): boolean => {
    const now = Date.now()
    if (now - lastClipAtRef.current[kind] < 140) return false
    lastClipAtRef.current[kind] = now
    return true
  }

  const startContainer = useCallback(async () => {
    setContainerBusy(true)
    try {
      const res = await api.containerStart({ sessionId: sessionId ?? undefined, botId: effectiveBotId })
      if (res.ok && res.value) {
        setContainer(res.value)
        if (res.value.running) setMode('linux')
      } else if (res.message) message.error(res.message)
    } finally {
      setContainerBusy(false)
    }
  }, [sessionId, effectiveBotId])

  // If the user switches bot while actively viewing Desktop, switch to that bot's own container.
  // Never start Docker while sitting in browser (mirror) mode.
  useEffect(() => {
    if (prevBotIdRef.current === effectiveBotId) return
    prevBotIdRef.current = effectiveBotId
    setContainer(null)
    if (mode === 'linux') {
      void startContainer()
    }
  }, [effectiveBotId, mode, startContainer])

  // #273: Linux desktop mode - wire message bridge for host <-> container clipboard sync
  useEffect(() => {
    if (mode !== 'linux' || !inControl || !viewerUrl) return
    let viewerOrigin: string | null = null
    try {
      viewerOrigin = new URL(viewerUrl).origin
    } catch {
      return
    }
    if (!viewerOrigin) return

    const handleMessage = async (e: MessageEvent) => {
      if (e.origin !== viewerOrigin) return
      if (e.source !== iframeRef.current?.contentWindow) return
      if (!e.data || typeof e.data !== 'object') return

      if (e.data.type === 'fatiao-vd-clipboard') {
        const text = e.data.text
        if (typeof text === 'string' && text.length > 0) {
          void api.clipboardWrite(text)
        }
      } else if (e.data.type === 'fatiao-vd-paste-request') {
        const shift = Boolean(e.data.shift)
        const res = await api.clipboardRead()
        const text = res.ok && typeof res.value === 'string' ? res.value : ''
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'fatiao-vd-paste', text, shift },
          viewerOrigin,
        )
      }
    }

    window.addEventListener('message', handleMessage)
    return () => {
      window.removeEventListener('message', handleMessage)
    }
  }, [mode, inControl, viewerUrl, effectiveBotId])

  // #273: Linux desktop mode - push host clipboard and focus iframe on entering takeover
  useEffect(() => {
    if (mode !== 'linux' || !inControl || !viewerUrl) return
    let viewerOrigin: string | null = null
    try {
      viewerOrigin = new URL(viewerUrl).origin
    } catch {
      return
    }
    if (!viewerOrigin) return

    const syncClipboardAndFocus = async () => {
      const res = await api.clipboardRead()
      const text = res.ok && typeof res.value === 'string' ? res.value : ''
      if (text.length > 0) {
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'fatiao-vd-sync-clipboard', text },
          viewerOrigin,
        )
      }
      iframeRef.current?.contentWindow?.postMessage({ type: 'fatiao-vd-focus' }, viewerOrigin)
    }

    void syncClipboardAndFocus()

    const handleLoad = () => {
      void syncClipboardAndFocus()
    }
    const iframe = iframeRef.current
    if (iframe) {
      iframe.addEventListener('load', handleLoad)
      return () => {
        iframe.removeEventListener('load', handleLoad)
      }
    }
    return undefined
  }, [mode, inControl, viewerUrl, effectiveBotId])

  // Auto-focus surface when entering mirror takeover
  useEffect(() => {
    if (mode === 'mirror' && inControl) {
      surfaceRef.current?.focus()
    }
  }, [mode, inControl])

  const toPoint = useCallback(
    (e: { clientX: number; clientY: number }) => {
      const el = surfaceRef.current
      if (!el) return null
      const rect = el.getBoundingClientRect()
      const viewport = { width: state.width, height: state.height }
      const p = toViewportPoint(e.clientX, e.clientY, rect, viewport)
      if (!p) return null
      return p
    },
    [state.width, state.height],
  )

  const takeOver = useCallback(async () => {
    const res = await api.takeOver()
    if (res.ok && res.value) setState(res.value)
    else if (res.message) message.error(res.message)
  }, [])

  const handBack = useCallback(async () => {
    const res = await api.handBack()
    if (res.ok && res.value) setState(res.value)
    else if (res.message) message.error(res.message)
  }, [])

  const reconnect = useCallback(async () => {
    setFrame(null)
    const res = await api.reconnect({ sessionId: sessionId ?? undefined })
    if (res.ok && res.value) setState(res.value)
    else if (res.message) message.error(res.message)
  }, [sessionId])


  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!inControl) return
    surfaceRef.current?.focus()
    const p = toPoint(e)
    if (!p) return
    e.preventDefault()
    surfaceRef.current?.focus()
    const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left'
    void api.sendInput({ type: 'mouse-down', x: p.x, y: p.y, button })
  }

  const onMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!inControl) return
    const p = toPoint(e)
    if (!p) return
    const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left'
    void api.sendInput({ type: 'mouse-up', x: p.x, y: p.y, button })
    void api.sendInput({ type: 'click', x: p.x, y: p.y, button })
  }

  const onMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!inControl || e.buttons === 0) return
    const p = toPoint(e)
    if (p) void api.sendInput({ type: 'mouse-move', x: p.x, y: p.y, buttons: e.buttons })
  }

  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!inControl) return
    const p = toPoint(e)
    if (!p) return
    void api.sendInput({ type: 'wheel', x: p.x, y: p.y, deltaX: e.deltaX, deltaY: e.deltaY })
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!inControl) return
    // Intercept Ctrl/Cmd+C/V/X in browser takeover mode so OS clipboard syncs cleanly.
    const isMetaOrCtrl = (e.metaKey || e.ctrlKey) && !e.altKey
    if (isMetaOrCtrl) {
      const key = e.key.toLowerCase()
      if (key === 'c') {
        e.preventDefault()
        if (claimClip('copy')) void api.sendInput({ type: 'clipboard-copy' })
        return
      }
      if (key === 'x') {
        e.preventDefault()
        if (claimClip('cut')) void api.sendInput({ type: 'clipboard-cut' })
        return
      }
      if (key === 'v') {
        e.preventDefault()
        if (claimClip('paste')) void api.sendInput({ type: 'clipboard-paste' })
        return
      }
    }
    e.preventDefault()
    void api.sendInput({ type: 'key-down', key: e.key, code: e.code, modifiers: modifiersOf(e) })
  }

  const onKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!inControl) return
    e.preventDefault()
    void api.sendInput({ type: 'key-up', key: e.key, code: e.code, modifiers: modifiersOf(e) })
  }

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (!inControl) return
    e.preventDefault()
    if (!claimClip('paste')) return
    const text = e.clipboardData.getData('text/plain')
    if (text) void api.sendInput({ type: 'clipboard-paste', text })
    else void api.sendInput({ type: 'clipboard-paste' })
  }

  const onCopy = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (!inControl) return
    e.preventDefault()
    if (claimClip('copy')) void api.sendInput({ type: 'clipboard-copy' })
  }

  const onCut = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (!inControl) return
    e.preventDefault()
    if (claimClip('cut')) void api.sendInput({ type: 'clipboard-cut' })
  }

  const statusLabel = t(locale, statusKey[state.status] ?? 'desktopView.status.disconnected')

  return (
    <div
      style={rootStyle}
      className={inControl ? 'ft-desktop-view ft-desktop-view-takeover' : 'ft-desktop-view'}
      data-ft-desktop-view-status={state.status}
      data-ft-desktop-view-owner={state.controlOwner}
    >
      <div style={toolbarStyle} className="ft-desktop-view-toolbar">
        <span className="ft-desktop-view-badge" style={badgeStyle}>
          <span className={'ft-desktop-view-dot ft-desktop-view-dot-' + state.status} />
          {statusLabel}
        </span>
        <span style={ownerStyle}>
          {t(locale, 'desktopView.owner')}: {t(locale, 'desktopView.ownerOf.' + state.controlOwner)}
        </span>
        <span style={{ flex: '1 1 auto' }} />
        {mode === 'mirror' && state.browserUrl !== undefined && live ? (
          <input
            className="ft-desktop-view-address"
            style={addressStyle}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onFocus={() => {
              addressFocused.current = true
            }}
            onBlur={() => {
              addressFocused.current = false
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return
              e.preventDefault()
              if (url.trim().length > 0) void api.navigate({ url: url.trim() })
            }}
            placeholder={t(locale, 'desktopView.address')}
            aria-label={t(locale, 'desktopView.address')}
            spellCheck={false}
          />
        ) : null}
        {/* #273: Desktop button immediately switches to linux mode and auto-starts container.
            In linux mode, ONLY ONE navigation button: "Back" returns to browser (mirror). */}
        {container ? (
          <Button
            className="ft-desktop-view-mode"
            size="small"
            type="text"
            onClick={() => {
              if (mode === 'mirror') {
                // Clicking Desktop button immediately switches to linux and auto-starts
                setMode('linux')
                void startContainer()
              } else {
                // Back button returns to mirror mode
                setMode('mirror')
              }
            }}
          >
            {mode === 'linux'
              ? t(locale, 'desktopView.virtual.backToBrowser')
              : t(locale, 'desktopView.virtual.mode')}
          </Button>
        ) : null}
        {inControl ? (
          <Button size="small" type="text" onClick={() => void handBack()}>
            {t(locale, 'desktopView.handBack')}
          </Button>
        ) : (
          <Button
            size="small"
            type="text"
            disabled={state.status !== 'observing'}
            onClick={() => void takeOver()}
          >
            {t(locale, 'desktopView.takeOver')}
          </Button>
        )}
      </div>

      {inControl ? (
        <div className="ft-desktop-view-banner" role="status">
          {t(locale, 'desktopView.takeoverBanner')}
        </div>
      ) : null}

      <div
        ref={surfaceRef}
        className="ft-desktop-view-surface"
        tabIndex={inControl ? 0 : -1}
        style={surfaceStyle(inControl)}
        onMouseDown={onMouseDown}
        onMouseUp={onMouseUp}
        onMouseMove={onMouseMove}
        onWheel={onWheel}
        onPaste={onPaste}
        onCopy={onCopy}
        onCut={onCut}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onContextMenu={(e) => e.preventDefault()}
      >
        {viewerUrl && mode === 'linux' ? (
          // #273: pure DOM inside OutputPanel. `pointerEvents` is the Observe gate: while
          // the agent owns the desktop the viewer still paints but takes no clicks, and
          // Take Over is what arms inputMutex in main (same gate as the mirror).
          <iframe
            ref={iframeRef}
            className="ft-desktop-view-viewer"
            title={t(locale, 'desktopView.virtual.mode')}
            src={viewerUrl}
            style={viewerStyle(viewerInteractive)}
            sandbox="allow-scripts allow-same-origin allow-forms"
            referrerPolicy="no-referrer"
          />
        ) : null}
        {frame && live && mode === 'mirror' ? (
          <img
            ref={imgRef}
            className="ft-desktop-view-frame"
            src={frame.dataUrl}
            alt={t(locale, 'desktopView.frameAlt')}
            draggable={false}
            style={imageStyle}
          />
        ) : null}
        {mode === 'linux' && !viewerUrl ? (
          <div className="ft-desktop-view-empty ft-desktop-view-linux-card" style={cardStyle}>
            {/* Minimal centered status while building/starting */}
            {containerBusy ? (
              <>
                <LoadingOutlined />
                <span>{t(locale, 'desktopView.virtual.starting')}</span>
                <span style={emptyDetailStyle}>{t(locale, 'desktopView.virtual.building')}</span>
              </>
            ) : reasonText || !container?.dockerAvailable ? (
              // Error state: Docker missing or start failed
              <>
                <MonitorOutlined style={{ fontSize: 22 }} />
                <span>
                  {!container?.dockerAvailable
                    ? t(locale, 'desktopView.virtual.needDocker')
                    : reasonText}
                </span>
                {reasonText && container?.dockerAvailable ? (
                  <span style={emptyDetailStyle}>{reasonText}</span>
                ) : null}
                <div style={{ display: 'flex', gap: 8 }}>
                  {container?.dockerAvailable ? (
                    <Button size="small" type="text" onClick={() => void startContainer()}>
                      {t(locale, 'desktopView.virtual.start')}
                    </Button>
                  ) : null}
                  <Button size="small" type="text" onClick={() => setMode('mirror')}>
                    {t(locale, 'desktopView.virtual.backToBrowser')}
                  </Button>
                </div>
              </>
            ) : null}
          </div>
        ) : null}
        {!live && mode === 'mirror' ? (
          <div className="ft-desktop-view-empty">
            {state.status === 'connecting' ? (
              <>
                <LoadingOutlined />
                <span>{t(locale, 'desktopView.status.connecting')}</span>
              </>
            ) : (
              <>
                <MonitorOutlined style={{ fontSize: 22 }} />
                <span>{t(locale, 'desktopView.empty.title')}</span>
                <span style={emptyDetailStyle}>
                  {state.error || t(locale, 'desktopView.empty.detail')}
                </span>
                <Button size="small" type="text" icon={<LinkOutlined />} onClick={() => void reconnect()}>
                  {t(locale, 'desktopView.reconnect')}
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className="ft-desktop-view-hint">
        {inControl ? t(locale, 'desktopView.hint.takeover') : t(locale, 'desktopView.hint.observe')}
      </div>
    </div>
  )
}
