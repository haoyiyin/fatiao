import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const bridge = read('../hooks/useAgentBridge.ts')
const composer = read('./ChatComposer.tsx')
const context = read('../state/SessionContext.tsx')
const newTask = read('./NewTaskPage.tsx')
const checks = [
  ['default mode is skip (跳过) in every renderer fallback (user decision 2026-10-03)', () => {
    assert.match(composer, /function toPermissionConfig[\s\S]{0,120}?if \(pm == null\) return \{ approvals: 'skip' \}/, 'composer toPermissionConfig must default to skip')
    assert.match(newTask, /lastPermissionMode \?\? \{ approvals: 'skip' \}/, 'NewTaskPage must default to skip')
    assert.match(context, /permissionMode: \{ approvals: 'skip' \}/, 'makeSession must default to skip')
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
]
let failed = 0
for (const [name, check] of checks) {
  try { check(); console.log(`PASS ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`) }
}
process.exitCode = failed ? 1 : 0
