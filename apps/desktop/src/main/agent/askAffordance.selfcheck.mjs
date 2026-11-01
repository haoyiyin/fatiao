#!/usr/bin/env node
/**
 * askAffordance selfcheck — issue #229.
 *
 *   node --import tsx apps/desktop/src/main/agent/askAffordance.selfcheck.mjs
 *
 * The bug: `toolApproval.ts` `unclassifiedTerminal()` (the `ask-pending` branch)
 * hardcoded `plugin_ask_question` in its refusal copy. That tool only exists
 * while a pack declaring `capabilities.askUser` is ENABLED — an agent-seat tool
 * is API-named `plugin_<slug>_<tool>`. With the ask pack disabled the gate told
 * the model to call a tool it did not have, and the only remaining path was the
 * prose fallback the host never sees or verifies.
 *
 * This gate owns the NAME-specific half of that contract (the shape half stays
 * in toolApproval.selfcheck.mjs):
 *   ① enabled pack with `capabilities.askUser` + a native/agent tool
 *     ⇒ `plugin_<slug>_<tool>`
 *   ② same pack disabled (`disabled.json`)                    ⇒ ''
 *   ③ only tool is kind:'desktop' / seat:'ui' / seat:'host'   ⇒ ''
 *   ④ `capabilities` absent (and askUser:false)               ⇒ ''
 *   ⑤ two ask packs ⇒ deterministic: the slug-sorted-first wins
 *   ⑥ undefined dataRoot                                      ⇒ '', no throw
 *   ⑦ corrupt plugin.json / corrupt tools.json                ⇒ '', no throw
 *   ⑧ cache TTL: enabling the pack mid-session must take effect (a permanent
 *     cache reds this one)
 *   ⑨ through `decideToolCall`: the ask-pending reason names the tool when the
 *     pack is enabled, and contains NO `plugin_` tool name when it is not
 *
 * Every scenario uses its OWN temp dataRoot (the resolver memo is keyed by
 * dataRoot), and FATIAO_DATA_ROOT is repointed per decision scenario because
 * the gate resolves the root through `resolveLlmDataRoot()`.
 *
 * Falsifiability (each was made to fail on purpose before landing, see the lane
 * report): ① reds if the kind/seat filter is dropped; ⑨'s "no plugin_ name"
 * half reds if `unclassifiedTerminal` hardcodes a name again; ⑧ reds if the memo
 * TTL is removed.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// toolApproval's diag() resolves FATIAO_DATA_ROOT lazily; keep the audit trail
// out of the real data root (same isolation as toolApproval.selfcheck.mjs).
const diagRoot = mkdtempSync(join(tmpdir(), 'fatiao-askaffordance-'))
process.env['FATIAO_DATA_ROOT'] = diagRoot
process.env['FATIAO_APPROVAL_RULES'] = '1'

const { resolveAskToolName } = await import('./askAffordance.ts')
const { decideToolCall, rememberRunContext } = await import('./toolApproval.ts')
const { __resetApprovalMemoryForTest } = await import('./approvalMemory.ts')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const roots = []
function tempRoot(tag) {
  const dr = mkdtempSync(join(tmpdir(), `fatiao-askaff-${tag}-`))
  roots.push(dr)
  return dr
}

/** One fake pack: plugin.json (+ optional capabilities) and a tools.json list. */
function writePack(dr, slug, { capabilities, tools, disabled = false, rawManifest, rawTools } = {}) {
  const dir = join(dr, 'agent', 'plugins', slug)
  mkdirSync(dir, { recursive: true })
  const manifest = { id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['tools'] }
  if (capabilities !== undefined) manifest.capabilities = capabilities
  writeFileSync(join(dir, 'plugin.json'), rawManifest ?? JSON.stringify(manifest, null, 2))
  if (rawTools !== undefined) {
    writeFileSync(join(dir, 'tools.json'), rawTools)
  } else if (tools !== undefined) {
    writeFileSync(join(dir, 'tools.json'), JSON.stringify({ tools }, null, 2))
  }
  if (disabled) writeDisabled(dr, [slug])
  return dir
}

function writeDisabled(dr, slugs) {
  mkdirSync(join(dr, 'agent', 'plugins'), { recursive: true })
  writeFileSync(join(dr, 'agent', 'plugins', 'disabled.json'), JSON.stringify(slugs, null, 2))
}

const agentTool = (name, extra = {}) => ({
  name,
  kind: 'native',
  seat: 'agent',
  description: `ask via ${name}`,
  parameters: { type: 'object', properties: {} },
  ...extra,
})

// ── ① enabled ask pack with a native/agent tool ─────────────────────────────
{
  const dr = tempRoot('on')
  writePack(dr, 'ask', { capabilities: { askUser: true }, tools: [agentTool('question')] })
  const got = resolveAskToolName(dr)
  check('① enabled ask pack + native/agent tool ⇒ plugin_<slug>_<tool>', got === 'plugin_ask_question', got)
}

// ── ①b the first native/agent tool wins inside one pack (file order) ────────
{
  const dr = tempRoot('order')
  writePack(dr, 'ask', {
    capabilities: { askUser: true },
    tools: [agentTool('first'), agentTool('second')],
  })
  const got = resolveAskToolName(dr)
  check('①b a pack with two agent tools resolves deterministically (first in tools.json)', got === 'plugin_ask_first', got)
}

// ── ② same pack, disabled ───────────────────────────────────────────────────
{
  const dr = tempRoot('off')
  writePack(dr, 'ask', { capabilities: { askUser: true }, tools: [agentTool('question')], disabled: true })
  const got = resolveAskToolName(dr)
  check('② disabled pack (disabled.json) ⇒ ""', got === '', JSON.stringify(got))
}

// ── ③ enabled, but no native/agent tool ─────────────────────────────────────
{
  // kind:'desktop' — a FAMILY-layer tool, never an agent-seat instance tool.
  const dr = tempRoot('desktop')
  writePack(dr, 'ask', {
    capabilities: { askUser: true },
    tools: [{ name: 'file.search', kind: 'desktop', target: 'file.search', description: 'd', parameters: { type: 'object', properties: {} } }],
  })
  const got = resolveAskToolName(dr)
  check("③ only tool is kind:'desktop' ⇒ \"\"", got === '', JSON.stringify(got))
}
{
  // seat:'ui' is not a legal native seat (host|agent); the spec is skipped.
  const dr = tempRoot('ui')
  writePack(dr, 'ask', {
    capabilities: { askUser: true },
    tools: [agentTool('question', { seat: 'ui' })],
  })
  const got = resolveAskToolName(dr)
  check("③ only tool is seat:'ui' ⇒ \"\" (invalid spec, skipped, no throw)", got === '', JSON.stringify(got))
}
{
  // native with no seat = host seat; the model cannot call it.
  const dr = tempRoot('host')
  writePack(dr, 'ask', {
    capabilities: { askUser: true },
    tools: [{ name: 'question', kind: 'native', description: 'd', parameters: { type: 'object', properties: {} } }],
  })
  const got = resolveAskToolName(dr)
  check("③ only tool is native host-seat (no seat) ⇒ \"\"", got === '', JSON.stringify(got))
}

// ── ④ no askUser declaration ────────────────────────────────────────────────
{
  const dr = tempRoot('nocap')
  writePack(dr, 'ask', { tools: [agentTool('question')] }) // capabilities absent
  const got = resolveAskToolName(dr)
  check('④ pack with capabilities absent ⇒ "" (no accidental match)', got === '', JSON.stringify(got))
}
{
  const dr = tempRoot('capfalse')
  writePack(dr, 'ask', { capabilities: { askUser: false }, tools: [agentTool('question')] })
  const got = resolveAskToolName(dr)
  check('④b capabilities.askUser === false ⇒ ""', got === '', JSON.stringify(got))
}
{
  // A non-ask capability owning an agent tool must not be mistaken for an ask pack.
  const dr = tempRoot('othercap')
  writePack(dr, 'todo', { capabilities: { todo: true }, tools: [agentTool('todo')] })
  const got = resolveAskToolName(dr)
  check('④c a pack with a different capability ⇒ ""', got === '', JSON.stringify(got))
}

// ── ⑤ two ask packs ⇒ deterministic (slug-sorted first) ─────────────────────
{
  const dr = tempRoot('two')
  // Write in reverse order so the answer cannot come from directory order luck.
  writePack(dr, 'zeta-ask', { capabilities: { askUser: true }, tools: [agentTool('prompt')] })
  writePack(dr, 'alpha-ask', { capabilities: { askUser: true }, tools: [agentTool('question')] })
  const got = resolveAskToolName(dr)
  check('⑤ two ask packs ⇒ slug-sorted-first wins (alpha-ask)', got === 'plugin_alpha-ask_question', got)
  check('⑤b the loser pack is NOT returned', got !== 'plugin_zeta-ask_prompt', got)
}
{
  // Control for ⑤: only the later slug installed ⇒ it wins.
  const dr = tempRoot('zetaonly')
  writePack(dr, 'zeta-ask', { capabilities: { askUser: true }, tools: [agentTool('prompt')] })
  const got = resolveAskToolName(dr)
  check('⑤c with only zeta-ask present it resolves', got === 'plugin_zeta-ask_prompt', got)
}

// ── ⑥ no dataRoot ───────────────────────────────────────────────────────────
{
  let threw = false
  let got = 'x'
  try {
    got = resolveAskToolName(undefined)
  } catch {
    threw = true
  }
  check('⑥ undefined dataRoot ⇒ "" and no throw', !threw && got === '', JSON.stringify(got))
  check('⑥b empty-string dataRoot ⇒ ""', resolveAskToolName('') === '')
}

// ── ⑦ corrupt manifests / tools ─────────────────────────────────────────────
{
  const dr = tempRoot('badmanifest')
  writePack(dr, 'ask', {
    rawManifest: '{ this is not json',
    tools: [agentTool('question')],
  })
  let threw = false
  let got = 'x'
  try {
    got = resolveAskToolName(dr)
  } catch {
    threw = true
  }
  check('⑦ corrupt plugin.json ⇒ "" and no throw', !threw && got === '', JSON.stringify(got))
}
{
  const dr = tempRoot('badtools')
  writePack(dr, 'ask', {
    capabilities: { askUser: true },
    rawTools: '{ nope',
  })
  let threw = false
  let got = 'x'
  try {
    got = resolveAskToolName(dr)
  } catch {
    threw = true
  }
  check('⑦b corrupt tools.json ⇒ "" and no throw', !threw && got === '', JSON.stringify(got))
}
{
  // A manifest that is schema-invalid (unknown capability key) must not match.
  const dr = tempRoot('badschema')
  writePack(dr, 'ask', { rawManifest: JSON.stringify({ id: 'ask', name: 'ask', version: '1.0.0', api: 2, capabilities: { askUser: true, bogusKey: true } }) })
  const got = resolveAskToolName(dr)
  check('⑦c schema-invalid manifest ⇒ ""', got === '', JSON.stringify(got))
}
{
  // Nonexistent dataRoot (no agent/plugins dir at all) ⇒ ''.
  const got = resolveAskToolName(join(tmpdir(), `fatiao-askaff-missing-${process.pid}`))
  check('⑦d nonexistent dataRoot ⇒ ""', got === '', JSON.stringify(got))
}

// ── ⑧ the memo is a SHORT-TTL cache, not a permanent one ────────────────────
{
  const dr = tempRoot('ttl')
  writePack(dr, 'ask', { capabilities: { askUser: true }, tools: [agentTool('question')], disabled: true })
  const before = resolveAskToolName(dr)
  check('⑧ pack disabled at first look ⇒ ""', before === '', JSON.stringify(before))
  // Enable it mid-session (same root — this is the permanent-cache killer).
  writeDisabled(dr, [])
  // Wait past the resolver's TTL (1.5s) without sleeping long.
  await new Promise((r) => setTimeout(r, 1700))
  const after = resolveAskToolName(dr)
  check('⑧b enabling the pack mid-session takes effect after the TTL', after === 'plugin_ask_question', after)
  // And disabling it again must also be picked up (no one-way latch).
  writeDisabled(dr, ['ask'])
  await new Promise((r) => setTimeout(r, 1700))
  const offAgain = resolveAskToolName(dr)
  check('⑧c disabling it again takes effect too', offAgain === '', JSON.stringify(offAgain))
}

// ── ⑨ through decideToolCall (the real gate) ────────────────────────────────
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-askaff-ws-'))
  roots.push(ws)

  // (a) with an enabled ask pack, the reason names THAT tool.
  const withAsk = tempRoot('gate-on')
  writePack(withAsk, 'fakeask', { capabilities: { askUser: true }, tools: [agentTool('question')] })
  process.env['FATIAO_DATA_ROOT'] = withAsk
  __resetApprovalMemoryForTest()
  const sid = 's-ask-aff-on'
  const run = 'r-ask-aff-on'
  rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
  const on = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --affordance' } })
  check('⑨ ask-pending branch still blocks', on.allow === false && on.source === 'ask-pending', JSON.stringify(on))
  check(
    '⑨b with the ask pack ENABLED the reason names its API tool',
    on.reason.includes('plugin_fakeask_question') &&
      /Ask the user whether to proceed \(plugin_fakeask_question, or just ask in your reply\)/.test(on.reason),
    on.reason,
  )

  // (b) with no ask pack, the reason must contain NO plugin_ tool name at all.
  const noAsk = tempRoot('gate-off')
  writePack(noAsk, 'fakeask', { capabilities: { askUser: true }, tools: [agentTool('question')], disabled: true })
  process.env['FATIAO_DATA_ROOT'] = noAsk
  __resetApprovalMemoryForTest()
  const sid2 = 's-ask-aff-off'
  const run2 = 'r-ask-aff-off'
  rememberRunContext(sid2, run2, { cwd: ws, approvals: 'auto', attended: true })
  const off = await decideToolCall({ sessionId: sid2, runId: run2, toolName: 'bash', args: { command: 'quiet-tool --affordance' } })
  check('⑨c ask-pending branch still blocks without the pack', off.allow === false && off.source === 'ask-pending', JSON.stringify(off))
  check(
    '⑨d with the ask pack DISABLED the reason contains NO plugin_ tool name',
    // Both renderings: the API form the model calls (plugin_ask_question) and
    // the registry form (plugin.ask.question). A hardcoded dot name would slip
    // past a plugin_-only regex, so both are excluded here.
    !/plugin_[A-Za-z0-9_-]+/.test(off.reason) && !/plugin\.[a-z0-9]/.test(off.reason),
    off.reason,
  )
  check(
    '⑨e and it still tells the model to ask in the reply',
    /Ask the user whether to proceed \(just ask in your reply\)/.test(off.reason),
    off.reason,
  )
  // The rest of the sentence must be identical in both wordings (5-minute
  // window, "not a refusal", re-issue instructions).
  const tail = /once they agree, re-issue EXACTLY the same call — it will be allowed for 5 minutes, and this session will stop asking about the same action\. Do not re-issue it before the user agrees\. If they reply after those 5 minutes, the window has expired: ask them again, then re-issue the same call — this is not a refusal\.$/
  check('⑨f the pinned tail is byte-identical in both wordings',
    tail.test(on.reason) && tail.test(off.reason),
    JSON.stringify({ onTail: tail.test(on.reason), offTail: tail.test(off.reason) }))

  // (c) a throwing resolver must not break the tool call. `<root>/agent/plugins`
  // is a regular FILE here, so the store's readdirSync throws ENOTDIR from
  // inside capabilityOwnerSlugs — exactly the shape a damaged/odd profile has.
  // (Verified falsifiable: delete askAffordance's try/catch + the gate's own,
  // and ⑨g/⑨h red because decideToolCall rejects.)
  const filesRoot = tempRoot('gate-throw')
  mkdirSync(join(filesRoot, 'agent'), { recursive: true })
  writeFileSync(join(filesRoot, 'agent', 'plugins'), 'not a directory')
  process.env['FATIAO_DATA_ROOT'] = filesRoot
  __resetApprovalMemoryForTest()
  const sid3 = 's-ask-aff-throw'
  const run3 = 'r-ask-aff-throw'
  rememberRunContext(sid3, run3, { cwd: ws, approvals: 'auto', attended: true })
  let broke = false
  let threw2 = await decideToolCall({ sessionId: sid3, runId: run3, toolName: 'bash', args: { command: 'quiet-tool --affordance' } }).catch(() => {
    broke = true
    return null
  })
  check('⑨g a broken dataRoot never breaks the tool call', !broke && threw2 !== null && threw2.source === 'ask-pending', JSON.stringify(threw2))
  check('⑨h and it degrades to the no-tool wording', threw2 !== null && /just ask in your reply/.test(threw2.reason), threw2 === null ? 'null' : threw2.reason)
}

// ── ⑩ the helper stays pure node fs (no electron in its graph) ──────────────
{
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('./askAffordance.ts', import.meta.url), 'utf8'))
  check('⑩ askAffordance imports nothing from electron (static or dynamic)',
    !/from\s+['"]electron['"]/.test(src) && !/import\(\s*['"]electron['"]\s*\)/.test(src) && !/require\(\s*['"]electron['"]\s*\)/.test(src))
}

// ── ⑪ agreement with pluginRuntime's own agent-seat name derivation ─────────
// askAffordance builds the name itself (`plugin.<slug>.<tool>` → API form)
// from the same specs `pluginRuntime.listAgentSeatToolApiNames` derives its
// names from. Two renderings of one rule can drift, so pin that this module's
// answer is a member of the runtime's list for the same files. The runtime
// reader runs in a CHILD process so its host-service registration log cannot
// interleave with this gate's output.
{
  const dr = tempRoot('parity')
  writePack(dr, 'ask', { capabilities: { askUser: true }, tools: [agentTool('question')] })
  writePack(dr, 'other', { tools: [agentTool('thing')] })
  // A probe FILE (not `-e`): tsx resolves a .ts entry differently under -e.
  const probe = join(dr, 'parity-probe.mjs')
  writeFileSync(
    probe,
    `const m = await import(${JSON.stringify(new URL('../pluginRuntime.ts', import.meta.url).href)})\n` +
      `const fn = m.listAgentSeatToolApiNames ?? m.default?.listAgentSeatToolApiNames\n` +
      `console.log(JSON.stringify(fn(${JSON.stringify(dr)})))\n`,
  )
  let runtimeNames = []
  let parityErr = ''
  try {
    const out = execFileSync(process.execPath, ['--import', 'tsx', probe], {
      cwd: new URL('../../..', import.meta.url).pathname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // pluginRuntime's module body logs its host-service registrations on
    // stdout; the probe's JSON is the last line that parses as an array.
    for (const line of out.trim().split('\n').reverse()) {
      try {
        const v = JSON.parse(line)
        if (Array.isArray(v)) {
          runtimeNames = v
          break
        }
      } catch {
        /* not the payload line */
      }
    }
    if (runtimeNames.length === 0 && !out.includes('[]')) parityErr = parityErr || 'probe produced no array'
  } catch (e) {
    parityErr = e instanceof Error ? e.message : String(e)
  }
  const mine = resolveAskToolName(dr)
  check('⑪ resolved name equals pluginRuntime.listAgentSeatToolApiNames output',
    mine === 'plugin_ask_question' && runtimeNames.includes(mine), JSON.stringify({ mine, runtimeNames, parityErr }))
  check("⑪b the runtime reader sees the non-ask pack's agent tool too (control)",
    runtimeNames.includes('plugin_other_thing'), JSON.stringify({ runtimeNames, parityErr }))
}

for (const r of roots) {
  try {
    rmSync(r, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}
try {
  rmSync(diagRoot, { recursive: true, force: true })
} catch {
  /* best effort */
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
