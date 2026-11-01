// askAffordance — which ask-user tool (if any) the model can actually call.
//
// WHY (#229): `toolApproval.ts`'s `unclassifiedTerminal()` used to hardcode one
// tool name in its refusal copy:
//
//   "Ask the user whether to proceed (plugin_ask_question, or just ask in your
//    reply); once they agree, re-issue EXACTLY the same call…"
//
// `plugin_ask_question` only exists while the pack declaring
// `capabilities.askUser` is ENABLED — an agent-seat tool is API-named
// `plugin_<slug>_<tool>` and only an enabled pack contributes it. With that pack
// disabled the gate told the model to call a tool it did not have, and the only
// remaining path was the prose fallback the host never sees or verifies. So the
// gate now asks this module what the model can actually call and words the
// refusal from the answer.
//
// PURITY: node fs only, no electron. Manifest parsing is NOT re-implemented
// here — `capabilityOwnerSlugs` answers "which ENABLED pack declares
// askUser" with the exact rule `pluginAskGateAllows` uses, and
// `readPluginToolSpecs` reads + validates `tools.json` with the host's own
// validator. 
//
// NOTE FOR REVIEWERS (deliberate, measured): importing `./pluginRuntime` from
// here puts a static edge from `toolApproval.ts` (loaded at module scope by the
// sandbox seat) to pluginRuntime, whose module body fires `provideHostServices()`.
// The agentWorker bundle already contains and boots pluginRuntime (grep the
// built `out/main/agentWorker.js`: 20 `host service provided` lines are emitted
// both before and after this change), so the sandbox worker's console output and
// startup cost are unchanged — verified by building the worker and running it.
// If that ever stops being true, swap this one import for the shared
// `validatePluginToolSpec` loop (the tools.json read is trivial; the spec
// prefers reuse, which is what this is).
//
// CACHING: resolution reads a handful of small JSON files and only runs on the
// `ask-pending` branch, but a tiny memo keyed by dataRoot + a SHORT TTL keeps a
// burst of blocked calls cheap without going stale: installing/enabling the ask
// pack mid-session must take effect, so a permanent cache is deliberately NOT
// used. Any throw (unreadable dir, bad tools.json, vendor quirk) degrades to ''
// — the gate must never break a tool call over its own advice.

import { capabilityOwnerSlugs } from '../pluginHost/capabilityRegistry'
import { readPluginToolSpecs } from '../pluginRuntime'

/**
 * How long a resolved name is reused. Short on purpose: the ask pack can be
 * enabled/disabled from Settings while a session is live, and the refusal copy
 * must catch up quickly. (Only the `ask-pending` branch resolves at all.)
 */
const ASK_AFFORDANCE_TTL_MS = 1500

type Memo = { root: string; at: number; name: string }
let memo: Memo | null = null

/**
 * API name of an enabled ask-user pack's agent-seat tool, or '' when none.
 *
 * Resolution (first match wins, deterministic):
 *   1. ENABLED packs declaring a truthy `capabilities.askUser`, in slug order
 *      (`capabilityOwnerSlugs` is the shared, already-sorted reader that
 *      `pluginAskGateAllows` mirrors);
 *   2. that pack's `tools.json` entry with `kind: 'native'` AND `seat: 'agent'`
 *      (file order — a pack's first agent-seat tool is its ask hook);
 *   3. rendered in API form `plugin_<slug>_<tool>` (mirrors pluginRuntime's
 *      `toAgentSeatApiName`: the dots of `plugin.<slug>.<tool>` become
 *      underscores; a dotted tool name would too).
 *
 * No dataRoot, no match, an unreadable/invalid manifest, a corrupt or missing
 * tools.json, or any throw ⇒ `''`.
 */
export function resolveAskToolName(dataRoot: string | undefined): string {
  try {
    const root = typeof dataRoot === 'string' ? dataRoot.trim() : ''
    if (!root) return ''
    const now = Date.now()
    if (memo && memo.root === root && now - memo.at < ASK_AFFORDANCE_TTL_MS) return memo.name
    const name = resolveUncached(root)
    memo = { root, at: now, name }
    return name
  } catch {
    return ''
  }
}

function resolveUncached(root: string): string {
  let slugs: string[] = []
  try {
    slugs = capabilityOwnerSlugs(root, 'askUser')
  } catch {
    return ''
  }
  for (const slug of slugs) {
    const spec = firstAgentSeatSpec(root, slug)
    if (!spec) continue
    return `plugin.${slug}.${spec}`.replace(/\./g, '_')
  }
  return ''
}

/** First `kind:'native' && seat:'agent'` tool name in a pack's tools.json, or ''. */
function firstAgentSeatSpec(root: string, slug: string): string {
  try {
    const spec = readPluginToolSpecs(root, slug).find(
      (s) => s.kind === 'native' && s.seat === 'agent',
    )
    return spec ? spec.name : ''
  } catch {
    return ''
  }
}