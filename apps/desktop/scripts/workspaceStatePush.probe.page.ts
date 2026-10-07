/**
 * workspaceStatePush.probe.page.ts — RENDERER half of the push-rate probe.
 *
 * Reproduces the workspace-mirror effect pattern in a real Chromium renderer,
 * with the REAL `applyWorkspaceState` gate (bundled from the shipped module), and
 * counts how many IPC round-trips one `probe:state` push triggers.
 *
 * Modes (mode = which of the two fixes is in play):
 *   fixed          — effect deps stable (dispatchRef) + real idempotence gate.
 *   unstable-gate  — deps on `dispatch` (the regression) + real gate.
 *   unstable-nogate— deps on `dispatch` + always-new map  = the reported storm.
 *
 * Only `unstable-nogate` may loop; the other two must stop after ≤2 rounds. If
 * the real gate is reverted to always build a new object, `unstable-gate` loops
 * too and the probe goes red (see workspaceStatePush.probe.ts).
 *
 * Bundled to an IIFE and inlined into a `<script>` by the Electron probe; it talks
 * to main through `window.require('electron').ipcRenderer` (nodeIntegration on).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { applyWorkspaceState } from '../src/renderer/src/state/workspaceMirror'

const req: ((id: string) => any) | undefined = (window as any).require
const ipcRenderer = req!('electron').ipcRenderer

/** The broken merge: every push yields a brand-new object (the pre-fix reducer). */
function alwaysNew(prev: any, a: any): any {
  const prior = prev?.[a.root]
  const next: any = { status: a.status ?? prior?.status ?? 'starting' }
  if (a.port !== undefined) next.port = a.port
  if (a.url !== undefined) next.url = a.url
  if (a.tabId !== undefined) next.tabId = a.tabId
  return { ...(prev ?? {}), [a.root]: next }
}

function run(mode: string, ms: number): Promise<{ openCalls: number; renders: number }> {
  return new Promise((resolve) => {
    const gate: (p: any, a: any) => any =
      mode === 'unstable-nogate' ? alwaysNew : (applyWorkspaceState as any)
    const unstable = mode !== 'fixed'
    let workspaces: any
    let openCalls = 0
    let renders = 0
    let stopped = false
    let cleanup: (() => void) | null = null

    // One "effect": subscribe, then issue the IPC that makes main push state back.
    const effect = (): void => {
      if (cleanup) cleanup()
      const listener = (_e: unknown, next: any): void => {
        if (stopped) return
        const before = workspaces
        const after = gate(workspaces, { root: 'R', ...next })
        if (after === before) return // idempotence gate: no state change → no render
        workspaces = after
        renders++
        if (unstable) effect() // deps on `dispatch`: every render re-fires the effect
      }
      ipcRenderer.on('probe:state', listener)
      cleanup = () => ipcRenderer.removeListener('probe:state', listener)
      openCalls++
      void ipcRenderer.invoke('probe:open')
    }

    effect()
    window.setTimeout(() => {
      stopped = true
      cleanup?.()
      resolve({ openCalls, renders })
    }, ms)
  })
}

;(window as any).__run = run
