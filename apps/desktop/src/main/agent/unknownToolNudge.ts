/**
 * #149 lane D — the pi-loop half of the unknown-tool recovery surface.
 *
 * `@earendil-works/pi-agent-core` resolves a tool call against the MODEL's own
 * tool array (`dist/agent-loop.js:393-401`, `prepareToolCall`) and on a miss
 * returns `createErrorToolResult('Tool ' + name + ' not found')` BEFORE
 * `beforeToolCall` and before the fatiao registry ever see the name. So the
 * recovery text that `tools/registry.ts unknownToolMessage()` now returns for
 * the `tools:invoke` IPC path can never reach the model inside the agent loop:
 * the model gets the bare sentence with no candidates — exactly the state that
 * made #149's run declare the tools placeholders and burn 374 s with zero
 * artifacts.
 *
 * This module is the pure half of the fix: recognize pi's sentence, build the
 * corrective steer line from the names that are really registered, and rate
 * limit it so a model that keeps inventing names is nudged once per name per
 * run, not every turn.
 *
 * Pure by contract: no electron, no fs, no pi imports — it selfchecks in plain
 * node (`unknownToolNudge.selfcheck.mjs`), same shape as `registry.selfcheck.mjs`.
 */
import { listTools, suggestToolNames } from '../tools/registry'

/**
 * pi's not-found wording verbatim: `Tool ${toolCall.name} not found`. Tolerant
 * of surrounding whitespace/newlines only — anything else (including the
 * registry's own `Unknown tool: … does not exist.` text, which is the
 * `tools:invoke` path) must NOT parse, so the two surfaces stay distinct and
 * one rejection never produces two corrections.
 */
const PI_UNKNOWN_TOOL_RE = /^\s*Tool (.+) not found\s*$/

/** The invented name pi refused, or null when the text is not pi's not-found
 * sentence. `(.+)` never matches across a newline, so a multi-line tool result
 * that merely mentions the sentence cannot be mistaken for one. */
export function parseUnknownToolName(text: string): string | null {
  if (typeof text !== 'string') return null
  const m = PI_UNKNOWN_TOOL_RE.exec(text)
  if (!m) return null
  const name = m[1].trim()
  // 'Tool  not found' carries no name, so there is nothing to correct.
  return name === '' ? null : name
}

/**
 * pi's own core tools. They are NOT in the fatiao registry (pi owns them) but
 * they are callable, and `read_client` must resolve to `read`. Mirrors the
 * private `BUILTIN_TOOL_NAMES` list in `tools/registry.ts`, which owns the other
 * not-found surface.
 */
const PI_BUILTIN_TOOL_NAMES = ['read', 'bash', 'edit', 'write']

/**
 * Registry ids are dotted product ids (`artifact.import`); the model's tool
 * array carries the API form (`artifact_import`) because OpenAI-compatible
 * `function.name` must match ^[a-zA-Z0-9_-]+$ — see `agent/piTools.ts
 * toApiToolName`. A nudge must name what the model can actually type back, or
 * the correction produces a second not-found. Kept as a local mirror so this
 * module does not drag the electron-side bridging into the pure layer.
 */
function callableName(registryName: string): string {
  return registryName.replace(/\./g, '_')
}

/** The candidate pool when the caller does not supply one: real registry names
 * as they are at this moment (bridged + family tools) plus the pi builtins. */
function nudgeCandidates(): string[] {
  const names = new Set<string>(PI_BUILTIN_TOOL_NAMES)
  for (const tool of listTools()) names.add(tool.name)
  return [...names]
}

/** One candidate, printed in the form the model can call, with the dotted
 * product id alongside when the two differ. */
function formatCandidate(registryName: string): string {
  const callable = callableName(registryName)
  return callable === registryName
    ? `\`${callable}\``
    : `\`${callable}\` (registry id \`${registryName}\`)`
}

/**
 * The corrective line to steer into the live stream. Says, in order: (a) the
 * name it used is not a tool and why the call died, (b) the closest real names
 * (or, when nothing is close, that nothing is close — without inventing a
 * candidate), and (c) that the tools are real and callable, not placeholders,
 * so a model on the edge of giving up re-issues the step instead of concluding
 * the tool surface is fake.
 *
 * `candidates` is optional so the wiring keeps the one-arg call and gets the
 * live registry pool; the selfcheck passes an explicit pool for determinism.
 */
export function unknownToolNudge(name: string, candidates?: Iterable<string>): string {
  const asked = typeof name === 'string' ? name.trim() : ''
  const pool = candidates ? [...candidates] : nudgeCandidates()
  const suggestions = suggestToolNames(asked, pool)
  const head =
    `Host correction: \`${asked}\` is not a tool — pi has no tool by that name, ` +
    `so the call was rejected before any handler ran.`
  if (suggestions.length === 0) {
    return (
      `${head} Nothing in the current tool registry is close to that name either. ` +
      'That means the name was wrong, not that the tooling is broken: every tool you ' +
      'were given is real and callable. Re-read the tool list you were given, pick the ' +
      'entry whose description fits the step you need, and call it by that exact name.'
    )
  }
  const listed = suggestions.map(formatCandidate).join(', ')
  return (
    `${head} Closest real tools you can call right now: ${listed}. These are live, ` +
    'callable tools, not placeholders — re-issue the step with one of these names ' +
    'exactly as it appears in your tool list (or another entry from that list) and ' +
    'keep going.'
  )
}

/**
 * Once per (runId, name). A resident pi session survives many runs, so the
 * state is per-instance and the instance is created per run in `piSession.ts`;
 * seeing a new runId resets the bookkeeping, and within one run a name that was
 * already corrected is never steered again — a model that re-emits the same
 * hallucination every turn must not be fed the same lecture every turn.
 */
export class NudgeGuard {
  private runId: string | undefined
  private fired = new Set<string>()

  /** True = fire the nudge for this (runId, toolName) and record it. */
  shouldFire(runId: string, toolName: string): boolean {
    if (typeof runId !== 'string' || runId === '') return false
    const name = typeof toolName === 'string' ? toolName.trim() : ''
    if (name === '') return false
    if (this.runId !== runId) {
      this.runId = runId
      this.fired.clear()
    }
    if (this.fired.has(name)) return false
    this.fired.add(name)
    return true
  }
}
