import type { Observation, ToolDef } from './types'
import { isInputTool, withInputMutex } from '../agent/inputMutex'

const registry = new Map<string, ToolDef>()

export function register(def: ToolDef): void {
  if (registry.has(def.name)) {
    throw new Error(`Tool already registered: ${def.name}`)
  }
  registry.set(def.name, def)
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

async function invokeToolInner(name: string, args: unknown): Promise<Observation> {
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
    const result = def.fn(parsed.data)
    return (result instanceof Promise ? await result : result) as Observation
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/** Zod SoR. mouse/key serialized via input mutex (multi-session safe). */
export async function invokeTool(name: string, args: unknown): Promise<Observation> {
  if (isInputTool(name)) {
    return withInputMutex(() => invokeToolInner(name, args))
  }
  return invokeToolInner(name, args)
}
