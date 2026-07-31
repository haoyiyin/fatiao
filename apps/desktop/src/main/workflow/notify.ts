import type { BrowserWindow } from 'electron'

let getMainWindow: (() => BrowserWindow | null) | null = null

export function setWorkflowNotifyWindow(fn: () => BrowserWindow | null): void {
  getMainWindow = fn
}

export function broadcastWorkflowChanged(payload: {
  workflowId: string
  sessionId?: string | null
}): void {
  const wnd = getMainWindow?.()
  if (wnd && !wnd.isDestroyed()) {
    wnd.webContents.send('workflow:changed', payload)
  }
}
