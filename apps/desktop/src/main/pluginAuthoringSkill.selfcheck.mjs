#!/usr/bin/env node
/**
 * pluginAuthoringSkill.selfcheck.mjs — the `plugin-authoring` skill must not drift
 * from the code it documents.
 *
 * Why: a skill that lists seats / capability keys / tool kinds / allowlists is a
 * copy of host facts, and copies rot silently (`html-slides` shipped once with a
 * description the model could never see precisely because nothing checked it).
 * This gate parses the skill's tables and compares them with the real sources:
 *
 *   seats         references/seats.md      ↔ pluginSeats.ts PLUGIN_SEATS
 *   capabilities  references/capabilities.md ↔ PluginCapabilitiesSchema keys
 *   tool kinds    references/tools-json.md  ↔ PLUGIN_TOOL_KINDS
 *   require list  references/backend-ports.md ↔ hostBridge REQUIRE_ALLOWLIST
 *   host services references/backend-ports.md ↔ hostBridge HOST_SERVICE_ALLOWLIST
 *   event names   references/client-js.md   ↔ bridgePolicy PLUGIN_EVENT_ALLOWLIST
 *
 * Adding a seat or a capability key therefore fails this check until the skill is
 * updated — which is the point.
 *
 * Run: node apps/desktop/src/main/pluginAuthoringSkill.selfcheck.mjs
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const desktop = join(here, '..', '..')
const SKILL = join(desktop, 'resources', 'skills', 'plugin-authoring')

let checks = 0
let failed = 0
function check(label, cond) {
  checks += 1
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed += 1
    console.log(`FAIL  ${label}`)
  }
}
const read = (rel) => readFileSync(join(SKILL, rel), 'utf8')
const src = (rel) => readFileSync(join(desktop, 'src', rel), 'utf8')

// ── the skill exists, frontmatter is complete ────────────────────────────────

check('SKILL.md exists', existsSync(join(SKILL, 'SKILL.md')))
check('references/ complete', [
  'backend-ports.md',
  'seats.md',
  'capabilities.md',
  'tools-json.md',
  'client-js.md',
  'publishing.md',
].every((f) => existsSync(join(SKILL, 'references', f))))

const skillMd = read('SKILL.md')
const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd.replace(/^\uFEFF/, ''))
check('frontmatter block present', !!fm)
check('frontmatter name = plugin-authoring', !!fm && /^name:\s*plugin-authoring\s*$/m.test(fm[1]))
check('frontmatter description non-trivial', !!fm && /^description:\s*\S.{80,}/m.test(fm[1]))

// ── seats: seats.md table ↔ PLUGIN_SEATS ────────────────────────────────────

const { PLUGIN_SEATS } = await import('./pluginSeats.ts')
const seatsMd = read('references/seats.md')
const documentedSeats = [...seatsMd.matchAll(/^\|\s*`([a-z][a-zA-Z.\-]*)`\s*\|\s*(list|single|chain)\s*\|/gm)].map(
  (m) => ({ name: m[1], kind: m[2] }),
)
check(`seats.md documents every seat (${documentedSeats.length}/${PLUGIN_SEATS.length})`,
  documentedSeats.length === PLUGIN_SEATS.length &&
    PLUGIN_SEATS.every((s) => documentedSeats.some((d) => d.name === s.name)))
check('seats.md kinds match pluginSeats.ts',
  PLUGIN_SEATS.every((s) => documentedSeats.find((d) => d.name === s.name)?.kind === s.kind))
check('seats.md has no seat the host does not declare',
  documentedSeats.every((d) => PLUGIN_SEATS.some((s) => s.name === d.name)))
const staleSeatCount = /24 seats/.test(seatsMd) && PLUGIN_SEATS.length === 24
check('seats.md count sentence matches (24 seats)', staleSeatCount)

// ── capabilities: capabilities.md table ↔ schema keys ───────────────────────

const { PluginCapabilitiesSchema } = await import('./pluginManifest.ts')
const schemaKeys = Object.keys(PluginCapabilitiesSchema.shape).sort()
const capMd = read('references/capabilities.md')
const documentedCaps = [...capMd.matchAll(/^\|\s*`([a-zA-Z]+)`\s*\|/gm)].map((m) => m[1]).sort()
check(`capabilities.md documents every schema key (${documentedCaps.length}/${schemaKeys.length})`,
  documentedCaps.length === schemaKeys.length && schemaKeys.every((k) => documentedCaps.includes(k)))
check('capabilities.md has no key the schema rejects',
  documentedCaps.every((k) => schemaKeys.includes(k)))
check(`capabilities.md count sentence matches (${schemaKeys.length})`,
  capMd.includes(`The keys (${schemaKeys.length}, exactly these)`))

// ── tool kinds ──────────────────────────────────────────────────────────────

const { PLUGIN_TOOL_KINDS } = await import('./pluginToolSpec.ts')
const toolsMd = read('references/tools-json.md')
check(`tools-json.md lists every tool kind (${PLUGIN_TOOL_KINDS.length})`,
  PLUGIN_TOOL_KINDS.every((k) => new RegExp('`' + k + '`').test(toolsMd)))
check('tools-json.md table rows = kinds', [...toolsMd.matchAll(/^\|\s*`(http|text|artifact|retrieval|desktop|native)`\s*\|/gm)].length === PLUGIN_TOOL_KINDS.length)

// ── allowlists documented in backend-ports.md ───────────────────────────────

const bridgeSrc = src('main/plugins/hostBridge.ts')
const requireLine = /const REQUIRE_ALLOWLIST[^=]*=\s*\[([\s\S]*?)\]/.exec(bridgeSrc)
const requireIds = requireLine ? [...requireLine[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []
const serviceLine = /const HOST_SERVICE_ALLOWLIST = \[([\s\S]*?)\]/.exec(bridgeSrc)
const serviceIds = serviceLine ? [...serviceLine[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []
const portsMd = read('references/backend-ports.md')
check(`backend-ports.md documents every host service (${serviceIds.length})`,
  serviceIds.length > 0 && serviceIds.every((s) => portsMd.includes('`' + s + '`')))
check(`backend-ports.md documents every restricted require id (${requireIds.length})`,
  requireIds.length > 0 && requireIds.every((s) => new RegExp('`' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '`').test(portsMd)))

// ── seat table: the main seat has NO bridge.dataRoot / dataDir ───────────────
// hostBridge.ts hands packs neither; main-seat packs read FATIAO_DATA_ROOT or
// register a `setDataRoot` service the host replays on every load (issue #3 —
// the doc said "set | set", so authors used `bridge.dataDir` and got undefined).
const seatRow = portsMd
  .split(/\r?\n/)
  .find((l) => /^\|\s*`bridge\.dataRoot`\s*\/\s*`dataDir`\s*\|/.test(l))
check('backend-ports.md seat row for bridge.dataRoot/dataDir present', !!seatRow)
if (seatRow) {
  const cells = seatRow.split('|').map((c) => c.trim())
  const mainCell = cells[2] ?? ''
  const sandboxCell = cells[3] ?? ''
  check('seat row: main cell says dataRoot is not set', /not set/i.test(mainCell))
  check('seat row: main cell does not claim the dataRoot is set',
    !/\bset\b/i.test(mainCell.replace(/not set/gi, '').replace(/setDataRoot/g, '')))
  check('seat row: main cell names where the root comes from',
    mainCell.includes('FATIAO_DATA_ROOT') && mainCell.includes('setDataRoot'))
  check('seat row: sandbox cell is set', /\bset\b/i.test(sandboxCell) && !/not set/i.test(sandboxCell))
}

const { PLUGIN_EVENT_ALLOWLIST } = await import('./agent/bridgePolicy.ts')
const clientMd = read('references/client-js.md')
check(`client-js.md documents every plugin event (${PLUGIN_EVENT_ALLOWLIST.length})`,
  PLUGIN_EVENT_ALLOWLIST.every((e) => clientMd.includes('`' + e + '`')))

// ── the skill is reachable: FACTORY_SKILLS + the tool pointer ────────────────

// ── host ports (2026-09-29): the surface a pack may call must be documented,
//    and the docs must not invent ports the host does not have ──
const portsDoc = readFileSync(join(SKILL, 'references', 'backend-ports.md'), 'utf8')
const seatsDoc = readFileSync(join(SKILL, 'references', 'seats.md'), 'utf8')
const clientJsDoc = readFileSync(join(SKILL, 'references', 'client-js.md'), 'utf8')
const skillDoc = readFileSync(join(SKILL, 'SKILL.md'), 'utf8')
const capsDoc = readFileSync(join(SKILL, 'references', 'capabilities.md'), 'utf8')

const BRIDGE_MEMBERS = [
  'require', 'host.call', 'registerTool', 'registerService', 'registerIpcChannel',
  'registerRetrieval', 'onLifecycle', 'onBeforeAgentStart', 'onAgentSettled',
  'emitAgentEvent', 'askRaise', 'createChildSession',
]
check(
  `backend-ports.md documents every bridge member (${BRIDGE_MEMBERS.length})`,
  BRIDGE_MEMBERS.every((m) => portsDoc.includes(m)),
)

// Every documented register* member must exist in the bridge the host builds.
const bridgeApiSrc = src('main/plugins/hostBridge.ts')
const BRIDGE_CODE = ['registerTool', 'registerIpcChannel', 'registerService', 'registerRetrieval', 'onLifecycle', 'onBeforeAgentStart', 'onAgentSettled']
check('every documented bridge member exists in hostBridge.ts', BRIDGE_CODE.every((m) => new RegExp(`${m}\\s*\\(`).test(bridgeApiSrc)))
check('backend-ports.md documents the smaller worker seat (no IPC channel / retrieval)', /worker seat/i.test(portsDoc) && /registerIpcChannel/.test(portsDoc) && /registerRetrieval/.test(portsDoc))

// The generic ports added while the channel packs were built.
check('backend-ports.md documents agentRun.attachments → a real file card', /attachments/.test(portsDoc) && /file CARD|file card/i.test(portsDoc))
check('backend-ports.md documents agentCancel', portsDoc.includes('agentCancel'))
check('backend-ports.md documents the setDataRoot replay convention', /setDataRoot/.test(portsDoc) && /reload/i.test(portsDoc))
check(
  'backend-ports.md documents per-run skillPaths (absolute, inside dataRoot, fingerprint)',
  portsDoc.includes('skillPaths') &&
    /absolute directory paths/i.test(portsDoc) &&
    /realpath inside `dataRoot`|inside `dataRoot`/.test(portsDoc) &&
    portsDoc.includes('computePromptInputsFingerprint') &&
    /this run has no skills at all/i.test(portsDoc),
)
check(
  'backend-ports.md documents the multi-channel adapter shape (agent-bot)',
  /Multi-channel packs/i.test(portsDoc) &&
    portsDoc.includes('createRuntime') &&
    /MUST equal the directory name/.test(portsDoc) &&
    /One connection owner/.test(portsDoc) &&
    portsDoc.includes('roomKey'),
)
check('SKILL.md names skillPaths in the host surface table', skillDoc.includes('skillPaths'))
check('backend-ports.md documents the config.json full-replacement + mask rule', /full replacement|full-replacement/i.test(portsDoc) && /mask/i.test(portsDoc))
check('tools-json.md documents the native handler ctx', /sessionId, runId, seat/.test(toolsMd))

// Seats: the page seat is a list selected per plugin, and list seats are capped.
check('seats.md documents page selection (event + pluginPageId, no tab strip)', /fatiao:open-plugin-page/.test(seatsDoc) && /pluginPageId/.test(seatsDoc) && /no[\s\S]{0,40}tab\s+strip/i.test(seatsDoc))
check('seats.md documents the host scroll caps', /scroll-capped/i.test(seatsDoc) && /3 rows|three rows/i.test(seatsDoc))

// client-js ctx: every field must be listed.
const CTX_FIELDS = ['slots.register', 't(key', 'chrome.get', 'config', 'host.call', 'assets.read', 'net.fetch', 'settings.locale', 'fatiao.on']
check(`client-js.md documents every ctx field (${CTX_FIELDS.length})`, CTX_FIELDS.every((k) => clientJsDoc.includes(k)))

// The ctx members the doc names must exist in the renderer loader, and the
// conventions learned from the channel packs must stay written down.
const loaderSrc = src('renderer/src/slots/pluginUiLoader.ts')
check(
  'pluginUiLoader really exposes the documented ctx members',
  ['pins: () =>', 'defaults: () =>', 'composer: {', 'ask: {'].every((k) => loaderSrc.includes(k)),
)
check(
  'client-js.md documents the chrome / fatiao members',
  ['chrome.pins', 'chrome.defaults', 'fatiao.composer', 'fatiao.ask', 'fatiao.system'].every((k) => clientJsDoc.includes(k)),
)
check(
  'client-js.md documents the two failure styles (host.call throws, assets/net resolve)',
  clientJsDoc.includes('throws') && /resolve[\s\S]{0,40}envelope/i.test(clientJsDoc) && clientJsDoc.includes('res.ok'),
)
check(
  'client-js.md documents the assets / net envelopes',
  clientJsDoc.includes('{ok:true, value:Uint8Array}') && /value:\{status, headers, body:Uint8Array\}/.test(clientJsDoc),
)

// Gaps that shipped silently once already: the per-run permission port
// (main 2026-09-28) and the live-locale ctx (main 2026-10-04). Both are
// pack-facing, so both must stay written down.
{
  const runtimeSrc = src('main/pluginRuntime.ts')
  check(
    'backend-ports.md documents the permissionMode value shape on agentRun / ensureSessionDir',
    /permissionMode/.test(portsDoc) && /approvals/.test(portsDoc) && /unattended/i.test(portsDoc) &&
      portsDoc.includes('ensureSessionDir({sessionId, firstMessage?, permissionMode?})'),
  )
  check(
    'pluginRuntime really accepts permissionMode on ensureSessionDir',
    /provideHostService\('ensureSessionDir'[\s\S]{0,600}permissionMode/.test(runtimeSrc),
  )
  check(
    'backend-ports.md documents the session-dir staging contract for attachments',
    /absolutePath/.test(portsDoc) && /uploads\//.test(portsDoc) && /relative to the session dir/i.test(portsDoc),
  )
  check(
    'client-js.md documents ctx.settings.locale as a live accessor (never frozen)',
    /live accessor/i.test(clientJsDoc) && /never re-mounts|never freeze/i.test(clientJsDoc) &&
      /get locale\(\)/.test(loaderSrc),
  )
  check(
    'backend-ports.md documents the retrieval handler signature',
    /fn\(sessionId, args\)/.test(portsDoc),
  )
}
check(
  'backend-ports.md documents capability owner resolution',
  portsDoc.includes('Capability owner resolution') && portsDoc.includes('selfImprove') && portsDoc.includes('slug order'),
)
check(
  'backend-ports.md documents the single connection owner rule',
  portsDoc.includes('One connection owner') && /never open a[\s\S]{0,20}second poller/i.test(portsDoc),
)
check(
  'backend-ports.md documents the account-list-in-data-dir pattern',
  portsDoc.includes('Account/asset lists live in your data dir') && portsDoc.includes('options.json'),
)
check(
  'SKILL.md ctx row names the real members',
  skillDoc.includes('`chrome` (`get`/`pins`/`defaults`)') && skillDoc.includes('`fatiao` (event bus + `composer` + `ask`'),
)

// SKILL.md is the entry point: it must point at the whole surface.
check('SKILL.md carries the host-surface-at-a-glance table', /host surface at a glance/i.test(skillDoc) && /references\/backend-ports\.md/.test(skillDoc))

check('skillsStore FACTORY_SKILLS seeds plugin-authoring',
  /'plugin-authoring'/.test(src('main/skillsStore.ts')))
check('plugin.author points at the skill',
  /plugin-authoring/.test(src('main/tools/pluginTools.ts')))

// ── agentRun's option set ↔ the documented signature ────────────────────────
// The run options are a pack-facing contract: a new field (skillPaths landed that
// way, callerSlug after it) must be documented, and the docs must not promise
// inputs the host no longer accepts (mounts / knowledgeBaseIds were removed).
{
  const goalSrc = src('main/agent/runAgentGoal.ts')
  const optsBlock = goalSrc.slice(
    goalSrc.indexOf('export type RunAgentGoalOpts = {'),
    goalSrc.indexOf('export type RunAgentGoalResult'),
  )
  const keys = [...optsBlock.matchAll(/^  ([a-zA-Z]+)\??:/gm)].map((m) => m[1])
  const sigLine = (portsDoc.match(/agentRun\(\{([^}]*)\}\)/) || [])[1] || ''
  const documented = sigLine
    .split(',')
    .map((t) => t.trim().replace(/\?$/, '').split(':')[0].trim())
    .filter(Boolean)
  check(
    `backend-ports.md documents every agentRun option (${documented.length}/${keys.length})`,
    keys.every((k) => documented.includes(k)),
    `code=${keys.join(',')} docs=${documented.join(',')}`,
  )
  check(
    'the docs no longer accept mounts / knowledgeBaseIds as pack inputs',
    !/agentRun\([^)]*mounts/.test(portsDoc) && !/agentRun\([^)]*knowledgeBaseIds/.test(portsDoc) &&
      !/agentRun\([^)]*knowledgeBaseIds/.test(skillDoc),
  )
  check(
    'callerSlug is documented as host-injected with the self-config rule',
    /callerSlug/.test(portsDoc) && /host-injected/i.test(portsDoc) && /self-config/i.test(portsDoc) &&
      /callerSlug/.test(skillDoc),
  )
  check(
    'the self-config tier still exists in the gate',
    /isCallerPackTool/.test(src('main/agent/toolApproval.ts')),
  )
}

// ── the two capability notes that rot fastest ──────────────────────────────
check(
  'capabilities.md says the promptAppendix placeholders are unfed',
  /nothing in the product feeds/i.test(capsDoc),
)
check(
  'capabilities.md marks clipboard as having no bundled declarer',
  /clipboard[^|]*no bundled pack declares it/i.test(capsDoc),
)

console.log(
  failed === 0
    ? `\npluginAuthoringSkill.selfcheck PASS (${checks} checks)`
    : `\npluginAuthoringSkill.selfcheck FAILED (${failed}/${checks})`,
)
if (failed) process.exit(1)
