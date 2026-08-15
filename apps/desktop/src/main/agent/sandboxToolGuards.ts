import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from '@earendil-works/pi-coding-agent'

/**
 * File tool definitions. The sandbox token is constant full-access (Step 2),
 * so read/write/edit pass through the raw pi definitions unchanged. The
 * sandboxMode field is accepted only for signature compatibility with existing
 * call sites and is ignored here.
 */
export function wrapFileToolDefinitions(opts: {
  sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access'
  cwd: string
}): {
  read: ReturnType<typeof createReadToolDefinition>
  write: ReturnType<typeof createWriteToolDefinition>
  edit: ReturnType<typeof createEditToolDefinition>
} {
  return {
    read: createReadToolDefinition(opts.cwd),
    write: createWriteToolDefinition(opts.cwd),
    edit: createEditToolDefinition(opts.cwd),
  }
}
