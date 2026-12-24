// why: Issue #117 moves the subagent dock occupant into a native card. This
//      gate pins session-keyed onAgentLog delivery, the running/total header,
//      status tags/activity fallback, the 160px inner scroll cap, and the
//      composer mount points so the dock cannot silently disappear or leak
//      another session's agents.
// run: node --import tsx apps/desktop/src/renderer/src/chat/subagentDockCard.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  countActiveSubagents,
  isSubagentEvent,
  normalizeSubagentAgents,
  subagentActivityText,
  subagentStatusColor,
  subagentStatusText,
} from './SubagentDockCard.tsx'
import { MESSAGE_KEYS, t } from '../i18n/i18n.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(...parts), 'utf8')
const cardSrc = read(HERE, 'SubagentDockCard.tsx')
const css = read(HERE, '..', 'App.css')
const chatComposer = read(HERE, 'ChatComposer.tsx')
const newTaskPage = read(HERE, 'NewTaskPage.tsx')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}
function need(cond, msg) {
  if (!cond) throw new Error(msg)
}

check('normalizeSubagentAgents keeps safe string fields and drops malformed entries', () => {
  const agents = normalizeSubagentAgents([
    { id: 'a1', name: 'Researcher', status: 'running', activeTool: 'grep' },
    { name: 'Writer', status: 'completed', text: 'x'.repeat(200) },
    null,
    'bad',
  ])
  need(agents.length === 2, `expected 2 agents, got ${agents.length}`)
  need(agents[0].activeTool === 'grep', 'activeTool lost')
  need(agents[1].text.length === 200, 'text lost')
})

check('subagent event predicate requires kind=subagent + agents array', () => {
  need(isSubagentEvent({ kind: 'subagent', sessionId: 's1', agents: [] }) === true, 'valid event rejected')
  need(isSubagentEvent({ kind: 'subagent', sessionId: 's1', agents: 'nope' }) === false, 'bad agents accepted')
  need(isSubagentEvent({ kind: 'todo', sessionId: 's1', agents: [] }) === false, 'wrong kind accepted')
  need(isSubagentEvent(null) === false, 'null payload accepted')
})

check('active count includes running and queued only', () => {
  const agents = [
    { status: 'running' },
    { status: 'queued' },
    { status: 'completed' },
    { status: 'failed' },
    { status: 'cancelled' },
  ]
  need(countActiveSubagents(agents) === 2, `expected 2 active, got ${countActiveSubagents(agents)}`)
})

check('status colours/text follow the AntD tag vocabulary and localized copy', () => {
  need(subagentStatusColor('running') === 'processing', 'running colour wrong')
  need(subagentStatusColor('queued') === 'processing', 'queued colour wrong')
  need(subagentStatusColor('completed') === 'success', 'completed colour wrong')
  need(subagentStatusColor('failed') === 'error', 'failed colour wrong')
  need(subagentStatusColor('cancelled') === 'default', 'cancelled colour wrong')
  for (const status of ['running', 'queued', 'completed', 'failed', 'cancelled']) {
    const en = subagentStatusText(status, 'en')
    const zh = subagentStatusText(status, 'zh')
    need(en.length > 0 && en !== `subagent.status.${status}`, `${status} has no en copy`)
    need(zh.length > 0 && zh !== `subagent.status.${status}`, `${status} has no zh copy`)
    need(zh !== en, `${status} zh copy is identical to en`)
  }
})

check('activity prefers activity → activeTool → text tail', () => {
  need(subagentActivityText({ activity: 'reading docs', activeTool: 'grep' }, 'en') === 'reading docs', 'activity not preferred')
  const tool = subagentActivityText({ activeTool: 'grep' }, 'en')
  need(tool === t('en', 'subagent.activeTool', { tool: 'grep' }), `activeTool fallback wrong: ${tool}`)
  const longText = 'x'.repeat(120) + 'TAIL'
  const tail = subagentActivityText({ text: longText }, 'en')
  need(tail.length === 80 && tail.endsWith('TAIL'), 'text fallback must be last 80 chars')
  need(subagentActivityText({}, 'en') === '', 'empty agent must yield empty activity')
})

function sourceFailures(src) {
  const out = []
  if (!src.includes("p.kind === 'subagent'")) out.push('does not filter kind === subagent')
  if (!src.includes('payload.sessionId')) out.push('does not key agents by payload.sessionId')
  if (!src.includes('agentsBySession')) out.push('missing per-session agent store')
  if (!src.includes('agents.length === 0')) out.push('does not render null for empty agents')
  if (!src.includes('if (!sid) return null')) out.push('does not render null without sessionId')
  if (!src.includes("collapsed ? '▸' : '▾'")) out.push('missing collapsible chevron')
  if (!src.includes('<Tag')) out.push('missing AntD status Tag')
  if (!src.includes('countActiveSubagents')) out.push('missing running/total counter wiring')
  if (!src.includes('subagentActivityText')) out.push('missing activity line wiring')
  if (/todoList|subagentPresets/.test(src)) out.push('dock card must not fetch config/presets')
  return out
}
check('SubagentDockCard source keeps session-keyed subscription/collapse/null semantics', () => {
  const failures = sourceFailures(cardSrc)
  need(failures.length === 0, failures.join('; '))
})
check('NEG: dropping the null guard or session key reddens the source predicate', () => {
  need(sourceFailures(cardSrc.replace('if (!sid) return null', '')).length > 0, 'missing null guard accepted')
  need(sourceFailures(cardSrc.replaceAll('payload.sessionId', 'undefined')).length > 0, 'missing session key accepted')
})

check('subagent CSS keeps the 160px inner scroll cap and --ft-* tokens only', () => {
  const marker = css.indexOf('/* ── Native composer dock cards')
  need(marker >= 0, 'native dock CSS section missing')
  const region = css.slice(marker).replace(/\/\*[\s\S]*?\*\//g, '')
  const listRule = /(?:^|\n)\.ft-subagent-dock-agents\s*\{([^}]*)\}/m.exec(region)?.[1] || ''
  need(/max-height:\s*160px/.test(listRule), '.ft-subagent-dock-agents must cap at 160px')
  need(/overflow-y:\s*auto/.test(listRule), '.ft-subagent-dock-agents must scroll')
  for (const cls of ['.ft-subagent-dock', '.ft-subagent-dock-header', '.ft-subagent-dock-row', '.ft-subagent-dock-agents']) {
    need(region.includes(cls), `${cls} rule missing`)
  }
  need(!/#[0-9a-fA-F]{3,8}\b/.test(region), 'bare hex colour in native dock CSS')
  need(/var\(--ft-/.test(region), 'native dock CSS uses no --ft-* tokens')
  const root = /:root,[\s\S]*?\{([^}]*)\}/.exec(css)?.[1] || ''
  const used = new Set([...region.matchAll(/var\((--ft-[a-z0-9-]+)/g)].map((m) => m[1]))
  for (const token of used) {
    need(root.includes(`${token}:`), `${token} missing from :root`)
  }
  need(!/--ft-[a-z0-9-]+\s*:/.test(region), 'new --ft-* token declared without light-theme parity')
})

function mountFailures(composerSrc, label) {
  const out = []
  const start = composerSrc.indexOf('className="ft-input-dock-scroll"')
  if (start < 0) return [`${label}: ft-input-dock-scroll missing`]
  const end = composerSrc.indexOf('</div>', composerSrc.indexOf('conversation.input.dock', start))
  const region = composerSrc.slice(start, end)
  for (const tag of ['<AskUserDockCard', '<TodoDockCard', '<SubagentDockCard']) {
    if (!region.includes(tag)) out.push(`${label}: ${tag} is not mounted inside ft-input-dock-scroll`)
  }
  if (!region.includes('name="conversation.input.dock"')) out.push(`${label}: HostSlotOutlet conversation.input.dock was removed`)
  return out
}
check('SubagentDockCard is mounted in BOTH composers beside the host outlet', () => {
  const failures = [...mountFailures(chatComposer, 'ChatComposer'), ...mountFailures(newTaskPage, 'NewTaskPage')]
  need(failures.length === 0, failures.join('; '))
})
check('NEG: removing the subagent mount reddens the mount predicate', () => {
  const broken = chatComposer.replace('<SubagentDockCard sessionId={store.activeSessionId} locale={locale} />', '')
  need(mountFailures(broken, 'NEG').length > 0, 'missing mount accepted')
})

check('new subagent i18n keys exist in zh/en and all message keys', () => {
  for (const key of [
    'subagent.title', 'subagent.status.running', 'subagent.status.queued',
    'subagent.status.completed', 'subagent.status.failed', 'subagent.status.cancelled',
    'subagent.activeTool',
  ]) {
    need(MESSAGE_KEYS.has(key), `${key} not in MESSAGE_KEYS`)
    need(t('zh', key) !== key && t('en', key) !== key, `${key} missing a zh/en translation`)
    need(t('zh', key) !== t('en', key), `${key} zh copy is identical to en (untranslated)`)
  }
})

console.log(`\nchat/subagentDockCard.selfcheck: ${passed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
