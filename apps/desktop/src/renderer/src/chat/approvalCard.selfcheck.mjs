// why: The blocking approval card is a consent boundary: if its preload bridge,
//      event queue, conditional choices, deny reason, or settings mount silently
//      breaks, the user either never sees the prompt or loses the ability to
//      revoke remembered approvals. This plain-node gate verifies the wiring and
//      carries negative controls proving each check actually goes red.
// run: node --import tsx apps/desktop/src/renderer/src/chat/approvalCard.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..', '..', '..', '..')
const read = (...parts) => readFileSync(join(...parts), 'utf8')

const preloadSrc = read(HERE, '..', '..', '..', 'preload', 'index.ts')
const envSrc = read(HERE, '..', 'env.d.ts')
const bridgeSrc = read(HERE, '..', 'hooks', 'useAgentBridge.ts')
const cardSrc = read(HERE, 'ApprovalCard.tsx')
const settingsSectionSrc = read(HERE, '..', 'layout', 'ApprovalSettingsSection.tsx')
const settingsPanelSrc = read(HERE, '..', 'layout', 'SettingsPanel.tsx')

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

function preloadFailures(src) {
  const failures = []
  const pairs = [
    ['agentApprove', 'agent:approve'],
    ['approvalSettingsGet', 'settings:getApproval'],
    ['approvalSettingsSet', 'settings:setApproval'],
    ['approvalMemoryRevoke', 'settings:revokeApprovalMemory'],
    ['approvalMemoryClear', 'settings:clearApprovalMemory'],
  ]
  for (const [method, channel] of pairs) {
    const at = src.search(new RegExp(`\\b${method}\\s*:`))
    if (at < 0) {
      failures.push(`preload missing ${method}`)
      continue
    }
    const slice = src.slice(at, at + 1600)
    if (!slice.includes(`ipcRenderer.invoke('${channel}'`)) {
      failures.push(`${method} does not invoke ${channel}`)
    }
  }
  return failures
}

function envFailures(src) {
  const failures = []
  for (const method of [
    'agentApprove',
    'approvalSettingsGet',
    'approvalSettingsSet',
    'approvalMemoryRevoke',
    'approvalMemoryClear',
  ]) {
    if (!new RegExp(`\\b${method}\\s*:`).test(src)) failures.push(`env.d.ts missing ${method}`)
  }
  for (const typeName of [
    'ApprovalChoice',
    'ApprovalResolveOutcome',
    'ApprovalRequestView',
    'ApprovalResolvedView',
    'ApprovalPolicySettings',
    'ApprovalMemoryEntryView',
  ]) {
    if (!new RegExp(`(?:interface|type)\\s+${typeName}\\b`).test(src)) {
      failures.push(`env.d.ts missing ${typeName}`)
    }
  }
  return failures
}

function bridgeFailures(src) {
  const failures = []
  if (!/event\.kind === 'approval_request'\s*&&\s*event\.approvalRequest/.test(src)) {
    failures.push('useAgentBridge does not queue approval_request events')
  }
  if (!/event\.kind === 'approval_resolved'\s*&&\s*event\.approvalResolved/.test(src)) {
    failures.push('useAgentBridge does not handle approval_resolved events')
  }
  if (!/pendingApprovalsBySessionRef/.test(src)) failures.push('missing pendingApprovalsBySessionRef queue')
  if (!/window\.api\.agentApprove\(/.test(src)) failures.push('missing window.api.agentApprove call')
  if (!/\bonRespondApproval\b/.test(src)) failures.push('missing onRespondApproval')
  if (!/\bpendingApprovals\b/.test(src)) failures.push('missing pendingApprovals exposure')
  if (!/\.delete\(event\.sessionId\)/.test(src) || !/approvalTick/.test(src)) {
    failures.push('terminal run does not clear queued approvals / bump approvalTick')
  }
  return failures
}

function cardFailures(src) {
  const failures = []
  if (!/SafetyCertificateOutlined/.test(src)) failures.push('missing SafetyCertificateOutlined')
  if (!src.includes('approval.card.title')) failures.push('missing localized card title')
  if (!/requests\.length > 1/.test(src) || !src.includes('1 / ${requests.length}')) {
    failures.push('missing queue counter 1 / N')
  }
  if (!/setInterval\(/.test(src) || !/clearInterval\(/.test(src)) {
    failures.push('countdown interval not created/cleaned up')
  }
  if (!/expiresAt - now/.test(src)) failures.push('countdown does not use expiresAt - now')
  if (!/req\.guardianVerdict === 'deny'/.test(src) || !src.includes('approval.card.guardianDenied')) {
    failures.push('missing Guardian denial banner')
  }
  if (!/req\.oneShotReason/.test(src) || !src.includes('approval.card.oneShotNote')) {
    failures.push('missing one-shot warning')
  }
  if (!/req\.command \|\| req\.target/.test(src) || !/ft-approval-code/.test(src)) {
    failures.push('missing command/target code block')
  }
  if (!/ft-approval-reason-input/.test(src) || !/maxLength=\{500\}/.test(src) ||
      !src.includes('approval.card.denyReasonPlaceholder')) {
    failures.push('missing deny reason input')
  }
  if (!/req\.allowSession &&/.test(src) || !src.includes('approval.card.allowSession')) {
    failures.push('session choice is not conditional on allowSession')
  }
  if (!/req\.allowPermanent &&/.test(src) || !src.includes('approval.card.allowAlways')) {
    failures.push('always choice is not conditional on allowPermanent')
  }
  if (!src.includes('approval.card.allowOnce') || !src.includes("respond('once')")) {
    failures.push('missing allow-once action')
  }
  if (!src.includes('approval.card.deny') || !/respond\('deny', denyReason\)/.test(src)) {
    failures.push('missing deny action with reason')
  }
  if (!/disabled=\{submitting\}/.test(src)) failures.push('buttons are not disabled while submitting')
  if (!/setDenyReason\(''\)[\s\S]{0,120}\[req\?\.requestId\]/.test(src)) {
    failures.push('deny reason is not reset when requestId changes')
  }
  if (/document\.addEventListener\(\s*['"]keydown/.test(src)) {
    failures.push('ApprovalCard must not add a document keydown listener')
  }
  return failures
}

function settingsFailures(sectionSrc, panelSrc) {
  const failures = []
  for (const needle of [
    'approvalSettingsGet',
    'approvalSettingsSet',
    'allowPatterns',
    'denyPatterns',
    'smartPolicy',
    'timeoutSec',
    'approvalMemoryRevoke',
    'approvalMemoryClear',
    'settings.approval.memoryEmpty',
  ]) {
    if (!sectionSrc.includes(needle)) failures.push(`ApprovalSettingsSection missing ${needle}`)
  }
  if (/document\.addEventListener\(\s*['"]keydown/.test(sectionSrc)) {
    failures.push('ApprovalSettingsSection must not add a document keydown listener')
  }
  if (!/from '\.\/ApprovalSettingsSection'/.test(panelSrc)) {
    failures.push('SettingsPanel does not import ApprovalSettingsSection')
  }
  if (!/<ApprovalSettingsSection locale=\{locale\} \/>/.test(panelSrc)) {
    failures.push('SettingsPanel does not mount ApprovalSettingsSection')
  }
  return failures
}

// ── positive checks ──────────────────────────────────────────────────────────
check('preload exposes all 5 approval methods on exact IPC channels', () => {
  assert.deepEqual(preloadFailures(preloadSrc), [])
})
check('env.d.ts declares the 5 methods and approval view/settings types', () => {
  assert.deepEqual(envFailures(envSrc), [])
})
check('useAgentBridge queues/clears approvals and exposes pendingApprovals + onRespondApproval', () => {
  assert.deepEqual(bridgeFailures(bridgeSrc), [])
})
check('ApprovalCard renders conditional choices, deny reason, Guardian/one-shot banners, no keydown', () => {
  assert.deepEqual(cardFailures(cardSrc), [])
})
check('ApprovalSettingsSection supports rules/policy/timeout/memory and is mounted in SettingsPanel', () => {
  assert.deepEqual(settingsFailures(settingsSectionSrc, settingsPanelSrc), [])
})

// ── negative controls: mutate real inputs, prove each guard goes red ─────────
check('NEG: breaking an approval IPC channel fails the preload guard', () => {
  const broken = preloadSrc.replace("'settings:getApproval'", "'settings:getApprovalBROKEN'")
  assert.notEqual(broken, preloadSrc)
  assert.ok(preloadFailures(broken).length > 0, 'preload guard did not catch broken channel')
})
check('NEG: dropping an env.d.ts method fails the env guard', () => {
  const broken = envSrc.replace(/\bapprovalMemoryClear\s*:/, 'approvalMemoryClearBroken:')
  assert.notEqual(broken, envSrc)
  assert.ok(envFailures(broken).length > 0, 'env guard did not catch missing method')
})
check('NEG: dropping approval_request handling fails the bridge guard', () => {
  const broken = bridgeSrc.replace(/event\.kind === 'approval_request'/g, "event.kind === 'approval_request_broken'")
  assert.notEqual(broken, bridgeSrc)
  assert.ok(bridgeFailures(broken).length > 0, 'bridge guard did not catch missing event handler')
})
check('NEG: adding a document keydown listener fails the card guard', () => {
  const broken = `${cardSrc}\ndocument.addEventListener('keydown', () => {})\n`
  assert.ok(cardFailures(broken).length > 0, 'card guard did not catch document keydown')
})
check('NEG: hiding the session choice fails the conditional-choice guard', () => {
  const broken = cardSrc.replace('{req.allowSession && (', '{false && (')
  assert.notEqual(broken, cardSrc)
  assert.ok(cardFailures(broken).length > 0, 'card guard did not catch unconditional/removed session choice')
})
check('NEG: removing the SettingsPanel mount fails the settings guard', () => {
  const broken = settingsPanelSrc.replace('<ApprovalSettingsSection locale={locale} />', '')
  assert.notEqual(broken, settingsPanelSrc)
  assert.ok(settingsFailures(settingsSectionSrc, broken).length > 0, 'settings guard did not catch missing mount')
})

console.log(`\napprovalCard.selfcheck.mjs: ${passed} passed / ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
