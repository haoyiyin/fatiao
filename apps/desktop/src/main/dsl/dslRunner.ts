// Sequential DSL runner — stop/pause only (control-flow pruned S21).

import { parseLine } from './parse'

// ── Types ──

export interface DslContext {
  /** Send a log message to the UI / collector */
  log(msg: string): void
  /** Signal the runner to stop after the current action */
  stop(): void
  /** No-op: control-flow pruned (S21) */
  break(): void
}

export type ActionHandler = (ctx: DslContext, argsRaw: string) => Promise<void>

// ── Deprecated control-flow / glue action names (S21 prune) ──
const DEPRECATED = new Set([
  '﹁循环始', '﹂循环末', '﹁如果始', '﹂如果末',
  '跳出循环', '等待时间', '整数运算', '字符拼接', '随机数字'
])

// ── Runner ──

export class DslRunner {
  private _actions = new Map<string, ActionHandler>()
  private _stopFlag = false
  private _pauseFlag = false
  private _onLog: (msg: string) => void
  private _warned = new Set<string>()

  constructor(onLog: (msg: string) => void, _getVar: (name: string) => string) {
    this._onLog = onLog
  }

  // ── Public API ──

  registerAction(name: string, handler: ActionHandler): void {
    this._actions.set(name, handler)
  }

  get registeredCount(): number {
    return this._actions.size
  }

  async run(lines: string[]): Promise<void> {
    this._stopFlag = false
    this._pauseFlag = false
    this._warned = new Set()

    const ctx: DslContext = {
      log: (msg) => this._onLog(msg),
      stop: () => { this._stopFlag = true },
      break: () => { /* no-op: control-flow pruned */ }
    }

    for (const line of lines) {
      if (this._stopFlag) break
      await this._waitWhilePaused()
      if (this._stopFlag) break

      const parsed = parseLine(line)
      if (!parsed) continue

      // Deprecated control-flow / glue: warn (once per type) and skip
      if (DEPRECATED.has(parsed.action)) {
        if (!this._warned.has(parsed.action)) {
          this._onLog(`已跳过控制流/未支持动作: ${parsed.action}`)
          this._warned.add(parsed.action)
        }
        continue
      }

      const handler = this._actions.get(parsed.action)
      if (handler) {
        try {
          await handler(ctx, parsed.argsRaw)
        } catch (err) {
          this._onLog(`动作异常: ${parsed.action} — ${String(err)}`)
        }
      } else {
        if (!this._warned.has(parsed.action)) {
          this._onLog(`已跳过控制流/未支持动作: ${parsed.action}`)
          this._warned.add(parsed.action)
        }
      }
    }
  }

  stop(): void {
    this._stopFlag = true
  }

  pause(): void {
    this._pauseFlag = true
  }

  resume(): void {
    this._pauseFlag = false
  }

  // ── Internals ──

  private async _waitWhilePaused(): Promise<void> {
    while (this._pauseFlag && !this._stopFlag) {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
}
