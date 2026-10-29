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
 * QA-1029b: the OTHER refusal. The shared pool sometimes streams a `tool_calls`
 * entry whose `function.name` is the empty string, so pi resolves the empty name
 * and answers `Tool  not found` — two spaces, no name. `parseUnknownToolName`
 * deliberately returns null for that (nothing to correct), so before this lane
 * the loop emitted no steer at all and the model repeated the same nameless call
 * until the turn's budget died. The sentinel is the empty name itself: it is what
 * arrived, and it is what the diag records.
 */
export const NAMELESS_TOOL_CALL = ''

/**
 * The guard key for the nameless case. `NudgeGuard.shouldFire` refuses an empty
 * name (`''` is the "nothing to correct" case), so the once-per-run dedupe needs
 * a real token — the diag still records the empty parsed name.
 */
export const NAMELESS_TOOL_GUARD_KEY = 'nameless_tool_call'

/** pi's nameless sentence verbatim. Anchored like the named one, so a multi-line
 * result that merely mentions the sentence cannot be mistaken for a refusal. */
const PI_NAMELESS_TOOL_RE = /^\s*Tool\s+not found\s*$/

/** True ONLY for pi's nameless refusal. Disjoint from `parseUnknownToolName`,
 * which stays null for the same text — one rejection, one corrector. */
export function parseNamelessToolCall(text: string): boolean {
  return typeof text === 'string' && PI_NAMELESS_TOOL_RE.test(text)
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
 * The corrective line for a call that arrived with NO name at all (see
 * `parseNamelessToolCall`). Same job as `unknownToolNudge`, different fault: the
 * model asked for a tool but the `function.name` field was empty, so nothing
 * could run. Says, in order: (a) no name arrived so nothing ran, (b) this is a
 * reply-format fault, not a missing tool (so it must not go hunting for a tool it
 * "forgot" or give up on the surface), (c) re-issue the SAME step with an exact
 * name from the tool list — with the real pool as the tail, capped so the steer
 * stays one line. It names no candidate it cannot know and no model, and it never
 * claims the reply was cut (that is the separate length notice).
 *
 * `candidates` is optional, exactly like `unknownToolNudge`: the wiring gets the
 * live registry pool, the selfcheck passes an explicit pool.
 */
export function namelessToolNudge(candidates?: Iterable<string>): string {
  const pool = candidates ? [...candidates] : nudgeCandidates()
  const listed = pool
    .slice(0, 6)
    .map((name) => `\`${callableName(name)}\``)
    .join(', ')
  return (
    'Host correction: that tool call arrived with no tool name — the name field ' +
    'was empty, so nothing ran and no handler was reached. This is a reply-format ' +
    'fault on the way the call was written, not a missing tool: every tool you were ' +
    'given is real and callable. Re-issue the SAME step, this time with the exact ' +
    'name of the tool you need, copied from your tool list' +
    (listed ? `. Tools you can call right now: ${listed}` : '') +
    '. Do not repeat the call with an empty name.'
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
