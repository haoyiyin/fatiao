import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const bridge = read('../hooks/useAgentBridge.ts')
const composer = read('./ChatComposer.tsx')
const context = read('../state/SessionContext.tsx')
const newTask = read('./NewTaskPage.tsx')

/**
 * #272 — where the run-permission picker is mounted. It left the card's toolbar row and
 * moved to the meta line UNDER the card: `ProjectSelect` -> `PermissionControls` in
 * `.ft-composer-outside-left` (second from the left). The main chat hides the project
 * picker, so permission is simply leftmost there — that follows from the same markup,
 * no extra branch. Both mounts must agree or one composer face puts the control in a
 * different place than the other.
 */
function permissionOnOutsideLeft(src, label) {
  const card = src.slice(
    src.indexOf('className="ft-composer-card"'),
    src.indexOf('className="ft-composer-outside"'),
  )
  assert.ok(!card.includes('<PermissionControls'), `${label}: PermissionControls is back inside the card`)
  const left = src.slice(
    src.indexOf('className="ft-composer-toolbar-left"'),
    src.indexOf('className="ft-composer-toolbar-right"'),
  )
  assert.ok(!left.includes('<PermissionControls'), `${label}: PermissionControls is back in .ft-composer-toolbar-left`)
  const outsideLeft = src.slice(
    src.indexOf('className="ft-composer-outside-left"'),
    src.indexOf('className="ft-composer-outside-right"'),
  )
  assert.ok(outsideLeft.includes('<PermissionControls'), `${label}: PermissionControls is not on the outside-left line`)
  const projectAt = outsideLeft.indexOf('<ProjectSelect')
  const permAt = outsideLeft.indexOf('<PermissionControls')
  assert.ok(projectAt >= 0, `${label}: the outside line lost Select Project`)
  assert.ok(projectAt < permAt, `${label}: PermissionControls must sit right of Select Project (second from the left)`)
}

const checks = [
  ['default mode is auto (自动) in every renderer fallback', () => {
    assert.match(composer, /function toPermissionConfig[\s\S]{0,120}?if \(pm == null\) return \{ approvals: 'auto' \}/, 'composer toPermissionConfig must default to auto')
    assert.match(newTask, /lastPermissionMode \?\? \{ approvals: 'auto' \}/, 'NewTaskPage must default to auto')
    assert.match(context, /permissionMode: \{ approvals: 'auto' \}/, 'makeSession must default to auto')
    const fallbacks = bridge.match(/\?\? \{ approvals: 'auto' \}/g) ?? []
    assert.equal(fallbacks.length, 2, 'both useAgentBridge fallbacks must default to auto')
    assert.ok(
      bridge.includes('opts?.permissionMode ?? session?.permissionMode ?? { approvals: \'auto\' }'),
      'send path fallback must default to auto',
    )
    assert.ok(
      bridge.includes('const permissionMode = session?.permissionMode ?? { approvals: \'auto\' }'),
      'edit-and-rerun fallback must default to auto',
    )
  }],
  ['bridge applies mode after session-create branch', () => {
    const branch = bridge.indexOf('if (!sid) {', bridge.indexOf('const onSend = useCallback'))
    const dispatch = bridge.indexOf("type: 'session/setPermissionMode'", branch)
    const branchEnd = bridge.indexOf('\n      } else if (mo)', branch)
    assert.ok(branch >= 0 && dispatch > branchEnd, 'permission mode dispatch must be outside !sid branch')
  }],
  ['composer sends selected permission mode', () => {
    assert.match(composer, /onSend\([\s\S]*?permissionMode:\s*\{\s*approvals:\s*permissionModeRef\.current\.approvals\s*\}/)
  }],
  ['sessions-changed applies payload permission mode', () => {
    const handler = context.slice(context.indexOf('onSessionsChanged('), context.indexOf('return unsub', context.indexOf('onSessionsChanged(')))
    assert.match(handler, /if \(p\.permissionMode\)[\s\S]*?type: 'session\/setPermissionMode'[\s\S]*?permissionMode: p\.permissionMode/)
  }],
  ['#272 PermissionControls lives on the outside-left line, not in the card toolbar', () => {
    permissionOnOutsideLeft(composer, 'ChatComposer')
    permissionOnOutsideLeft(newTask, 'NewTaskPage')
  }],
]

// NEG (#272): the pre-#272 layout — permission leading the card's toolbar left group.
const backInToolbar = composer.replace(
  'className="ft-composer-toolbar-left">',
  'className="ft-composer-toolbar-left">\n          <PermissionControls value={null} locale={locale} onChange={() => {}} />',
)
checks.push(['NEG - a toolbar that puts PermissionControls back in the left group', () => {
  assert.notEqual(backInToolbar, composer, 'the mutation did not apply to ChatComposer')
  assert.throws(
    () => permissionOnOutsideLeft(backInToolbar, 'ChatComposer'),
    /PermissionControls is back/,
  )
}])

// NEG (#272): the outside line with permission LEFT of Select Project (first, not second).
const permBeforeProject = composer
  .replace('<PermissionControls', '<PermissionControls __ftMark')
  .replace(
    '<ProjectSelect',
    '<PermissionControls value={null} locale={locale} onChange={() => {}} />\n          <ProjectSelect',
  )
  .replace('<PermissionControls __ftMark', '<PermissionControls')
checks.push(['NEG - an outside line whose permission picker comes before Select Project', () => {
  assert.notEqual(permBeforeProject, composer, 'the mutation did not apply to ChatComposer')
  assert.throws(
    () => permissionOnOutsideLeft(permBeforeProject, 'ChatComposer'),
    /must sit right of Select Project/,
  )
}])

let failed = 0
for (const [name, check] of checks) {
  try { check(); console.log(`PASS ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`) }
}
process.exitCode = failed ? 1 : 0
