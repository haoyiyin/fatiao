// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so wrapFileToolDefinitions stays sync — call sites live inside
// async run fns (rpc child / host-bridged tools / childSession) that prime the pi
// module first, and in sandboxToolGuards.selfcheck.mjs.
type PiModule = typeof import('@earendil-works/pi-coding-agent')
let piToolsImpl: PiModule | null = null
void import('@earendil-works/pi-coding-agent').then((m) => {
  piToolsImpl = m
})

function getPiTools(): PiModule {
  if (!piToolsImpl) {
    throw new Error(
      'pi-coding-agent not loaded yet — wrapFileToolDefinitions ran before module init',
    )
  }
  return piToolsImpl
}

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
  read: ReturnType<PiModule['createReadToolDefinition']>
  write: ReturnType<PiModule['createWriteToolDefinition']>
  edit: ReturnType<PiModule['createEditToolDefinition']>
} {
  const { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition } =
    getPiTools()
  return {
    read: createReadToolDefinition(opts.cwd),
    write: createWriteToolDefinition(opts.cwd),
    edit: createEditToolDefinition(opts.cwd),
  }
}
