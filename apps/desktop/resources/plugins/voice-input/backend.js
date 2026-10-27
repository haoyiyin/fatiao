// voice-input/backend.js — PORT A polish service.
// UI half has no LLM port; completeOnce is host-only. This service is the
// one hop: polish(text) → completeOnce → cleaned text, or the original on
// any failure (no model, busy, throw).
export function register(bridge) {
  const SYSTEM =
    'You clean a speech-to-text transcript. Drop filler (um, uh, 那个, 就是, 然后, 嗯, 啊), ' +
    'fix word order, keep the speaker\'s meaning and language. Output ONLY the cleaned text — ' +
    'no quotes, no preface, no explanation. If the input is already clean, return it unchanged. ' +
    'If it is noise or credits-like garbage with no real utterance, return an empty string.'

  bridge.registerService('polish', async (args) => {
    const text = args && typeof args.text === 'string' ? args.text.trim() : ''
    if (!text) return { text: '' }
    try {
      const res = await bridge.host.call('completeOnce', { system: SYSTEM, user: text })
      const polished = res && res.ok === true && typeof res.text === 'string' ? res.text.trim() : ''
      return { text: polished || text }
    } catch (err) {
      console.warn('[voice-input] polish failed', err instanceof Error ? err.message : String(err))
      return { text }
    }
  })
}
