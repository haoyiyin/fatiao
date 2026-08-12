/**
 * Compact policy text injected into the system prompt when agentMemory is on.
 * Designed to fit in ~1 token window while covering the essential memory behavior.
 *
 * NO pi-hermes-memory import.  NO pi-tui.  NO subprocess.
 *
 * See plan: 20260812-fatiao-native-memory-thin.md
 */

// ── Compact system prompt appendix ─────────────────────────────────

export const MEMORY_POLICY_COMPACT = [
  '## Memory (Auto-Learn)',
  '',
  'You have persistent memory tools: `memory`, `memory_search`, `session_search`.',
  '',
  '**Auto-learn rules:**',
  '- When the user corrects you, save it as a `failure` memory with the correction.',
  '- When the user shares a preference, pattern, or convention, save it proactively.',
  '- Use `memory_search` to recall before answering — avoid repeating covered ground.',
  '- Do NOT save task progress, TODOs, or transient session state.',
  '',
  '**Memory targets:**',
  '- `user`: identity, preferences, communication style',
  '- `memory`: environment facts, tool quirks, durable lessons',
  '- `failure`: corrections, mistakes, rejected approaches',
  '',
  '**Actions:**',
  '- `add`: target + content (required); category + failure_reason optional for failure',
  '- `replace`: target + old_text + content',
  '- `remove`: target + old_text',
  '',
  'Keep entries compact and factual.  One fact per entry.',
].join('\n')

// ── Builder (returns appendix string; callers inject into system prompt) ──

export function buildMemoryPolicyAppendix(): string {
  return '\n\n' + MEMORY_POLICY_COMPACT
}
