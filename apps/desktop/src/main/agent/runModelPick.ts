/**
 * runModelPick — which model `agent:run` uses when the caller gave no override.
 *
 * `settings.llmModel` (设置 → 模型 default) was dead: the resolver jumped
 * straight from `lastModel` to `runnable[0]`, and `runnable[0]` is the catalog's
 * first id — `auto`. A fresh install seeds `llmModel` while `lastModel` is null,
 * so the very first run silently ran the catalog head, persisted it as
 * `lastModel`, and froze it there forever.
 *
 * Order (first entry that is runnable wins):
 *   1. `lastModel` — the last model this seat actually ran (composer carry).
 *   2. the settings pair — the user's explicit default.
 *   3. `runnable[0]` — caller-side fallback, only when neither resolves.
 *
 * Purity: no I/O, no clock, no randomness — the caller supplies both lists.
 */

export interface RunModelPair {
  providerId: string
  modelId: string
}

/**
 * First candidate that is present, well-formed and runnable; else null.
 * Never throws, never invents a pair the registry does not offer.
 *
 * `opts.invented` is the pair the caller would auto-fill when nothing resolves
 * (the catalog head). A candidate equal to it carries no user intent — the old
 * resolver wrote exactly that value back as `lastModel` on every run, which is
 * how a fresh install froze itself on `auto` forever. Such a candidate is
 * skipped so the user's configured default gets its turn. `opts.explicitCount`
 * protects leading user/bot choices from that filter.
 */
export function pickRunModel(
  candidates: Array<RunModelPair | null | undefined>,
  runnable: RunModelPair[],
  opts: { invented?: RunModelPair | null; explicitCount?: number } = {},
): RunModelPair | null {
  if (!Array.isArray(runnable)) return null
  const invented = opts.invented
  const list = Array.isArray(candidates) ? candidates : []
  const rawExplicitCount = opts.explicitCount
  const explicitCount =
    typeof rawExplicitCount === 'number' && Number.isFinite(rawExplicitCount)
      ? Math.max(0, Math.floor(rawExplicitCount))
      : 0
  for (let i = 0; i < list.length; i++) {
    const c = list[i]
    if (!c || typeof c.providerId !== 'string' || typeof c.modelId !== 'string') continue
    if (!c.providerId || !c.modelId) continue
    // Leading candidates are explicit user/bot choices: choosing the catalog
    // head on purpose must not be mistaken for the invented fallback.
    const explicit = i < explicitCount
    if (!explicit && invented && invented.providerId === c.providerId && invented.modelId === c.modelId) continue
    if (runnable.some((o) => o?.providerId === c.providerId && o?.modelId === c.modelId)) return c
  }
  return null
}

/** `{ providerId, modelId }` from settings, or null when either half is unset. */
export function settingsPair(s: {
  llmProvider?: string | null
  llmModel?: string | null
}): RunModelPair | null {
  // Non-strings are treated as unset rather than coerced: a number or an array
  // here means the settings object is not what we think it is, and inventing a
  // provider id out of it is worse than falling through to the next candidate.
  const providerId = typeof s?.llmProvider === 'string' ? s.llmProvider.trim() : ''
  const modelId = typeof s?.llmModel === 'string' ? s.llmModel.trim() : ''
  return providerId && modelId ? { providerId, modelId } : null
}
