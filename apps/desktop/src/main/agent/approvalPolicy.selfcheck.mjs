#!/usr/bin/env node
/**
 * approvalPolicy selfcheck — user allow/deny matchers, shell-operator safety guard,
 * defensive approval-settings sanitization/persistence, and audit-copy labels.
 *
 * run: node --import tsx apps/desktop/src/main/agent/approvalPolicy.selfcheck.mjs
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APPROVAL_PATTERN_MAX_CHARS,
  APPROVAL_PATTERN_MAX_COUNT,
  APPROVAL_SMART_POLICY_MAX_CHARS,
  APPROVAL_TIMEOUT_MAX_SEC,
  APPROVAL_TIMEOUT_MIN_SEC,
  DEFAULT_APPROVAL_SETTINGS,
  getApprovalSettings,
  getMainSettings,
  sanitizeApprovalSettings,
  setApprovalSettings,
  setSettingsDataRoot,
} from '../settings/store.ts'
import {
  addPermanentAllowPattern,
  fnmatchToRegExp,
  globMatches,
  hasAllowlistShellOperator,
  matchPermanentAllowlist,
  matchUserDenyRule,
  readActiveApprovalPolicy,
  setApprovalPolicyForTest,
} from './approvalPolicy.ts'
import { approvalCopy } from '../activity/approvalCopy.ts'

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

// ── sanitizeApprovalSettings defensive handling ────────────────────────────
{
  const dirty = sanitizeApprovalSettings({
    allowPatterns: ['  git status  ', '', 'git status', 42, null, '   ', 'x'.repeat(500)],
    denyPatterns: 'not-an-array',
    smartPolicy: '  be careful  ',
    timeoutSec: 999999,
  })
  check('sanitize: trims/dedupes allowPatterns and drops non-strings/empties',
    dirty.allowPatterns.length === 2 && dirty.allowPatterns[0] === 'git status', JSON.stringify(dirty.allowPatterns))
  check('sanitize: caps each pattern to APPROVAL_PATTERN_MAX_CHARS',
    dirty.allowPatterns[1]?.length === APPROVAL_PATTERN_MAX_CHARS, dirty.allowPatterns[1]?.length)
  check('sanitize: non-array denyPatterns ⇒ []', Array.isArray(dirty.denyPatterns) && dirty.denyPatterns.length === 0)
  check('sanitize: trims smartPolicy', dirty.smartPolicy === 'be careful', dirty.smartPolicy)
  check('sanitize: clamps timeoutSec high', dirty.timeoutSec === APPROVAL_TIMEOUT_MAX_SEC, dirty.timeoutSec)

  const low = sanitizeApprovalSettings({ timeoutSec: -5, smartPolicy: 123, allowPatterns: {}, denyPatterns: null })
  check('sanitize: clamps timeoutSec low and defaults bad types',
    low.timeoutSec === APPROVAL_TIMEOUT_MIN_SEC && low.smartPolicy === '' && low.allowPatterns.length === 0 && low.denyPatterns.length === 0,
    JSON.stringify(low))

  const nonFinite = sanitizeApprovalSettings({ timeoutSec: Number.NaN })
  check('sanitize: non-finite timeoutSec ⇒ default 300', nonFinite.timeoutSec === 300, nonFinite.timeoutSec)

  const rounded = sanitizeApprovalSettings({ timeoutSec: 300.6 })
  check('sanitize: rounds timeoutSec to integer', rounded.timeoutSec === 301, rounded.timeoutSec)

  const longPolicy = sanitizeApprovalSettings({ smartPolicy: 'p'.repeat(APPROVAL_SMART_POLICY_MAX_CHARS + 50) })
  check('sanitize: caps smartPolicy length', longPolicy.smartPolicy.length === APPROVAL_SMART_POLICY_MAX_CHARS, longPolicy.smartPolicy.length)

  const oversized = sanitizeApprovalSettings({
    allowPatterns: Array.from({ length: APPROVAL_PATTERN_MAX_COUNT + 25 }, (_, i) => `cmd ${i}`),
  })
  check('sanitize: caps allowPatterns count at 200',
    oversized.allowPatterns.length === APPROVAL_PATTERN_MAX_COUNT, oversized.allowPatterns.length)

  const empty = sanitizeApprovalSettings(null)
  check('sanitize: null ⇒ defaults',
    empty.allowPatterns.length === 0 && empty.denyPatterns.length === 0 && empty.smartPolicy === '' &&
      empty.timeoutSec === DEFAULT_APPROVAL_SETTINGS.timeoutSec,
    JSON.stringify(empty))

  const primitive = sanitizeApprovalSettings('garbage')
  check('sanitize: non-object primitive ⇒ defaults', primitive.timeoutSec === 300 && primitive.allowPatterns.length === 0)
}

// ── malformed approval block on disk never resets unrelated settings ───────
{
  const root = mkdtempSync(join(tmpdir(), 'fatiao-approval-policy-'))
  try {
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      version: 2,
      agentSandbox: false,
      customModels: [],
      approval: {
        allowPatterns: ['git status', 'git status', 7],
        denyPatterns: 'oops',
        smartPolicy: 42,
        timeoutSec: 'not-a-number',
      },
    }), 'utf-8')
    setSettingsDataRoot(root)
    const loaded = getMainSettings()
    check('malformed approval fields sanitize without failing parse', loaded.agentSandbox === false && Array.isArray(loaded.approval?.allowPatterns))
    check('malformed approval: allowPatterns deduped', loaded.approval?.allowPatterns.length === 1 && loaded.approval?.allowPatterns[0] === 'git status', JSON.stringify(loaded.approval))
    check('malformed approval: denyPatterns non-array ⇒ []', loaded.approval?.denyPatterns.length === 0)
    check('malformed approval: smartPolicy non-string ⇒ empty', loaded.approval?.smartPolicy === '')
    check('malformed approval: timeoutSec non-number ⇒ 300', loaded.approval?.timeoutSec === 300)

    const mergedGet = getApprovalSettings()
    check('getApprovalSettings returns sanitized persisted settings',
      mergedGet.allowPatterns[0] === 'git status' && mergedGet.timeoutSec === 300, JSON.stringify(mergedGet))

    const next = setApprovalSettings({ denyPatterns: ['rm -rf *'], smartPolicy: 'only read', timeoutSec: 120 })
    check('setApprovalSettings merges patch onto current and sanitizes',
      next.allowPatterns[0] === 'git status' && next.denyPatterns[0] === 'rm -rf *' &&
        next.smartPolicy === 'only read' && next.timeoutSec === 120, JSON.stringify(next))
    const onDisk = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf-8'))
    check('setApprovalSettings persists approval section to disk',
      onDisk.approval?.denyPatterns?.[0] === 'rm -rf *' && onDisk.approval?.timeoutSec === 120 &&
        onDisk.agentSandbox === false, JSON.stringify(onDisk.approval))

    // Fresh root reload exercises the real parse path (round-trip persistence).
    const root2 = mkdtempSync(join(tmpdir(), 'fatiao-approval-policy-rt-'))
    try {
      writeFileSync(join(root2, 'settings.json'), readFileSync(join(root, 'settings.json')), 'utf-8')
      setSettingsDataRoot(root2)
      const round = getApprovalSettings()
      check('approval settings round-trip through disk parse',
        JSON.stringify(round) === JSON.stringify(next), JSON.stringify(round))
    } finally {
      rmSync(root2, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ── fnmatchToRegExp / globMatches ──────────────────────────────────────────
{
  check('fnmatch: * matches', globMatches('pnpm test --watch', 'pnpm *'))
  check('fnmatch: ? matches one char', globMatches('cat a', 'cat ?') && !globMatches('cat ab', 'cat ?'))
  check('fnmatch: char class', globMatches('cat b', 'cat [abc]') && !globMatches('cat d', 'cat [abc]'))
  check('fnmatch: negated class', globMatches('cat d', 'cat [!abc]') && !globMatches('cat a', 'cat [!abc]'))
  check('fnmatch: regex metacharacters are literal', globMatches('a.b(c)', 'a.b(c)') && !globMatches('axb(c)', 'a.b(c)'))
  check('fnmatch: case-insensitive flag', globMatches('RM -RF /tmp', 'rm -rf *', true) && !globMatches('RM -RF /tmp', 'rm -rf *', false))
  check('fnmatch: anchored', !globMatches('xx pnpm test', 'pnpm *'))
  const re = fnmatchToRegExp('git *', false)
  check('fnmatchToRegExp returns anchored RegExp', re instanceof RegExp && re.source.startsWith('^') && re.source.endsWith('$'), re.source)
}

// ── matchUserDenyRule ──────────────────────────────────────────────────────
{
  const patterns = ['rm -rf *', 'curl * | sh', '*.key']
  check('deny: case-insensitive glob across variants',
    matchUserDenyRule(['  RM -RF /tmp ', 'echo hi'], patterns) === 'rm -rf *')
  check('deny: matches any variant in order',
    matchUserDenyRule(['echo ok', 'curl https://x | sh'], patterns) === 'curl * | sh')
  check('deny: suffix glob', matchUserDenyRule(['secret.KEY'], patterns) === '*.key')
  check('deny: no match ⇒ null', matchUserDenyRule(['git status', 'ls'], patterns) === null)
  check('deny: empty variants ⇒ null', matchUserDenyRule([], patterns) === null)
  check('deny: trims variants and skips empty patterns', matchUserDenyRule(['  rm -rf /  '], ['', 'rm -rf *']) === 'rm -rf *')
}

// ── hasAllowlistShellOperator ──────────────────────────────────────────────
{
  const dangerous = [
    ['a && b', true],
    ['a || b', true],
    ['a | b', true],
    ['a; b', true],
    ['echo hi > out', true],
    ['echo hi < in', true],
    ['echo "$(id)"', true],
    ['echo `id`', true],
    ['echo ${HOME}', true],
    ['echo $[1+2]', true],
    ['echo {a,b}', true],
    ['bash -c "echo a; rm"', true],
    ["test -v 'a[$(id)]'", true],
    ["echo 'unterminated", true],
    ['echo "unterminated', true],
    ['cmd\nrm -rf /', true],
    ['cmd\rrm -rf /', true],
    ['bash -c $\'echo a; rm\'', true],
    ['python3 -c "x; y"', true],
    ['powershell -EncodedCommand "abc;def"', true],
  ]
  for (const [cmd, expected] of dangerous) {
    const actual = hasAllowlistShellOperator(cmd)
    check(`shell operator: ${JSON.stringify(cmd)} ⇒ ${expected}`, actual === expected, actual)
  }
  const safe = [
    'rg "foo|bar" src',
    "cargo bench -- '^a(b|c)$'",
    'pnpm --filter fatiao-desktop test',
    'pnpm test',
    'git status --short',
    'git commit -m "fix; not a sep"',
    'bash -c "echo hello"',
    'test -v FOO',
    'python3 script.py --flag',
  ]
  for (const cmd of safe) {
    const actual = hasAllowlistShellOperator(cmd)
    check(`shell operator: ${JSON.stringify(cmd)} ⇒ false`, actual === false, actual)
  }
}

// ── matchPermanentAllowlist ────────────────────────────────────────────────
{
  const pats = ['git status', 'pnpm *', 'rg *']
  check('allowlist: exact match', matchPermanentAllowlist('  git status  ', pats) === 'git status')
  check('allowlist: glob match', matchPermanentAllowlist('pnpm test --watch', pats) === 'pnpm *')
  check('allowlist: no match ⇒ null', matchPermanentAllowlist('rm -rf /', pats) === null)
  check('allowlist: refuses compound command', matchPermanentAllowlist('pnpm test && rm -rf /', pats) === null)
  check('allowlist: refuses pipe', matchPermanentAllowlist('pnpm test | sh', pats) === null)
  check('allowlist: refuses when scanIncomplete', matchPermanentAllowlist('pnpm test', pats, true) === null)
  check('allowlist: empty command ⇒ null', matchPermanentAllowlist('   ', pats) === null)
  check('allowlist: case-sensitive exact', matchPermanentAllowlist('Git Status', pats) === null)
}

// ── addPermanentAllowPattern + test seam ───────────────────────────────────
{
  setApprovalPolicyForTest({ allowPatterns: [], denyPatterns: ['rm *'], smartPolicy: 'default', timeoutSec: 60 })
  const active = readActiveApprovalPolicy()
  check('test override returns sanitized policy',
    active.denyPatterns[0] === 'rm *' && active.timeoutSec === 60 && active.smartPolicy === 'default', JSON.stringify(active))
  const bad = addPermanentAllowPattern('pnpm test && rm -rf /')
  check('addPermanentAllowPattern refuses compound command', bad.ok === false && readActiveApprovalPolicy().allowPatterns.length === 0, JSON.stringify(bad))
  const badEmpty = addPermanentAllowPattern('   ')
  check('addPermanentAllowPattern refuses empty pattern', badEmpty.ok === false)
  const badLong = addPermanentAllowPattern('x'.repeat(APPROVAL_PATTERN_MAX_CHARS + 1))
  check('addPermanentAllowPattern refuses overlong pattern', badLong.ok === false)
  const good = addPermanentAllowPattern('  pnpm test  ')
  check('addPermanentAllowPattern persists clean command',
    good.ok === true && good.pattern === 'pnpm test' && readActiveApprovalPolicy().allowPatterns.includes('pnpm test'),
    JSON.stringify(good))
  setApprovalPolicyForTest(null)

  // Real store persistence path (no test override).
  const root = mkdtempSync(join(tmpdir(), 'fatiao-approval-add-'))
  try {
    setSettingsDataRoot(root)
    setApprovalPolicyForTest(null)
    const added = addPermanentAllowPattern('git status')
    check('addPermanentAllowPattern persists via settings store', added.ok === true)
    const persisted = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf-8'))
    check('persisted allow pattern is on disk',
      persisted.approval?.allowPatterns?.includes('git status') === true, JSON.stringify(persisted.approval))
    check('readActiveApprovalPolicy reads store', readActiveApprovalPolicy().allowPatterns.includes('git status'))
  } finally {
    rmSync(root, { recursive: true, force: true })
    setApprovalPolicyForTest(null)
  }
}

// ── unused import guard (typecheck-ish) ────────────────────────────────────
void APPROVAL_PATTERN_MAX_COUNT

// ── approvalCopy new decision sources (no regression on existing samples) ──
{
  const expected = {
    guardian: { zh: '智能评审', en: 'Smart review' },
    'user-allow': { zh: '你手动确认', en: 'You approved it' },
    'user-deny': { zh: '你拒绝了', en: 'You denied it' },
    'user-timeout': { zh: '确认超时', en: 'Approval timed out' },
    allowlist: { zh: '永久允许列表', en: 'Permanent allowlist' },
    denylist: { zh: '永久禁止列表', en: 'Deny rule' },
    unattended: { zh: '无人值守拦截', en: 'Blocked unattended' },
  }
  for (const [source, labels] of Object.entries(expected)) {
    const zh = approvalCopy({ toolName: 'bash', allow: true, source, reason: '' }, 'zh')
    const en = approvalCopy({ toolName: 'bash', allow: true, source, reason: '' }, 'en')
    check(`approvalCopy source=${source} zh detail`, zh.detail === labels.zh, JSON.stringify(zh))
    check(`approvalCopy source=${source} en detail`, en.detail === labels.en, JSON.stringify(en))
    check(`approvalCopy source=${source} title still non-empty`, zh.title.length > 0 && en.title.length > 0)
  }
  const old = approvalCopy({ toolName: 'plugin_agent-phone_numbers', allow: true, source: 'yolo', reason: 'run permission 跳过 (skip)' }, 'zh')
  check('approvalCopy existing sample has not regressed',
    old.title === '允许了 agent-phone · numbers' && old.detail === '跳过模式', JSON.stringify(old))
  const rules = approvalCopy({ toolName: 'write', allow: true, source: 'rules', reason: 'matched allowlist' }, 'zh')
  check('approvalCopy rules stays verbatim', rules.detail === 'rules · matched allowlist', JSON.stringify(rules))
}

console.log(`\napprovalPolicy.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
