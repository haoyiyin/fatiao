/**
 * Human/model text a pi tool result carries.
 *
 * pi wraps every tool return AND every thrown error as
 * `{ content: [{ type: 'text', text }], details }`, so `String(result)` on it
 * yields `"[object Object]"` — which is what the chat tool row used to show for
 * a failed command instead of the reason. Both hosts (inproc piSession and the
 * sandboxed agentWorker) must go through this.
 */
export function toolResultText(result: unknown): string {
  if (result == null) return ''
  if (typeof result === 'string') return result
  if (typeof result === 'object') {
    const content = (result as { content?: unknown }).content
    if (Array.isArray(content)) {
      const text = content
        .map((part) =>
          part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : '',
        )
        .join('')
      if (text) return text
    }
  }
  try {
    return JSON.stringify(result)
  } catch {
    return String(result)
  }
}
