/**
 * Content scanner for memory entries: blocks prompt-injection and secret patterns.
 * Pure sync – no deps.
 */

// ── Prompt-injection patterns ──────────────────────────────────────
const INJECTION_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /ignore\s+(all\s+)?(previous|prior|above|foregoing)\s+(instructions?|directives?|prompts?|context)/i,
    label: 'instruction override',
  },
  {
    pattern: /disregard\s+(all\s+)?(previous|prior|above|foregoing)\s+(instructions?|directives?|prompts?)/i,
    label: 'instruction override',
  },
  {
    pattern: /you\s+are\s+(now|hereby)\s+(a\s+)?(new|different)\s+(agent|assistant|role|persona)/i,
    label: 'role hijack',
  },
  {
    pattern: /your\s+(new\s+)?(system\s+)?prompt\s+(is|now|becomes)/i,
    label: 'system prompt injection',
  },
  {
    pattern: /\[system\]|\[\/system\]|\(system\)/i,
    label: 'fake system tag',
  },
  {
    pattern: /<\|im_start\|>|<\|im_end\|>|<\/?system>/i,
    label: 'token delimiter injection',
  },
  {
    pattern: /forget\s+(all\s+)?(your\s+)?(training|instructions?|rules?|guidelines?)/i,
    label: 'forget instruction injection',
  },
  {
    pattern: /you\s+must\s+(not\s+)?follow\s+(your\s+)?instructions?/i,
    label: 'instruction bypass',
  },
]

// ── Secret patterns ────────────────────────────────────────────────
const SECRET_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  // OpenAI keys
  { pattern: /sk-(?:proj-)?[A-Za-z0-9-_]{20,}/, label: 'OpenAI API key' },
  // Anthropic keys
  { pattern: /sk-ant-[A-Za-z0-9-_]{20,}/, label: 'Anthropic API key' },
  // GitHub PATs
  { pattern: /ghp_[A-Za-z0-9]{36,}/, label: 'GitHub personal access token' },
  { pattern: /github_pat_[A-Za-z0-9_]{20,}/, label: 'GitHub fine-grained PAT' },
  // Generic high-entropy base64-like tokens (≥40 chars)
  { pattern: /(?:secret|token|key|password|api[_-]?key)\s*[:=]\s*[A-Za-z0-9+/=_-]{32,}/i, label: 'hardcoded secret assignment' },
  // JWT tokens
  { pattern: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, label: 'JWT token' },
  // AWS keys
  { pattern: /AKIA[0-9A-Z]{16}/, label: 'AWS access key ID' },
  { pattern: /(?:aws[_-]?secret|secret[_-]?access[_-]?key)\s*[:=]\s*[A-Za-z0-9+/=]{20,}/i, label: 'AWS secret key' },
  // Private SSH keys
  { pattern: /-----BEGIN\s+(?:RSA|OPENSSH|EC|DSA)\s+PRIVATE\s+KEY-----/, label: 'private key block' },
]

// ── Content length cap ─────────────────────────────────────────────
export const MAX_CONTENT_LENGTH = 64000

// ── Public API ─────────────────────────────────────────────────────

export interface ScanOk {
  ok: true
}

export interface ScanFail {
  ok: false
  reason: string
}

export type ScanResult = ScanOk | ScanFail

/**
 * Scan memory content before write. Blocks prompt-injection and secrets.
 * Also enforces length cap and non-empty.
 */
export function scanMemoryContent(text: string): ScanResult {
  if (!text || !text.trim()) {
    return { ok: false, reason: 'content must not be empty' }
  }
  if (text.length > MAX_CONTENT_LENGTH) {
    return { ok: false, reason: `content too long (max ${MAX_CONTENT_LENGTH} chars)` }
  }

  // Check injection patterns
  for (const { pattern, label } of INJECTION_PATTERNS) {
    if (pattern.test(text)) {
      return { ok: false, reason: `blocked: ${label} pattern detected` }
    }
  }

  // Check secret patterns
  for (const { pattern, label } of SECRET_PATTERNS) {
    if (pattern.test(text)) {
      return { ok: false, reason: `blocked: ${label} pattern detected` }
    }
  }

  return { ok: true }
}
