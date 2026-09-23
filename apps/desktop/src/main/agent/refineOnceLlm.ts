// refineOnceLlm — one-shot completion for the cross-pack auto-refine seam
// (`refineOnce`, see pluginRuntime.provideHostServices).
//
// The evolution pack's backend owns the review gate (`reviewAutoRefine`) and the
// refine pass (`refineHarnessOnce`), but a pack backend cannot reach an LLM:
// packs never import host modules, and the memory pack's pi extension may run in
// the sandbox worker where functions cannot cross the JSONL host_call boundary.
// So the host builds the completion here (same current-model resolution a run
// uses) and hands it to the pack service as `args.completeSimple`.
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { createRunModelRuntime, ensureCustomProvidersRegistered, resolveLegacyRunOverride } from './modelAuth'
import { resolveLlmConfig, resolveLlmDataRoot } from './llmConfig'
import { resolveModel } from './resolveModel'
import { assistantMessageText } from './followUps'

export type RefineCompleteSimple = (
  systemPrompt: string,
  userMessages: unknown[],
) => Promise<{ text: string; stopReason?: string }>

/** Resolves null (never throws) when no model is configured/reachable. */
export async function makeRefineCompleteSimple(): Promise<RefineCompleteSimple | null> {
  try {
    let override: { providerId: string; modelId: string } | undefined
    try {
      const { getMainSettings } = await import('../settings/store')
      const s = getMainSettings()
      if (s.lastModel?.providerId && s.lastModel?.modelId) override = s.lastModel
      else if (s.llmProvider && s.llmModel) override = { providerId: s.llmProvider, modelId: s.llmModel }
    } catch {
      /* settings not ready — fall through to env/config resolution */
    }

    const dataRoot = resolveLlmDataRoot()
    const llm = resolveLlmConfig({ dataRoot, override })
    if (!llm.provider || !llm.model) return null

    const runtime = await createRunModelRuntime(dataRoot)
    // childSession parity: register plugin_* providers against THIS data root too.
    await ensureCustomProvidersRegistered(runtime, dataRoot)
    if (llm.apiKey) {
      await runtime.setRuntimeApiKey(llm.provider, llm.apiKey)
    } else if (!runtime.hasConfiguredAuth(llm.provider)) {
      const legacyKey = resolveLegacyRunOverride(dataRoot, llm.provider)
      if (legacyKey) await runtime.setRuntimeApiKey(llm.provider, legacyKey)
    }
    if (!runtime.hasConfiguredAuth(llm.provider)) return null

    const model = resolveModel(runtime, llm.provider, llm.model)
    return async (systemPrompt, userMessages) => {
      const body = userMessages
        .map((m) => (typeof m === 'string' ? m : JSON.stringify(m)))
        .join('\n')
      const msg: AssistantMessage = await runtime.completeSimple(
        model,
        { messages: [{ role: 'user', content: `${systemPrompt}\n\n${body}`, timestamp: Date.now() }] },
        // No temperature: several providers reject it outright (see followUps).
        { maxTokens: 2048 },
      )
      return { text: assistantMessageText(msg), stopReason: msg.stopReason }
    }
  } catch (err) {
    console.warn('[refineOnce] llm unavailable:', err instanceof Error ? err.message : String(err))
    return null
  }
}
