#!/usr/bin/env node
/**
 * errorRetry selfcheck — MAC-A11-01.
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/chat/errorRetry.selfcheck.mjs
 *
 * Why this exists: when a run died on a network failure the chat ended with a
 * bare italic `role:'system'` row, and its text was whatever the transport threw
 * (measured rows: `net::ERR_INTERNET_DISCONNECTED`, and `TypeError: fetch failed`
 * followed by an `at …` stack). There was no retry anywhere on that row, so the
 * only way forward was to retype the prompt.
 *
 * The fix is split in two halves and this file pins both:
 *   A) chat/errorRetry.ts — the pure decision. A retryable code, or a code-less
 *      message that is pure transport noise, resolves through the SHIPPED
 *      `chat.err.*` table; a raw upstream string is never the primary line.
 *      Asserted by CALLING the shipped functions with the real `t()` from
 *      i18n.ts, so a drift in either side turns this red.
 *   B) the render half. The `role === 'system'` branch of MessageBubble.tsx is
 *      sliced out of the SHIPPED source and rendered through the real antd
 *      Button with react-dom/server — the button must appear for a system row
 *      that was handed a retry target and for nothing else. A source mutation
 *      (guard forced false) must make that render lose the button, so this file
 *      cannot pass with the affordance deleted.
 *
 * The retry label reuses the existing 'output.workspace.retry' key (zh 重试 /
 * en Retry): i18n.ts is off-limits in this lane, and the wording already exists.
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { t } from '../i18n/i18n.ts'
import {
  RETRYABLE_CODES,
  isBalanceErrorRow,
  isFatiaoProviderId,
  isRetryableCode,
  isRetryableErrorRow,
  isTransportNoise,
  retryTargetText,
  transientErrorText,
} from './errorRetry.ts'

const here = dirname(fileURLToPath(import.meta.url))
const bubblePath = join(here, 'MessageBubble.tsx')
const listPath = join(here, 'MessageList.tsx')
const bubbleSource = readFileSync(bubblePath, 'utf8')
const listSource = readFileSync(listPath, 'utf8')

let checks = 0
let failed = 0
function check(cond, label) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const CJK = /[\u4e00-\u9fff]/
const NET_NOISE = /TypeError|fetch failed|net::ERR_|ECONNRESET|ENOTFOUND|EAI_AGAIN|\n\s*at\s/
const ZH_NETWORK_COPY = t('zh', 'chat.err.E_MODEL_NETWORK')
const EN_NETWORK_COPY = t('en', 'chat.err.E_MODEL_NETWORK')

// ── A1. a known retryable code resolves to the localized copy ──────────────
{
  assert.equal(isRetryableCode('E_MODEL_NETWORK'), true, 'E_MODEL_NETWORK must be retryable')
  const raw = 'TypeError: fetch failed\n    at AsyncClient.request (/app/dist/model.js:42:11)'
  const zh = transientErrorText('zh', { message: raw, fatiaoCode: 'E_MODEL_NETWORK' }, t)
  const en = transientErrorText('en', { message: raw, fatiaoCode: 'E_MODEL_NETWORK' }, t)
  check(zh === ZH_NETWORK_COPY, 'zh: E_MODEL_NETWORK → the shipped zh chat.err copy')
  check(en === EN_NETWORK_COPY, 'en: E_MODEL_NETWORK → the shipped en chat.err copy')
  check(!zh.includes('TypeError') && !NET_NOISE.test(zh), 'zh: the raw upstream string is not in the primary line')
  check(!en.includes('TypeError') && !NET_NOISE.test(en), 'en: the raw upstream string is not in the primary line')
  check(CJK.test(zh) && !CJK.test(en), 'the copy actually localizes (zh CJK, en not)')
  // The copy the user reads must not be an untranslated key.
  check(zh !== 'chat.err.E_MODEL_NETWORK' && en !== 'chat.err.E_MODEL_NETWORK', 'the key itself is never shipped as copy')
  // A raw message that is already friendly stays verbatim — the pass-through
  // path for main's own localized errors must keep working.
  const friendly = transientErrorText('en', { message: 'Selected model not found.' }, t)
  check(friendly === null, 'an already-friendly message is not hijacked by the network copy')
}

// ── A2. a code-less transport failure still renders localized copy ─────────
{
  const shapes = [
    'TypeError: fetch failed',
    'fetch failed',
    'net::ERR_INTERNET_DISCONNECTED',
    'getaddrinfo ENOTFOUND api.example.com',
    'connect ECONNREFUSED 127.0.0.1:443',
    'HeadersTimeoutError: Headers Timeout Error',
    'terminated',
    'Error: socket hang up\n    at connResetException (node:internal/errors:711:14)',
  ]
  for (const raw of shapes) {
    // No fatiaoCode at all — this is the shape that used to print verbatim.
    const out = transientErrorText('zh', { message: raw }, t)
    check(out === ZH_NETWORK_COPY, `code-less ${JSON.stringify(raw.slice(0, 28))} → localized network copy`)
    check(!NET_NOISE.test(out) && !out.includes(raw), `code-less ${JSON.stringify(raw.slice(0, 28))} never echoes the raw string`)
  }
  for (const raw of shapes) {
    check(isTransportNoise(raw), `classified as transport noise: ${JSON.stringify(raw.slice(0, 28))}`)
  }
  check(!isTransportNoise('模型额度不足，请充值'), 'a localized sentence is not transport noise')
  check(!isTransportNoise(''), 'empty message is not transport noise (falls through to chat.failed)')
  check(transientErrorText('en', {}, t) === null, 'an empty event resolves to null (caller falls back to chat.failed)')
}

// ── A3. the bridge really routes through this module ──────────────────────
{
  const bridge = readFileSync(join(here, '..', 'hooks', 'useAgentBridge.ts'), 'utf8')
  check(bridge.includes("from '../chat/errorRetry'"), 'useAgentBridge imports the pure retry/error copy module')
  const fn = bridge.slice(bridge.indexOf('function friendlyAgentError'), bridge.indexOf('const uuid = ('))
  check(fn.length > 0, 'friendlyAgentError located in useAgentBridge.ts')
  check(
    fn.indexOf('transientErrorText(locale, event, t)') > 0 &&
      fn.indexOf('transientErrorText(locale, event, t)') < fn.indexOf('const msg = event.message'),
    'the transient-failure localization runs BEFORE the raw event.message fallback',
  )
}

// ── A4. retry target = last user message of that session ───────────────────
{
  const messages = [
    { role: 'user', content: 'first prompt' },
    { role: 'assistant', content: 'answer' },
    { role: 'system', content: 'x' },
    { role: 'user', content: '  second prompt  ' },
    { role: 'assistant', content: 'answer' },
    { role: 'system', content: ZH_NETWORK_COPY },
  ]
  check(retryTargetText(messages) === 'second prompt', 'retry target is the LAST user message (trimmed)')
  check(retryTargetText(messages, { running: true }) === null, 'no retry target while a run is in flight')
  check(retryTargetText([{ role: 'assistant', content: 'a' }]) === null, 'no retry target when the session has no user message')
  check(retryTargetText([]) === null, 'no retry target in an empty session')
  check(retryTargetText(null) === null, 'no retry target for a null transcript')
  check(retryTargetText([{ role: 'user', content: '   ' }]) === null, 'a blank last user message is not a retry target')
  check(
    retryTargetText([{ role: 'user', content: 'only' }, { role: 'user', content: 'newest' }]) === 'newest',
    'the newest user message wins',
  )
}

// ── A5. which system rows own the affordance ───────────────────────────────
{
  check(isRetryableErrorRow(ZH_NETWORK_COPY, 'zh', t), 'a persisted zh network-failure row is retryable')
  check(isRetryableErrorRow(EN_NETWORK_COPY, 'en', t), 'a persisted en network-failure row is retryable')
  check(!isRetryableErrorRow(t('zh', 'chat.cancelled'), 'zh', t), 'a cancellation notice never offers retry')
  check(!isRetryableErrorRow(t('zh', 'chat.err.E_MODEL_AUTH'), 'zh', t), 'an auth failure is not retryable (needs a new key)')
  check(!isRetryableErrorRow(t('zh', 'chat.err.E_MODEL_BALANCE'), 'zh', t), 'an out-of-credits failure is not retryable')
  check(!isRetryableErrorRow(t('zh', 'chat.err.E_QUEUE_FULL'), 'zh', t), 'a queue-full notice is not retryable (it has its own UI)')
  check(!isRetryableCode('E_QUEUE_FULL') && !isRetryableCode('E_MODEL_AUTH'), 'isRetryableCode refuses the non-transient codes')
  check(!isRetryableErrorRow(t('zh', 'chat.err.E_SANDBOX_DENIED'), 'zh', t), 'a sandbox denial is not retryable')
  check(!isRetryableErrorRow('', 'zh', t), 'an empty row is not retryable')
  check(!isRetryableErrorRow('chat.err.E_MODEL_NETWORK', 'zh', t), 'an unresolved key is never treated as copy')
  check(
    RETRYABLE_CODES.every((c) => t('zh', `chat.err.${c}`) !== `chat.err.${c}`),
    'every retryable code has shipped copy in both base dictionaries',
  )
}

// ── A6. FatiaoAI out-of-credits rows and provider gating ──────────────────
{
  const zhBalance = t('zh', 'chat.err.E_MODEL_BALANCE')
  const enBalance = t('en', 'chat.err.E_MODEL_BALANCE')
  check(isBalanceErrorRow(zhBalance, 'zh', t), 'a persisted zh out-of-credits row is the balance row')
  check(isBalanceErrorRow(enBalance, 'en', t), 'a persisted en out-of-credits row is the balance row')
  check(isBalanceErrorRow(`  ${zhBalance}  `, 'zh', t), 'surrounding whitespace does not hide the balance row')
  check(!isBalanceErrorRow(ZH_NETWORK_COPY, 'zh', t), 'a network-failure row is not the balance row')
  check(!isBalanceErrorRow(t('zh', 'chat.err.E_MODEL_AUTH'), 'zh', t), 'an auth-failure row is not the balance row')
  check(!isBalanceErrorRow(t('zh', 'chat.cancelled'), 'zh', t), 'a cancellation notice is not the balance row')
  check(!isBalanceErrorRow('', 'zh', t), 'an empty row is not the balance row')
  check(!isBalanceErrorRow('chat.err.E_MODEL_BALANCE', 'zh', t), 'an unresolved key is never treated as copy')
  check(
    !isBalanceErrorRow(zhBalance, 'zz', t) || t('zz', 'chat.err.E_MODEL_BALANCE') === zhBalance,
    'another locale only matches through its own resolved copy',
  )

  check(isFatiaoProviderId('fatiaoai-oauth'), 'fatiaoai-oauth is a FatiaoAI provider')
  check(isFatiaoProviderId('fatiaoai'), 'fatiaoai is a FatiaoAI provider')
  for (const other of [
    'openai',
    'anthropic',
    'chatgpt-api',
    'claude-oauth',
    'google-antigravity-acp',
    'deepseek-oauth',
    'custom_deepseek',
    'fatiaoai-oauth-extra',
    'FATIAOAI-OAUTH',
    '',
    null,
    undefined,
  ]) {
    check(!isFatiaoProviderId(other), `non-FatiaoAI provider ${JSON.stringify(other)} never opens the top-up door`)
  }
}

// ── B. render the shipped system branch through the REAL antd Button ───────
/** Slice the `if (message.role === 'system' …) { … }` statement out of the .tsx. */
function extractSystemBranch(src) {
  const at = src.indexOf("if (message.role === 'system'")
  assert.ok(at >= 0, 'MessageBubble.tsx must still branch on role:system')
  const header = src.slice(at, src.indexOf('{', at))
  assert.ok(header.includes('&& retry'), `the system branch must stay guarded by a retry target, header was: ${header}`)
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      // Keep the `if (…)` header: the guard is the thing under test, so the
      // mutant must be able to remove the whole statement, not just its body.
      if (depth === 0) return src.slice(at, i + 1)
    }
  }
  assert.fail('the system branch must be a balanced block')
}
/** Slice the shipped roleClass helper so the branch keeps its real class names. */
function extractRoleClass(src) {
  const at = src.indexOf('function roleClass(')
  assert.ok(at >= 0, 'MessageBubble.tsx must keep the roleClass helper')
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(at, i + 1)
    }
  }
  assert.fail('roleClass must be a balanced function')
}

const repoRoot = join(here, '..', '..', '..', '..', '..', '..')
const tempDirs = []
async function renderSystemBranch(branchSrc, roleClassSrc, props) {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-error-retry-'))
  tempDirs.push(dir)
  symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir')
  const target = join(dir, 'SystemRow.tsx')
  writeFileSync(
    target,
    `import React from 'react'
import { Button } from 'antd'
${roleClassSrc}
export default function SystemRow(props: { message: any; retry?: { label: string; onRetry: () => void }; topupAction?: { label: string; onTopup: () => void } }): JSX.Element {
  const { message, retry, topupAction } = props
${branchSrc}
  return <div className={roleClass(message.role)}>{message.content}</div>
}
`,
    'utf8',
  )
  const mod = await import(pathToFileURL(target).href)
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  let clicked = 0
  const html = renderToStaticMarkup(
    createElement(mod.default, {
      ...props,
      retry: props.retry ? { ...props.retry, onRetry: () => clicked++ } : undefined,
      topupAction: props.topupAction ? { ...props.topupAction, onTopup: () => clicked++ } : undefined,
    }),
  )
  return { html, clicks: () => clicked }
}

const roleClassSrc = extractRoleClass(bubbleSource)
const systemBranch = extractSystemBranch(bubbleSource)
/** Slice the FatiaoAI balance branch (a second, independent system branch). */
function extractTopupBranch(src) {
  const at = src.indexOf("if (message.role === 'system' && topupAction")
  assert.ok(at >= 0, 'MessageBubble.tsx must keep the system + topupAction branch')
  const open = src.indexOf('{', at)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(at, i + 1)
    }
  }
  assert.fail('the topup branch must be a balanced block')
}
const topupBranch = extractTopupBranch(bubbleSource)
const SYSTEM_ROW = { role: 'system', content: ZH_NETWORK_COPY, id: 'm1', createdAt: 0 }

{
  const withRetry = await renderSystemBranch(systemBranch, roleClassSrc, {
    message: SYSTEM_ROW,
    retry: { label: t('zh', 'output.workspace.retry'), onRetry: () => {} },
  })
  check(withRetry.html.includes('重试'), 'system row + retry target: the retry label (重试) is rendered')
  check(/<button/.test(withRetry.html), 'system row + retry target: a real button is rendered')
  check(withRetry.html.includes('ft-bubble-actions'), 'the button reuses the existing .ft-bubble-actions row')
  check(withRetry.html.includes(ZH_NETWORK_COPY), 'the failure copy stays the row body')

  const en = await renderSystemBranch(systemBranch, roleClassSrc, {
    message: { role: 'system', content: EN_NETWORK_COPY, id: 'm2', createdAt: 0 },
    retry: { label: t('en', 'output.workspace.retry'), onRetry: () => {} },
  })
  check(en.html.includes('Retry'), 'en UI renders the existing key as "Retry"')
  check(!CJK.test(en.html), 'en UI retry label carries no CJK')

  check(
    /onClick=\{\(\) => retry\.onRetry\(\)\}/.test(systemBranch),
    'the button is wired to retry.onRetry (a label with no handler would be dead)',
  )
  check(
    bubbleSource.includes('retry?: { label: string; onRetry: () => void }'),
    'MessageBubble declares the retry prop (label + handler), so MessageList cannot pass a bare string',
  )

  const noRetry = await renderSystemBranch(systemBranch, roleClassSrc, { message: SYSTEM_ROW })
  check(!/<button/.test(noRetry.html), 'system row without a retry target: no button (cancellation / no user message)')

  const assistant = await renderSystemBranch(systemBranch, roleClassSrc, {
    message: { role: 'assistant', content: 'answer', id: 'm3', createdAt: 0 },
    retry: { label: '重试', onRetry: () => {} },
  })
  check(!/<button/.test(assistant.html), 'a non-system row never grows the retry button')
}

// ── B3. the FatiaoAI balance row renders the in-place top-up button ────────
{
  const zhBalance = t('zh', 'chat.err.E_MODEL_BALANCE')
  const balanceRow = { role: 'system', content: zhBalance, id: 'm4', createdAt: 0 }
  const withTopup = await renderSystemBranch(topupBranch, roleClassSrc, {
    message: balanceRow,
    topupAction: { label: t('zh', 'chat.fatiao.topupAction'), onTopup: () => {} },
  })
  check(
    withTopup.html.includes('data-ft-chat-fatiao-topup="1"'),
    'a FatiaoAI balance row with a topup action renders [data-ft-chat-fatiao-topup="1"]',
  )
  check(withTopup.html.includes(t('zh', 'chat.fatiao.topupAction')), 'the top-up label is the shipped zh copy')
  check(withTopup.html.includes(zhBalance), 'the balance sentence stays the row body')
  check(/<button/.test(withTopup.html), 'the top-up action is a real button')
  check(withTopup.html.includes('ft-bubble-actions'), 'the top-up button reuses the shared .ft-bubble-actions row')
  check(
    /onClick=\{\(\) => topupAction\.onTopup\(\)\}/.test(topupBranch),
    'the top-up button is wired to topupAction.onTopup',
  )
  check(
    bubbleSource.includes('topupAction?: { label: string; onTopup: () => void }'),
    'MessageBubble declares the topupAction prop (label + handler)',
  )

  const enTopup = await renderSystemBranch(topupBranch, roleClassSrc, {
    message: { role: 'system', content: t('en', 'chat.err.E_MODEL_BALANCE'), id: 'm5', createdAt: 0 },
    topupAction: { label: t('en', 'chat.fatiao.topupAction'), onTopup: () => {} },
  })
  check(enTopup.html.includes(t('en', 'chat.fatiao.topupAction')), 'the en balance row renders the en top-up label')
  check(!CJK.test(enTopup.html), 'the en top-up label carries no CJK')

  // No action supplied (the non-FatiaoAI / preview / running paths) → no button.
  const withoutTopup = await renderSystemBranch(topupBranch, roleClassSrc, { message: balanceRow })
  check(
    !/<button/.test(withoutTopup.html) && !withoutTopup.html.includes('data-ft-chat-fatiao-topup'),
    'without a topup action the balance row grows no Steam button (non-FatiaoAI provider)',
  )
  const assistant = await renderSystemBranch(topupBranch, roleClassSrc, {
    message: { role: 'assistant', content: 'answer', id: 'm6', createdAt: 0 },
    topupAction: { label: '充值', onTopup: () => {} },
  })
  check(!/<button/.test(assistant.html), 'a non-system row never grows the top-up button')
}

// ── B2. mutation: forcing the guard false must lose the button (red) ───────
{
  const mutated = bubbleSource.replace("&& retry) {", '&& retry && false) {')
  assert.notEqual(mutated, bubbleSource, 'the mutation did not change MessageBubble.tsx — stale mutant')
  const mutatedBranch = extractSystemBranch(mutated)
  const out = await renderSystemBranch(mutatedBranch, roleClassSrc, {
    message: SYSTEM_ROW,
    retry: { label: '重试', onRetry: () => {} },
  })
  check(
    !/<button/.test(out.html),
    'mutant: with the system guard forced false the retry button disappears (this guard cannot be vacuous)',
  )
}

// ── C. wiring: the callback reaches MessageBubble through one onSend path ──
{
  check(listSource.includes('retry={buildRetry(m)}'), 'MessageList passes a retry target into MessageBubble')
  const build = listSource.slice(listSource.indexOf('const buildRetry'), listSource.indexOf('const displayMessages'))
  check(build.length > 0, 'MessageList keeps the buildRetry helper')
  check(/m\.role !== 'system'/.test(build), 'buildRetry arms the button for system rows only')
  check(/m\.id !== lastSystemErrorId/.test(build), 'buildRetry arms only the row the run died on')
  check(/onRetry: \(\) => onSend\(retryText\)/.test(build), 'the click re-sends through the existing onSend path')
  check(/if \(!onSend \|\| !retryText \|\| isPreview\)/.test(build), 'no retry without onSend, without a target, or in a history preview')
  check(
    listSource.includes('retryTargetText(transcript, { running: isRunning })'),
    'the retry target is withheld while running',
  )
  const chatPanel = readFileSync(join(here, 'ChatPanel.tsx'), 'utf8')
  check(
    /<MessageList[\s\S]*?onSend=\{\(text\) => onSend\(text\)\}/.test(chatPanel),
    'ChatPanel keeps the single onSend path the retry click reuses',
  )
  check(
    listSource.includes("t(locale, 'output.workspace.retry')"),
    'the label is the existing output.workspace.retry key',
  )
  check(
    t('zh', 'output.workspace.retry') === '重试' && t('en', 'output.workspace.retry') === 'Retry',
    'i18n.ts still ships zh 重试 / en Retry for that key (no new key was added)',
  )
}

// ── D. wiring: the balance reminder DELEGATES to Settings ▸ Model ▸ top-up ──
// The owner's UX: the chat area raises a reminder, it never hosts a second Steam
// checkout. Acting on it jumps to Settings ▸ Model ▸ FatiaoAI ▸ top-up modal.
{
  check(listSource.includes('topupAction={buildTopup(m)}'), 'MessageList passes the top-up action into MessageBubble')
  const build = listSource.slice(listSource.indexOf('const buildTopup'), listSource.indexOf('const lastContentLen'))
  check(build.length > 0, 'MessageList keeps the buildTopup helper')
  check(/isBalanceErrorRow\(last\.content, locale, t\)/.test(listSource), 'the balance row is identified by its localized copy')
  check(/if \(!fatiaoActive \|\| !onOpenFatiaoTopup \|\| isPreview \|\| isRunning\) return undefined/.test(build), 'no reminder without a FatiaoAI session, an opener, or while running / in preview')
  check(/m\.role !== 'system'/.test(build), 'buildTopup arms the button for system rows only')
  check(/m\.id !== lastBalanceErrorId/.test(build), 'buildTopup arms only the last balance error row')
  check(/onTopup: onOpenFatiaoTopup/.test(build), 'the click delegates to the opener instead of mounting a modal')
  check(listSource.includes("t(locale, 'chat.fatiao.topupAction')"), 'the inline label is the chat.fatiao.topupAction key')

  const chatPanel = readFileSync(join(here, 'ChatPanel.tsx'), 'utf8')
  check(chatPanel.includes('isFatiaoProviderId(sessionProviderId)'), 'ChatPanel derives fatiaoActive through the shared provider predicate')
  check(chatPanel.includes('modelOverride?.providerId ?? lastChatModel?.providerId ?? defaultProvider'), 'ChatPanel falls back to the persisted/default provider when the session override is null')
  check(chatPanel.includes('data-ft-chat-balance-banner="1"'), 'ChatPanel renders the dismissible balance banner')
  check(chatPanel.includes('data-ft-chat-balance-banner-btn="1"'), 'the banner has a primary reminder button')
  check(chatPanel.includes('data-ft-chat-balance-banner-dismiss="1"'), 'the banner has a subtle dismiss control')
  check(chatPanel.includes('chat.fatiao.balanceBannerTitle'), 'the banner title is localized')
  check(!chatPanel.includes('FatiaoTopupModal'), 'ChatPanel no longer mounts a duplicate <FatiaoTopupModal> (owner UX correction)')
  check(!chatPanel.includes('modelAuthOAuthQuotas'), 'ChatPanel no longer fetches balances itself — the OAuth section owns that')
  check(
    /onOpenFatiaoTopup=\{onOpenFatiaoTopup \? openTopup : undefined\}/.test(chatPanel),
    'ChatPanel hands the inline row a delegation handler only when the shell can navigate',
  )
  check(
    /setDismissedBalanceId\(balanceErrorId\)[\s\S]{0,160}onOpenFatiaoTopup\?\.\(\)/.test(chatPanel),
    'acting on the reminder spends it for that message id, then delegates navigation',
  )
  check(/onClick=\{openTopup\}/.test(chatPanel), 'the banner button calls the shared delegation handler')
  check(
    /if \(!onOpenFatiaoTopup\) return/.test(chatPanel) || /Boolean\(onOpenFatiaoTopup\)/.test(chatPanel),
    'the banner is withheld when the shell cannot open the top-up page',
  )

  // AppShell is the only owner of the navigation, exactly like oauthLoginIntent.
  const appShell = readFileSync(join(here, '..', 'layout', 'AppShell.tsx'), 'utf8')
  check(appShell.includes('onOpenFatiaoTopup={openFatiaoTopupInSettings}'), 'AppShell passes the navigation handler into <ChatPanel>')
  check(
    /const openFatiaoTopupInSettings = useCallback\(\(\) => \{[\s\S]*?enterSettings\('model'\)[\s\S]*?setOauthTopupIntent\(\{[\s\S]*?FATIAOAI_OAUTH_PROVIDER_ID/.test(appShell),
    'the handler selects Settings ▸ Model and raises a FatiaoAI top-up intent',
  )
  check(
    /const \[oauthTopupIntent, setOauthTopupIntent\] = useState<\{ providerId: string; nonce: number \} \| null>\(null\)/.test(appShell),
    'AppShell keeps the intent state (providerId + nonce)',
  )
  check(
    /const consumeOAuthTopupIntent = useCallback\(\(\) => setOauthTopupIntent\(null\), \[\]\)/.test(appShell),
    'AppShell exposes the one-shot consume callback',
  )
  check(
    appShell.includes('oauthTopupIntent={oauthTopupIntent}') && appShell.includes('onConsumeOAuthTopupIntent={consumeOAuthTopupIntent}'),
    'AppShell threads the intent into <SettingsPanel>',
  )

  const settingsPanel = readFileSync(join(here, '..', 'layout', 'SettingsPanel.tsx'), 'utf8')
  check(
    settingsPanel.includes('initialTopupIntent={oauthTopupIntent}') && settingsPanel.includes('onConsumeTopupIntent={onConsumeOAuthTopupIntent}'),
    'SettingsPanel forwards the intent to <OAuthProvidersSection>',
  )

  // OAuthProvidersSection owns the single Steam top-up modal.
  const oauthSection = readFileSync(join(here, '..', 'layout', 'OAuthProvidersSection.tsx'), 'utf8')
  check(/topupIntentNonceRef\.current === intent\.nonce/.test(oauthSection), 'the top-up intent is nonce-guarded so a tab switch cannot re-open a stale modal')
  check(/intent\.providerId !== FATIAOAI_OAUTH_PROVIDER_ID/.test(oauthSection), 'only a FatiaoAI intent is consumed')
  check(oauthSection.includes('setTopupOpen(true)'), 'a connected FatiaoAI account opens the existing top-up modal')
  check(/onConsumeTopupIntent\?\.\(\)/.test(oauthSection), 'the intent is consumed exactly once')
  check(
    /<FatiaoTopupModal[\s\S]*?open=\{topupOpen\}/.test(oauthSection),
    'the only <FatiaoTopupModal> mount lives in the OAuth section',
  )
}

for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })

console.log(`\nerrorRetry.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`errorRetry.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('errorRetry.selfcheck: ALL PASSED')
