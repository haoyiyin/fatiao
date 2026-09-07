import type { Observation, ToolDef } from './types'
import { isInputTool, withInputMutex } from '../agent/inputMutex'

const registry = new Map<string, ToolDef>()

/** Per-invocation context threaded down to executors (e.g. nested plugin steps). */
export interface InvokeContext {
  runId?: string
  callId?: string
  signal?: AbortSignal
}

type ToolFnWithCtx = (args: unknown, ctx?: InvokeContext) => unknown

export function register(def: ToolDef): void {
  if (registry.has(def.name)) {
    throw new Error(`Tool already registered: ${def.name}`)
  }
  registry.set(def.name, def)
}

/** Unconditionally set a registry entry; returns true if it replaced an
 * existing def. Used to overlay a pack backend fn over an already-registered
 * core/host placeholder (e.g. windowsOps tools registered before family sync).
 * register() stays strict-throw; this is the explicit-override escape hatch. */
export function replaceTool(def: ToolDef): boolean {
  const existed = registry.has(def.name)
  registry.set(def.name, def)
  return existed
}

export function listTools(): { name: string; description: string }[] {
  return [...registry.values()].map((d) => ({ name: d.name, description: d.description }))
}

export function listToolDefs(): ToolDef[] {
  return [...registry.values()]
}

export function getTool(name: string): ToolDef | undefined {
  return registry.get(name)
}

export function unregister(name: string): void {
  registry.delete(name)
}

export function isRegistered(name: string): boolean {
  return registry.has(name)
}

async function invokeToolInner(name: string, args: unknown, ctx?: InvokeContext): Promise<Observation> {
  const def = registry.get(name)
  if (!def) return { ok: false, message: `Unknown tool: ${name}` }

  const parsed = def.schema.safeParse(args)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => {
      const path = i.path.length > 0 ? i.path.join('.') : '(root)'
      const message = `${path}: ${i.message}`
      if (i.message.startsWith('ARTIFACT_VALIDATION:')) {
        return i.message
      }
      return message
    })
    return { ok: false, message: issues.join('; ') }
  }

  try {
    // ponytail: ToolDef.fn is typed (args) => unknown; ctx is threaded via this
    // local cast so types.ts stays untouched. Widen fn signature there if more
    // executors need the context.
    const result = (def.fn as ToolFnWithCtx)(parsed.data, ctx)
    return (result instanceof Promise ? await result : result) as Observation
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/** Zod SoR. mouse/key serialized via input mutex (multi-session safe). */
export async function invokeTool(name: string, args: unknown, ctx?: InvokeContext): Promise<Observation> {
  if (isInputTool(name)) {
    return withInputMutex(() => invokeToolInner(name, args, ctx))
  }
  return invokeToolInner(name, args, ctx)
}
