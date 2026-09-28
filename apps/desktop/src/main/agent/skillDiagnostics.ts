/**
 * Surface pi's own skill diagnostics (ResourceLoader.getSkills().diagnostics).
 *
 * pi owns the semantics: it silently drops a SKILL.md whose YAML breaks or whose
 * description is missing/empty, reporting the reason as a diagnostic — while the
 * host used to discard the reload result entirely, so the skill just vanished
 * from the agent's view with no trace. Logging pi's diagnostics (instead of a
 * hand-copied rule set) keeps the judgement drift-free across pi upgrades.
 */
const seen = new Set<string>()

export function reportSkillDiagnostics(loader: { getSkills?: () => unknown }): void {
  let result: unknown
  try {
    result = loader.getSkills?.()
  } catch {
    return
  }
  const diagnostics = (result as { diagnostics?: unknown } | undefined)?.diagnostics
  if (!Array.isArray(diagnostics)) return
  for (const entry of diagnostics) {
    if (typeof entry !== 'object' || entry === null) continue
    const { message, path } = entry as { message?: unknown; path?: unknown }
    if (typeof message !== 'string' || message.trim() === '') continue
    const where = typeof path === 'string' ? path : ''
    const key = `${where}|${message}`
    if (seen.has(key)) continue
    seen.add(key)
    console.warn(`[skills] ${where ? `${where}: ` : ''}${message}`)
  }
}
