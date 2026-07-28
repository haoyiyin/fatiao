import { ChildProcess, spawn, execSync } from 'child_process'
import { app } from 'electron'
import { join } from 'path'
import { mkdirSync } from 'fs'
import { createInterface } from 'readline'

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

export class SidecarClient {
  private proc: ChildProcess | null = null
  private nextId = 1
  private pending = new Map<number | string, PendingRequest>()
  private restartCount = 0
  private maxRestarts = 3
  private dataRoot: string
  private destroyed = false

  constructor(dataRoot: string) {
    this.dataRoot = dataRoot
  }

  private resolveExePath(): string {
    // 1. Env override
    const envPath = process.env['FATIAO_SIDECAR_PATH']
    if (envPath) return envPath

    // 2. Packaged: sidecar alongside app resources
    if (app.isPackaged) {
      return join(process.resourcesPath!, 'sidecar', 'fatiao-sidecar.exe')
    }

    // 3. Dev: monorepo-relative from app root (apps/desktop)
    return join(
      app.getAppPath(),
      '..', '..',
      'Fatiao.Sidecar', 'bin', 'Debug', 'net10.0-windows', 'fatiao-sidecar.exe'
    )
  }

  start(): void {
    if (this.destroyed) return

    mkdirSync(this.dataRoot, { recursive: true })

    const exePath = this.resolveExePath()
    this.proc = spawn(exePath, ['--data-root', this.dataRoot], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    const rl = createInterface({ input: this.proc.stdout! })
    rl.on('line', (line) => this.handleLine(line))

    // stderr is debug logging — forward to console.error for dev inspection
    if (this.proc.stderr) {
      this.proc.stderr.on('data', (data: Buffer) => {
        process.stderr.write(`[sidecar] ${data.toString().trimEnd()}\n`)
      })
    }

    this.proc.on('error', (err) => {
      this.proc = null
      this.rejectAllPending(err)
      this.maybeRestart()
    })

    this.proc.on('exit', (code, signal) => {
      this.proc = null
      this.rejectAllPending(
        new Error(`Sidecar exited (code=${code ?? '?'}, signal=${signal ?? '?'})`)
      )
      this.maybeRestart()
    })
  }

  private maybeRestart(): void {
    if (this.destroyed || this.restartCount >= this.maxRestarts) return
    this.restartCount++
    setTimeout(() => this.start(), 1000)
  }

  private handleLine(line: string): void {
    let msg: { id?: unknown; result?: unknown; error?: unknown }
    try {
      msg = JSON.parse(line)
    } catch {
      return // non-JSON line (shouldn't happen but be tolerant)
    }

    if (msg.id === undefined || msg.id === null) return // notification
    if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return

    const id = msg.id as string | number
    const pending = this.pending.get(id)
    if (!pending) return

    this.pending.delete(id)
    if (msg.error !== undefined && msg.error !== null) {
      pending.reject(msg.error)
    } else {
      pending.resolve(msg.result)
    }
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.proc || this.proc.exitCode !== null) {
      return Promise.reject(new Error('Sidecar not running'))
    }

    const id = this.nextId++
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: params ?? {}
    })

    const REQUEST_TIMEOUT_MS = 15_000

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Sidecar request timeout'))
      }, REQUEST_TIMEOUT_MS)

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout)
          // Reset restart count after healthy request — sidecar is stable
          this.restartCount = 0
          resolve(value)
        },
        reject: (reason) => {
          clearTimeout(timeout)
          reject(reason)
        }
      })

      try {
        this.proc!.stdin!.write(payload + '\n')
      } catch (err) {
        clearTimeout(timeout)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  private rejectAllPending(err: Error): void {
    for (const [id, p] of this.pending) {
      p.reject(err)
      this.pending.delete(id)
    }
  }

  /** Kill sidecar + best-effort tree kill on Windows. Idempotent. */
  destroy(): void {
    this.destroyed = true
    if (this.proc) {
      const pid = this.proc.pid
      this.proc.kill()
      if (pid && process.platform === 'win32') {
        try {
          execSync(`taskkill /pid ${pid} /t /f`, { timeout: 3000, stdio: 'ignore' })
        } catch {
          // best effort
        }
      }
      this.proc = null
    }
    this.rejectAllPending(new Error('Sidecar destroyed'))
  }
}
