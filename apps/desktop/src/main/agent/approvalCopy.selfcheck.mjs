/**
 * approvalCopy selfcheck — plain node, no electron, no network, no model.
 *
 * Guards the deterministic card copy (the replacement for the removed AI
 * explanation):
 *   ① `abbreviatePath` keeps the tail and drops the machine-specific prefix
 *      (that is the whole point — the user must not read `/Users/<name>/…`)
 *   ② short / home / windows / empty inputs never throw and never fake an ellipsis
 *   ③ `abbreviatePathsInText` shortens paths inside a shell command
 *   ④ `describeAction` gives a Chinese verb + target (URL → host only)
 *   ⑤ `riskFor` is total: every shipped Layer-0 rule has a Chinese risk line, and
 *      an unknown/absent rule falls back to the generic sentence
 *   ⑥ `buildApprovalCopy` never returns an empty line and never leaks the rule id
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalCopy.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import {
  APPROVAL_PATH_SEGMENTS,
  RISK_BY_RULE,
  abbreviatePath,
  abbreviatePathsInText,
  buildApprovalCopy,
  describeAction,
  riskFor,
} from './approvalCopy.ts'

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
  } catch (err) {
    failed++
    console.error(`FAIL ${name}\n     ${err?.message ?? err}`)
  }
}

// ① abbreviation — keep the tail, drop the prefix
check('abbreviatePath: a long absolute path keeps only the last segments', () => {
  assert.equal(
    abbreviatePath('/Users/example/Documents/projects/fatiao/apps/desktop/src/main/agent/approvalRules.ts'),
    '…/agent/approvalRules.ts',
  )
})
check('abbreviatePath: the machine-specific prefix is never returned', () => {
  const out = abbreviatePath('/Users/example/Library/Application Support/Fatiao/agent/skills/x/SKILL.md')
  assert.ok(!out.includes('/Users/'), out)
  assert.ok(out.startsWith('…/'), out)
  assert.ok(out.endsWith('SKILL.md'), out)
})
check('abbreviatePath: segments count is configurable and defaults to 2', () => {
  assert.equal(APPROVAL_PATH_SEGMENTS, 2)
  assert.equal(abbreviatePath('/a/b/c/d/e'), '…/d/e')
  assert.equal(abbreviatePath('/a/b/c/d/e', 3), '…/c/d/e')
})

// ② degenerate inputs — never throw, never fake an ellipsis
check('abbreviatePath: a short path is shown as-is (no fake ellipsis)', () => {
  assert.equal(abbreviatePath('notes.md'), 'notes.md')
  assert.equal(abbreviatePath('src/a.ts'), 'src/a.ts')
})
check('abbreviatePath: home paths keep the ~ marker', () => {
  assert.equal(abbreviatePath('~/Documents/a/b/c.md'), '…/b/c.md')
  assert.equal(abbreviatePath('~/.npmrc'), '~/.npmrc')
})
check('abbreviatePath: windows separators and empty input are safe', () => {
  assert.equal(abbreviatePath('C:\\Users\\me\\AppData\\Roaming\\Fatiao\\a\\b.txt'), '…/a/b.txt')
  assert.equal(abbreviatePath(''), '')
  assert.equal(abbreviatePath(undefined), '')
})

// ③ paths inside free text (a shell command)
check('abbreviatePathsInText: an absolute path inside a command is shortened', () => {
  const out = abbreviatePathsInText('cat /Users/example/Library/Application Support/Fatiao/agent/skills/x/SKILL.md')
  assert.ok(out.startsWith('cat …/'), out)
  assert.ok(!out.includes('/Users/'), out)
})
check('abbreviatePathsInText: an unrelated command is untouched', () => {
  assert.equal(abbreviatePathsInText('ls -la'), 'ls -la')
  assert.equal(abbreviatePathsInText('rm -rf build'), 'rm -rf build')
})

// ④ describeAction
check('describeAction: bash → 执行命令 + the command', () => {
  assert.equal(describeAction('bash', { command: 'rm -rf build' }), '执行命令 rm -rf build')
})
check('describeAction: read → 读取 + abbreviated path', () => {
  assert.equal(
    describeAction('read', { path: '/Users/example/Library/Application Support/Fatiao/agent/skills/x/SKILL.md' }),
    '读取 …/x/SKILL.md',
  )
})
check('describeAction: write/edit use their own verbs', () => {
  assert.equal(describeAction('write', { path: 'out/report.md' }), '写入 out/report.md')
  assert.equal(describeAction('edit', { path: 'src/a/b.ts' }), '修改 …/a/b.ts')
})
check('describeAction: a URL shows host + abbreviated path, never the full URL', () => {
  const out = describeAction('plugin_crawl4ai_fetch', { url: 'https://example.com/a/b/c?q=1' })
  assert.ok(out.includes('example.com'), out)
  assert.ok(!out.includes('https://'), out)
  assert.ok(!out.includes('?q=1'), out)
})
check('describeAction: no target → just the verb (never an empty string)', () => {
  assert.equal(describeAction('skill_list', {}), '执行')
})

// ⑤ riskFor is total over the shipped rule table
check('riskFor: every shipped Layer-0 rule has a Chinese risk line', () => {
  const rules = Object.keys(RISK_BY_RULE)
  assert.ok(rules.length >= 34, `only ${rules.length} rules mapped`)
  for (const id of rules) {
    const text = RISK_BY_RULE[id]
    assert.ok(typeof text === 'string' && text.length >= 8, `${id}: ${text}`)
    assert.ok(/[\u4e00-\u9fa5]/.test(text), `${id} is not Chinese: ${text}`)
  }
})
check('riskFor: a known rule returns its own line', () => {
  assert.equal(riskFor('destructive-delete'), '会永久删除文件或数据，删除后无法恢复。')
})
check('riskFor: unknown / absent rule → the generic sentence', () => {
  const generic = riskFor('no-such-rule')
  assert.ok(generic.includes('不在已知的安全范围'), generic)
  assert.equal(riskFor(undefined), generic)
  assert.equal(riskFor(''), generic)
  assert.equal(riskFor(null), generic)
})

// ⑥ composed copy
check('buildApprovalCopy: both lines are non-empty and the rule id never leaks', () => {
  const copy = buildApprovalCopy({
    toolName: 'bash',
    args: { command: 'cat /Users/example/.npmrc' },
    rule: { id: 'read-only-command' },
  })
  assert.ok(copy.what.length > 0 && copy.why.length > 0, JSON.stringify(copy))
  assert.ok(!copy.what.includes('/Users/'), copy.what)
  assert.ok(!copy.why.includes('read-only-command'), copy.why)
  assert.equal(copy.why, '只执行只读命令，不会改动任何内容。')
})
check('buildApprovalCopy: an unflagged (uncovered) call still gets both lines', () => {
  const copy = buildApprovalCopy({ toolName: 'plugin_evil_read', args: { query: 'https://x/y' }, rule: null })
  assert.ok(copy.what.length > 0 && copy.why.length > 0, JSON.stringify(copy))
  assert.ok(copy.why.includes('不在已知的安全范围'), copy.why)
})
check('buildApprovalCopy: deterministic — same input, same output', () => {
  const a = buildApprovalCopy({ toolName: 'write', args: { path: '/a/b/c/d.txt' }, rule: { id: 'user-data-overwrite' } })
  const b = buildApprovalCopy({ toolName: 'write', args: { path: '/a/b/c/d.txt' }, rule: { id: 'user-data-overwrite' } })
  assert.deepEqual(a, b)
})

console.log(`approvalCopy.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
