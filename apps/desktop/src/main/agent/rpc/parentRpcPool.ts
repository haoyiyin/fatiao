/**
 * Slice 4a — one live pi RPC child per sessionId for parent runs, sandboxed
 * and unsandboxed alike (Slice 1 made SandboxChild offError/offExit real,
 * so pooling no longer stacks exit handlers across runs).
 *
 * Reuse identity = same sessionId AND sandbox flag AND kbs JSON key AND the
 * enabled skill path set (resolveEnabledSkillPaths) AND agentMemory AND
 * agentSelfImprove. Mismatch disposes the stale child and spawns a fresh
 * one. Children are never shared across sessionIds.
 */
import type { SpawnedRpcChild } from './rpcSpawn'
import { spawnRpcChild, terminateIo } from './rpcSpawn'
import { getMainSettings } from '../../settings/store'
import { resolveEnabledSkillPaths } from '../../skillsStore'

/** Grace between SIGTERM and SIGKILL during teardown (win32: TerminateProcess). */
const KILL_GRACE_MS = 3000
/** Idle TTL: a released child is disposed after 8 minutes without a run. */
const IDLE_TTL_MS = 8 * 60 * 1000
/** Warmup cap: beyond 3 pooled children, extra warmups no-op. get() never refused. */
const MAX_POOLED = 3

/**
 * sessionId → in-flight warmup spawn (spawn + waitToolsReady). Racing get()
 * joins the same promise instead of seeing inUse=true with no joinable wait.
 */
const inflight = new Map<string, Promise<PoolGetResult>>()

export type PoolGetOpts = {
  sessionId: string
  runId: string
  cwd: string
  sandbox: boolean
  dataRoot: string
  kbs?: Array<{ id: string; name: string }>
  modelOverride?: { providerId: string; modelId: string }
  onEvent: (event: unknown) => void
  signal: AbortSignal
}

export type PoolGetResult =
  | { ok: true; child: SpawnedRpcChild; reused: boolean }
  | { ok: false; message: string }

type LiveChild = {
  child: SpawnedRpcChild
  sandbox: boolean
  kbsKey: string
  skillKey: string
  memory: boolean
  selfImprove: boolean
  lastUsedAt: number
  idleTimer: NodeJS.Timeout | null
  inUse: boolean
  /** Set by get() when it takes a child mid-warmup; warmup then skips release. */
  borrowed?: boolean
}

/** sessionId → live child. Sandboxed and unsandboxed both pooled. */
const pool = new Map<string, LiveChild>()

type ChildIdentity = Pick<LiveChild, 'sandbox' | 'kbsKey' | 'skillKey' | 'memory' | 'selfImprove'>

function childIdentity(opts: PoolGetOpts): ChildIdentity {
  const settings = getMainSettings()
  return {
    sandbox: opts.sandbox === true,
    kbsKey: JSON.stringify(opts.kbs ?? []),
    skillKey: resolveEnabledSkillPaths(opts.dataRoot).join('\n'),
    memory: settings.agentMemory !== false,
    selfImprove: settings.agentSelfImprove !== false,
  }
}

function identityMatches(live: LiveChild, id: ChildIdentity): boolean {
  return (
    live.sandbox === id.sandbox &&
    live.kbsKey === id.kbsKey &&
    live.skillKey === id.skillKey &&
    live.memory === id.memory &&
    live.selfImprove === id.selfImprove
  )
}

function clearIdleTimer(live: LiveChild): void {
  if (live.idleTimer) {
    clearTimeout(live.idleTimer)
    live.idleTimer = null
  }
}

async function disposeSpawnedChild(child: SpawnedRpcChild): Promise<void> {
  try {
    await terminateIo(child.io, KILL_GRACE_MS, child.isExited, child.killFinal)
  } catch {
    /* teardown is best-effort; disposeSpawn below still runs */
  }
  child.disposeSpawn()
}

async function spawnFresh(opts: PoolGetOpts): Promise<PoolGetResult> {
  const spawned = await spawnRpcChild({
    sessionId: opts.sessionId,
    runId: opts.runId,
    cwd: opts.cwd,
    sandbox: opts.sandbox === true,
    dataRoot: opts.dataRoot,
    kbs: opts.kbs,
    modelOverride: opts.modelOverride,
    onEvent: opts.onEvent,
    signal: opts.signal,
  })
  if (!spawned.ok) return { ok: false, message: spawned.message }
  return { ok: true, child: spawned.child, reused: false }
}

/**
 * Live healthy child for this run's identity, or a freshly spawned one.
 * Spawn uses the current runId/onEvent/signal; rpcHost rebinds via bindRun
 * before every attachAndRun either way.
 */
export async function get(opts: PoolGetOpts): Promise<PoolGetResult> {
  let id: ChildIdentity
  try {
    id = childIdentity(opts)
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
  // Warmup handoff: same-sessionId spawn in flight → await THAT promise, then
  // take the tools-ready child. Never fail with 'rpc child in use' here.
  const pending = inflight.get(opts.sessionId)
  if (pending) {
    const result = await pending
    const live = pool.get(opts.sessionId)
    if (result.ok && live && !live.child.isExited() && identityMatches(live, id)) {
      if (live.inUse && live.borrowed) {
        // Second get during the same warmup handoff window — serialized.
        return { ok: false, message: 'rpc child in use' }
      }
      live.borrowed = true
      clearIdleTimer(live)
      live.inUse = true
      live.lastUsedAt = Date.now()
      return { ok: true, child: live.child, reused: true }
    }
    if (live) await dispose(opts.sessionId)
  }
  const live = pool.get(opts.sessionId)
  if (live && !live.child.isExited() && identityMatches(live, id)) {
    if (live.inUse) {
      // beginRun serializes per session; fail-closed if a second get overlaps.
      return { ok: false, message: 'rpc child in use' }
    }
    clearIdleTimer(live)
    live.inUse = true
    live.lastUsedAt = Date.now()
    return { ok: true, child: live.child, reused: true }
  }
  if (live) {
    if (live.inUse) return { ok: false, message: 'rpc child in use' }
    await dispose(opts.sessionId)
  }
  const spawned = await spawnFresh(opts)
  if (!spawned.ok) return spawned
  pool.set(opts.sessionId, {
    child: spawned.child,
    ...id,
    sandbox: opts.sandbox === true,
    lastUsedAt: Date.now(),
    idleTimer: null,
    inUse: true,
  })
  return { ok: true, child: spawned.child, reused: false }
}

/**
 * Warm up the pooled child for a session: spawn + waitToolsReady inside ONE
 * inflight promise (inUse=true until resolved) so a racing get() joins it,
 * then takes the child instead of failing 'rpc child in use'.
 * Fail-open: errors return { ok: false, message } and dispose the dead child.
 */
export async function warmup(opts: PoolGetOpts): Promise<{ ok: boolean; message?: string }> {
  let id: ChildIdentity
  try {
    id = childIdentity(opts)
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
  const liveNow = pool.get(opts.sessionId)
  if (liveNow && !liveNow.child.isExited() && identityMatches(liveNow, id)) {
    return { ok: true } // healthy child already pooled — nothing to warm
  }
  if (liveNow?.inUse) return { ok: true, message: 'child in use' } // real run active; never disturb
  if (pool.size >= MAX_POOLED && !pool.has(opts.sessionId)) {
    return { ok: true, message: `pool at capacity (${MAX_POOLED})` } // no-op cap
  }
  const existing = inflight.get(opts.sessionId)
  if (existing) {
    await existing
    return { ok: true } // joined an in-flight warmup
  }

  const spawnAndReady = (async (): Promise<PoolGetResult> => {
    if (liveNow) await dispose(opts.sessionId) // stale/mismatched child → replace
    const spawned = await spawnFresh(opts)
    if (!spawned.ok) return spawned
    if (spawned.child.waitToolsReady) {
      try {
        await spawned.child.waitToolsReady(20000)
      } catch (err) {
        await disposeSpawnedChild(spawned.child)
        return {
          ok: false,
          message: `warmup waitToolsReady failed: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    }
    if (spawned.child.isExited()) {
      await disposeSpawnedChild(spawned.child)
      return { ok: false, message: 'warmup child exited' }
    }
    pool.set(opts.sessionId, {
      child: spawned.child,
      ...id,
      sandbox: opts.sandbox === true,
      lastUsedAt: Date.now(),
      idleTimer: null,
      inUse: true, // held until a racing get() takes it (borrowed) or we release
    })
    return spawned
  })()

  // Store BEFORE the await so a racing get() joins this exact promise.
  inflight.set(opts.sessionId, spawnAndReady)
  try {
    const result = await spawnAndReady
    if (!result.ok) return { ok: false, message: result.message }
    const live = pool.get(opts.sessionId)
    if (live && !live.borrowed) release(opts.sessionId)
    return { ok: true }
  } finally {
    inflight.delete(opts.sessionId)
  }
}

/** Keep the child alive and reset the 8-minute idle timer; expiry disposes. */
export function release(sessionId: string): void {
  const live = pool.get(sessionId)
  if (!live) return
  live.inUse = false
  live.borrowed = false
  live.lastUsedAt = Date.now()
  clearIdleTimer(live)
  live.idleTimer = setTimeout(() => {
    void dispose(sessionId)
  }, IDLE_TTL_MS)
  live.idleTimer.unref?.()
}

/** Teardown + remove. Used on abort/death/identity mismatch and idle expiry. */
export async function dispose(sessionId: string): Promise<void> {
  const live = pool.get(sessionId)
  if (!live) return
  pool.delete(sessionId)
  clearIdleTimer(live)
  await disposeSpawnedChild(live.child)
}

/** Teardown every pooled child (app shutdown). */
export async function disposeAll(reason: string): Promise<void> {
  const ids = [...pool.keys()]
  console.log(`[parentRpcPool] disposing ${ids.length} child(ren): ${reason}`)
  for (const id of ids) {
    await dispose(id)
  }
}
