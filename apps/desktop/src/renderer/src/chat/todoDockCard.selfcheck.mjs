// why: Issue #117 folds the todo pack's dock occupant into a native card backed
//      by host todo IPC. This gate pins the session-keyed event listener, the
//      initial todoList replay on session switch, toggle/remove IPC calls, the
//      collapsible header, the 168px inner scroll cap, and the mount points.
// run: node --import tsx apps/desktop/src/renderer/src/chat/todoDockCard.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isTodoEventForSession,
  nextTodoStatus,
  normalizeTodoTasks,
  todoProgress,
  todoStatusColor,
  todoStatusKey,
  visibleTodoTasks,
} from './TodoDockCard.tsx'
import { MESSAGE_KEYS, t } from '../i18n/i18n.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(...parts), 'utf8')
const cardSrc = read(HERE, 'TodoDockCard.tsx')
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

check('normalizeTodoTasks keeps valid tasks and drops malformed rows', () => {
  const tasks = normalizeTodoTasks([
    { id: 1, subject: 'One', status: 'pending', blockedBy: [2, 'x'] },
    { id: 2, subject: 'Two', status: 'completed', activeForm: 'Doing' },
    { id: 'bad', subject: 'Bad', status: 'pending' },
    null,
  ])
  need(tasks.length === 2, `expected 2 tasks, got ${tasks.length}`)
  need(tasks[0].blockedBy.length === 1 && tasks[0].blockedBy[0] === 2, 'blockedBy numeric filter failed')
  need(tasks[1].activeForm === 'Doing', 'activeForm lost')
})

check('deleted tasks are hidden and progress excludes them', () => {
  const tasks = [
    { id: 1, subject: 'A', status: 'completed' },
    { id: 2, subject: 'B', status: 'pending' },
    { id: 3, subject: 'C', status: 'deleted' },
  ]
  const visible = visibleTodoTasks(tasks)
  need(visible.length === 2, 'deleted task stayed visible')
  const { done, total } = todoProgress(tasks)
  need(done === 1 && total === 2, `progress wrong: ${done}/${total}`)
})

check('click-to-toggle cycles pending → in_progress → completed → pending', () => {
  need(nextTodoStatus('pending') === 'in_progress', 'pending did not advance')
  need(nextTodoStatus('in_progress') === 'completed', 'in_progress did not complete')
  need(nextTodoStatus('completed') === 'pending', 'completed did not reopen')
  need(nextTodoStatus('deleted') === 'pending', 'deleted did not reopen as pending')
})

check('status labels/colours map every status to localized copy', () => {
  need(todoStatusKey('pending') === 'todo.statusPending', 'pending key wrong')
  need(todoStatusKey('in_progress') === 'todo.statusInProgress', 'in_progress key wrong')
  need(todoStatusKey('completed') === 'todo.statusCompleted', 'completed key wrong')
  need(todoStatusKey('deleted') === 'todo.statusDeleted', 'deleted key wrong')
  need(todoStatusColor('in_progress') === 'processing', 'in_progress colour wrong')
  need(todoStatusColor('completed') === 'success', 'completed colour wrong')
  need(todoStatusColor('pending') === 'default', 'pending colour wrong')
})

check('todo events are strictly session-scoped', () => {
  const ev = { kind: 'todo', sessionId: 's1', tasks: [{ id: 1, subject: 'x', status: 'pending' }] }
  need(isTodoEventForSession(ev, 's1') === true, 'matching session rejected')
  need(isTodoEventForSession(ev, 's2') === false, 'other session accepted')
  need(isTodoEventForSession({ ...ev, kind: 'subagent' }, 's1') === false, 'wrong event kind accepted')
  need(isTodoEventForSession({ kind: 'todo', sessionId: 's1', tasks: 'nope' }, 's1') === false, 'malformed tasks accepted')
})

function sourceFailures(src) {
  const out = []
  if (!src.includes("p.kind !== 'todo'")) out.push('does not filter kind === todo')
  if (!src.includes('=== sessionId') && !src.includes('isTodoEventForSession')) out.push('does not filter by sessionId')
  if (!src.includes('api.todoList(')) out.push('does not fetch initial todoList on session change')
  if (!src.includes('api.todoUpdate(')) out.push('does not call todoUpdate on toggle')
  if (!src.includes('api.todoRemove(')) out.push('does not call todoRemove on remove')
  if (!src.includes('if (!sid) return null')) out.push('does not render null without sessionId')
  if (!src.includes('visible.length === 0')) out.push('does not render null for empty task list')
  if (!src.includes("collapsed ? '▸' : '▾'")) out.push('missing collapsible chevron')
  if (!src.includes('activeForm')) out.push('does not show activeForm while in progress')
  if (!src.includes('blockedBy')) out.push('does not show blockedBy hint')
  if (!src.includes('useEffect') || !src.includes('[sid, refresh]')) out.push('session-change effect wiring changed')
  return out
}
check('TodoDockCard source keeps replay/listener/IPC/null/collapse semantics', () => {
  const failures = sourceFailures(cardSrc)
  need(failures.length === 0, failures.join('; '))
})
check('NEG: dropping the sessionId null guard or todoList replay reddens the source predicate', () => {
  need(sourceFailures(cardSrc.replace('if (!sid) return null', '')).length > 0, 'missing null guard accepted')
  need(sourceFailures(cardSrc.replace('api.todoList(', 'api.todoList?.( ')).length > 0, 'missing replay accepted')
})

check('todo CSS keeps the 168px inner scroll cap and --ft-* tokens only', () => {
  const marker = css.indexOf('/* ── Native composer dock cards')
  need(marker >= 0, 'native dock CSS section missing')
  const region = css.slice(marker).replace(/\/\*[\s\S]*?\*\//g, '')
  const listRule = /(?:^|\n)\.ft-todo-dock-list\s*\{([^}]*)\}/m.exec(region)?.[1] || ''
  need(/max-height:\s*168px/.test(listRule), '.ft-todo-dock-list must cap at 168px')
  need(/overflow-y:\s*auto/.test(listRule), '.ft-todo-dock-list must scroll')
  for (const cls of ['.ft-todo-dock', '.ft-todo-dock-header', '.ft-todo-dock-row', '.ft-todo-dock-list']) {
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
check('TodoDockCard is mounted in BOTH composers beside the host outlet', () => {
  const failures = [...mountFailures(chatComposer, 'ChatComposer'), ...mountFailures(newTaskPage, 'NewTaskPage')]
  need(failures.length === 0, failures.join('; '))
})
check('NEG: removing the todo mount reddens the mount predicate', () => {
  const broken = newTaskPage.replace('<TodoDockCard sessionId={store.activeSessionId} locale={locale} />', '')
  need(mountFailures(broken, 'NEG').length > 0, 'missing mount accepted')
})

check('new todo i18n keys exist in zh/en and all message keys', () => {
  for (const key of [
    'todo.title', 'todo.deleteHint', 'todo.statusPending', 'todo.statusInProgress',
    'todo.statusCompleted', 'todo.statusDeleted', 'todo.blockedBy', 'todo.toggleHint',
  ]) {
    need(MESSAGE_KEYS.has(key), `${key} not in MESSAGE_KEYS`)
    need(t('zh', key) !== key && t('en', key) !== key, `${key} missing a zh/en translation`)
    need(t('zh', key) !== t('en', key), `${key} zh copy is identical to en (untranslated)`)
  }
})

console.log(`\nchat/todoDockCard.selfcheck: ${passed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
