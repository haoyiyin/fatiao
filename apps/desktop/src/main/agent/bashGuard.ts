import {
  createBashTool,
  createLocalBashOperations,
  type BashOperations,
} from '@earendil-works/pi-coding-agent'

/**
 * Hard ceiling for any agent shell command — pi's bash tool has NO default
 * timeout ("optional, no default timeout"), so a `find /` runs until abort.
 * Industry baseline: Claude Code ships BASH_DEFAULT_TIMEOUT_MS=120000.
 * We force 120s when the model omits timeout and cap any model-provided value.
 */
export const BASH_HARD_TIMEOUT_SECONDS = 120

export function createBashWithHardTimeout(cwd: string, shellPath?: string) {
  const base = createLocalBashOperations(shellPath ? { shellPath } : undefined)
  const operations: BashOperations = {
    exec(command, c, opts) {
      const t =
        opts.timeout === undefined
          ? BASH_HARD_TIMEOUT_SECONDS
          : Math.min(opts.timeout, BASH_HARD_TIMEOUT_SECONDS)
      return base.exec(command, c, { ...opts, timeout: t })
    },
  }
  return createBashTool(cwd, { operations })
}
