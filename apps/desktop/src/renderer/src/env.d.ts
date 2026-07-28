/// <reference types="vite/client" />

interface Window {
  api: {
automationPing: () => Promise<unknown>
    // Mouse
    automationMoveTo: (x: number, y: number) => Promise<unknown>
    automationMoveR: (rx: number, ry: number) => Promise<unknown>
    automationLeftClick: () => Promise<unknown>
    automationLeftDown: () => Promise<unknown>
    automationLeftUp: () => Promise<unknown>
    automationRightClick: () => Promise<unknown>
    automationRightDown: () => Promise<unknown>
    automationRightUp: () => Promise<unknown>
    automationMiddleClick: () => Promise<unknown>
    automationWheelUp: () => Promise<unknown>
    automationWheelDown: () => Promise<unknown>
    // Keyboard
    automationKeyPress: (vk: number) => Promise<unknown>
    automationKeyDown: (vk: number) => Promise<unknown>
    automationKeyUp: (vk: number) => Promise<unknown>
    // Capture
    automationCapture: (x1: number, y1: number, x2: number, y2: number, file: string) => Promise<unknown>
    // Color
    automationGetColor: (x: number, y: number) => Promise<unknown>
    automationFindPic: (
      x1: number, y1: number, x2: number, y2: number,
      picName: string, deltaColor?: string, sim?: number
    ) => Promise<unknown>
    automationFindColor: (
      x1: number, y1: number, x2: number, y2: number,
      color: string, sim?: number
    ) => Promise<unknown>
    automationCmpColor: (x: number, y: number, color: string, sim?: number) => Promise<unknown>
    // Window
    automationBindWindow: (
      hwnd: number,
      display?: string,
      mouse?: string,
      keypad?: string,
      mode?: number
    ) => Promise<unknown>
    automationUnBindWindow: () => Promise<unknown>
    automationIsBind: (hwnd: number) => Promise<unknown>
    automationFindWindow: (
      className: string | null,
      title: string | null
    ) => Promise<unknown>
    automationGetWindowTitle: (hwnd: number) => Promise<unknown>
    automationGetClientRect: (hwnd: number) => Promise<unknown>
    automationGetMousePointWindow: () => Promise<unknown>
    // Script filesystem
    scriptList: (kind: 'generate' | 'command') => Promise<unknown>
    scriptRead: (kind: 'generate' | 'command', name: string) => Promise<unknown>
    scriptWrite: (kind: 'generate' | 'command', name: string, content: string) => Promise<unknown>
    // DSL runner
    dslRun: (params: { kind: 'generate' | 'command'; name: string } | { lines: string[] }) => Promise<unknown>
    dslStop: () => Promise<unknown>
    dslPause: () => Promise<unknown>
    dslResume: () => Promise<unknown>
    onDslLog: (cb: (msg: string) => void) => (() => void)
    // Tools
    toolsList: () => Promise<unknown>
    toolsInvoke: (name: string, args?: unknown) => Promise<unknown>
    // Agent
    agentRun: (params: { sessionId: string; goal?: string; steps?: { name: string; args?: unknown }[] }) => Promise<unknown>
    agentCancel: (params: { sessionId: string }) => Promise<unknown>
    agentSubscribe: (params: { sessionId: string }) => Promise<unknown>
    onAgentLog: (cb: (payload: unknown) => void) => (() => void)
  }
}
