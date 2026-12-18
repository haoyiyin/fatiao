/**
 * Main-side host that spawns the x64 Steam helper child and speaks JSONL RPC.
 *
 * The arm64 Windows main process cannot load steamworks.js (win32-x64
 * native), so it lazily spawns a separate x64 Electron running steamHelper.js
 * under ELECTRON_RUN_AS_NODE=1 and correlates request/response frames by id
 * (see protocol.ts). Main process only — never exposed to preload/renderer.
 *
 * Step 2 only: host + spawn + RPC lives here. The real workshop call-site
 * rewiring (index.ts / workshopIpc) lands in Step 3.
 */
import { spawn, type ChildProcess } from 'child_process'
import { app } from 'electron'
import {
  readLoop,
  writeFrame,
  isReady,
  isFatal,
  isEvent,
  type SteamHelperFrame,
  type SteamHelperResponseOk,
  type SteamHelperResponseErr
} from './protocol'
import { resolveSteamHelperPaths, type SteamHelperPaths } from './resolveHelperPaths'
import { logSteamDiagnostic } from '../steamClient'

// The helper is an x64 Electron running under ARM64 emulation: its cold start
// is seconds, not milliseconds. 10s timed out on a slow machine and the single
// auto-respawn then left Steam dead for the whole session.
const READY_TIMEOUT_MS = 30_000
const DEFAULT_CALL_TIMEOUT_MS = 30_000

export const E_STEAM_HELPER_TIMEOUT = 'E_STEAM_HELPER_TIMEOUT'
export const E_STEAM_HELPER_MISSING = 'E_STEAM_HELPER_MISSING'
export const E_STEAM_HELPER_CRASHED = 'E_STEAM_HELPER_CRASHED'

export interface SteamHelperError {
  code: string
  message?: string
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (err: SteamHelperError) => void
  timer: NodeJS.Timeout
}

function makeErr(code: string, message?: string): SteamHelperError {
  return message ? { code, message } : { code }
}

class SteamHelperHost {
  private child: ChildProcess | null = null
  private ready = false
  private spawning: Promise<void> | null = null
  private spawnResolve: (() => void) | null = null
  private spawnReject: ((err: SteamHelperError) => void) | null = null
  private readonly pending = new Map<number, Pending>()
  private readonly eventListeners = new Set<(event: string, payload: unknown) => void>()
  private nextId = 1
  private crashed = false
  private autoRespawnUsed = false
  private disposed = false
  private stderrTail = ''
  private missingError: SteamHelperError | null = null

  /**
   * Lazily spawn + wait for the ready frame; resolves once the child is
   * usable. A single automatic respawn is armed after a crash and spent on the
   * following call (see handleCrash / startSpawn).
   */
  private ensureSpawned(): Promise<void> {
    if (this.disposed) return Promise.reject(makeErr(E_STEAM_HELPER_CRASHED, 'host disposed'))
    if (this.missingError) return Promise.reject(this.missingError)
    if (this.ready && this.child && !this.child.killed) return Promise.resolve()
    if (this.spawning) return this.spawning
    // No live child, no in-flight spawn: start one, unless the single
    // post-crash auto-respawn has already been spent.
    if (this.child === null && this.crashed && this.autoRespawnUsed) {
      return Promise.reject(makeErr(E_STEAM_HELPER_CRASHED, 'helper crashed; respawn exhausted'))
    }
    return this.startSpawn()
  }

  private startSpawn(): Promise<void> {
    const paths: SteamHelperPaths = resolveSteamHelperPaths()
    if (paths.mode === 'unsupported' || !paths.electronExe || !paths.helperScript) {
      this.missingError = makeErr(
        E_STEAM_HELPER_MISSING,
        `steam helper unavailable: mode=${paths.mode} electronExe=${paths.electronExe ?? 'null'} helperScript=${paths.helperScript ?? 'null'} dllOk=${paths.dllOk} appidOk=${paths.appidOk}`
      )
      logSteamDiagnostic(`helper unavailable: ${this.missingError.message}`)
      return Promise.reject(this.missingError)
    }

    // The respawn budget is consumed the moment we (re)spawn after a crash.
    if (this.crashed) this.autoRespawnUsed = true

    this.spawning = new Promise<void>((resolve, reject) => {
      this.spawnResolve = resolve
      this.spawnReject = reject
    })
    this.stderrTail = ''

    const child = spawn(paths.electronExe, [paths.helperScript], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child

    child.stderr?.on('error', () => {
      /* pipe already closed */
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString()
      process.stderr.write(`[steam-helper] ${text}`)
      this.stderrTail = (this.stderrTail + text).slice(-2000)
    })

    child.on('error', (err: Error) => {
      if (this.child !== child) return
      this.handleCrash(`spawn error: ${err.message}`, child)
    })

    if (child.stdout) {
      child.stdout.on('error', () => {
        /* pipe already closed */
      })
      readLoop(child.stdout, (frame: SteamHelperFrame) => {
        if (this.child !== child) return
        this.onFrame(frame)
      })
    }

    child.on('exit', (code: number | null, signal: string | null) => {
      if (this.child !== child) return
      const tail = this.stderrTail ? ` — ${this.stderrTail.trim()}` : ''
      this.handleCrash(
        `child exited${code !== null ? ` code ${code}` : ''}${signal ? ` signal ${signal}` : ''}${tail}`,
        child,
      )
    })

    // If the child never signals ready, fail the spawn rather than hang.
    const readyTimer = setTimeout(() => {
      if (this.child !== child) return
      if (!this.ready) this.handleCrash(`timed out waiting for ready (${READY_TIMEOUT_MS}ms)`, child)
    }, READY_TIMEOUT_MS)
    this.spawning.finally(() => clearTimeout(readyTimer)).catch(() => {})

    return this.spawning
  }

  private onFrame(frame: SteamHelperFrame): void {
    if (isFatal(frame)) {
      console.error(`[steam-helper] fatal ${frame.code}: ${frame.message}`)
      this.handleCrash(`${frame.code}: ${frame.message}`, this.child ?? undefined)
      return
    }
    if (isEvent(frame)) {
      for (const listener of this.eventListeners) {
        try {
          listener(frame.event, frame.payload)
        } catch (err) {
          logSteamDiagnostic(
            `event listener failed (${frame.event}): ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
      return
    }
    if (isReady(frame)) {
      this.ready = true
      this.crashed = false
      this.autoRespawnUsed = false
      this.spawnResolve?.()
      this.spawnResolve = null
      this.spawnReject = null
      this.spawning = null
      return
    }
    // Host only ever receives responses; requests never arrive here.
    if (!('ok' in frame)) return
    const pending = this.pending.get(frame.id)
    if (!pending) return
    this.pending.delete(frame.id)
    clearTimeout(pending.timer)
    if (frame.ok) {
      pending.resolve((frame as SteamHelperResponseOk).result)
    } else {
      const err = frame as SteamHelperResponseErr
      pending.reject(makeErr(err.error.code, err.error.message))
    }
  }

  /**
   * Let a later user action spawn again after the one-shot auto-respawn was
   * spent (e.g. the first cold start timed out while the emulated x64 Electron
   * was still booting). Called by retrySteamInitIfFailed on each user action.
   */
  allowRespawn(): void {
    this.crashed = false
    this.autoRespawnUsed = false
    this.missingError = null
  }

  private handleCrash(reason: string, targetChild?: ChildProcess): void {
    // Stale event from a previous child generation: a respawned helper is
    // already live; a late exit/error/ready-timeout from the old one must
    // never tear down (or reject the pending calls of) the new child.
    if (targetChild && this.child !== targetChild) return
    logSteamDiagnostic(`helper ${reason}`)
    const err = makeErr(E_STEAM_HELPER_CRASHED, reason)
    // Reject an in-flight spawn (child died before ready).
    if (this.spawning && !this.ready) this.spawnReject?.(err)
    this.spawnResolve = null
    this.spawnReject = null
    this.spawning = null
    this.ready = false
    this.crashed = true
    // Terminate the crashing/timed-out child before dropping the reference:
    // a ready-timeout in particular leaves a live-but-unready helper behind,
    // and a respawn would otherwise run a second helper concurrently.
    const crashingChild = targetChild ?? this.child
    if (crashingChild) {
      try { crashingChild.stdin?.end() } catch {}
      try { crashingChild.kill() } catch {}
    }
    this.child = null
    // Reject every outstanding call.
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
      this.pending.delete(id)
    }
  }

  /** Call a helper method. Lazily spawns on first use; rejects on timeout/crash/missing. */
  call<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS
  ): Promise<T> {
    return this.ensureSpawned().then(() => {
      if (!this.child || !this.child.stdin) {
        return Promise.reject(makeErr(E_STEAM_HELPER_CRASHED, 'no child stdin'))
      }
      const id = this.nextId++
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id)
          reject(makeErr(E_STEAM_HELPER_TIMEOUT))
        }, timeoutMs)
        this.pending.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
          timer
        })
        writeFrame(this.child!.stdin!, { id, method, params })
      })
    })
  }

  /** Register an unsolicited-event listener. Returns an unsubscribe function. */
  onEvent(listener: (event: string, payload: unknown) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  /** Close stdin, kill child, reject all pending. Wired to app 'before-quit'. */
  dispose(): void {
    this.disposed = true
    this.eventListeners.clear()
    const err = makeErr(E_STEAM_HELPER_CRASHED, 'host disposed')
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
    if (this.child) {
      try {
        this.child.stdin?.end()
      } catch {
        /* ignore */
      }
      try {
        this.child.kill()
      } catch {
        /* ignore */
      }
      this.child = null
    }
    this.ready = false
    this.spawning = null
  }
}

export const steamHelperHost = new SteamHelperHost()

// Tear the child down cleanly on app quit — but only where there IS an app.
//
// This module is ALSO reachable from the sandboxed worker bundle: steamProfile.ts
// imports it, and fatiaoai-oauth imports steamProfile.ts, so the single-file
// out/main/agentWorker.js inlines this module and evaluates it at worker
// startup under ELECTRON_RUN_AS_NODE=1. There `electron` resolves to
// agent/sandbox/electronStub.ts (electron.vite.worker.config.ts aliases it), so
// `app` is `undefined`. An unguarded `app.on(...)` threw
// "TypeError: Cannot read properties of undefined (reading 'on')" at module
// evaluation and every chat turn stayed on "Preparing response...".
// The optional chain keeps the access safe in both seats; in the real Electron
// main process `app.on` is a function and the quit hook still registers.
if (typeof app?.on === 'function') {
  app.on('before-quit', () => steamHelperHost.dispose())
}
