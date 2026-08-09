import { z } from 'zod'
import type { TSchema } from 'typebox'
import { getTool } from '../tools/registry'

/**
 * Single source: Zod on ToolDef (adapters / workflowTools).
 * pi defineTool wants TypeBox TSchema; runtime only needs JSON Schema shape
 * (type/properties/required). Convert Zod → JSON Schema and cast.
 *
 * Call only after registerCoreTools + registerWorkflowTools.
 */

const cache = new Map<string, TSchema>()

// Models frequently serialize nested `content` objects as JSON strings, which
// pi's TypeBox validator rejects before our zod preprocess can parse them.
// Accept a string here; the zod side (z.preprocess in tools.ts) coerces it.
const CONTENT_ACCEPT_STRING = new Set(['artifact.create', 'artifact.update'])

function zodToPiParameters(schema: z.ZodType<unknown>): TSchema {
  const json = z.toJSONSchema(schema) as Record<string, unknown>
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
  if (CONTENT_ACCEPT_STRING.has(name)) {
    const props = (params as { properties?: Record<string, unknown> }).properties
    const content = props?.['content']
    if (content && typeof content === 'object') {
      ;(props as Record<string, unknown>)['content'] = {
        anyOf: [content, { type: 'string' }],
      }
    }
  }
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
