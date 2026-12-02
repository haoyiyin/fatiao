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

/** pi-owned builtins: not in the registry, but a real callable the model can
 * fall back to when it invents a name like `read_client`. */
const BUILTIN_TOOL_NAMES = ['read', 'bash', 'edit', 'write']

/** Split an identifier into comparable words: `read_client` → read|client,
 * `artifact.import` → artifact|import, `moveTo` → move|to. */
function toolNameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    prev = cur
  }
  return prev[b.length]
}

/** Closest real tool names for a rejected name, best first. Word-wise edit
 * distance (so `read_client` → `read`), bounded relative to the rejected name's
 * length, exact matches never suggested for themselves, `max` caps the list.
 * Empty list means nothing was close enough — the caller still has to say
 * something actionable. */
export function suggestToolNames(name: string, names: Iterable<string>, max = 3): string[] {
  const asked = name.trim().toLowerCase()
  const wanted = toolNameTokens(asked)
  if (wanted.length === 0) return []
  const bound = Math.max(1, Math.floor(asked.length / 3))
  const scored: { name: string; score: number }[] = []
  for (const candidate of names) {
    if (candidate.toLowerCase() === asked) continue
    const parts = toolNameTokens(candidate)
    if (parts.length === 0) continue
    let score = Number.POSITIVE_INFINITY
    for (const w of wanted) {
      for (const p of parts) score = Math.min(score, editDistance(w, p))
    }
    if (score <= bound) scored.push({ name: candidate, score })
  }
  return scored
    .sort((a, b) => a.score - b.score || a.name.length - b.name.length || (a.name < b.name ? -1 : 1))
    .slice(0, Math.max(0, max))
    .map((s) => s.name)
}

/** Not-found surface. A bare "unknown tool" made #149's model conclude the
 * tools were placeholders and burn the run; name the candidates instead. */
function unknownToolMessage(name: string): string {
  const suggestions = suggestToolNames(name, [...registry.keys(), ...BUILTIN_TOOL_NAMES])
  const head = `Unknown tool: ${name} does not exist.`
  if (suggestions.length === 0) {
    return `${head} Do not assume the tools are unavailable — call a tool from the provided tool list instead, picking the one whose description fits.`
  }
  return `${head} Closest available tools: ${suggestions.join(', ')}. Call one of the listed tools instead of concluding that the tools are unavailable — they are real, not placeholders.`
}

async function invokeToolInner(name: string, args: unknown, ctx?: InvokeContext): Promise<Observation> {
  const def = registry.get(name)
  if (!def) return { ok: false, message: unknownToolMessage(name) }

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
    try {
      return await withInputMutex(() => invokeToolInner(name, args, ctx), ctx?.signal)
    } catch (e) {
      // Abort error from withInputMutex - return cleanly instead of throwing
      if (e instanceof Error && e.message === 'Aborted while waiting for user takeover') {
        return { ok: false, message: 'Aborted while waiting for user takeover' }
      }
      throw e
    }
  }
  return invokeToolInner(name, args, ctx)
}
