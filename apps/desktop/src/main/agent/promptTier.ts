/**
 * Dual-tier system prompt resolution.
 *
 * 'small' — compact prompt for small/custom models (≤2000 chars).
 * 'full'  — existing long prompt for cloud/deepseek models.
 *
 * Resolution:
 *   1. promptTier explicit override wins
 *   2. provider starts with 'custom_' → 'small'
 *   3. else 'full'
 */
export type PromptTier = 'small' | 'full'

export function resolvePromptTier(opts: {
  provider: string
  promptTier?: PromptTier
}): PromptTier {
  if (opts.promptTier) return opts.promptTier
  if (opts.provider.startsWith('custom_')) return 'small'
  return 'full'
}
