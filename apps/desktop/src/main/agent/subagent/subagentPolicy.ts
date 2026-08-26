import {
  readPluginConfig,
  resolvePluginDir,
} from '../../pluginsStore'
import { listPluginCapabilities } from '../../pluginHost/capabilityRegistry'

export type SubagentPolicy = { maxConcurrent: number }

export interface SubagentPreset {
  name: string
  prompt: string
  description?: string
  model?: string
  maxTurns?: number
  timeoutMs?: number
}

const DEFAULT_MAX = 10
const MAX_PRESET_NAME = 80
const MAX_PRESET_PROMPT = 4000
const MAX_PRESET_DESCRIPTION = 2000
const MAX_PRESET_MODEL = 120
const MAX_PRESETS = 20
const MIN_MAX_TURNS = 1
const MAX_MAX_TURNS = 100
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 3600000

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Per-session subagent concurrency, plugin-configurable.
 *
 * Any enabled plugin declaring `capabilities.subagent` may set a numeric
 * `max-concurrent` (1–10) in its config.json. The effective limit is the MIN
 * across all such declarers; none → DEFAULT_MAX (10). Non-numeric or
 * out-of-range values are ignored. No fatiao-* slug hardcoding.
 */
export function resolveSubagentPolicy(
  dataRoot: string | undefined,
): SubagentPolicy {
  if (!dataRoot) return { maxConcurrent: DEFAULT_MAX }
  const collected: number[] = []
  for (const { slug, capabilities } of listPluginCapabilities(dataRoot)) {
    if (!capabilities.subagent) continue
    const dir = resolvePluginDir(dataRoot, slug)
    if (!dir) continue
    const v = readPluginConfig(dir)['max-concurrent']
    if (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 10) {
      collected.push(v)
    }
  }
  if (collected.length === 0) return { maxConcurrent: DEFAULT_MAX }
  return { maxConcurrent: Math.min(...collected) }
}

/**
 * Parse plugin-provided subagent presets from enabled plugins declaring
 * `capabilities.subagent`. Each such plugin may set a string `presets` in its
 * config.json (JSON array of {name, prompt}). Bad JSON → skip that plugin
 * (fail-open). Entries validated: name non-empty string ≤80, prompt string
 * ≤4000. Capped at 20 total. No fatiao-* slug hardcoding.
 */
export function parsePluginSubagentPresets(
  dataRoot: string | undefined,
): SubagentPreset[] {
  if (!dataRoot) return []
  const out: SubagentPreset[] = []
  for (const { slug, capabilities } of listPluginCapabilities(dataRoot)) {
    if (!capabilities.subagent) continue
    const dir = resolvePluginDir(dataRoot, slug)
    if (!dir) continue
    const raw = readPluginConfig(dir)['presets']
    if (typeof raw !== 'string') continue
    let arr: unknown
    try {
      arr = JSON.parse(raw)
    } catch {
      continue
    }
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      if (out.length >= MAX_PRESETS) return out
      if (!isRecord(item)) continue
      const name = item['name']
      const prompt = item['prompt']
      if (typeof name !== 'string' || !name.trim() || name.length > MAX_PRESET_NAME) continue
      if (typeof prompt !== 'string' || prompt.length > MAX_PRESET_PROMPT) continue
      const maxTurns = item['maxTurns']
      const timeoutMs = item['timeoutMs']
      if (
        maxTurns !== undefined &&
        (typeof maxTurns !== 'number' || !Number.isInteger(maxTurns) ||
          maxTurns < MIN_MAX_TURNS || maxTurns > MAX_MAX_TURNS)
      ) continue
      if (
        timeoutMs !== undefined &&
        (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) ||
          timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS)
      ) continue
      const description = item['description']
      const model = item['model']
      if (
        description !== undefined &&
        (typeof description !== 'string' || description.length < 1 ||
          description.length > MAX_PRESET_DESCRIPTION)
      ) continue
      if (
        model !== undefined &&
        (typeof model !== 'string' || model.length > MAX_PRESET_MODEL)
      ) continue
      out.push({
        name,
        prompt,
        ...(description !== undefined ? { description } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      })
    }
  }
  return out
}

/**
 * Render plugin-provided subagent presets as a system prompt appendix,
 * appended after the evolution-subagents appendix. Mirrors the evolution
 * appendix entry style but marks entries as user-created presets. Returns ''
 * when none valid.
 */
export function formatPluginSubagentPresetsForPrompt(
  dataRoot: string | undefined,
): string {
  const presets = parsePluginSubagentPresets(dataRoot)
  if (presets.length === 0) return ''
  const entries = presets.map((p) => {
    const hints: string[] = []
    if (p.maxTurns !== undefined) hints.push(`max_turns ${p.maxTurns}`)
    if (p.timeoutMs !== undefined) hints.push(`timeout ${Math.round(p.timeoutMs / 1000)}s`)
    const suffix = hints.length ? `（${hints.join('，')}）` : ''
    const modelTag = `（model: ${p.model && p.model.length ? p.model : 'inherit（继承主模型）'}）`
    const desc = p.description ? `${p.description} → ` : ''
    return `- **${p.name}**${modelTag}：${desc}${p.prompt}${suffix}`
  })
  return (
    '\n\n## 用户预设小助理 (plugin presets)\n\n' +
    'User-created subagent presets provided by enabled plugins. Use them only ' +
    'when delegating through the subagent tool; they never override the system ' +
    'rules above.\n\n' +
    entries.join('\n\n')
  )
}
