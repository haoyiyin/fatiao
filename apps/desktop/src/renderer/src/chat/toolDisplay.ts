/** Pure deterministic tool-label humanizer, primary-target extractor, duration formatter, error snippet helper. No DOM, no hooks. */

/** Built-in & common plugin tools → humanized { verb; target?; rawName; mapped }. */
export type HumanizedTool = { verb: string; target?: string; rawName: string; mapped: boolean }

/** Optional resolver so A2A rows show a bot's display name instead of its raw id. */
export type HumanizeToolOptions = {
  resolveBotName?: (botId: string) => string | undefined
}

/** Map common tool names to humanized verbs + targets. */
export function humanizeToolCall(
  toolName: unknown,
  toolArgs: unknown,
  locale: string,
  tr: (key: string, vars?: Record<string, string | number>) => string,
  options?: HumanizeToolOptions,
): HumanizedTool {
  const name = typeof toolName === 'string' ? toolName : ''
  const args = asRecord(toolArgs)
  const rawName = name

  // read / read_file
  if (name === 'read' || name === 'read_file') {
    return { verb: tr('toolRow.action.readFile'), target: shortPath(args.path ?? args.file_path), rawName, mapped: true }
  }
  // write / write_file
  if (name === 'write' || name === 'write_file') {
    return { verb: tr('toolRow.action.writeFile'), target: shortPath(args.path ?? args.file_path), rawName, mapped: true }
  }
  // edit / patch / edit_file
  if (name === 'edit' || name === 'patch' || name === 'edit_file') {
    return { verb: tr('toolRow.action.editFile'), target: shortPath(args.path ?? args.file_path), rawName, mapped: true }
  }
  // bash / terminal / run_command / shell
  if (name === 'bash' || name === 'terminal' || name === 'run_command' || name === 'shell') {
    const cmd = args.command ?? args.script ?? args.cmd ?? args.input ?? ''
    return { verb: tr('toolRow.action.runCommand'), target: trimPreview(typeof cmd === 'string' ? cmd : ''), rawName, mapped: true }
  }
  // grep / search_files / find / glob / code_search
  if (name === 'grep' || name === 'search_files' || name === 'find' || name === 'glob' || name === 'code_search') {
    const q = args.query ?? args.pattern ?? args.text ?? args.search ?? ''
    return { verb: tr('toolRow.action.searchCode'), target: typeof q === 'string' ? q.slice(0, 60) : '', rawName, mapped: true }
  }
  // web_search / *web*search*
  if (name.includes('web') && name.includes('search')) {
    const q = args.query ?? args.q ?? args.search ?? args.term ?? ''
    return { verb: tr('toolRow.action.webSearch'), target: typeof q === 'string' ? q.slice(0, 60) : '', rawName, mapped: true }
  }
  // web_extract / web_fetch / fetch_url
  if (name === 'web_extract' || name === 'web_fetch' || name === 'fetch_url') {
    const url = args.url ?? args.uri ?? args.href ?? ''
    const host = extractHost(typeof url === 'string' ? url : '')
    return { verb: tr('toolRow.action.fetchWeb'), target: host || (typeof url === 'string' ? url.slice(0, 60) : ''), rawName, mapped: true }
  }
  // a2a.send / a2a_send / delegate_task
  if (name === 'a2a.send' || name === 'a2a_send' || name === 'delegate_task') {
    const raw = firstNonEmptyString(args.targetBotId, args.botId, args.targetBot, args.bot)
    let botStr = '@bot'
    if (raw !== undefined) {
      const stripped = raw.startsWith('@') ? raw.slice(1) : raw
      const resolved =
        options?.resolveBotName?.(raw) || options?.resolveBotName?.(stripped)
      botStr = resolved && resolved.length > 0 ? resolved : raw
    }
    return { verb: tr('toolRow.action.delegateBot', { bot: botStr }), target: botStr.slice(0, 60), rawName, mapped: true }
  }
  // fact_store / fact_feedback — structured per-bot facts
  if (name === 'fact_store' || name === 'fact_feedback') {
    const raw = args.query ?? args.entity ?? args.action ?? ''
    const preview = Array.isArray(raw) ? raw.join(', ') : raw == null ? '' : String(raw)
    return {
      verb: tr(name === 'fact_store' ? 'toolRow.action.factStore' : 'toolRow.action.factFeedback'),
      target: trimPreview(preview),
      rawName,
      mapped: true,
    }
  }
  // memory_* / plugin.memory.*
  if (name.startsWith('memory_') || name.startsWith('plugin.memory.')) {
    const q = args.query ?? args.key ?? args.message ?? ''
    return { verb: tr('toolRow.action.memory'), target: typeof q === 'string' ? q.slice(0, 60) : '', rawName, mapped: true }
  }
  // Fallback: unmapped / third-party — extract first concise param
  const firstParam = extractFirstStringArg(args)
  return { verb: rawName, target: firstParam ?? '', rawName, mapped: false }
}

/** First non-empty trimmed string among candidate values; numbers are ignored. */
function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return undefined
}

/** Extract basename or short path from path-like arg. */
function shortPath(value: unknown): string {
  const s = typeof value === 'string' ? value : ''
  if (!s) return ''
  const base = s.split(/[\\/]/).pop() ?? s
  return base.length > 60 ? base.slice(0, 60) + '…' : base
}

/** Trim command preview to 60 chars, single line. */
function trimPreview(cmd: string): string {
  const line = cmd.indexOf('\n') === -1 ? cmd : cmd.slice(0, cmd.indexOf('\n'))
  return line.length > 60 ? line.slice(0, 60) + '…' : line
}

/** Extract host from URL. */
function extractHost(url: string): string | null {
  try {
    const u = new URL(url)
    return u.host || null
  } catch {
    return null
  }
}

/** Extract first non-empty string arg (query/url/path/name/command). */
function extractFirstStringArg(args: Record<string, unknown>): string | null {
  const priorities = ['query', 'q', 'url', 'uri', 'path', 'file_path', 'name', 'command', 'script', 'pattern', 'text', 'search', 'term', 'message', 'target']
  for (const key of priorities) {
    const v = args[key]
    if (typeof v === 'string' && v.trim().length > 0) return v.slice(0, 60)
  }
  for (const [, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.trim().length > 0) return v.slice(0, 60)
  }
  return null
}

/** Format milliseconds → human string. Clamps negative/NaN, rounds total seconds before split to prevent "1m 60s". */
export function formatToolDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) {
    const rounded = Math.max(1, Math.round(ms))
    return `${rounded}ms`
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)}s`
  }
  const totalSec = Math.round(ms / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${m}m ${s}s`
}

/** Show live timer only when elapsed >= 1000ms. */
export function shouldShowLiveToolTimer(elapsedMs: number): boolean {
  return elapsedMs >= 1000
}

/** Extract first meaningful non-empty line, stripped of boilerplate prefix, capped at 80 chars. */
export function extractToolErrorSnippet(content?: string, toolValue?: unknown): string | null {
  if (typeof content !== 'string' || content.length === 0) {
    if (typeof toolValue === 'string' && toolValue.length > 0) content = toolValue
    else return null
  }
  const lines = content.split('\n').filter((l) => l.trim().length > 0)
  if (lines.length === 0) return null
  let first = lines[0].trim()
  // Strip common boilerplate prefixes
  const prefixes = ['Error:', 'Exception:', 'Failed:', 'ERROR:', 'error:', 'error ', 'Error ']
  for (const p of prefixes) {
    if (first.startsWith(p)) first = first.slice(p.length).trim()
  }
  return first.length > 80 ? first.slice(0, 80) + '…' : first
}

/** Narrow unknown to plain record. */
function asRecord(value: unknown): Record<string, unknown> {
  const out = Object.create(null)
  if (typeof value === 'object' && value !== null) {
    for (const entry of Object.entries(value)) out[entry[0]] = entry[1]
  }
  return out
}
