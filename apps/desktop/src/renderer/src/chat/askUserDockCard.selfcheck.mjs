// why: Issue #117 moves the ask pack's HITL prompt into a native renderer dock
//      card. If the session-scoped queue, multi-select array submission, custom
//      "Other" answer, mount points, or CSS theme tokens regress, users either
//      lose the question or send the old comma-separated workaround again.
// run: node --import tsx apps/desktop/src/renderer/src/chat/askUserDockCard.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildMultiSelectAnswer,
  canSubmitMultiSelect,
  deriveAskKind,
  nextAskQueues,
  normalizeAskOptions,
  parseAskUserEvent,
} from './AskUserDockCard.tsx'
import { MESSAGE_KEYS, t } from '../i18n/i18n.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..', '..', '..', '..')
const read = (...parts) => readFileSync(join(...parts), 'utf8')
const cardSrc = read(HERE, 'AskUserDockCard.tsx')
const actorSrc = cardSrc
const css = read(HERE, '..', 'App.css')
const chatComposer = read(HERE, 'ChatComposer.tsx')
const newTaskPage = read(HERE, 'NewTaskPage.tsx')
const streamRows = read(HERE, 'StreamRows.tsx')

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

// ---- pure helpers: kinds/options parsing ----
check('deriveAskKind supports all four native kinds and falls back to select', () => {
  need(deriveAskKind('select') === 'select', 'select failed')
  need(deriveAskKind('multi_select') === 'multi_select', 'multi_select failed')
  need(deriveAskKind('input') === 'input', 'input failed')
  need(deriveAskKind('confirm') === 'confirm', 'confirm failed')
  need(deriveAskKind('bogus') === 'select', 'unknown kind must fall back to select')
  need(deriveAskKind(undefined) === 'select', 'missing kind must fall back to select')
})

check('normalizeAskOptions accepts legacy strings and native option objects', () => {
  const opts = normalizeAskOptions([
    'Alpha',
    { label: 'Beta', description: 'second', preview: 'code()' },
    { label: '', description: 'no label' },
    42,
  ])
  need(opts.length === 2, `expected 2 options, got ${opts.length}`)
  need(opts[0].label === 'Alpha', 'string option label lost')
  need(opts[1].label === 'Beta' && opts[1].description === 'second' && opts[1].preview === 'code()', 'object option fields lost')
})

check('parseAskUserEvent honours askOptions/allowCustom and rejects missing session', () => {
  const item = parseAskUserEvent({
    kind: 'ask_user',
    requestId: 'r1',
    sessionId: 's1',
    askKind: 'multi_select',
    title: 'Pick',
    askOptions: [{ label: 'A' }, { label: 'B' }],
    allowCustom: false,
  })
  need(item && item.requestId === 'r1' && item.sessionId === 's1', 'event not parsed')
  need(item.askKind === 'multi_select' && item.options.length === 2, 'options/kind lost')
  need(item.allowCustom === false, 'allowCustom false lost')
  need(parseAskUserEvent({ kind: 'ask_user', requestId: 'r2', askKind: 'input' }) === null, 'missing session accepted')
  need(parseAskUserEvent({ kind: 'todo', requestId: 'r3', sessionId: 's1' }) === null, 'non ask_user event accepted')
})

// ---- queue reducer: session isolation + terminal clearing ----
const addA = (id, requestId) => ({ kind: 'ask_user', requestId, sessionId: id, askKind: 'input', title: '' })
const addB = (id, requestId) => ({ kind: 'ask_user', requestId, sessionId: id, askKind: 'input', title: '' })
check('ask queue is strictly session-scoped', () => {
  let q = new Map()
  q = nextAskQueues(q, addA('sA', 'a1'))
  q = nextAskQueues(q, addB('sB', 'b1'))
  q = nextAskQueues(q, addA('sA', 'a2'))
  need((q.get('sA') || []).map((x) => x.requestId).join(',') === 'a1,a2', 'session A queue wrong')
  need((q.get('sB') || []).map((x) => x.requestId).join(',') === 'b1', 'session B leaked into A')
  q = nextAskQueues(q, { kind: 'ask_user_answered', requestId: 'a1', sessionId: 'sA' })
  need((q.get('sA') || []).map((x) => x.requestId).join(',') === 'a2', 'answered requestId not removed')
  need((q.get('sB') || []).length === 1, 'answering A removed B')
})

check('duplicate ask_user events do not duplicate the queue entry', () => {
  let q = new Map()
  q = nextAskQueues(q, addA('sA', 'a1'))
  const same = nextAskQueues(q, addA('sA', 'a1'))
  need(same === q, 'duplicate event mutated the queue')
})

check('done/cancelled/error clear matching requestId or session queue', () => {
  let q = new Map()
  q = nextAskQueues(q, addA('sA', 'a1'))
  q = nextAskQueues(q, addA('sA', 'a2'))
  q = nextAskQueues(q, addB('sB', 'b1'))
  q = nextAskQueues(q, { kind: 'done', requestId: 'a1', sessionId: 'sA' })
  need((q.get('sA') || []).map((x) => x.requestId).join(',') === 'a2', 'done did not clear matching requestId')
  need((q.get('sB') || []).length === 1, 'done cleared another session')
  q = nextAskQueues(q, { kind: 'cancelled', sessionId: 'sA' })
  need(!q.has('sA'), 'cancelled with no requestId must clear that session')
  need((q.get('sB') || []).length === 1, 'cancelled cleared another session')
  q = nextAskQueues(q, { kind: 'error', sessionId: 'sB' })
  need(!q.has('sB'), 'error with no requestId must clear that session')
})

// ---- multi-select answer + custom Other ----
check('multi_select sends a real string[] of checked labels plus custom Other', () => {
  need(!canSubmitMultiSelect([], '   '), 'empty selection + whitespace must stay disabled')
  need(canSubmitMultiSelect(['A'], ''), 'checked option must enable submit')
  need(canSubmitMultiSelect([], 'custom'), 'custom answer alone must enable submit')
  const value = buildMultiSelectAnswer(['A', 'C'], 'My own answer')
  need(Array.isArray(value), 'answer must be an array')
  need(JSON.stringify(value) === JSON.stringify(['A', 'C', 'My own answer']), `unexpected answer: ${JSON.stringify(value)}`)
  need(JSON.stringify(buildMultiSelectAnswer(['A', 'C'], '  ')) === JSON.stringify(['A', 'C']), 'blank custom leaked into answer')
  need(JSON.stringify(buildMultiSelectAnswer(['A'], 'A')) === JSON.stringify(['A']), 'custom duplicated an option')
})

// ---- source guards ----
function sourceFailures(src) {
  const out = []
  if (!/=== 'multi_select'/.test(src)) out.push('multi_select branch missing')
  if (!/=== 'select'/.test(src)) out.push('select branch missing')
  if (!/=== 'input'/.test(src)) out.push('input branch missing')
  if (!/=== 'confirm'/.test(src)) out.push('confirm branch missing')
  if (!src.includes('<Checkbox')) out.push('multi_select has no AntD Checkbox')
  if (!src.includes('Input.TextArea')) out.push('input/custom has no AntD Input.TextArea')
  if (!src.includes('agentAnswer')) out.push('never calls window.api.agentAnswer')
  if (!src.includes('if (!sid) return null')) out.push('does not render null without sessionId')
  if (/addEventListener\s*\(\s*['"]keydown/.test(src)) out.push('must not attach a document keydown listener')
  if (/join\s*\(\s*['"],['"]\s*\)/.test(src) || /split\s*\(\s*['"],['"]\s*\)/.test(src)) {
    out.push('comma-separated text workaround is back')
  }
  if (!src.includes('nextAskQueues')) out.push('queue reducer is not wired')
  return out
}
check('AskUserDockCard source keeps the 4 kinds, multi-select checkbox, and no comma workaround', () => {
  const failures = sourceFailures(cardSrc)
  need(failures.length === 0, failures.join('; '))
})
check('NEG: an added keydown listener or comma workaround reddens the source predicate', () => {
  need(sourceFailures(cardSrc + "\ndocument.addEventListener('keydown', () => {})").length > 0, 'keydown mutation accepted')
  need(sourceFailures(cardSrc + "\nconst x = ['1','3'].join(',')").length > 0, 'comma mutation accepted')
  need(sourceFailures(cardSrc.replace('if (!sid) return null', '')).length > 0, 'missing session guard accepted')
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
check('ask/todo/subagent dock cards are mounted in BOTH composers beside the host outlet', () => {
  const failures = [...mountFailures(chatComposer, 'ChatComposer'), ...mountFailures(newTaskPage, 'NewTaskPage')]
  need(failures.length === 0, failures.join('; '))
})
check('NEG: removing the ask mount from a composer reddens the mount predicate', () => {
  const broken = chatComposer.replace('<AskUserDockCard sessionId={store.activeSessionId} locale={locale} />', '')
  need(mountFailures(broken, 'NEG').length > 0, 'missing mount accepted')
})

check('ask dock CSS rules use only --ft-* tokens (no bare hex) and are themed', () => {
  const marker = css.indexOf('/* ── Native composer dock cards')
  need(marker >= 0, 'native dock CSS section missing')
  const region = css.slice(marker).replace(/\/\*[\s\S]*?\*\//g, '')
  for (const cls of ['.ft-ask-dock-card', '.ft-ask-dock-title', '.ft-ask-dock-option', '.ft-ask-dock-option-preview', '.ft-ask-dock-actions']) {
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

check('StreamRows treats ask_question + plugin_ask_question as ask traces', () => {
  need(streamRows.includes("'ask_question'"), 'ask_question not recognised')
  need(streamRows.includes("'plugin_ask_question'"), 'plugin_ask_question not recognised')
  need(streamRows.includes("'ask_user_question'") && streamRows.includes("'plugin.ask.question'"), 'legacy ask tool names lost')
})

check('new ask dock i18n keys exist in zh/en and all message keys', () => {
  for (const key of ['askUser.other', 'askUser.otherPlaceholder', 'askUser.yes', 'askUser.no']) {
    need(MESSAGE_KEYS.has(key), `${key} not in MESSAGE_KEYS`)
    need(t('zh', key) !== key && t('en', key) !== key, `${key} missing a zh/en translation`)
    need(t('zh', key) !== t('en', key), `${key} zh copy is identical to en (untranslated)`)
  }
  need(actorSrc.includes('askUser.other'), 'card does not use the localized Other label')
})

console.log(`\nchat/askUserDockCard.selfcheck: ${passed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
