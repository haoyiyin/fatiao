import {
  createBashTool,
  createLocalBashOperations,
  type BashOperations,
} from '@earendil-works/pi-coding-agent'
import { createBashFailGate, BASH_MAX_FAILURES } from './bashFailGate'

/**
 * Hard ceiling for any agent shell command — pi's bash tool has NO default
 * timeout ("optional, no default timeout"), so a `find /` runs until abort.
 * Industry baseline: Claude Code ships BASH_DEFAULT_TIMEOUT_MS=120000.
 * We force 120s when the model omits timeout and cap any model-provided value.
 */
export const BASH_HARD_TIMEOUT_SECONDS = 120

export function createBashWithHardTimeout(cwd: string, shellPath?: string) {
  const base = createLocalBashOperations(shellPath ? { shellPath } : undefined)
  const gate = createBashFailGate()
  const operations: BashOperations = {
    exec(command, c, opts) {
      const t =
        opts.timeout === undefined
          ? BASH_HARD_TIMEOUT_SECONDS
          : Math.min(opts.timeout, BASH_HARD_TIMEOUT_SECONDS)
      if (!gate.allow(command)) {
        opts.onData(
          Buffer.from(
            `命令已连续失败 ${BASH_MAX_FAILURES} 次，系统强制停止。请换方案或向用户报告，勿重试同一命令。\n`,
            'utf-8',
          ),
        )
        return Promise.resolve({ exitCode: 1 })
      }
      return base.exec(command, c, { ...opts, timeout: t }).then((r) => {
        gate.record(command, r.exitCode)
        return r
      })
    },
  }
  return createBashTool(cwd, { operations })
}
