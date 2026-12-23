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

const SENSITIVE_DIAG_KEYS = new Set([
  'apikey',
  'password',
  'passwd',
  'secret',
  'sealedsecret',
  'token',
  'auth',
  'authorization',
  'env',
  'secrets',
])

function isSensitiveDiagKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_\-\s]/g, '')
  return SENSITIVE_DIAG_KEYS.has(normalized)
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item))
  if (value && typeof value === 'object') return sanitizeEntry(value as Record<string, unknown>)
  return value
}

/** Recursively redact sensitive keys (apiKey, password, sealedSecret, env, secrets, tokens, auth). */
function sanitizeEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(entry)) {
    if (k === 'providerAuthConfigured') {
      out[k] = v
    } else if (isSensitiveDiagKey(k)) {
      out[k] = '<redacted>'
    } else {
      out[k] = sanitizeValue(v)
    }
  }
  return out
}
