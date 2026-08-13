/**
 * bashFailGate selfcheck — run:
 *   node apps/desktop/src/main/agent/bashFailGate.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM)
 */
import { createBashFailGate, BASH_MAX_FAILURES } from './bashFailGate.ts'

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

// 1. 同命令失败 8 次放行，第 9 次拦截
{
  const g = createBashFailGate()
  let blocked = false
  for (let i = 0; i < BASH_MAX_FAILURES; i++) {
    assert(g.allow('nope --x'), `attempt ${i + 1} allowed`)
    g.record('nope --x', 1)
  }
  assert(!g.allow('nope --x'), '9th attempt blocked')
  assert(!blocked, 'placeholder')
}

// 2. 成功一次清零
{
  const g = createBashFailGate()
  for (let i = 0; i < BASH_MAX_FAILURES - 1; i++) g.record('ls /', 1)
  g.record('ls /', 0)
  for (let i = 0; i < BASH_MAX_FAILURES; i++) {
    assert(g.allow('ls /'), `cleared, attempt ${i + 1} allowed`)
    g.record('ls /', 1)
  }
  assert(!g.allow('ls /'), 'blocked again after clear + 8 fails')
}

// 3. 归一化：「改个空格」不绕过
{
  const g = createBashFailGate()
  g.record('echo  a', 1)
  g.record('echo   a ', 1)
  assert(g.allow('echo a') === g.allow('echo  a'), 'whitespace normalization same key')
  for (let i = 0; i < BASH_MAX_FAILURES - 1; i++) g.record('echo a', 1)
  assert(!g.allow('echo    a'), 'spacing variant blocked too')
}

// 4. 不同命令独立
{
  const g = createBashFailGate()
  for (let i = 0; i < BASH_MAX_FAILURES; i++) g.record('cmd-a', 1)
  assert(g.allow('cmd-b'), 'different command unaffected')
}

// 5. killed（null）计失败
{
  const g = createBashFailGate()
  for (let i = 0; i < BASH_MAX_FAILURES; i++) g.record('slow', null)
  assert(!g.allow('slow'), 'killed counted as failure')
}

console.log('bashFailGate selfcheck OK')
