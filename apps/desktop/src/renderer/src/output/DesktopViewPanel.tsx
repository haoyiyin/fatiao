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
import { ArrowLeftOutlined, ArrowRightOutlined, HomeOutlined, ReloadOutlined, LinkOutlined, LoadingOutlined, MonitorOutlined } from '@ant-design/icons'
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

const navButtonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '28px',
  height: '28px',
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'var(--ft-text-secondary)',
  cursor: 'pointer',
  borderRadius: '4px',
  transition: 'background-color var(--ft-ease), color var(--ft-ease)',
}
const navButtonDisabledStyle: CSSProperties = {
  ...navButtonStyle,
  opacity: 0.35,
  cursor: 'not-allowed',
}

const badgeStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  padding: '2px 8px',
  borderRadius: 999,
  border: 'var(--ft-border)',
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
  border: 'var(--ft-border)',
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
  mode = 'mirror',
}: {
  /** `desktop` = the live screen; `browser:<tabId>` = that tab's CDP surface. */
  source?: string
  /** Optional botId for per-bot desktop isolation. Defaults to 'default'. */
  botId?: string
  /** 'mirror' = browser CDP mirror; 'linux' = containerized Linux desktop. */
  mode?: 'mirror' | 'linux'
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
  const effectiveBotId = botId ?? 'default'

  // #273: helper to clean start-page URL in address bar
  const formatDisplayUrl = (raw?: string) => !raw || raw === 'about:blank' || /^file:\/\/.*\/browser\/start\.html/i.test(raw) ? '' : raw
  const [container, setContainer] = useState<DesktopViewContainerStatus | null>(null)
  const [containerBusy, setContainerBusy] = useState(false)
  // Monotonic container request sequence + bot tag: a slow Bot A response must
  // never overwrite Bot B's viewerUrl or prematurely clear containerBusy.
  const containerSeqRef = useRef(0)
  const containerBotRef = useRef(effectiveBotId)
  containerBotRef.current = effectiveBotId
  const containerStartInFlightRef = useRef<string | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const imeRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)
  const lastMoveAtRef = useRef(0)
  const lastImeCommitRef = useRef<{ text: string; at: number }>({ text: '', at: 0 })
  /** The address bar mirrors the live URL, but never while the user is typing in it. */
  const addressFocused = useRef(false)

  // #254: `state.browserUrl` changes on navigation, reconnect and initial connect; the
  // bar used to stay empty forever because nothing copied it across.
  useEffect(() => {
    if (state.browserUrl === undefined || addressFocused.current) return
    setUrl(formatDisplayUrl(state.browserUrl))
  }, [state.browserUrl])

  // #254 Fix: In mirror mode, subscribe to browser state events for instant URL/nav sync
  useEffect(() => {
    if (mode !== 'mirror' || !source?.startsWith('browser:')) return
    const tabId = source.slice('browser:'.length) || 'active'
    const unsub = window.api.browser.onState((bState) => {
      if (bState.tabId !== tabId && bState.tabId !== 'active') return
      setState((prev) => ({
        ...prev,
        browserUrl: bState.url,
        canGoBack: bState.canGoBack,
        canGoForward: bState.canGoForward,
        browserTitle: bState.title,
      }))
      if (!addressFocused.current) {
        setUrl(formatDisplayUrl(bState.url))
      }
    })
    return () => unsub()
  }, [mode, source])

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

  const startContainer = useCallback(async () => {
    // Consolidate duplicate concurrent starts for the same bot (mount effect +
    // bot-switch effect both firing) so Docker is never started twice at once.
    if (containerStartInFlightRef.current === effectiveBotId) return
    containerStartInFlightRef.current = effectiveBotId
    const seq = ++containerSeqRef.current
    const botAtStart = effectiveBotId
    setContainerBusy(true)
    try {
      const res = await api.containerStart({ sessionId: sessionId ?? undefined, botId: botAtStart })
      if (seq !== containerSeqRef.current || containerBotRef.current !== botAtStart) return
      if (res.ok && res.value) {
        setContainer(res.value)
      } else if (res.message) message.error(res.message)
    } finally {
      if (containerStartInFlightRef.current === botAtStart) containerStartInFlightRef.current = null
      if (seq === containerSeqRef.current && containerBotRef.current === botAtStart) setContainerBusy(false)
    }
  }, [sessionId, effectiveBotId])

  // #273: Linux desktop mode - probe Docker availability on mount and when bot changes.
  // Tagged with sequence + effectiveBotId so a slow Bot A probe cannot overwrite Bot B.
  useEffect(() => {
    if (mode !== 'linux') return
    let active = true
    const seq = ++containerSeqRef.current
    const botAtProbe = effectiveBotId
    void api.containerStatus({ sessionId: sessionId ?? undefined, botId: botAtProbe }).then((res) => {
      if (!active || seq !== containerSeqRef.current || containerBotRef.current !== botAtProbe) return
      const next = res.ok ? res.value ?? null : null
      setContainer(next)
      // Auto-start container on mount in mode === 'linux' when next && !next.running && next.dockerAvailable
      // (startContainer itself dedupes concurrent starts for the same bot.)
      if (next && !next.running && next.dockerAvailable) {
        void startContainer()
      }
    })
    return () => {
      active = false
      if (seq === containerSeqRef.current) containerSeqRef.current++
    }
  }, [sessionId, effectiveBotId, mode, startContainer])

  const prevBotIdRef = useRef(effectiveBotId)
  const lastClipAtRef = useRef<{ copy: number; cut: number; paste: number }>({ copy: 0, cut: 0, paste: 0 })
  const claimClip = (kind: 'copy' | 'cut' | 'paste'): boolean => {
    const now = Date.now()
    if (now - lastClipAtRef.current[kind] < 140) return false
    lastClipAtRef.current[kind] = now
    return true
  }

  // If the user switches bot while actively viewing Desktop, switch to that bot's own container.
  // Never start Docker while sitting in browser (mirror) mode.
  useEffect(() => {
    if (prevBotIdRef.current === effectiveBotId) return
    prevBotIdRef.current = effectiveBotId
    containerSeqRef.current++
    setContainer(null)
    setContainerBusy(false)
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

  // Auto-focus IME proxy when entering mirror takeover & on click
  useEffect(() => {
    if (mode === 'mirror' && inControl) {
      (imeRef.current ?? surfaceRef.current)?.focus({ preventScroll: true })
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
    const focusTarget = imeRef.current ?? surfaceRef.current
    focusTarget?.focus({ preventScroll: true })
    const p = toPoint(e)
    if (!p) return
    e.preventDefault()
    const focusTarget2 = imeRef.current ?? surfaceRef.current
    focusTarget2?.focus({ preventScroll: true })
    const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left'
    const clickCount = Math.max(1, Math.min(4, e.detail || 1))
    void api.sendInput({ type: 'mouse-down', x: p.x, y: p.y, button, clickCount })
  }

  const onMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!inControl) return
    const p = toPoint(e)
    if (!p) return
    const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left'
    const clickCount = Math.max(1, Math.min(4, e.detail || 1))
    void api.sendInput({ type: 'mouse-up', x: p.x, y: p.y, button, clickCount })
  }

  const onMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!inControl) return
    const now = Date.now()
    if (now - lastMoveAtRef.current < 50) return
    lastMoveAtRef.current = now
    const p = toPoint(e)
    if (p) void api.sendInput({ type: 'mouse-move', x: p.x, y: p.y, buttons: e.buttons })
  }

  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!inControl) return
    const p = toPoint(e)
    if (!p) return
    void api.sendInput({ type: 'wheel', x: p.x, y: p.y, deltaX: e.deltaX, deltaY: e.deltaY })
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (!inControl) return
    // Allow composing events through without preventDefault
    if (composingRef.current || e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229) return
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

  const handleKeyUp = (e: React.KeyboardEvent<HTMLElement>) => {
    if (!inControl) return
    // Allow composing events through without preventDefault
    if (composingRef.current || e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229) return
    e.preventDefault()
    void api.sendInput({ type: 'key-up', key: e.key, code: e.code, modifiers: modifiersOf(e) })
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLElement>) => {
    if (!inControl) return
    e.preventDefault()
    if (!claimClip('paste')) return
    const text = e.clipboardData.getData('text/plain')
    if (text) void api.sendInput({ type: 'clipboard-paste', text })
    else void api.sendInput({ type: 'clipboard-paste' })
  }

  const handleCopy = (e: React.ClipboardEvent<HTMLElement>) => {
    if (!inControl) return
    e.preventDefault()
    if (claimClip('copy')) void api.sendInput({ type: 'clipboard-copy' })
  }

  const handleCut = (e: React.ClipboardEvent<HTMLElement>) => {
    if (!inControl) return
    e.preventDefault()
    if (claimClip('cut')) void api.sendInput({ type: 'clipboard-cut' })
  }

  const handleImeInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (!inControl) return
    const text = e.currentTarget.value
    e.currentTarget.value = ''
    if (composingRef.current) return
    if (text === lastImeCommitRef.current.text && Date.now() - lastImeCommitRef.current.at < 100) return
    if (text) {
      void api.sendInput({ type: 'text-input', text })
    }
  }

  const handleImeCompositionStart = () => {
    composingRef.current = true
  }

  const handleImeCompositionEnd = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false
    const text = e.data || e.currentTarget.value
    e.currentTarget.value = ''
    lastImeCommitRef.current = { text, at: Date.now() }
    if (text) {
      void api.sendInput({ type: 'text-input', text })
    }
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

      {/* Nav bar for mirror mode - always visible when mode is mirror, not gated on live */}
      {mode === 'mirror' && (
        <div className="ft-desktop-view-nav">
          <button
            style={state.canGoBack ? navButtonStyle : navButtonDisabledStyle}
            title={t(locale, 'output.browserBack')}
            aria-label={t(locale, 'output.browserBack')}
            disabled={!state.canGoBack}
            onClick={() => void window.fatiao?.desktopView?.browserGo({ op: 'back' })}
          >
            <ArrowLeftOutlined />
          </button>
          <button
            style={state.canGoForward ? navButtonStyle : navButtonDisabledStyle}
            title={t(locale, 'output.browserForward')}
            aria-label={t(locale, 'output.browserForward')}
            disabled={!state.canGoForward}
            onClick={() => void window.fatiao?.desktopView?.browserGo({ op: 'forward' })}
          >
            <ArrowRightOutlined />
          </button>
          <button
            style={navButtonStyle}
            title={t(locale, 'output.browserReload')}
            aria-label={t(locale, 'output.browserReload')}
            onClick={() => void window.fatiao?.desktopView?.browserGo({ op: 'reload' })}
          >
            <ReloadOutlined />
          </button>
          <button
            style={navButtonStyle}
            title={t(locale, 'output.browserHome')}
            aria-label={t(locale, 'output.browserHome')}
            onClick={() => void window.fatiao?.desktopView?.browserGo({ op: 'home' })}
          >
            <HomeOutlined />
          </button>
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
            onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key !== 'Enter') return
              e.currentTarget.blur()
              e.preventDefault()
              const trimmed = url.trim()
              if (trimmed.length > 0 && !/^file:\/\/.*\/browser\/start\.html/i.test(trimmed)) {
                window.fatiao?.desktopView?.navigate({ url: trimmed }).then((res) => {
                  if (!res.ok && res.message) {
                    message.error(res.message)
                  }
                })
                setTimeout(() => {
                  if (inControl) imeRef.current?.focus({ preventScroll: true })
                }, 0)
              }
            }}
            placeholder={t(locale, 'output.browserAddressPlaceholder')}
            aria-label={t(locale, 'desktopView.address')}
            spellCheck={false}
          />
        </div>
      )}

      {inControl ? (
        <div className="ft-desktop-view-banner" role="status">
          {t(locale, 'desktopView.takeoverBanner')}
        </div>
      ) : null}

      {/* IME proxy textarea */}
      {mode === 'mirror' && (
        <textarea
          ref={imeRef}
          className="ft-desktop-view-ime"
          aria-hidden={true}
          tabIndex={inControl ? 0 : -1}
          autoComplete="off"
          spellCheck={false}
          onChange={handleImeInput}
          onCompositionStart={handleImeCompositionStart}
          onCompositionEnd={handleImeCompositionEnd}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onPaste={handlePaste}
          onCopy={handleCopy}
          onCut={handleCut}
        />
      )}
      <div
        ref={surfaceRef}
        className="ft-desktop-view-surface"
        tabIndex={inControl ? 0 : -1}
        style={surfaceStyle(inControl)}
        onMouseDown={onMouseDown}
        onMouseUp={onMouseUp}
        onMouseMove={onMouseMove}
        onWheel={onWheel}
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
            {/* container===null: status not yet loaded — neutral loading, never flash "Docker required" */}
            {container === null && !containerBusy ? (
              <>
                <LoadingOutlined />
                <span>{t(locale, 'desktopView.virtual.starting')}</span>
              </>
            ) : containerBusy ? (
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
                {/* reasonText is rendered ONCE above (the span) — never duplicated here. */}
                <div style={{ display: 'flex', gap: 8 }}>
                  {container?.dockerAvailable ? (
                    <Button size="small" type="text" onClick={() => void startContainer()}>
                      {t(locale, 'desktopView.virtual.start')}
                    </Button>
                  ) : null}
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
