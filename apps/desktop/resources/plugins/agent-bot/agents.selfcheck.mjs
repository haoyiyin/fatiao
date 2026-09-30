// agents.selfcheck.mjs — agent store CRUD + validation + id stability.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_AGENTS, addAgent, getAgent, listAgents, readAgents, removeAgent, updateAgent } from './agents.js'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-agents-'))

check('addAgent validates the name and normalizes the defaults', () => {
  const a = addAgent(dir, { name: '  工作助理  ', emoji: '🦞', persona: '你是小发。' })
  assert.equal(a.id, 'a1')
  assert.equal(a.name, '工作助理')
  assert.equal(Object.hasOwn(a, 'emoji'), false, 'v2 dropped the avatar: emoji is not stored')
  assert.equal(a.persona, '你是小发。')
  assert.equal(a.reuseFatiaoSkills, false)
  assert.equal(a.replyProgress, 'verbose')
  assert.ok(a.createdAt > 0)
  assert.throws(() => addAgent(dir, { name: '   ' }), /名字/)
})

check('a legacy record with an emoji still loads and drops the key on rewrite', () => {
  const legacy = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-emoji-'))
  try {
    writeFileSync(
      join(legacy, 'agents.json'),
      JSON.stringify({
        version: 1,
        nextNum: 2,
        agents: [{ id: 'a1', name: '老助手', emoji: '🦞', persona: '旧人设', reuseFatiaoSkills: true, replyProgress: 'chat', createdAt: 7 }],
      }),
    )
    const loaded = listAgents(legacy)
    assert.equal(loaded.length, 1, 'a v1 record must still load')
    assert.equal(loaded[0].name, '老助手')
    assert.equal(loaded[0].persona, '旧人设')
    assert.equal(Object.hasOwn(loaded[0], 'emoji'), false, 'the legacy emoji is ignored')
    updateAgent(legacy, 'a1', { replyProgress: 'off' })
    const onDisk = JSON.parse(readFileSync(join(legacy, 'agents.json'), 'utf8'))
    assert.equal(Object.hasOwn(onDisk.agents[0], 'emoji'), false, 'the next write drops the key')
  } finally {
    rmSync(legacy, { recursive: true, force: true })
  }
})

check('replyProgress accepts exactly the three levels', () => {
  const a = addAgent(dir, { name: 'x', replyProgress: 'chat' })
  assert.equal(a.replyProgress, 'chat')
  const b = addAgent(dir, { name: 'y', replyProgress: 'nope' })
  assert.equal(b.replyProgress, 'verbose', 'unknown level falls back to verbose')
})

check('updateAgent merges a patch and keeps id/createdAt', () => {
  const updated = updateAgent(dir, 'a1', { reuseFatiaoSkills: true, replyProgress: 'off' })
  assert.equal(updated.id, 'a1')
  assert.equal(updated.reuseFatiaoSkills, true)
  assert.equal(updated.replyProgress, 'off')
  assert.equal(updated.name, '工作助理', 'untouched fields survive')
  assert.throws(() => updateAgent(dir, 'a1', { name: '' }), /名字/)
  assert.throws(() => updateAgent(dir, 'nope', {}), /不存在/)
})

check('ids are stable and never recycled after a delete', () => {
  const a4 = addAgent(dir, { name: '临时' })
  assert.equal(a4.id, 'a4')
  removeAgent(dir, 'a4')
  const a5 = addAgent(dir, { name: '替代' })
  assert.equal(a5.id, 'a5', 'the counter only moves forward')
  assert.equal(getAgent(dir, 'a4'), null)
  assert.equal(listAgents(dir).length, 4)
})

check('the agent cap is enforced', () => {
  const before = listAgents(dir).length
  for (let i = before; i < MAX_AGENTS; i++) addAgent(dir, { name: `filler-${i}` })
  assert.equal(listAgents(dir).length, MAX_AGENTS)
  assert.throws(() => addAgent(dir, { name: 'over' }), /最多/)
})

check('agents.json is a versioned atomic document', () => {
  const doc = JSON.parse(readFileSync(join(dir, 'agents.json'), 'utf8'))
  assert.equal(doc.version, 1)
  assert.ok(doc.nextNum > MAX_AGENTS)
  assert.equal(doc.agents.length, MAX_AGENTS)
  assert.equal(existsSync(join(dir, `agents.json.${process.pid}.tmp`)), false, 'no tmp file left behind')
})

check('a corrupt agents.json reads as empty, not a throw', () => {
  const bad = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-bad-'))
  try {
    writeFileSync(join(bad, 'agents.json'), '{not json')
    assert.deepEqual(listAgents(bad), [])
    assert.equal(getAgent(bad, 'a1'), null)
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
})

check('readAgents drops duplicate and malformed rows (stable order kept)', () => {
  const doc = JSON.parse(readFileSync(join(dir, 'agents.json'), 'utf8'))
  doc.agents.push({ id: 'a1', name: 'dup' })
  doc.agents.push({ name: 'no-id' })
  writeFileSync(join(dir, 'agents.json'), JSON.stringify(doc))
  const rows = listAgents(dir)
  assert.equal(rows.filter((a) => a.id === 'a1').length, 1)
  assert.equal(rows.some((a) => a.id === ''), false)
  assert.ok(readAgents(dir).nextNum > MAX_AGENTS, "nextNum stays ahead of the ids in use")
})

rmSync(dir, { recursive: true, force: true })
console.log(`\nagents.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
