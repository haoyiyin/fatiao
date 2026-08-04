import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai/compat'

/** Provider-strict model resolution — no cross-provider id fallback. */
export function resolveModel(
  modelRuntime: ModelRuntime,
  provider: string,
  modelId: string,
): Model<any> {
  const m = modelRuntime.getModel(provider, modelId)
  if (m) return m
  throw new Error(`Model ${provider}/${modelId} not found in pi registry`)
}
