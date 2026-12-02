/**
 * desktopView/controller.ts — Issue #254: the right-sidebar surface is a LIVE
 * desktop viewport (watch the agent work the OS / the desktop browser, take over
 * mouse+keyboard+clipboard at any moment, hand back, reconnect cleanly).
 *
 * A pure state machine over an INJECTABLE transport, so
 * `desktopView.selfcheck.mjs` drives it on plain node with a fake transport. The
 * Electron half is `./hostTransport.ts`; the bridge `./ipcMain.ts`; the panel
 * `renderer/src/output/DesktopViewPanel.tsx`.
 *
 * Invariants this file owns:
 *   - Observe mode NEVER forwards user input. `sendInput()` while `observing`
 *     drops the event here, before the transport sees it — a stray click on the
 *     preview must not move the real cursor under the agent's hand.
 *   - One control owner at a time: `takeOver()` parks agent GUI input through
 *     `agent/inputMutex#setUserTakeoverActive(true)`; `handBack()`, `disconnect()`
 *     and every teardown path release it. A view that goes away while the user
 *     holds the mouse can never leave the agent's mouse frozen.
 *   - `disconnected` is a STATE, not a blank panel: it keeps `error` plus the last
 *     width/height/browserUrl so `reconnect()` has something to resume.
 *   - Teardown is idempotent and stops the frame timer (no interval leak).
 */
import {
  isUserTakeoverActive,
  setUserTakeoverActive,
  waitWhileUserTakeover,
} from '../agent/inputMutex'

// ── Types ──

export type DesktopViewConnectionState = 'disconnected' | 'connecting' | 'observing' | 'takeover'
export type DesktopViewControlOwner = 'none' | 'agent' | 'user'

export interface DesktopViewState {
  sessionId: string | null
  status: DesktopViewConnectionState
  controlOwner: DesktopViewControlOwner
  width: number
  height: number
  fps: number
  lastFrameAt: number | null
  error?: string
  browserUrl?: string
  canGoBack?: boolean
  canGoForward?: boolean
  browserTitle?: string
}

export interface DesktopViewFrame {
  dataUrl: string
  width: number
  height: number
  timestamp: number
}

export type DesktopViewModifiers = { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean }

export type DesktopViewInputEvent =
  | { type: 'mouse-move'; x: number; y: number; buttons?: number }
  | { type: 'mouse-down'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'mouse-up'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'wheel'; x: number; y: number; deltaX?: number; deltaY?: number }
  | { type: 'key-down'; key: string; code?: string; modifiers?: DesktopViewModifiers }
  | { type: 'key-up'; key: string; code?: string; modifiers?: DesktopViewModifiers }
  | { type: 'key-press'; key: string; code?: string; modifiers?: DesktopViewModifiers }
  | { type: 'text-input'; text: string }
  | { type: 'clipboard-cut' }
  | { type: 'clipboard-paste'; text?: string }
  | { type: 'clipboard-copy'; text?: string }

export interface DesktopViewConnectOptions {
  sessionId?: string | null
  width?: number
  height?: number
  fps?: number
  browserUrl?: string
}

export interface DesktopViewSurface {
  width: number
  height: number
  browserUrl?: string
  canGoBack?: boolean
  canGoForward?: boolean
  browserTitle?: string
}

/**
 * Adapter seam. `captureFrame` is polled on the controller's OWN timer (never a
 * transport-owned interval: one timer, one owner, so teardown provably stops it).
 * `sendInput` is only ever called from a view the user has taken over.
 */
export interface DesktopViewTransport {
  /** `browser:<tabId>` = the native desktop-browser view; absent = the desktop. */
  readonly source?: string
  surface: () => DesktopViewSurface | null
  captureFrame: (opts: { width: number; height: number }) => Promise<DesktopViewFrame | null>
  sendInput: (event: DesktopViewInputEvent) => boolean | void | Promise<boolean | void>
  /** Optional agent-idle probe; defaults to the host GUI input mutex (`inputMutex`). */
  waitForAgentInputIdle?: () => Promise<void>
  /** Optional address-bar/navigation primitives (a desktop surface has none). */
  navigate?: (url: string, op: DesktopViewBrowserOp) => boolean | void | Promise<boolean | void>
  dispose?: () => void | Promise<void>
}

/** What the panel can ask a browsable surface to do. */
export type DesktopViewBrowserOp = 'go' | 'back' | 'forward' | 'reload' | 'home'

/** The veto the controller consults in its own forwarding path (never the transport). */
export interface DesktopViewGate {
  inputAllowed: () => boolean
  isLive: () => boolean
}

/** What a view is keyed by: a chat session OR an anonymous viewport share. */
export type DesktopViewMode =
  | { kind: 'session'; sessionId: string }
  | { kind: 'viewport'; viewportId: string }

/** Subscriber for the `desktopView:state` / `desktopView:frame` pushes. */
export type DesktopViewListener = {
  onState?: (state: DesktopViewState) => void
  onFrame?: (frame: DesktopViewFrame) => void
}

export interface DesktopViewSendInputResult {
  ok: boolean
  /** `observe` = dropped by the Observe-mode guard (NOT an error); `not-live` / `no-view` / … */
  reason?: string
}

export interface DesktopViewTakeoverGate {
  setUserTakeoverActive: (active: boolean) => void
  isUserTakeoverActive: () => boolean
  waitWhileUserTakeover: () => Promise<void>
}

export interface DesktopViewTimer {
  setInterval: (fn: () => void, ms: number) => DesktopTimer | null
  clearInterval: (handle: DesktopTimer) => void
}

/** A timer handle that may be `null` when the seam synthesizes one (a no-op timer). */
export type DesktopTimer = ReturnType<typeof setInterval> | null

export interface DesktopViewControllerOptions {
  transport?: DesktopViewTransport | null
  fps?: number
  width?: number
  height?: number
  /** Wiring seam for the takeover gate; defaults to `agent/inputMutex`. */
  takeover?: DesktopViewTakeoverGate
  /** Clock seam (frame timestamps must be assertable from a plain-node selfcheck). */
  now?: () => number
  /** Timer seam; returning `null` disables polling (selfchecks drive `pumpFrame()`). */
  timer?: DesktopViewTimer
  /** Boot state override (the app starts `disconnected`; a selfcheck may start elsewhere). */
  initial?: DesktopViewState
}

export const DESKTOP_VIEW_DEFAULT_FPS = 2
export const DESKTOP_VIEW_TAKEOVER_FPS = 8
export const DESKTOP_VIEW_MIN_FPS = 1
export const DESKTOP_VIEW_MAX_FPS = 30
export const DESKTOP_VIEW_DEFAULT_WIDTH = 1280
export const DESKTOP_VIEW_DEFAULT_HEIGHT = 800

/** Input kinds the panel may forward (the guard below is the only authority anyway). */
export const DESKTOP_VIEW_INPUT_TYPES = [
  'mouse-move',
  'mouse-down',
  'mouse-up',
  'click',
  'wheel',
  'key-down',
  'key-up',
  'key-press',
  'text-input',
  'clipboard-cut',
  'clipboard-paste',
  'clipboard-copy',
] as const

/** Store key for a view — session and viewport keys can never collide. */
export function desktopViewKey(mode: DesktopViewMode): string {
  return mode.kind === 'session' ? `session:${mode.sessionId}` : `viewport:${mode.viewportId}`
}

/** `{width,height}` with positive defaults (any adapter/surface value goes through here). */
export function normalizeViewport(width?: number, height?: number): { width: number; height: number } {
  const okW = typeof width === 'number' && Number.isFinite(width) && width > 0
  const okH = typeof height === 'number' && Number.isFinite(height) && height > 0
  return {
    width: okW ? Math.round(width as number) : DESKTOP_VIEW_DEFAULT_WIDTH,
    height: okH ? Math.round(height as number) : DESKTOP_VIEW_DEFAULT_HEIGHT,
  }
}

/** Clamp fps into [MIN, MAX], defaulting when absent/NaN. */
export function normalizeFps(fps?: number): number {
  if (typeof fps !== 'number' || !Number.isFinite(fps)) return DESKTOP_VIEW_DEFAULT_FPS
  return Math.min(DESKTOP_VIEW_MAX_FPS, Math.max(DESKTOP_VIEW_MIN_FPS, Math.round(fps)))
}

export function initialDesktopViewState(overrides?: Partial<DesktopViewState>): DesktopViewState {
  return {
    sessionId: null,
    status: 'disconnected',
    controlOwner: 'none',
    width: DESKTOP_VIEW_DEFAULT_WIDTH,
    height: DESKTOP_VIEW_DEFAULT_HEIGHT,
    fps: DESKTOP_VIEW_DEFAULT_FPS,
    lastFrameAt: null,
    ...overrides,
  }
}

/**
 * The Observe-mode guard as a PURE predicate: forward user input only when the
 * view is live AND the user owns control. The controller's `sendInput` and the
 * renderer's canvas gate both read it — one definition, no drift.
 */
export function shouldForwardUserInput(state: DesktopViewState): boolean {
  return state.status === 'takeover' && state.controlOwner === 'user'
}

// ── Controller ──

const defaultTimer: DesktopViewTimer = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => {
    if (handle !== null) clearInterval(handle)
  },
}

export class DesktopViewController {
  private transport: DesktopViewTransport | null
  private timer: DesktopViewTimer
  private takeoverGate: DesktopViewTakeoverGate
  private now: () => number
  private state: DesktopViewState
  private frame: DesktopViewFrame | null = null
  private pollHandle: DesktopTimer | null = null
  private transportGen = 0
  private pumpingGen: number | null = null
  private disposed = false
  private listeners = new Set<DesktopViewListener>()
  /** Last connect options — `reconnect()` replays these and nothing else. */
  private lastConnect: DesktopViewConnectOptions | null = null
  /** Whether THIS controller is the one holding the agent parked. */
  private holdsTakeoverGate = false
  /** Debounced immediate frame scheduler (cancelled in stopPolling/disconnect) */
  private immediateFrameHandle: DesktopTimer | null = null

  constructor(opts: DesktopViewControllerOptions = {}) {
    this.transport = opts.transport ?? null
    this.timer = opts.timer ?? defaultTimer
    this.takeoverGate =
      opts.takeover ?? {
        setUserTakeoverActive,
        isUserTakeoverActive,
        waitWhileUserTakeover,
      }
    this.now = opts.now ?? (() => Date.now())
    this.state = initialDesktopViewState({
      width: normalizeViewport(opts.width, opts.height).width,
      height: normalizeViewport(opts.width, opts.height).height,
      fps: normalizeFps(opts.fps),
      ...(opts.initial ?? {}),
    })
  }

  /** Swap the adapter (host wiring installs the Electron one after construction). */
  setTransport(transport: DesktopViewTransport | null): void {
    if (this.transport && this.transport !== transport) {
      void this.transport.dispose?.()
      this.transportGen++
    }
    this.transport = transport
    if (transport?.source) this.state = { ...this.state, browserUrl: undefined }
  }

  getTransport(): DesktopViewTransport | null {
    return this.transport
  }

  getState(): DesktopViewState {
    return { ...this.state }
  }

  getFrame(): DesktopViewFrame | null {
    return this.frame
  }

  isLive(): boolean {
    return !this.disposed && (this.state.status === 'observing' || this.state.status === 'takeover')
  }

  isTakeoverGateHeld(): boolean {
    return this.holdsTakeoverGate
  }

  hasActiveTimer(): boolean {
    return this.pollHandle !== null
  }

  subscribe(listener: DesktopViewListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitState(): DesktopViewState {
    const snapshot = this.getState()
    for (const l of [...this.listeners]) l.onState?.(snapshot)
    return snapshot
  }

  private setState(patch: Partial<DesktopViewState>): DesktopViewState {
    this.state = { ...this.state, ...patch }
    return this.emitState()
  }

  private setTakeoverGate(active: boolean): void {
    this.holdsTakeoverGate = active
    this.takeoverGate.setUserTakeoverActive(active)
  }

  /** Release only when it is OURS (a blind `false` would unlock another view's takeover). */
  private releaseTakeoverGate(): void {
    if (!this.holdsTakeoverGate) return
    this.holdsTakeoverGate = false
    this.takeoverGate.setUserTakeoverActive(false)
  }

  /**
   * Attach the adapter and publish `connecting` -> `observing` (after the first
   * captured frame). A capture failure lands in `disconnected` WITH the reason,
   * never in a blank panel.
   */
  async connect(options: DesktopViewConnectOptions = {}): Promise<DesktopViewState> {
    if (this.disposed) return this.getState()
    const view = normalizeViewport(options.width ?? this.state.width, options.height ?? this.state.height)
    const fps = normalizeFps(options.fps ?? this.state.fps)
    this.lastConnect = { ...options, width: view.width, height: view.height, fps }
    // No-op when already `connecting` (a reconnect mid-handshake): one transition, one push.
    if (this.state.status !== 'connecting') {
      this.setState({
        sessionId: options.sessionId ?? this.state.sessionId,
        status: 'connecting',
        controlOwner: 'none',
        width: view.width,
        height: view.height,
        fps,
        error: undefined,
        ...(options.browserUrl !== undefined ? { browserUrl: options.browserUrl } : {}),
      })
    }

    if (!this.transport) {
      return this.setState({ status: 'disconnected', controlOwner: 'none', error: this.missingTransportReason() })
    }

    const surface = this.transport.surface()
    const sized = normalizeViewport(surface?.width ?? view.width, surface?.height ?? view.height)
    this.state = {
      ...this.state,
      width: sized.width,
      height: sized.height,
      ...(surface?.browserUrl !== undefined ? { browserUrl: surface.browserUrl } : {}),
    }

    const first = await this.pumpFrame()
    // A disconnect/teardown may have landed while the first frame was in flight, and
    // `pumpFrame` itself publishes a disconnect on a capture throw — both are final.
    if (this.disposed || this.state.status !== 'connecting') return this.getState()
    if (!first) {
      this.setState({ status: 'disconnected', controlOwner: 'none', error: this.state.error ?? 'no frame captured' })
      return this.getState()
    }
    // Merge browser navigation state from surface on connect
    if (surface) {
      this.state = {
        ...this.state,
        ...(surface.canGoBack !== undefined ? { canGoBack: surface.canGoBack } : {}),
        ...(surface.canGoForward !== undefined ? { canGoForward: surface.canGoForward } : {}),
        ...(surface.browserTitle !== undefined ? { browserTitle: surface.browserTitle } : {}),
      }
    }
    this.startPolling()
    return this.setState({ status: 'observing', controlOwner: 'agent', error: undefined })
  }

  private missingTransportReason(): string {
    return 'desktop view capture unavailable'
  }

  /** `connecting|observing|takeover -> disconnected` with an explicit, reconnectable reason. */
  handleDisconnect(reason?: string): DesktopViewState {
    this.stopPolling()
    this.releaseTakeoverGate()
    this.setState({
      status: 'disconnected',
      controlOwner: 'none',
      error: reason && reason.length > 0 ? reason : 'connection lost',
    })
    return this.getState()
  }

  /** Panel close / user-initiated stop. Same state as a dropped connection. */
  disconnect(reason = 'disconnected by user'): DesktopViewState {
    return this.handleDisconnect(reason)
  }

  /** `disconnected -> connect(last options) -> observing`; a failure stays explicit. */
  async reconnect(): Promise<DesktopViewState> {
    if (this.disposed) return this.getState()
    const replay = this.lastConnect ?? {}
    return this.connect(replay)
  }

  /**
   * Observe -> Take Over. The agent's GUI input is parked BEFORE the new owner is
   * published, so a mid-flight `withInputMutex` call cannot land between the two.
   */
  takeOver(): DesktopViewState {
    if (this.disposed || this.state.status !== 'observing') return this.getState()
    this.setTakeoverGate(true)
    const newState = this.setState({ status: 'takeover', controlOwner: 'user', error: undefined })
    // Dynamic FPS on Take Over: bump polling to takeover FPS if polling is active
    if (this.pollHandle !== null) {
      void this.startPolling(DESKTOP_VIEW_TAKEOVER_FPS)
    }
    return newState
  }

  /** Take Over -> Observe. Parked agent input (`waitWhileUserTakeover`) resumes. */
  handBack(): DesktopViewState {
    if (this.disposed || this.state.status !== 'takeover') return this.getState()
    this.releaseTakeoverGate()
    const newState = this.setState({ status: 'observing', controlOwner: 'agent', error: undefined })
    // Dynamic FPS on Hand Back: restore default FPS if polling is active
    if (this.pollHandle !== null) {
      void this.startPolling(normalizeFps(this.state.fps))
    }
    return newState
  }

  /**
   * The single user-input door. Observe mode DROPS the event without touching the
   * transport; Take Over forwards it and reports what the adapter did.
   */
  async sendInput(event: DesktopViewInputEvent): Promise<DesktopViewSendInputResult> {
    if (this.disposed) return { ok: false, reason: 'torn-down' }
    if (!this.transport) return { ok: false, reason: 'no-transport' }
    if (!shouldForwardUserInput(this.state)) return { ok: false, reason: 'observe' }
    try {
      const res = await this.transport.sendInput(event)
      if (res === false) return { ok: false, reason: 'rejected' }
      // Immediate post-input visual feedback: debounced ~40ms pump frame after successful input (except mouse-move)
      if (
        this.pollHandle !== null &&
        event.type !== 'mouse-move' &&
        this.pumpingGen !== this.transportGen
      ) {
        this.scheduleImmediateFrame()
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Schedule an immediate frame update ~40ms after input (debounced). */
  private scheduleImmediateFrame(): void {
    if (this.immediateFrameHandle !== null) {
      this.timer.clearInterval(this.immediateFrameHandle)
    }
    this.immediateFrameHandle = this.timer.setInterval(() => {
      const handle = this.immediateFrameHandle
      this.immediateFrameHandle = null
      if (handle !== null) this.timer.clearInterval(handle)
      void this.pumpFrame()
    }, 40)
  }

  /** Address bar / back / forward / reload / home — a browsable adapter only. */
  async navigate(op: DesktopViewBrowserOp, url?: string): Promise<DesktopViewState> {
    if (this.disposed || !this.transport || !this.transport.navigate) return this.getState()
    if (!this.isLive()) return this.getState()
    const target = (url ?? '').trim()
    if (op === 'go' && target.length === 0) return this.getState()
    const res = await this.transport.navigate(op === 'go' ? target : url ?? '', op)
    if (res === false) return this.getState()
    const updatedState = this.setState({ browserUrl: target.length > 0 ? target : this.state.browserUrl })
    // Immediate post-navigation visual feedback: only in takeover mode (debounced for others)
    if (this.pollHandle !== null && this.pumpingGen !== this.transportGen && this.state.status === 'takeover') {
      void this.pumpFrame()
    }
    return updatedState
  }

  private startPolling(overrideFps?: number): void {
    this.stopPolling()
    const fps = overrideFps !== undefined ? overrideFps : normalizeFps(this.state.fps)
    const intervalMs = Math.round(1000 / fps)
    this.pollHandle = this.timer.setInterval(() => {
      void this.pumpFrame()
    }, intervalMs)
    // A Node timer must never keep the process alive (Electron's main process does
    // not care; a plain-node selfcheck does).
    const handle = this.pollHandle as unknown as { unref?: () => void } | null
    if (handle && typeof handle.unref === 'function') handle.unref()
  }

  private stopPolling(): void {
    if (this.pollHandle === null) return
    this.timer.clearInterval(this.pollHandle)
    this.pollHandle = null
    // Cancel any pending immediate frame
    if (this.immediateFrameHandle !== null) {
      this.timer.clearInterval(this.immediateFrameHandle)
      this.immediateFrameHandle = null
    }
  }

  /** One capture attempt; publishes the frame. Safe to call from tests (no timer needed). */
  async pumpFrame(): Promise<DesktopViewFrame | null> {
    const gen = this.transportGen
    const transport = this.transport
    const status = this.state.status
    if (this.pumpingGen === gen || this.disposed || !transport) return null
    if (status !== 'connecting' && status !== 'observing' && status !== 'takeover') return null
    this.pumpingGen = gen
    try {
      const frame = await transport.captureFrame({ width: this.state.width, height: this.state.height })
      // Stale frame from previous tab MUST NOT touch state or listeners!
      if (this.disposed || gen !== this.transportGen || this.state.status === 'disconnected') return null
      if (!frame) {
        // Even without a frame, sync browserUrl/nav state from surface()
        const surface = transport.surface()
        if (surface) {
          const updatedState = {
            ...this.state,
            ...(surface.browserUrl !== undefined ? { browserUrl: surface.browserUrl } : {}),
            ...(surface.canGoBack !== undefined ? { canGoBack: surface.canGoBack } : {}),
            ...(surface.canGoForward !== undefined ? { canGoForward: surface.canGoForward } : {}),
            ...(surface.browserTitle !== undefined ? { browserTitle: surface.browserTitle } : {}),
          }
          if (updatedState.browserUrl !== this.state.browserUrl ||
              updatedState.canGoBack !== this.state.canGoBack ||
              updatedState.canGoForward !== this.state.canGoForward ||
              updatedState.browserTitle !== this.state.browserTitle) {
            this.state = updatedState
            this.emitState()
          }
        }
        return null
      }
      this.frame = frame
      // Sync live browser URL/nav state on every frame
      const surface = transport.surface()
      const mergedState = {
        ...this.state,
        lastFrameAt: typeof frame.timestamp === 'number' ? frame.timestamp : this.now(),
        width: frame.width > 0 ? frame.width : this.state.width,
        height: frame.height > 0 ? frame.height : this.state.height,
        ...(surface?.browserUrl !== undefined ? { browserUrl: surface.browserUrl } : {}),
        ...(surface?.canGoBack !== undefined ? { canGoBack: surface.canGoBack } : {}),
        ...(surface?.canGoForward !== undefined ? { canGoForward: surface.canGoForward } : {}),
        ...(surface?.browserTitle !== undefined ? { browserTitle: surface.browserTitle } : {}),
      }
      this.state = mergedState
      this.emitState()
      for (const l of [...this.listeners]) l.onFrame?.(frame)
      return frame
    } catch (err) {
      // A failing capture from an unmounted previous tab MUST NEVER disconnect the newly mounted tab!
      if (!this.disposed && gen === this.transportGen) this.handleDisconnect(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      if (this.pumpingGen === gen) this.pumpingGen = null
    }
  }

  /** End the view that belongs to `sessionId` (a different chat's view is left alone). */
  async teardownSession(sessionId?: string | null): Promise<boolean> {
    // Only THAT chat's view ends. `null`/`undefined` = the active view (teardown by id is
    // the app-quit path, teardown with no id is "whatever is showing").
    if (sessionId !== undefined && sessionId !== null) {
      if (this.state.sessionId !== null && this.state.sessionId !== sessionId) return false
    }
    const transport = this.transport
    this.stopPolling()
    this.releaseTakeoverGate()
    this.transportGen++
    this.transport = null
    this.lastConnect = null
    this.frame = null
    this.setState({ status: 'disconnected', controlOwner: 'none', sessionId: null, error: 'session closed' })
    if (transport?.dispose) {
      try {
        await transport.dispose()
      } catch {
        // adapter teardown is best-effort: the state above is the contract.
      }
    }
    return true
  }

  /** App quit / window close / renderer gone. Idempotent; releases the gate GLOBALLY. */
  async teardownAll(): Promise<void> {
    const transport = this.transport
    this.stopPolling()
    this.holdsTakeoverGate = false
    this.takeoverGate.setUserTakeoverActive(false)
    this.transportGen++
    this.transport = null
    this.lastConnect = null
    this.frame = null
    this.disposed = true
    this.state = initialDesktopViewState()
    this.emitState()
    this.listeners.clear()
    if (transport?.dispose) {
      try {
        await transport.dispose()
      } catch {
        // best-effort
      }
    }
  }
}
