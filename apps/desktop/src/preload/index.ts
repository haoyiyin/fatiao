import { contextBridge, ipcRenderer } from 'electron'

// Expose only typed allowlist — no unrestricted ipcRenderer.invoke surface.
const api = {
  // ── Automation ──
  automationPing: (): Promise<unknown> => ipcRenderer.invoke('automation:ping'),

  // Mouse
  automationMoveTo: (x: number, y: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:moveTo', { x, y }),
  automationMoveR: (rx: number, ry: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:moveR', { rx, ry }),
  automationLeftClick: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:leftClick'),
  automationLeftDown: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:leftDown'),
  automationLeftUp: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:leftUp'),
  automationRightClick: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:rightClick'),
  automationRightDown: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:rightDown'),
  automationRightUp: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:rightUp'),
  automationMiddleClick: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:middleClick'),
  automationWheelUp: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:wheelUp'),
  automationWheelDown: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:wheelDown'),

  // Keyboard
  automationKeyPress: (vk: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:keyPress', { vk }),
  automationKeyDown: (vk: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:keyDown', { vk }),
  automationKeyUp: (vk: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:keyUp', { vk }),

  // Capture
  automationCapture: (x1: number, y1: number, x2: number, y2: number, file: string): Promise<unknown> =>
    ipcRenderer.invoke('automation:capture', { x1, y1, x2, y2, file }),

  // Color
  automationGetColor: (x: number, y: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:getColor', { x, y }),

  automationFindPic: (
    x1: number, y1: number, x2: number, y2: number,
    picName: string, deltaColor?: string, sim?: number
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:findPic', {
      x1, y1, x2, y2, pic_name: picName, delta_color: deltaColor, sim
    }),

  automationFindColor: (
    x1: number, y1: number, x2: number, y2: number,
    color: string, sim?: number
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:findColor', { x1, y1, x2, y2, color, sim }),

  automationCmpColor: (
    x: number, y: number, color: string, sim?: number
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:cmpColor', { x, y, color, sim }),

  // Window
  automationBindWindow: (
    hwnd: number,
    display?: string,
    mouse?: string,
    keypad?: string,
    mode?: number
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:bindWindow', { hwnd, display, mouse, keypad, mode }),
  automationUnBindWindow: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:unBindWindow'),
  automationIsBind: (hwnd: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:isBind', { hwnd }),
  automationFindWindow: (
    className: string | null,
    title: string | null
  ): Promise<unknown> =>
    ipcRenderer.invoke('automation:findWindow', { class_name: className, title }),
  automationGetWindowTitle: (hwnd: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:getWindowTitle', { hwnd }),
  automationGetClientRect: (hwnd: number): Promise<unknown> =>
    ipcRenderer.invoke('automation:getClientRect', { hwnd }),
  automationGetMousePointWindow: (): Promise<unknown> =>
    ipcRenderer.invoke('automation:getMousePointWindow'),

  // ── Script filesystem ──
  scriptList: (kind: 'generate' | 'command'): Promise<unknown> =>
    ipcRenderer.invoke('script:list', { kind }),
  scriptRead: (kind: 'generate' | 'command', name: string): Promise<unknown> =>
    ipcRenderer.invoke('script:read', { kind, name }),
  scriptWrite: (kind: 'generate' | 'command', name: string, content: string): Promise<unknown> =>
    ipcRenderer.invoke('script:write', { kind, name, content }),

  // ── DSL runner ──
  dslRun: (params: { kind: 'generate' | 'command'; name: string } | { lines: string[] }): Promise<unknown> =>
    ipcRenderer.invoke('dsl:run', params),
  dslStop: (): Promise<unknown> => ipcRenderer.invoke('dsl:stop'),
  dslPause: (): Promise<unknown> => ipcRenderer.invoke('dsl:pause'),
  dslResume: (): Promise<unknown> => ipcRenderer.invoke('dsl:resume'),
  onDslLog: (cb: (msg: string) => void): (() => void) => {
    const handler = (_e: unknown, data: { message: string }) => cb(data.message)
    ipcRenderer.on('dsl:log', handler)
    return () => { ipcRenderer.removeListener('dsl:log', handler) }
  },

  // ── Tools ──
  toolsList: (): Promise<unknown> => ipcRenderer.invoke('tools:list'),
  toolsInvoke: (name: string, args?: unknown): Promise<unknown> =>
    ipcRenderer.invoke('tools:invoke', { name, args: args ?? {} }),

  // ── Agent ──
  agentRun: (params: { sessionId: string; goal?: string; steps?: { name: string; args?: unknown }[] }): Promise<unknown> =>
    ipcRenderer.invoke('agent:run', params),
  agentCancel: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:cancel', params),
  agentSubscribe: (params: { sessionId: string }): Promise<unknown> =>
    ipcRenderer.invoke('agent:subscribe', params),
  onAgentLog: (cb: (payload: unknown) => void): (() => void) => {
    const handler = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('agent:log', handler)
    return () => { ipcRenderer.removeListener('agent:log', handler) }
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-expect-error fallback for non-isolated (won't happen with contextIsolation:true)
  window.api = api
}
