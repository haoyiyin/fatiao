import { appendFileSync, existsSync, mkdirSync } from 'fs'
import { join } from 'path'

/** Append one JSON object as a single line to agent-diag.jsonl under dataRoot/logs. */
export function appendDiag(dataRoot: string, entry: Record<string, unknown>): void {
  try {
    const dir = join(dataRoot, 'logs')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    // Never log apiKey or full auth — sanitize defensively
    const safe = sanitizeEntry(entry)
    appendFileSync(join(dir, 'agent-diag.jsonl'), JSON.stringify(safe) + '\n', 'utf8')
  } catch {
    // diag must never break the agent run
  }
}

/** Redact sensitive keys (apiKey, tokens, auth) from diag objects. */
function sanitizeEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(entry)) {
    if (k === 'apiKey' || k === 'token' || k === 'auth') {
      out[k] = '<redacted>'
    } else if (k === 'providerAuthConfigured') {
      // boolean — fine
      out[k] = v
    } else {
      out[k] = v
    }
  }
  return out
}
