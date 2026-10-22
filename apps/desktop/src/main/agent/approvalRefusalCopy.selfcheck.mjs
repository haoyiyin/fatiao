#!/usr/bin/env node
/**
 * approvalRefusalCopy selfcheck — plan §6 (P3): the approval-refusal copy must not
 * double "read-only" and must name the approval-mode pins in the UI's language.
 *
 * Run (either form; this file is written for both):
 *   node apps/desktop/src/main/agent/approvalRefusalCopy.selfcheck.mjs
 *   node --import tsx apps/desktop/src/main/agent/approvalRefusalCopy.selfcheck.mjs
 *
 * `registerHooks` below resolves the extensionless `./x` specifiers the source
 * uses, which plain node needs; under `--import tsx` it is a no-op that still
 * resolves to the same files.
 *
 * Two layers of proof:
 *   1. REAL DENIED CALLS — `decideToolCall` is driven with `FATIAO_DATA_ROOT`
 *      pointing at a temp dir whose `ui-locale` file says `en` / `zh`. The two
 *      refusal lines printed at the end come from those calls, not from a string
 *      template asserted in isolation.
 *   2. Copy-table asserts — the pins must equal what the Settings panel renders
 *      (`renderer/src/i18n/i18n.ts`), read here from the file so a rename that
 *      forgets `toolApproval.ts` fails THIS gate.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/') &&
      context.parentURL?.includes('/apps/desktop/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

// The audit trail (diag) resolves FATIAO_DATA_ROOT lazily: keep it in a temp dir,
// never the real data root. This is also the file-backed locale mirror we drive.
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-approval-copy-'))
process.env['FATIAO_DATA_ROOT'] = dataRoot
delete process.env['FATIAO_UI_LOCALE']
process.env['FATIAO_APPROVAL_RULES'] = '1'

const localeFile = join(dataRoot, 'ui-locale')
function setUiLocale(loc) {
  if (loc === null) rmSync(localeFile, { force: true })
  else writeFileSync(localeFile, loc, 'utf8')
}

const ta = await import('./toolApproval.ts')
const mem = await import('./approvalMemory.ts')

let failed = 0
let passed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : `\n        ${String(detail).slice(0, 400)}`}`)
  }
}

// ── 1. the template no longer prepends the hard-coded "read-only " ──────────
const src = readFileSync(join(here, 'toolApproval.ts'), 'utf8')
check(
  'template: no hard-coded "the read-only ${label}" prefix survives',
  !/denied the read-only \$\{/.test(src) && !src.includes('denied the read-only ${shape.label}'),
  'toolApproval.ts still prefixes the label with "read-only "',
)
check(
  'template: the shaped branch interpolates the rule label directly',
  src.includes('Auto mode denied the ${shape.label} (${shape.id})'),
)
check(
  'template: no refusal call site hard-codes the Chinese pins any more',
  !/switch the approval mode \(审批模式\) to 跳过/.test(src),
  'old zh-only pin sentence still present',
)

// ── 2. the pins equal what the Settings panel renders (drift guard) ─────────
const i18nSrc = readFileSync(join(here, '../../renderer/src/i18n/i18n.ts'), 'utf8')
const keyLine = (locale, key) => {
  // The catalogs are `const zh: Record<MessageKey, string> = {` / `const en: …`.
  const zhStart = i18nSrc.search(/^const zh:/m)
  const enStart = i18nSrc.search(/^const en:/m)
  const block = locale === 'zh' ? i18nSrc.slice(zhStart, enStart) : i18nSrc.slice(enStart)
  const m = block.match(new RegExp(`'${key.replace('.', '\\.')}':\\s*'([^']*)'`))
  return m ? m[1] : null
}
check('i18n: zh chat.permissionMode is 审批模式', keyLine('zh', 'chat.permissionMode') === '审批模式', keyLine('zh', 'chat.permissionMode'))
check('i18n: zh chat.permissionSkip is 跳过', keyLine('zh', 'chat.permissionSkip') === '跳过', keyLine('zh', 'chat.permissionSkip'))
check('i18n: en chat.permissionMode is "Approval mode"', keyLine('en', 'chat.permissionMode') === 'Approval mode', keyLine('en', 'chat.permissionMode'))
check('i18n: en chat.permissionSkip is "Skip"', keyLine('en', 'chat.permissionSkip') === 'Skip', keyLine('en', 'chat.permissionSkip'))
check(
  'copy table: matches i18n verbatim (zh)',
  ta.APPROVAL_UI_PINS.zh.mode === keyLine('zh', 'chat.permissionMode') &&
    ta.APPROVAL_UI_PINS.zh.skip === keyLine('zh', 'chat.permissionSkip'),
  JSON.stringify(ta.APPROVAL_UI_PINS.zh),
)
check(
  'copy table: matches i18n verbatim (en)',
  ta.APPROVAL_UI_PINS.en.mode === keyLine('en', 'chat.permissionMode') &&
    ta.APPROVAL_UI_PINS.en.skip === keyLine('en', 'chat.permissionSkip'),
  JSON.stringify(ta.APPROVAL_UI_PINS.en),
)

// ── 3. pin renderings, per locale ───────────────────────────────────────────
check('en pin renders "approval mode (Skip)"', ta.approvalModePin('en') === 'approval mode (Skip)', ta.approvalModePin('en'))
check('zh pin renders 审批模式 (跳过)', ta.approvalModePin('zh') === '审批模式 (跳过)', ta.approvalModePin('zh'))
check('en-GB still resolves to en', ta.approvalModePin('en-GB') === 'approval mode (Skip)')
check('zh-Hant still resolves to zh', ta.approvalModePin('zh-Hant') === '审批模式 (跳过)')
check('an unknown locale falls back to the app default zh', ta.resolveApprovalCopyLocale('fr') === 'zh')

// ── 4. the locale mirror: file wins over env, env wins over unset ───────────
setUiLocale('en')
check('locale mirror: ui-locale file drives the pins', ta.approvalModePin() === 'approval mode (Skip)', ta.approvalModePin())
process.env['FATIAO_UI_LOCALE'] = 'zh'
check('locale mirror: the file beats a stale spawn-time env', ta.approvalModePin() === 'approval mode (Skip)', ta.approvalModePin())
setUiLocale(null)
check('locale mirror: env is used once the file is gone', ta.approvalModePin() === '审批模式 (跳过)', ta.approvalModePin())
delete process.env['FATIAO_UI_LOCALE']
check('locale mirror: nothing pushed ⇒ zh default', ta.approvalModePin() === '审批模式 (跳过)', ta.approvalModePin())

// ── 5. both sentences, both locales, both branches ─────────────────────────
const shaped = { shape: { id: 'read-only-command', label: 'single read-only shell command', severity: 'safe' }, recoverability: 'recoverable' }
const unclassified = { shape: null, recoverability: 'irreversible' }

for (const [name, ruled] of [['shaped', shaped], ['unclassified', unclassified]]) {
  const en = ta.buildApprovalDenyReason(ruled, 'en')
  const zh = ta.buildApprovalDenyReason(ruled, 'zh')
  check(`${name}/en: names the approval mode as "approval mode (Skip)"`, en.includes('switch the approval mode (Skip)'), en)
  check(`${name}/en: leaks no Chinese pin`, !/审批模式|跳过/.test(en), en)
  check(`${name}/en: keeps the anti-circumvention footer`, en.includes(ta.ANTI_CIRCUMVENTION), en)
  check(`${name}/zh: names 审批模式 (跳过)`, zh.includes('switch the 审批模式 (跳过)'), zh)
  check(`${name}/zh: keeps the anti-circumvention footer`, zh.includes(ta.ANTI_CIRCUMVENTION), zh)
}

// rule id in parentheses, still keyed off by diag + tests
const shapedEn = ta.buildApprovalDenyReason(shaped, 'en')
check('shaped: the rule id stays in parentheses', shapedEn.includes('(read-only-command)'), shapedEn)
check('shaped: the rule label carries the wording — no doubled prefix', !/read-only single read-only/i.test(shapedEn), shapedEn)
check(
  'shaped: "read-only" appears only in the label + "a read-only command" + the rule id',
  (shapedEn.match(/read-only/gi) || []).length === 3,
  shapedEn,
)
check('shaped: still says the path is outside the session workspace (existing asserts key off this)',
  /outside the session workspace/i.test(shapedEn), shapedEn)
check('shaped: must not claim "matched no rule"', !/matched no rule/i.test(shapedEn), shapedEn)
check('unclassified: still says it matched no rule', /matched no rule/i.test(ta.buildApprovalDenyReason(unclassified, 'en')))

// breaker suffix, both locales
check('breaker/en: names "approval mode (Skip)"', ta.approvalBreakerClause(3, 'en').includes('switch the approval mode (Skip)'), ta.approvalBreakerClause(3, 'en'))
check('breaker/en: leaks no Chinese pin', !/审批模式|跳过/.test(ta.approvalBreakerClause(3, 'en')))
check('breaker/zh: names 审批模式 (跳过)', ta.approvalBreakerClause(3, 'zh').includes('switch the 审批模式 (跳过)'))
check('breaker: keeps the count', ta.approvalBreakerClause(7, 'en').includes('denied 7 actions in a row'))

// ── 6. REAL denied calls through decideToolCall (both locales) ─────────────
const ws = mkdtempSync(join(tmpdir(), 'fatiao-approval-copy-ws-'))
writeFileSync(join(ws, 'notes.txt'), 'hello\n')

async function deniedReason(command, runId) {
  ta.__resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  ta.rememberRunContext('s-copy', runId, { cwd: ws, readRoots: [], approvals: 'auto', attended: true, goal: 'read a file' })
  return ta.decideToolCall({ sessionId: 's-copy', runId, toolName: 'bash', args: { command } })
}

setUiLocale('en')
const realEn = await deniedReason('Get-Content ~/secret.txt', 'r-en')
check('real/en: the call is denied by the rules', realEn.allow === false && realEn.source === 'rules', JSON.stringify(realEn))
check('real/en: "the read-only single read-only" does NOT appear', !/read-only single read-only/i.test(String(realEn.reason)), realEn.reason)
check('real/en: names "single read-only shell command (read-only-command)"',
  /single read-only shell command \(read-only-command\)/.test(String(realEn.reason)), realEn.reason)
check('real/en: tells an English user to switch "approval mode (Skip)"',
  String(realEn.reason).includes('switch the approval mode (Skip)'), realEn.reason)
check('real/en: no Chinese pin leaked into the refusal', !/审批模式|跳过/.test(String(realEn.reason)), realEn.reason)

const realEnUnclassified = await deniedReason('npm publish --access public', 'r-en-u')
check('real/en(unclassified): denied', realEnUnclassified.allow === false, JSON.stringify(realEnUnclassified))
check('real/en(unclassified): names "approval mode (Skip)"',
  String(realEnUnclassified.reason).includes('switch the approval mode (Skip)'), realEnUnclassified.reason)

setUiLocale('zh')
const realZh = await deniedReason('Get-Content ~/secret.txt', 'r-zh')
check('real/zh: the call is denied by the rules', realZh.allow === false && realZh.source === 'rules', JSON.stringify(realZh))
check('real/zh: names 审批模式 (跳过)', String(realZh.reason).includes('switch the 审批模式 (跳过)'), realZh.reason)
check('real/zh: still no doubled "read-only"', !/read-only single read-only/i.test(String(realZh.reason)), realZh.reason)

// The breaker text is what a tripped run shows; drive it for real too (each
// iteration is a REAL fail-closed denial: a read outside the workspace).
ta.__resetApprovalState()
mem.__resetApprovalMemoryForTest()
let tripped = null
for (let i = 0; i < ta.BREAKER_CONSECUTIVE_DENIALS; i++) {
  ta.rememberRunContext('s-copy', 'r-breaker', { cwd: ws, readRoots: [], approvals: 'auto', attended: true, goal: 'x' })
  tripped = await ta.decideToolCall({ sessionId: 's-copy', runId: 'r-breaker', toolName: 'bash', args: { command: `Get-Content ~/secret-${i}.txt` } })
}
check('real/breaker: the last verdict is a terminating denial', tripped?.allow === false && tripped?.terminate === true, JSON.stringify(tripped && { allow: tripped.allow, terminate: tripped.terminate, source: tripped.source }))
check('real/breaker: names 审批模式 (跳过) in a zh UI',
  tripped?.terminate === true && String(tripped.reason).includes('switch the 审批模式 (跳过)'), tripped?.reason)
setUiLocale('en')
ta.__resetApprovalState()
mem.__resetApprovalMemoryForTest()
let trippedEn = null
for (let i = 0; i < ta.BREAKER_CONSECUTIVE_DENIALS; i++) {
  ta.rememberRunContext('s-copy', 'r-breaker-en', { cwd: ws, readRoots: [], approvals: 'auto', attended: true, goal: 'x' })
  trippedEn = await ta.decideToolCall({ sessionId: 's-copy', runId: 'r-breaker-en', toolName: 'bash', args: { command: `Get-Content ~/secret-en-${i}.txt` } })
}
check('real/breaker: names "approval mode (Skip)" in an en UI',
  trippedEn?.terminate === true && String(trippedEn.reason).includes('switch the approval mode (Skip)'), trippedEn?.reason)
check('real/breaker: no Chinese pin leaks in an en UI', !/审批模式|跳过/.test(String(trippedEn?.reason)), trippedEn?.reason)
setUiLocale('zh')

// ── 7. the pi `tool_call` hook: the EXACT string the model receives ────────
// `decideToolCall` is what piSession/childSession/agentWorker wire behind the
// hook, so this is the real refusal payload (prefix + reason), not just the
// builder output. No live model turn was run (see the report): a real denial
// needs an app boot + a model round-trip on a worktree other lanes are editing.
async function hookRefusal(loc, runId) {
  setUiLocale(loc)
  ta.__resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  const handlers = {}
  const pi = { on(name, fn) { handlers[name] = fn } }
  ta.createToolApprovalExtension(async ({ toolName, args }) => {
    ta.rememberRunContext('s-hook', runId, { cwd: ws, readRoots: [], approvals: 'auto', attended: true, goal: 'read a file' })
    return ta.decideToolCall({ sessionId: 's-hook', runId, toolName, args })
  })(pi)
  return handlers['tool_call']({ toolName: 'bash', input: { command: 'Get-Content ~/secret.txt' } })
}
const hookEn = await hookRefusal('en', 'r-hook-en')
check('hook/en: the model is blocked with the real refusal payload', hookEn?.block === true, JSON.stringify(hookEn))
check('hook/en: starts with the `auto-approval denied` prefix the renderer keys off',
  /^auto-approval denied: /.test(String(hookEn?.reason)), hookEn?.reason)
check('hook/en: names "approval mode (Skip)" and leaks no Chinese pin',
  String(hookEn?.reason).includes('switch the approval mode (Skip)') && !/审批模式|跳过/.test(String(hookEn?.reason)), hookEn?.reason)
const hookZh = await hookRefusal('zh', 'r-hook-zh')
check('hook/zh: the model is blocked with the real refusal payload', hookZh?.block === true, JSON.stringify(hookZh))
check('hook/zh: names 审批模式 (跳过)', String(hookZh?.reason).includes('switch the 审批模式 (跳过)'), hookZh?.reason)
setUiLocale('zh')

// ── 8. the two lines the report pastes ────────────────────────────────────
console.log('\n--- REAL DENIED CALL, en UI (ui-locale file = "en") ---')
console.log(hookEn.reason)
console.log('\n--- REAL DENIED CALL, zh UI (ui-locale file = "zh") ---')
console.log(hookZh.reason)

// ── teardown ───────────────────────────────────────────────────────────────
ta.__resetApprovalState()
mem.__resetApprovalMemoryForTest()
delete process.env['FATIAO_APPROVAL_RULES']
rmSync(ws, { recursive: true, force: true })
rmSync(dataRoot, { recursive: true, force: true })

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
