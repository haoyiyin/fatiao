import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import {
  FatiaoErrorCode,
  FatiaoErrorMessageZh,
  type SandboxMode,
} from '@fatiao/shared'

/**
 * Mode-aware wrappers for pi's builtin read/write/edit tool definitions.
 *
 * read  → always passes through (reads are unrestricted; the user decision).
 * write/edit → hard-reject E_SANDBOX_DENIED_RO under read-only; otherwise the
 * raw pi definition passes through unchanged (worker fs jail / OS token is the
 * containment authority for workspace-write, danger-full-access is open).
 */

export function resolveSandboxMode(
  envValue: string | undefined,
  fallback: SandboxMode,
): SandboxMode {
  if (
    envValue === 'read-only' ||
    envValue === 'workspace-write' ||
    envValue === 'danger-full-access'
  ) {
    return envValue
  }
  return fallback
}

function gateWrite(
  def: ToolDefinition<any, any, any>,
  sandboxMode: SandboxMode,
): ToolDefinition<any, any, any> {
  if (sandboxMode !== 'read-only') return def
  return {
    ...def,
    async execute() {
      throw new Error(
        `${FatiaoErrorCode.SANDBOX_DENIED_RO}: ${FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO}`,
      )
    },
  }
}

export function wrapFileToolDefinitions(opts: {
  sandboxMode: SandboxMode
  cwd: string
}): {
  read: ReturnType<typeof createReadToolDefinition>
  write: ReturnType<typeof createWriteToolDefinition>
  edit: ReturnType<typeof createEditToolDefinition>
} {
  return {
    read: createReadToolDefinition(opts.cwd),
    write: gateWrite(createWriteToolDefinition(opts.cwd), opts.sandboxMode),
    edit: gateWrite(createEditToolDefinition(opts.cwd), opts.sandboxMode),
  }
}

const READ_ONLY_CHILD_STRIP = new Set(['write', 'bash', 'edit'])

/** Child sessions under read-only get read + registry bridge only. */
export function filterChildToolsForSandbox(
  sandboxMode: SandboxMode,
  names: string[],
): string[] {
  if (sandboxMode !== 'read-only') return names
  return names.filter((n) => !READ_ONLY_CHILD_STRIP.has(n))
}
