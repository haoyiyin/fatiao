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
const { decideToolCall, rememberRunContext, __resetApprovalState } = await import('./toolApproval.ts')
const {
  beginApprovalRunContext,
  endApprovalRunContext,
  respondToApproval,
  __resetApprovalUiForTest,
} = await import('./approvalUi.ts')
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
// Host-owned blocking approval card (Layer 2): Guardian deterministically
// escalates (FATIAO_APPROVAL_GUARDIAN=0), so attended calls with a live card
// channel must block on the host card and resolve through respondToApproval —
// no soft-boundary ask-pending, and no dependency on an optional ask pack.
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-askaff-ws-'))
  roots.push(ws)
  const prevGuardian = process.env['FATIAO_APPROVAL_GUARDIAN']
  process.env['FATIAO_APPROVAL_GUARDIAN'] = '0'

  const resetGate = () => {
    __resetApprovalState()
    __resetApprovalMemoryForTest()
    __resetApprovalUiForTest()
  }

  // Run decideToolCall with a live host approval channel; capture events and
  // answer the emitted card via respondToApproval.
  async function runWithCard(sid, run, root, response) {
    process.env['FATIAO_DATA_ROOT'] = root
    resetGate()
    rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
    const events = []
    const responses = []
    beginApprovalRunContext(sid, run, (ev) => {
      events.push(ev)
      if (ev.kind === 'approval_request' && ev.approvalRequest) {
        responses.push(
          respondToApproval({
            requestId: ev.approvalRequest.requestId,
            choice: response.choice,
            ...(response.reason ? { reason: response.reason } : {}),
          }),
        )
      }
    })
    const decision = await decideToolCall({
      sessionId: sid,
      runId: run,
      toolName: 'bash',
      args: { command: 'quiet-tool --affordance' },
    })
    endApprovalRunContext(sid)
    return { decision, events, responses }
  }

  try {
    // (a) enabled ask pack + attended + live host card channel: blocks on the
    // host card, resolves via respondToApproval, never ask-pending.
    const withAsk = tempRoot('gate-on')
    writePack(withAsk, 'fakeask', { capabilities: { askUser: true }, tools: [agentTool('question')] })
    const on = await runWithCard('s-ask-aff-on', 'r-ask-aff-on', withAsk, { choice: 'once' })
    const onReqs = on.events.filter((e) => e.kind === 'approval_request')
    const onResolved = on.events.filter((e) => e.kind === 'approval_resolved')
    check(
      '⑨a attended call blocks on the host approval card (approval_request emitted)',
      onReqs.length === 1 && onReqs[0].approvalRequest?.toolName === 'bash' && on.responses[0]?.ok === true,
      JSON.stringify({ reqs: onReqs.length, responses: on.responses }),
    )
    check(
      '⑨b approving via respondToApproval returns allow:true, source:user-allow',
      on.decision.allow === true && on.decision.source === 'user-allow' && onResolved.length === 1,
      JSON.stringify({ decision: on.decision, resolved: onResolved.length }),
    )
    check(
      '⑨c the host card path never uses soft-boundary ask-pending',
      on.decision.source !== 'ask-pending' && !/ask-pending/i.test(on.decision.reason),
      JSON.stringify(on.decision),
    )

    // (b) ask pack DISABLED: host card still fires and resolves cleanly.
    const noAsk = tempRoot('gate-off')
    writePack(noAsk, 'fakeask', { capabilities: { askUser: true }, tools: [agentTool('question')], disabled: true })
    const off = await runWithCard('s-ask-aff-off', 'r-ask-aff-off', noAsk, { choice: 'once' })
    check(
      '⑨d with the ask pack DISABLED the host card still fires',
      off.events.some((e) => e.kind === 'approval_request') && off.responses[0]?.ok === true,
      JSON.stringify({ kinds: off.events.map((e) => e.kind) }),
    )
    check(
      '⑨e with the ask pack DISABLED it resolves cleanly to user-allow',
      off.decision.allow === true && off.decision.source === 'user-allow',
      JSON.stringify(off.decision),
    )

    // (c) user denies on the card: source user-deny, no plugin_* tool names.
    const denied = await runWithCard('s-ask-aff-deny', 'r-ask-aff-deny', noAsk, {
      choice: 'deny',
      reason: 'not now',
    })
    check(
      '⑨f denying on the card returns allow:false, source:user-deny',
      denied.decision.allow === false && denied.decision.source === 'user-deny',
      JSON.stringify(denied.decision),
    )
    check(
      '⑨g denial copy never names any disabled plugin_* tool',
      !/plugin_[A-Za-z0-9_-]+/.test(denied.decision.reason) && !/plugin\.[a-z0-9]/.test(denied.decision.reason),
      denied.decision.reason,
    )

    // (d) attended run with NO approval UI channel fails closed (source rules),
    // never emits ask-pending, never names a disabled plugin_* tool.
    const noUiRoot = tempRoot('gate-no-ui')
    writePack(noUiRoot, 'fakeask', { capabilities: { askUser: true }, tools: [agentTool('question')], disabled: true })
    process.env['FATIAO_DATA_ROOT'] = noUiRoot
    resetGate()
    rememberRunContext('s-ask-aff-noui', 'r-ask-aff-noui', { cwd: ws, approvals: 'auto', attended: true })
    const noUi = await decideToolCall({
      sessionId: 's-ask-aff-noui',
      runId: 'r-ask-aff-noui',
      toolName: 'bash',
      args: { command: 'quiet-tool --affordance' },
    })
    check(
      '⑨h attended call with NO approval UI channel fails closed (source:rules)',
      noUi.allow === false && noUi.source === 'rules' && noUi.source !== 'ask-pending',
      JSON.stringify(noUi),
    )
    check(
      '⑨i no-UI failure never emits ask-pending and never names a disabled plugin_* tool',
      !/ask-pending/i.test(noUi.source) &&
        !/plugin_[A-Za-z0-9_-]+/.test(noUi.reason) &&
        !/plugin\.[a-z0-9]/.test(noUi.reason),
      noUi.reason,
    )

    // (e) broken dataRoot (`agent/plugins` is a regular file): decideToolCall
    // still prompts on the host card and resolves cleanly; resolveAskToolName
    // degrades to '' without throwing.
    const filesRoot = tempRoot('gate-throw')
    mkdirSync(join(filesRoot, 'agent'), { recursive: true })
    writeFileSync(join(filesRoot, 'agent', 'plugins'), 'not a directory')
    let askName = 'unset'
    let askThrew = false
    try {
      askName = resolveAskToolName(filesRoot)
    } catch {
      askThrew = true
    }
    check(
      '⑨j broken dataRoot: resolveAskToolName degrades to "" without throwing',
      !askThrew && askName === '',
      JSON.stringify({ askName, askThrew }),
    )
    const broken = await runWithCard('s-ask-aff-broken', 'r-ask-aff-broken', filesRoot, { choice: 'once' })
    check(
      '⑨k broken dataRoot: decideToolCall still prompts on the host card and resolves cleanly',
      broken.events.some((e) => e.kind === 'approval_request') &&
        broken.decision.allow === true &&
        broken.decision.source === 'user-allow',
      JSON.stringify({ decision: broken.decision, kinds: broken.events.map((e) => e.kind) }),
    )
  } finally {
    endApprovalRunContext('s-ask-aff-on')
    endApprovalRunContext('s-ask-aff-off')
    endApprovalRunContext('s-ask-aff-deny')
    endApprovalRunContext('s-ask-aff-noui')
    endApprovalRunContext('s-ask-aff-broken')
    __resetApprovalUiForTest()
    __resetApprovalState()
    __resetApprovalMemoryForTest()
    if (prevGuardian === undefined) delete process.env['FATIAO_APPROVAL_GUARDIAN']
    else process.env['FATIAO_APPROVAL_GUARDIAN'] = prevGuardian
  }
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
