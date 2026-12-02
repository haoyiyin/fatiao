/**
 * desktopView/ipcMain.ts — Issue #254: main-process wiring for the right-sidebar
 * desktop view (Observe by default, Take Over / Hand Back, reconnectable disconnect).
 *
 * Split so the gate stays plain-node:
 *   - `./controller.ts` — pure state machine, injectable transport, no electron.
 *   - this file — the electron ADAPTERS behind that seam (desktopCapturer for the
 *     screen, `Page.captureScreenshot` + `Input.dispatch*` for the agent's browser
 *     tab) and the zod-schemed `desktopView:*` handlers plus the state/frame pushes.
 *     Electron is only touched inside those adapters, so the handlers can be driven
 *     on plain node through `registerDesktopViewHandlers` + a fake bridge.
 *
 * Channels (renderer -> main):
 *   desktopView:getState   connect   disconnect   reconnect   takeOver   handBack
 *   desktopView:sendInput  navigate  browserGo    openBrowser closeBrowser
 */
import { z } from 'zod'
import {
  DesktopViewController,
  normalizeFps,
  normalizeViewport,
  type DesktopViewFrame,
  type DesktopViewInputEvent,
  type DesktopViewState,
} from './controller'
import { unavailableStatus, type ContainerDesktopStatus } from './containerDesktop'

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; zod?: boolean }
type Result<T> = Ok<T> | Err

/** Everything the handlers need from the world. Electron lives behind these two. */
export type DesktopViewBridge = {
  /** Main -> renderer push (`desktopView:state` / `desktopView:frame`). */
  send: (channel: string, payload: unknown) => void
  /** Session delete / app quit: stop the view so no frame timer or parked agent outlives it. */
  closeSessions: (sessionIds?: string[]) => { closed: string[] }
  /** True when the window can still receive pushes (a destroyed window must not be held). */
  isOpen: () => boolean
  /** The Electron half; `null` = observe-only host (no capture/input adapter on this platform). */
  host: DesktopViewHost | null
}

/** The Electron half: it may import electron; the bridge above may not. */
export type DesktopViewHost = {
  /** `source` is `'desktop'` (default) or `'browser:<tabId>'`. */
  createTransport: (source: string) => import('./controller').DesktopViewTransport | null
  /**
   * #273: the containerized Linux desktop (Docker + Xvnc + noVNC). Optional: a host
   * without Docker support omits it and the panel falls back to the off-screen mirror.
   */
  container?: DesktopViewContainerHost
  /** Clipboard access for IPC handlers. */
  clipboard?: { read: () => Promise<string>; write: (text: string) => void }
}

/** Hooks the panel drives to give the Linux desktop a lifecycle (`containerDesktop.ts`). */
export type DesktopViewContainerHost = {
  status: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  start: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  stop: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  removeBotData?: (botId: string) => Promise<void>
}

export const DESKTOP_VIEW_SOURCE_REGEX = /^(desktop|virtual-desktop|browser:[A-Za-z0-9._-]{1,64})$/

// ── Schemas (one per channel; the renderer's env.d.ts types mirror these) ──

const sourceField = z.string().optional()
const ConnectSchema = z.object({
  sessionId: z.string().min(1).max(128).optional(),
  source: sourceField,
  fps: z.number().int().min(1).max(30).optional(),
})
const SessionSchema = z.object({
  sessionId: z.string().min(1).max(128).optional(),
  botId: z.string().min(1).max(128).optional(),
})
const NavigateSchema = z.object({ url: z.string().min(1).max(2048) })
const BrowserOpSchema = z.object({ op: z.enum(['back', 'forward', 'reload', 'home']) })
const OpenBrowserSchema = z.object({ url: z.string().min(1).max(2048).optional() })

/** A real desktop is < 16k DIP wide; anything past this is a probe, not a pointer. */
const COORD_MAX = 16_384

const modifiers = z
  .object({
    alt: z.boolean().optional(),
    ctrl: z.boolean().optional(),
    meta: z.boolean().optional(),
    shift: z.boolean().optional(),
  })
  .optional()
const button = z.enum(['left', 'right', 'middle']).optional()
const x = z.number().min(-COORD_MAX).max(COORD_MAX)
const y = z.number().min(-COORD_MAX).max(COORD_MAX)

const keyName = z.string().min(1).max(64)

const clickCount = z.number().int().min(1).max(4).optional()
const InputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('mouse-move'), x, y, buttons: z.number().int().min(0).max(31).optional() }),
  z.object({ type: z.literal('mouse-down'), x, y, button, clickCount }),
  z.object({ type: z.literal('mouse-up'), x, y, button, clickCount }),
  z.object({ type: z.literal('click'), x, y, button, clickCount }),
  z.object({
    type: z.literal('wheel'),
    x,
    y,
    deltaX: z.number().min(-10_000).max(10_000).optional(),
    deltaY: z.number().min(-10_000).max(10_000).optional(),
  }),
  z.object({ type: z.literal('key-down'), key: keyName, code: keyName.optional(), modifiers }),
  z.object({ type: z.literal('key-up'), key: keyName, code: keyName.optional(), modifiers }),
  z.object({ type: z.literal('key-press'), key: keyName, code: keyName.optional(), modifiers }),
  z.object({ type: z.literal('text-input'), text: z.string().min(1).max(10_000) }),
  z.object({ type: z.literal('clipboard-cut') }),
  z.object({ type: z.literal('clipboard-paste'), text: z.string().max(1_000_000).optional() }),
  z.object({ type: z.literal('clipboard-copy'), text: z.string().max(1_000_000).optional() }),
])

// ── Handler table (pure: the caller supplies the IPC face and the bridge) ──

export type DesktopViewChannels = {
  getState: 'desktopView:getState'
  connect: 'desktopView:connect'
  disconnect: 'desktopView:disconnect'
  reconnect: 'desktopView:reconnect'
  takeOver: 'desktopView:takeOver'
  handBack: 'desktopView:handBack'
  sendInput: 'desktopView:sendInput'
  navigate: 'desktopView:navigate'
  browserGo: 'desktopView:browserGo'
  openBrowser: 'desktopView:openBrowser'
  closeBrowser: 'desktopView:closeBrowser'
  containerStatus: 'desktopView:containerStatus'
  containerStart: 'desktopView:containerStart'
  containerStop: 'desktopView:containerStop'
  clipboardRead: 'desktopView:clipboardRead'
  clipboardWrite: 'desktopView:clipboardWrite'
  statePush: 'desktopView:state'
  framePush: 'desktopView:frame'
}

export const DESKTOP_VIEW_CHANNELS: DesktopViewChannels = {
  getState: 'desktopView:getState',
  connect: 'desktopView:connect',
  disconnect: 'desktopView:disconnect',
  reconnect: 'desktopView:reconnect',
  takeOver: 'desktopView:takeOver',
  handBack: 'desktopView:handBack',
  sendInput: 'desktopView:sendInput',
  navigate: 'desktopView:navigate',
  browserGo: 'desktopView:browserGo',
  openBrowser: 'desktopView:openBrowser',
  closeBrowser: 'desktopView:closeBrowser',
  containerStatus: 'desktopView:containerStatus',
  containerStart: 'desktopView:containerStart',
  containerStop: 'desktopView:containerStop',
  clipboardRead: 'desktopView:clipboardRead',
  clipboardWrite: 'desktopView:clipboardWrite',
  statePush: 'desktopView:state',
  framePush: 'desktopView:frame',
}

const C = DESKTOP_VIEW_CHANNELS

const ok = <T>(value: T): Ok<T> => ({ ok: true, value })

/** The single live view (or null). Created by controllerFor, cleared by teardown. */
let controller: DesktopViewController | null = null
/** Last requested adapter source, so reconnect can re-create the transport teardown dropped. */
let lastSource = 'desktop'

function controllerFor(getBridge: () => DesktopViewBridge): DesktopViewController {
  if (!controller) {
    controller = new DesktopViewController()
    controller.subscribe({
      onState: (next) => getBridge().send(C.statePush, next),
      onFrame: (next) => {
        const b = getBridge()
        // A frame for a destroyed window is a leak: drop the view instead of pushing.
        if (!b.isOpen()) {
          void controller?.teardownAll()
          return
        }
        b.send(C.framePush, next)
      },
    })
  }
  return controller
}

function parse<T>(schema: z.ZodType<T>, payload: unknown): T | Err {
  const res = schema.safeParse(payload ?? {})
  if (res.success) return res.data
  const message = res.error.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; ')
  return { ok: false, message, zod: true }
}

/** IPC face the handlers are registered on (Electron's `ipcMain` satisfies it). */
export type DesktopViewIpcFace = {
  handle: (channel: string, fn: (evt: unknown, payload: unknown) => unknown) => void
}

function toErr(err: unknown): Err {
  return { ok: false, message: err instanceof Error ? err.message : String(err) }
}

async function withTransport(
  getBridge: () => DesktopViewBridge,
  source: string,
): Promise<Result<DesktopViewController>> {
  const bridge = getBridge()
  const ctrl = controllerFor(getBridge)
  const current = ctrl.getTransport()
  // A source switch (desktop <-> browser:<tab>) must swap the adapter, not keep
  // driving the previous surface just because one is already installed.
  if (!current || (current.source !== undefined && current.source !== source)) {
    const transport = bridge.host?.createTransport(source) ?? null
    if (!transport) return { ok: false, message: `desktop view transport unavailable for ${source}` }
    ctrl.setTransport(transport)
  }
  lastSource = source
  return { ok: true, value: ctrl }
}

/**
 * Register every `desktopView:*` handler. `getBridge` is read per call so a window
 * rebuild (macOS re-activate) never leaves handlers pointing at a destroyed webContents.
 */
export function registerDesktopViewHandlers(
  ipc: DesktopViewIpcFace,
  getBridge: () => DesktopViewBridge,
): void {
  ipc.handle(C.getState, () => ok(controllerFor(getBridge).getState()))

  ipc.handle(C.connect, async (_evt, payload) => {
    const parsed = parse(ConnectSchema, payload)
    if ('ok' in parsed) return parsed
    const source = parsed.source ?? 'desktop'
    if (!DESKTOP_VIEW_SOURCE_REGEX.test(source)) {
      return { ok: false, message: `invalid desktop view source: ${source}`, zod: true } satisfies Err
    }
    const ready = await withTransport(getBridge, source)
    if (!ready.ok) return ready
    try {
      return ok(await ready.value.connect({ sessionId: parsed.sessionId ?? null, fps: parsed.fps }))
    } catch (err) {
      return toErr(err)
    }
  })

  ipc.handle(C.disconnect, async (_evt, payload) => {
    const parsed = parse(SessionSchema, payload)
    if ('ok' in parsed) return parsed
    const ctrl = controllerFor(getBridge)
    // Session-scoped close from the session store (conversation deleted) vs. the panel's ×.
    if (parsed.sessionId) await ctrl.teardownSession(parsed.sessionId)
    else ctrl.disconnect()
    return ok(ctrl.getState())
  })

  ipc.handle(C.reconnect, async (_evt, payload) => {
    const parsed = parse(SessionSchema, payload)
    if ('ok' in parsed) return parsed
    try {
      // teardownSession (and the panel's disconnect + session delete path) drops the
      // adapter; re-attach the last source before replaying the last connect options.
      const ready = await withTransport(getBridge, lastSource)
      if (!ready.ok) return ready
      return ok(await ready.value.reconnect())
    } catch (err) {
      return toErr(err)
    }
  })

  ipc.handle(C.takeOver, () => ok(controllerFor(getBridge).takeOver()))

  ipc.handle(C.handBack, () => ok(controllerFor(getBridge).handBack()))

  ipc.handle(C.sendInput, async (_evt, payload) => {
    const parsed = parse(InputSchema, payload)
    if ('ok' in parsed) return parsed
    return ok(await controllerFor(getBridge).sendInput(parsed))
  })

  ipc.handle(C.navigate, async (_evt, payload) => {
    const parsed = parse(NavigateSchema, payload)
    if ('ok' in parsed) return parsed
    return ok(await controllerFor(getBridge).navigate('go', parsed.url))
  })

  ipc.handle(C.browserGo, async (_evt, payload) => {
    const parsed = parse(BrowserOpSchema, payload)
    if ('ok' in parsed) return parsed
    return ok(await controllerFor(getBridge).navigate(parsed.op))
  })

  // The desktop browser is a second surface behind the same seam: `connect` with
  // `source:'browser:active'` swaps the adapter, `closeBrowser` drops it.
  ipc.handle(C.openBrowser, async (_evt, payload) => {
    const parsed = parse(OpenBrowserSchema, payload)
    if ('ok' in parsed) return parsed
    const transport = getBridge().host?.createTransport('browser:active') ?? null
    if (!transport) return { ok: false, message: 'desktop browser is unavailable' } satisfies Err
    const ctrl = controllerFor(getBridge)
    ctrl.setTransport(transport)
    lastSource = 'browser:active'
    // #254: attach alone leaves `status:'disconnected'` (no capture, no frame timer), so
    // the panel answered `observing` never. Connect first — `navigate` needs a live view.
    try {
      await ctrl.connect()
    } catch (err) {
      return toErr(err)
    }
    if (parsed.url) await ctrl.navigate('go', parsed.url)
    return ok(ctrl.getState())
  })

  ipc.handle(C.closeBrowser, async () => {
    const ctrl = controllerFor(getBridge)
    await ctrl.teardownSession(ctrl.getState().sessionId)
    lastSource = 'desktop'
    return ok(ctrl.getState())
  })

  // ── #273: containerized Linux desktop lifecycle ──
  // The panel owns WHEN; the host owns HOW (docker argv, loopback-only port). Every
  // answer is a STATUS (never a throw), so "Docker is not installed" is a card in the
  // panel, not an error dialog. `sessionId` scopes the container (one desktop per chat).
  // #273: no container host in this build ⇒ `unsupported`, so the card says exactly that
  // instead of "Docker is missing" (which would send the user hunting for docker).
  const containerUnavailable: ContainerDesktopStatus = {
    ...unavailableStatus('the containerized Linux desktop is unavailable in this build'),
    reasonCode: 'unsupported',
  }

  ipc.handle(C.containerStatus, async (_evt, payload) => {
    const parsed = parse(SessionSchema, payload)
    if ('ok' in parsed) return parsed
    const host = getBridge().host?.container
    if (!host) return ok(containerUnavailable)
    try {
      // Use botId if provided, fallback to sessionId for backward compatibility
      const botId = parsed.botId ?? parsed.sessionId
      return ok(await host.status(botId ?? null))
    } catch (err) {
      return ok(unavailableStatus(toErr(err).message))
    }
  })

  ipc.handle(C.containerStart, async (_evt, payload) => {
    const parsed = parse(SessionSchema, payload)
    if ('ok' in parsed) return parsed
    const host = getBridge().host?.container
    if (!host) return ok(containerUnavailable)
    try {
      // Use botId if provided, fallback to sessionId for backward compatibility
      const botId = parsed.botId ?? parsed.sessionId
      return ok(await host.start(botId ?? null))
    } catch (err) {
      return ok(unavailableStatus(toErr(err).message))
    }
  })

  ipc.handle(C.containerStop, async (_evt, payload) => {
    const parsed = parse(SessionSchema, payload)
    if ('ok' in parsed) return parsed
    const host = getBridge().host?.container
    if (!host) return ok(containerUnavailable)
    try {
      // Use botId if provided, fallback to sessionId for backward compatibility
      const botId = parsed.botId ?? parsed.sessionId
      return ok(await host.stop(botId ?? null))
    } catch (err) {
      return ok(unavailableStatus(toErr(err).message))
    }
  })
  ipc.handle(C.clipboardRead, async () => {
    const host = getBridge().host
    if (!host?.clipboard) return { ok: false, message: 'no clipboard host available' }
    try {
      const text = await host.clipboard.read()
      return ok(text)
    } catch (err) {
      return { ok: false, message: toErr(err).message }
    }
  })
  ipc.handle(C.clipboardWrite, async (_evt, payload) => {
    const parsed = z.object({ text: z.string().max(1_000_000) }).safeParse(payload)
    if (!parsed.success) return { ok: false, message: 'invalid payload' }
    const host = getBridge().host
    if (!host?.clipboard) return { ok: false, message: 'no clipboard host available' }
    try {
      host.clipboard.write(parsed.data.text)
      return ok(undefined)
    } catch (err) {
      return { ok: false, message: toErr(err).message }
    }
  })
}

/**
 * Quit / window-close / session-delete teardown. Idempotent; always releases the
 * agent's parked GUI input even if the capture adapter throws on dispose.
 */
export async function disposeDesktopView(sessionIds?: string[]): Promise<void> {
  const ctrl = controller
  controller = null
  if (!ctrl) return
  if (sessionIds && sessionIds.length > 0) {
    for (const id of sessionIds) await ctrl.teardownSession(id)
    return
  }
  lastSource = 'desktop'
  await ctrl.teardownAll()
}
