import { z } from 'zod'
import type { TSchema } from 'typebox'
import { getTool } from '../tools/registry'

/**
 * Single source: Zod on ToolDef (adapters).
 * pi defineTool wants TypeBox TSchema; runtime only needs JSON Schema shape
 * (type/properties/required). Convert Zod → JSON Schema and cast.
 *
 * Call only after registerCoreTools.
 */

const cache = new Map<string, TSchema>()

function zodToPiParameters(schema: z.ZodType<unknown>): TSchema {
  // Model-facing parameters describe the *input* shape: in Zod v4 default
  // `io: 'output'` puts `.default()` / `.optional().default()` fields into
  // `required` (issue #138). Use `io: 'input'` so callers may omit them while
  // `default`/bounds/description metadata stays on the property schema.
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>
  // pi-ai / OpenAI-ish validators ignore $schema; drop noise
  const { $schema: _drop, ...rest } = json
  return rest as TSchema
}

export function parametersForRegistry(name: string): TSchema {
  const hit = cache.get(name)
  if (hit) return hit
  const def = getTool(name)
  if (!def) {
    throw new Error(`No tool registered for schema: ${name}`)
  }
  const params = zodToPiParameters(def.schema)
  cache.set(name, params)
  return params
}

/** API name: first `_` → `.` (reverse of toApiToolName for single-dot ids). */
export function parametersForApiName(apiName: string): TSchema {
  const registryName = apiName.includes('.')
    ? apiName
    : apiName.replace(/_/, '.')
  return parametersForRegistry(registryName)
}

/** Test / hot-reload helper — not used in prod path. */
export function clearParametersCache(): void {
  cache.clear()
}
