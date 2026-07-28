import type { Observation, ToolDef } from './types'

const registry = new Map<string, ToolDef>()

export function register(def: ToolDef): void {
  if (registry.has(def.name)) {
    throw new Error(`Tool already registered: ${def.name}`)
  }
  registry.set(def.name, def)
}

export function listTools(): { name: string; description: string }[] {
  return [...registry.values()].map(d => ({ name: d.name, description: d.description }))
}

export async function invokeTool(name: string, args: unknown): Promise<Observation> {
  const def = registry.get(name)
  if (!def) return { ok: false, message: `Unknown tool: ${name}` }

  const parsed = def.schema.safeParse(args)
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues.map(i => i.message).join('; ') }
  }

  try {
    const result = def.fn(parsed.data)
    return (result instanceof Promise ? await result : result) as Observation
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}
