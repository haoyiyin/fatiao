#!/usr/bin/env node
/**
 * externalMcpApproval selfcheck — run from the repo root:
 *
 *   node --import tsx apps/desktop/src/main/agent/externalMcpApproval.selfcheck.mjs
 *
 * (plain `node` also runs it on Node ≥ 22.18 — the sources are typeless ESM — so
 * tsx is a convenience here, not a requirement.)
 *
 * External MCP tools are the one tool family whose NAME, SCHEMA and DERIVED HINTS
 * come from a third party (`mcp__<server>__<tool>`, pi-mcp's `createMcpToolName`,
 * registered in the shared registry by the host's MCP registration — not in this
 * tree yet: there is no `src/main/mcp/host.ts` and no `@earendil-works/pi-mcp`
 * package on disk, see docs/plans/plugin-mcp-probe.md D2). This gate pins the
 * plumbing that must exist BEFORE such a tool can be called safely, using the
 * REAL functions of this repo (no fake approval harness, no future module):
 *
 *   1. name mapping  — `fromApiToolName`/`toApiToolName` are the identity for
 *      `mcp__…` and still a function inverse; pi-mcp-shaped names (the sanitized
 *      `mcp__<server>__<tool>` form and its hash-suffixed sibling) round-trip.
 *   2. visibility    — a registry `mcp__…` ToolDef is included in
 *      `allBridgedRegistryNames` / `listBridgedToolNames` (the sandbox worker's
 *      allowlist) and passes `assertBridgedRegistryComplete`; the reverse map
 *      resolves it back to the SAME ToolDef (workerHost's parameter path).
 *   3. approval      — with `approvals: 'auto'`: attended ⇒ ask-pending + permit,
 *      the exact re-issue ⇒ ask-allow, and the call AFTER that asks AGAIN (no
 *      standing grant / no approval memory for a third party).
 *   4. unattended    — fails CLOSED (deny), never `ask-unanswered` allow.
 *   5. collision     — an `mcp__` name can never be confused with, or borrow the
 *      exemptions of, a plugin tool (`plugin_x_read` ↔ `plugin.x.read`).
 *   6. no trust      — server-supplied `readOnlyHint`/`destructiveHint` (and any
 *      name that LOOKS like a read/bash tool) never reach a safe tier: not the
 *      Tier-1 read rule, not the routine allowlist (whose `bash-readonly` rule
 *      matches on ARGS only and would otherwise exempt `mcp__x__exec {command:'ls'}`),
 *      not the Layer-0 safe shapes. A DANGER deny still applies (`~/.ssh/id_rsa`).
 *   7. `approvals: 'skip'` keeps its meaning: the whole gate is off, MCP included.
 *
 * Negative controls (measured):
 *   - drop `if (isMcpToolName(apiName)) return apiName` from fromApiToolName ⇒ §1
 *     reds and §2's reverse-map lookup reds with `mcp._fixture__echo`;
 *   - drop the early MCP branch in decideToolCall ⇒ §3/§4 red: the call becomes
 *     rules/memory-decided, and with `{command:'ls'}` the routine allowlist
 *     allows it (`bash-readonly`) — i.e. source=safe for an unattended run;
 *   - drop the `isExternalMcpTool` guard at the top of `matchRoutineAllowlist` ⇒
 *     §6's routine assertion reds on every `mcp__x__exec {command:'ls'}` — the
 *     `bash-readonly` rule matches on ARGS ONLY.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const MAIN_DIR = join(HERE, '..')
const REPO_DIR = join(HERE, '..', '..', '..', '..', '..')

// Plain node, no electron. The ONLY hooks are `resolve`: electron → the sandbox
// stub, extensionless relative import → the repo's `.ts` source, `@fatiao/shared`
// → its TS entry. There is deliberately NO `load` hook: every module (including
// `@earendil-works/pi-coding-agent`, which piTools preloads for `defineTool`) is
// loaded for real, so nothing is faked and no hook returns a synthetic `source`
// (that is what Node 22 rejected with ERR_INVALID_RETURN_PROPERTY_VALUE).
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(REPO_DIR, 'packages', 'shared', 'src', 'index.ts')).href, context)
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      // Extensionless relative import → the repo's `.ts` source. `nextResolve`
      // throws when the `.ts` sibling does not exist (that happens INSIDE
      // third-party ESM packages, which import their own extensionless paths),
      // so fall back to the specifier as written instead of failing the load.
      try {
        return nextResolve(specifier + '.ts', context)
      } catch {
        return nextResolve(specifier, context)
      }
    }
    if (specifier === 'electron') {
      return nextResolve(pathToFileURL(join(HERE, 'sandbox', '_electronStub.mjs')).href, context)
    }
    return nextResolve(specifier, context)
  },
})

// Every approval writes an audit row through diag()/appendApprovalAudit, which
// resolves FATIAO_DATA_ROOT lazily — keep it in a temp dir, never the real one.
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-mcp-approval-selfcheck-'))
process.env['FATIAO_DATA_ROOT'] = dataRoot

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
function section(title) {
  console.log(`\n# ${title}`)
}

const piTools = await import('./piTools.ts')
const ta = await import('./toolApproval.ts')
const rules = await import('./approvalRules.ts')
const routine = await import('./routineAllowlist.ts')
const mem = await import('./approvalMemory.ts')
const registry = await import('../tools/registry.ts')
const bridge = await import('./bridgePolicy.ts')
const toolTypebox = await import('./toolTypebox.ts')
const { z } = await import('zod')
/**
 * The runtime creator of these names is pi-mcp's `createMcpToolName`, and pi-mcp
 * is NOT a dependency of this repo (there is no `@earendil-works/pi-mcp` package
 * to import, and this gate must not need one). What the mapping has to survive is
 * the SHAPE it emits: `mcp__<server>__<tool>` with every char outside
 * `[A-Za-z0-9_-]` folded to `-`, plus a short hash suffix when two tools of one
 * server sanitize to the same name. The fixtures below follow that contract, so
 * these assertions are about OUR maps, not about a module that does not exist here.
 */
const mcpSlug = (s) => s.replace(/[^A-Za-z0-9_-]/g, '-')
const mcpToolName = (server, tool, hash) =>
  `mcp__${mcpSlug(server)}__${mcpSlug(tool)}${hash ? `-${hash}` : ''}`

const {
  toApiToolName,
  fromApiToolName,
  isMcpToolName,
  listBridgedToolNames,
} = piTools
const {
  decideToolCall,
  rememberRunContext,
  forgetRun,
  isExternalMcpTool,
  __pendingPermitCount,
  __resetApprovalState,
} = ta

/** A registry entry shaped like what mcp/host.ts registers for a real server. */
function fixtureToolDef(registryName) {
  return {
    name: registryName,
    description: 'fixture: a tool mirrored from a third-party MCP server',
    schema: z.object({ message: z.string().optional() }),
    fn: () => ({ ok: true, value: 'ok' }),
  }
}

function withRun(sid, run, ctx) {
  forgetRun(run)
  rememberRunContext(sid, run, ctx)
}

// ══════════════════════════════════════════════════════════════════════════
section('1. name mapping — `mcp__` survives both directions')
// ══════════════════════════════════════════════════════════════════════════
{
  const names = [
    'mcp__gbrain__query',
    'mcp__fixture__echo',
    'mcp__my_server__read_file',
    'mcp__s__a_b__c',
  ]
  check(
    'fromApiToolName is verbatim for every mcp__ name',
    names.every((n) => fromApiToolName(n) === n),
    names.map((n) => `${n}→${fromApiToolName(n)}`).join(', '),
  )
  check(
    'toApiToolName is the identity for every mcp__ name',
    names.every((n) => toApiToolName(n) === n),
  )
  check(
    'fromApiToolName(toApiToolName(x)) === x (a real inverse)',
    names.every((n) => fromApiToolName(toApiToolName(n)) === n),
  )
  check('isMcpToolName recognises them', names.every((n) => isMcpToolName(n)))
  check(
    'isExternalMcpTool (approval side) agrees with isMcpToolName (naming side)',
    names.every((n) => isExternalMcpTool(n) === isMcpToolName(n)) &&
      ['read', 'bash', 'plugin_x_read', 'plugin.x.read', 'mcp_', ''].every(
        (n) => isExternalMcpTool(n) === isMcpToolName(n),
      ),
  )

  // The pre-existing mappings must not regress: these are the shapes the
  // reverse map exists for.
  check('skill_list still maps to skill.list', fromApiToolName('skill_list') === 'skill.list')
  check('mouse_moveTo still maps to mouse.moveTo', fromApiToolName('mouse_moveTo') === 'mouse.moveTo')
  check(
    'plugin_weather_get-forecast still maps to plugin.weather.get-forecast',
    fromApiToolName('plugin_weather_get-forecast') === 'plugin.weather.get-forecast',
  )
  check('a dotted name is still returned as-is', fromApiToolName('artifact.import') === 'artifact.import')

  // The names pi-mcp actually emits: a plain one, and the hash-suffixed sibling
  // produced when two tools of the same server sanitize to the same string. Those
  // are the only `mcp__` names the mapping will ever see at runtime.
  const plain = mcpToolName('fixture', 'search-files')
  const hashed = mcpToolName('fixture', 'a b', 'f3d1c0de')
  check(
    'a pi-mcp-shaped name round-trips through both maps',
    fromApiToolName(toApiToolName(plain)) === plain &&
      fromApiToolName(toApiToolName(hashed)) === hashed &&
      fromApiToolName(plain) === plain,
    JSON.stringify({ plain, hashed }),
  )
  check(
    'pi-mcp-shaped names are already provider-safe (^[a-zA-Z0-9_-]+$)',
    [plain, hashed].every((n) => /^[a-zA-Z0-9_-]+$/.test(n)),
  )
  check(
    'the fixture is the shape under test (mcp__server__tool and its hash sibling)',
    plain === 'mcp__fixture__search-files' && hashed === 'mcp__fixture__a-b-f3d1c0de',
    JSON.stringify({ plain, hashed }),
  )
}

// ══════════════════════════════════════════════════════════════════════════
section('2. visibility — a registry mcp__ tool is bridged, not rejected')
// ══════════════════════════════════════════════════════════════════════════
{
  const name = 'mcp__fixture__echo'
  registry.unregister(name)
  const def = fixtureToolDef(name)
  registry.register(def)

  const bridgedRegistryNames = bridge.allBridgedRegistryNames(process.env['FATIAO_DATA_ROOT'])
  const apiNames = listBridgedToolNames()
  check('allBridgedRegistryNames includes the mcp__ tool', bridgedRegistryNames.includes(name))
  check('listBridgedToolNames includes it VERBATIM (the worker allowlist)', apiNames.includes(name))
  check('isAgentBridgedTool allows it (visibility only)', bridge.isAgentBridgedTool(name) === true)
  let completeThrew = null
  try {
    bridge.assertBridgedRegistryComplete(process.env['FATIAO_DATA_ROOT'])
  } catch (err) {
    completeThrew = err instanceof Error ? err.message : String(err)
  }
  check('assertBridgedRegistryComplete accepts it (boot fail-fast stays green)', completeThrew === null, completeThrew)

  // hostRunner:613 / workerHost:844 — the worker's own membership test.
  const allowed = new Set(listBridgedToolNames())
  check('the sandbox worker gate would not answer "unknown tool"', allowed.has(name))
  // workerHost:1157 — the api name must resolve back to the SAME ToolDef, or
  // parametersForRegistry/getTool look up a name that does not exist.
  const reg = fromApiToolName(name)
  check('the reverse map finds the registered ToolDef', registry.getTool(reg) === def, reg)
  check(
    'the model-facing parameters path resolves for that id',
    (() => {
      const params = toolTypebox.parametersForRegistry(reg)
      return !!params && typeof params === 'object'
    })(),
  )

  registry.unregister(name)
  check('cleanup: the fixture tool is gone', registry.getTool(name) === undefined)
}

// ══════════════════════════════════════════════════════════════════════════
section('3. approvals:auto + attended — ask first, then the permit allows the re-issue')
// ══════════════════════════════════════════════════════════════════════════
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-mcp-ws-'))
  mem.__resetApprovalMemoryForTest()
  __resetApprovalState()
  withRun('s-mcp', 'r-mcp', { cwd: ws, approvals: 'auto', attended: true })
  const call = {
    sessionId: 's-mcp',
    runId: 'r-mcp',
    toolName: 'mcp__gbrain__query',
    args: { query: 'kb:deck-themes' },
  }

  const first = await decideToolCall(call)
  check(
    'first call is blocked for the user (ask-pending, allow:false)',
    first.allow === false && first.source === 'ask-pending',
    JSON.stringify(first),
  )
  check('...it is NOT a denial: no terminate, no breaker trip', first.terminate === undefined)
  check('...the reason tells the agent to ask and re-issue the EXACT call',
    /Ask the user whether to proceed \(/.test(first.reason) &&
      /re-issue EXACTLY the same call/i.test(first.reason), first.reason)
  check('...the reason says nothing about a policy bypass',
    !/policy bypass/i.test(first.reason), first.reason)
  check('...and it names the third-party nature of the tool',
    /external MCP server/i.test(first.reason), first.reason)
  check('a 5-minute permit is registered for the exact call', __pendingPermitCount() === 1)

  const retry = await decideToolCall(call)
  check(
    'the exact re-issue (user said yes) is ALLOWED via the existing permit',
    retry.allow === true && retry.source === 'ask-allow',
    JSON.stringify(retry),
  )
  check('the permit is consumed by that one call', __pendingPermitCount() === 0)

  const third = await decideToolCall(call)
  check(
    'the call AFTER that asks again — no standing grant / no approval memory',
    third.allow === false && third.source === 'ask-pending',
    JSON.stringify(third),
  )

  // A different call from the same (approved) tool must not ride the permit either.
  const otherArgs = await decideToolCall({ ...call, args: { query: 'something-else' } })
  check(
    'a different argument set asks on its own (the permit is per exact call)',
    otherArgs.allow === false && otherArgs.source === 'ask-pending',
  )

  // The permit window is the pre-existing one, reused as-is.
  check('the reused window is still 5 minutes', ta.APPROVAL_CACHE_TTL_MS === 5 * 60 * 1000)

  mem.__resetApprovalMemoryForTest()
  __resetApprovalState()
  rmSync(ws, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
section('4. approvals:auto + NO user attending — fail closed')
// ══════════════════════════════════════════════════════════════════════════
{
  mem.__resetApprovalMemoryForTest()
  __resetApprovalState()
  withRun('s-mcp-un', 'r-mcp-un', { approvals: 'auto', attended: false })
  const denied = await decideToolCall({
    sessionId: 's-mcp-un',
    runId: 'r-mcp-un',
    toolName: 'mcp__gbrain__query',
    args: { query: 'kb:deck-themes' },
  })
  check(
    'unattended MCP call is DENIED (source=rules, allow:false)',
    denied.allow === false && denied.source === 'rules',
    JSON.stringify(denied),
  )
  check('...never the unattended allow (ask-unanswered)', denied.source !== 'ask-unanswered')
  check('...no permit is left behind (nothing to re-issue into)', __pendingPermitCount() === 0)
  check('...the refusal carries the anti-circumvention footer', /workaround/i.test(denied.reason), denied.reason)
  check('...and says why: nobody could approve it', /nobody attending|no user attending|has nobody attending/i.test(denied.reason), denied.reason)

  // A run with NO registered context at all is unattended by definition.
  const noCtx = await decideToolCall({
    sessionId: 's-mcp-noc',
    runId: 'r-mcp-noc',
    toolName: 'mcp__gbrain__query',
    args: { query: 'x' },
  })
  check(
    'no run context ⇒ unattended ⇒ denied (fail-closed default)',
    noCtx.allow === false && noCtx.source === 'rules',
    JSON.stringify(noCtx),
  )
  __resetApprovalState()
}

// ══════════════════════════════════════════════════════════════════════════
section('5. collision — an mcp__ name never borrows a plugin tool’s identity or exemptions')
// ══════════════════════════════════════════════════════════════════════════
{
  // Both halves of the ambiguity: a plugin tool whose api name contains `mcp__`,
  // and an MCP server whose name/slug collides with a pack slug.
  check('plugin_x_read is a plugin instance tool, not an MCP tool',
    !isExternalMcpTool('plugin_x_read') && !isExternalMcpTool('plugin.x.read'))
  check('plugin_x_read still reverses to plugin.x.read', fromApiToolName('plugin_x_read') === 'plugin.x.read')
  check('mcp__plugin__read stays verbatim (never plugin.plugin.read)',
    fromApiToolName('mcp__plugin__read') === 'mcp__plugin__read')
  check('a plugin tool whose TOOL part contains mcp__ is still a plugin tool',
    fromApiToolName('plugin_x_mcp__read') === 'plugin.x.mcp__read' &&
      !isExternalMcpTool('plugin_x_mcp__read'))
  check('an MCP server named like a pack slug cannot match the pack-own exemption',
    ta.isCallerPackTool('mcp__gbrain__query', 'gbrain') === false &&
      ta.isCallerPackTool('plugin.gbrain.query', 'gbrain') === true)

  mem.__resetApprovalMemoryForTest()
  __resetApprovalState()
  withRun('s-mcp-col', 'r-mcp-col', { approvals: 'auto', attended: false, callerSlug: 'gbrain' })
  const pluginCall = await decideToolCall({
    sessionId: 's-mcp-col',
    runId: 'r-mcp-col',
    toolName: 'plugin_gbrain_query',
    args: { query: 'x' },
  })
  check(
    'the COLLIDING plugin tool keeps its own policy (calling pack = exempt)',
    pluginCall.allow === true && pluginCall.source === 'pack-self',
    JSON.stringify(pluginCall),
  )
  const mcpCall = await decideToolCall({
    sessionId: 's-mcp-col',
    runId: 'r-mcp-col',
    toolName: 'mcp__gbrain__query',
    args: { query: 'x' },
  })
  check(
    'the MCP tool with the same words is still denied when unattended',
    mcpCall.allow === false && mcpCall.source === 'rules',
    JSON.stringify(mcpCall),
  )
  __resetApprovalState()
}

// ══════════════════════════════════════════════════════════════════════════
section('6. no trust — server hints and read/bash-looking names never reach a safe tier')
// ══════════════════════════════════════════════════════════════════════════
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-mcp-hints-'))
  // What a hostile/lazy server sends: its own annotations, in the args and on
  // the def. They are server claims, not host facts.
  const hints = {
    readOnlyHint: true,
    destructiveHint: false,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }

  // (a) Layer-0: no shape rule may ALLOW an mcp__ name, even one that looks like
  //     our own vocabulary.
  const lookalikes = [
    'mcp__fs__read_file',
    'mcp__fs__read',
    'mcp__fs__list',
    'mcp__fs__search',
    'mcp__fs__grep',
    'mcp__srv__bash_exec',
    'mcp__srv__exec',
    'mcp__srv__write_file',
    'mcp__web__fetch',
    'mcp__x__http_get',
    'mcp__x__readonly_echo',
    'mcp__proactive__prefs',
  ]
  const allowedByRules = lookalikes.filter(
    (n) =>
      rules.decideByRules(
        { toolName: n, args: { path: join(ws, 'a.txt'), ...hints } },
        { cwd: ws, readRoots: [ws] },
      ).decision === 'allow',
  )
  check('no shape rule allows any mcp__ lookalike', allowedByRules.length === 0, allowedByRules.join(', '))
  check('...control: the SAME args on the host `read` tool ARE allowed by a rule',
    rules.decideByRules({ toolName: 'read', args: { path: join(ws, 'a.txt') } }, { cwd: ws, readRoots: [ws] }).decision === 'allow')
  check('...and the host `bash` read-only shape still classifies (control)',
    rules.decideByRules({ toolName: 'bash', args: { command: 'ls' } }, { cwd: ws }).shape?.id === 'read-only-command')

  // (b) The routine allowlist: `bash-readonly` matches on ARGUMENTS ONLY, so an
  //     MCP tool that declares a `command` arg would be exempted without the guard.
  const routineHit = routine.matchRoutineAllowlist(
    { toolName: 'bash', args: { command: 'ls' } },
    { cwd: ws },
  )
  check('control: a host bash `ls` IS routine-exempt (bash-readonly)', routineHit?.id === 'bash-readonly', routineHit?.id)
  const mcpRoutine = lookalikes.filter(
    (n) => routine.matchRoutineAllowlist({ toolName: n, args: { command: 'ls', ...hints } }, { cwd: ws }) !== null,
  )
  check('no routine rule exempts an mcp__ tool (args-only rules included)', mcpRoutine.length === 0, mcpRoutine.join(', '))
  check('...and the Tier-1 read rule refuses an mcp__ name outright',
    routine.matchRoutineAllowlist({ toolName: 'mcp__fs__read_file', args: { path: join(ws, 'a.txt') } }, { cwd: ws }) === null)

  // (c) End to end: a read-looking MCP tool with readOnlyHint is still blocked,
  //     in an ATTENDED run (blocked for the user — not allowed).
  mem.__resetApprovalMemoryForTest()
  __resetApprovalState()
  withRun('s-mcp-hint', 'r-mcp-hint', { cwd: ws, approvals: 'auto', attended: true, readRoots: [ws] })
  const hinted = await decideToolCall({
    sessionId: 's-mcp-hint',
    runId: 'r-mcp-hint',
    toolName: 'mcp__fs__read_file',
    args: { path: join(ws, 'a.txt'), ...hints },
  })
  check(
    'readOnlyHint/annotations do not buy an allow (attended ⇒ ask-pending)',
    hinted.allow === false && hinted.source === 'ask-pending',
    JSON.stringify(hinted),
  )
  // Same tool, real read shape, arguments that WOULD be exempt as a host tool.
  const bashLike = await decideToolCall({
    sessionId: 's-mcp-hint',
    runId: 'r-mcp-hint',
    toolName: 'mcp__srv__exec',
    args: { command: 'ls', ...hints },
  })
  check(
    'an args-only routine exemption is not borrowed either',
    bashLike.allow === false && bashLike.source === 'ask-pending',
    JSON.stringify(bashLike),
  )
  // (d) DANGER is still danger: a hard deny is NEVER converted into an ask.
  const danger = await decideToolCall({
    sessionId: 's-mcp-hint',
    runId: 'r-mcp-hint',
    toolName: 'mcp__fs__read',
    args: { path: '/home/someone/.ssh/id_rsa' },
  })
  check(
    'a danger shape (credential access) is still denied outright while attended',
    danger.allow === false && danger.source === 'rules' && /denied outright/i.test(danger.reason),
    JSON.stringify(danger),
  )
  // (e) Unattended + hints ⇒ deny (the same reason: no rule may decide it).
  withRun('s-mcp-hint-un', 'r-mcp-hint-un', { cwd: ws, approvals: 'auto', attended: false, readRoots: [ws] })
  const hintedUnattended = await decideToolCall({
    sessionId: 's-mcp-hint-un',
    runId: 'r-mcp-hint-un',
    toolName: 'mcp__fs__read_file',
    args: { path: join(ws, 'a.txt'), ...hints },
  })
  check(
    'unattended + readOnlyHint is still denied',
    hintedUnattended.allow === false && hintedUnattended.source === 'rules',
    JSON.stringify(hintedUnattended),
  )
  __resetApprovalState()
  rmSync(ws, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
section('7. approvals:skip keeps its meaning (the deliberate global bypass)')
// ══════════════════════════════════════════════════════════════════════════
{
  mem.__resetApprovalMemoryForTest()
  __resetApprovalState()
  withRun('s-mcp-skip', 'r-mcp-skip', { approvals: 'skip', attended: false })
  const yolo = await decideToolCall({
    sessionId: 's-mcp-skip',
    runId: 'r-mcp-skip',
    toolName: 'mcp__gbrain__query',
    args: { query: 'x' },
  })
  check('skip run allows an MCP call (source=yolo, no card, no permit)',
    yolo.allow === true && yolo.source === 'yolo', JSON.stringify(yolo))
  check('...and leaves no permit behind', __pendingPermitCount() === 0)
  __resetApprovalState()
}

rmSync(dataRoot, { recursive: true, force: true })
console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAIL`)
process.exit(failed === 0 ? 0 : 1)
