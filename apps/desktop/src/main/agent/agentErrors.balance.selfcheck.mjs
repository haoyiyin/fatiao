#!/usr/bin/env node
/**
 * Selfcheck (QA15 R2): upstream CREDITS/balance exhaustion must classify as the
 * dedicated E_MODEL_BALANCE code — never the catch-all E_MODEL_ERROR.
 *
 * Real-world trigger (QA15 findings/parent.jsonl A2-2 + findings/arm.jsonl A2-1,
 * reproduced against api.example.com with the bundled key):
 *   `400 {"message":"[400]: You have insufficient credits to make this request.
 *    Please purchase more credits to continue using the service."}`
 * The quota regex only knew `insufficient.{0,20}balance|402|余额不足`, so this
 * fell through to E_MODEL_ERROR ("模型响应超时或调用失败") and pushed the user
 * toward network/model troubleshooting instead of topping up.
 *
 * What this file locks down (each assertion is individually falsifiable by
 * reverting ONE hunk of the fix):
 *  1. the EXACT real upstream string → E_MODEL_BALANCE
 *  2. bare 402 / 余额不足 / insufficient balance / credits exhausted / out of
 *     credits → E_MODEL_BALANCE
 *  3. plain 429 / rate limit / usage limit / quota → E_MODEL_RATE, never BALANCE
 *  4. real timeouts (timeout / timed out / terminated) → E_MODEL_ERROR; the
 *     balance branch must never swallow them
 *  5. the balance copy mentions 余额 and is NOT the E_MODEL_ERROR copy
 *  6. renderer consistency: 'chat.err.E_MODEL_BALANCE' in the MessageKey union
 *     + zh dict + en dict of i18n.ts, 'E_MODEL_BALANCE' in useAgentBridge.ts
 *     ERR_KEYS, and the key present in ALL 7 shipped locale packs
 *
 * Run (any cwd — all paths resolve from this file, never from process.cwd()):
 *   node --import tsx apps/desktop/src/main/agent/agentErrors.balance.selfcheck.mjs
 *
 * Imports the REAL module (no eval / no TS replica) so a change to the product
 * rules is what turns this red.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { classifyAgentError } from './agentErrors.ts'

const here = dirname(fileURLToPath(import.meta.url))
const appRoot = join(here, '..', '..', '..') // apps/desktop
const agentErrorsPath = join(here, 'agentErrors.ts')
const i18nPath = join(appRoot, 'src', 'renderer', 'src', 'i18n', 'i18n.ts')
const bridgePath = join(appRoot, 'src', 'renderer', 'src', 'hooks', 'useAgentBridge.ts')
const builtinLocalesDir = join(appRoot, 'src', 'renderer', 'src', 'i18n', 'locales')

const src = readFileSync(agentErrorsPath, 'utf8')
const i18nSrc = readFileSync(i18nPath, 'utf8')
const bridgeSrc = readFileSync(bridgePath, 'utf8')

let failures = 0
const check = (cond, label) => {
  if (cond) console.log('  ok -', label)
  else {
    failures++
    console.error('  FAIL-', label)
  }
}
/** Assert the classifier code for `msg` equals `want`. */
const checkCode = (msg, want, label) => {
  const got = classifyAgentError(msg).code
  check(got === want, `${label} → ${want} (got ${got})`)
  return got
}

// ── 1. The EXACT upstream string from the QA15 findings ──
// arm.jsonl transcript row (stopReason=error) — the full body the app recorded.
const UPSTREAM_ARM =
  '400: {"message":"[400]: You have insufficient credits to make this request. Please purchase more credits to continue using the service.","type":"invalid_request_error","code":"bad_request"}'
// parent.jsonl — the same sentence inside an `error` envelope.
const UPSTREAM_PARENT =
  '400: {"error":{"message":"[400]: You have insufficient credits to make this request. Please purchase more credits to continue using the service."}}'
checkCode(UPSTREAM_ARM, 'E_MODEL_BALANCE', 'real upstream 400 insufficient credits (arm transcript)')
checkCode(UPSTREAM_PARENT, 'E_MODEL_BALANCE', 'real upstream 400 insufficient credits (error envelope)')

// ── 2. The rest of the balance family stays BALANCE ──
checkCode('402: {"error":{"message":"Insufficient Balance"}}', 'E_MODEL_BALANCE', 'bare 402 (Insufficient Balance)')
checkCode('402', 'E_MODEL_BALANCE', 'bare 402 numeric')
checkCode('余额不足', 'E_MODEL_BALANCE', 'raw 余额不足')
checkCode('insufficient balance', 'E_MODEL_BALANCE', 'insufficient balance')
checkCode('insufficient credit', 'E_MODEL_BALANCE', 'insufficient credit (singular)')
checkCode('credits exhausted', 'E_MODEL_BALANCE', 'credits exhausted (plural)')
checkCode('credit exhausted', 'E_MODEL_BALANCE', 'credit exhausted (singular)')
checkCode('your credits have been exhausted', 'E_MODEL_BALANCE', 'credits have been exhausted')
checkCode('You are out of credits', 'E_MODEL_BALANCE', 'out of credits')

// ── 3. Plain rate limiting is RATE, never BALANCE ──
const rateOnly = [
  ['429 too many requests', 'bare 429 too many requests'],
  ['429: {"error":{"message":"Too Many Requests"}}', '429 Too Many Requests body'],
  ['rate limit exceeded', 'rate limit exceeded'],
  ['usage limit reached', 'usage limit reached'],
  ['quota exceeded', 'quota exceeded'],
  ['401: {"message":"[429]: The usage limit has been reached (reset after 18m 9s)"}', 'wrapped 401+429 usage limit'],
]
for (const [msg, label] of rateOnly) {
  const code = checkCode(msg, 'E_MODEL_RATE', label)
  check(code !== 'E_MODEL_BALANCE', `${label} is never E_MODEL_BALANCE`)
}

// ── 4. Real timeouts stay E_MODEL_ERROR — the balance branch must not eat them ──
checkCode('request timed out', 'E_MODEL_ERROR', 'request timed out')
checkCode('timeout', 'E_MODEL_ERROR', 'bare timeout')
checkCode('terminated', 'E_MODEL_ERROR', 'undici bare `terminated`')
checkCode('TypeError: fetch failed (cause: HeadersTimeoutError: timeout)', 'E_MODEL_ERROR', 'fetch failed with a timeout cause')
checkCode('Body Timeout Error', 'E_MODEL_ERROR', 'Body Timeout Error')
// ETIMEDOUT is a CONNECT timeout (pre-existing rule: the E_MODEL_NETWORK branch
// lists ETIMEDOUT). This lane only owns the balance/broken-quota boundary, so
// what is asserted here is the invariant that matters: a timeout is never
// swallowed by the balance branch.
const etimedout = classifyAgentError('ETIMEDOUT').code
check(etimedout !== 'E_MODEL_BALANCE', 'ETIMEDOUT never falls into the balance branch')
check(etimedout === 'E_MODEL_NETWORK', 'ETIMEDOUT stays a connect timeout → E_MODEL_NETWORK (unchanged)')
for (const msg of ['request timed out', 'terminated', 'Body Timeout Error']) {
  check(
    classifyAgentError(msg).code !== 'E_MODEL_BALANCE',
    `timeout sample (${msg}) is never E_MODEL_BALANCE`,
  )
}

// ── 5. Balance copy: mentions 余额 and is NOT the E_MODEL_ERROR copy ──
// SOURCE-level: the FRIENDLY_ZH record must carry a dedicated E_MODEL_BALANCE
// entry (Record<AgentErrorCode, string> => typecheck enforces completeness).
const friendlyZhStr = src.slice(src.indexOf('const FRIENDLY_ZH'))
const balCopy = (friendlyZhStr.match(/E_MODEL_BALANCE:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
const errCopy = (friendlyZhStr.match(/E_MODEL_ERROR:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
check(balCopy.length > 0, 'FRIENDLY_ZH.E_MODEL_BALANCE copy exists')
check(balCopy.includes('余额'), 'FRIENDLY_ZH.E_MODEL_BALANCE copy mentions 余额')
check(balCopy.includes('余额不足'), 'FRIENDLY_ZH.E_MODEL_BALANCE copy keeps the 余额不足 wording')
check(errCopy.length > 0, 'FRIENDLY_ZH.E_MODEL_ERROR copy still present')
check(balCopy !== errCopy, 'balance copy is NOT the E_MODEL_ERROR copy')
check(!/超时/.test(balCopy), 'balance copy does not talk about 超时 (that was the misdirection)')
// BEHAVIOUR: the returned message is that dedicated copy, not the timeout copy.
check(
  classifyAgentError(UPSTREAM_ARM).message === balCopy,
  'classify(insufficient credits).message === FRIENDLY_ZH.E_MODEL_BALANCE',
)
check(
  classifyAgentError(UPSTREAM_ARM).message !== classifyAgentError('request timed out').message,
  'insufficient credits never surfaces the timeout copy',
)
// SOURCE: the balance branch itself returns the new code (not E_MODEL_RATE).
const fnStart = src.indexOf('export function classifyAgentError')
const fnEnd = src.indexOf('\nexport', fnStart + 1)
const fnBody = fnEnd > fnStart ? src.slice(fnStart, fnEnd) : src.slice(fnStart)
check(/code:\s*'E_MODEL_BALANCE'/.test(fnBody), 'classifyAgentError returns code E_MODEL_BALANCE')
check(/\|\s*'E_MODEL_BALANCE'/.test(src), 'AgentErrorCode union declares E_MODEL_BALANCE')
check(
  fnBody.indexOf('E_MODEL_BALANCE') < fnBody.indexOf("code: 'E_MODEL_AUTH'"),
  'balance branch fires BEFORE the auth rule (wrapped 401+402 stays BALANCE)',
)

// ── 6. Renderer consistency: union + zh + en + ERR_KEYS + all 7 packs ──
const unionSrc = i18nSrc.slice(i18nSrc.indexOf('export type MessageKey ='), i18nSrc.indexOf('export const DEFAULT_LOCALE'))
const zhSrc = i18nSrc.slice(i18nSrc.indexOf('const zh: Record<MessageKey, string> = {'), i18nSrc.indexOf('export const MESSAGE_KEYS'))
const enSrc = i18nSrc.slice(i18nSrc.indexOf('const en: Record<MessageKey, string> = {'), i18nSrc.indexOf('const overlay = new Map'))
check(unionSrc.length > 0 && zhSrc.length > 0 && enSrc.length > 0, 'i18n.ts sections located (union / zh / en)')
check(/\|\s*'chat\.err\.E_MODEL_BALANCE'/.test(unionSrc), "MessageKey union carries 'chat.err.E_MODEL_BALANCE'")
check(/'chat\.err\.E_MODEL_BALANCE':/.test(zhSrc), "zh dict carries 'chat.err.E_MODEL_BALANCE'")
check(/'chat\.err\.E_MODEL_BALANCE':/.test(enSrc), "en dict carries 'chat.err.E_MODEL_BALANCE'")
const zhBal = (zhSrc.match(/['"]chat\.err\.E_MODEL_BALANCE['"]:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
const enBal = (enSrc.match(/['"]chat\.err\.E_MODEL_BALANCE['"]:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
check(zhBal.includes('余额'), 'zh UI copy mentions 余额')
check(/credits/i.test(enBal), 'en UI copy mentions credits')
check(zhBal === balCopy, 'zh UI copy === FRIENDLY_ZH.E_MODEL_BALANCE (no drift)')
check(zhBal !== errCopy, 'zh UI copy is not the timeout copy')

const errKeysSrc = bridgeSrc.slice(bridgeSrc.indexOf('const ERR_KEYS = new Set(['), bridgeSrc.indexOf('function friendlyAgentError'))
check(errKeysSrc.length > 0, 'useAgentBridge.ts ERR_KEYS located')
check(/'E_MODEL_BALANCE'/.test(errKeysSrc), "ERR_KEYS carries 'E_MODEL_BALANCE'")
check(/'E_MODEL_RATE'/.test(errKeysSrc), "ERR_KEYS still carries 'E_MODEL_RATE' (rate limiting unchanged)")

const PACKS = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
const missing = []
for (const code of PACKS) {
  const packPath = join(builtinLocalesDir, `${code}.json`)
  let pack
  try {
    pack = JSON.parse(readFileSync(packPath, 'utf8'))
  } catch (e) {
    missing.push(`built-in ${code} (unreadable/invalid JSON: ${String(e && e.message)})`)
    continue
  }
  const value = pack?.['chat.err.E_MODEL_BALANCE']
  if (typeof value !== 'string' || value.length === 0) missing.push(`built-in ${code}`)
  else check(value !== enBal, `built-in ${code} carries a translated chat.err.E_MODEL_BALANCE (not the en fallback)`)
}
check(
  missing.length === 0,
  `all 7 built-in locale dictionaries carry 'chat.err.E_MODEL_BALANCE'${missing.length ? ` — MISSING: ${missing.join(', ')}` : ''}`,
)

console.log(
  failures === 0
    ? '\nPASS: insufficient credits/402/余额不足 → E_MODEL_BALANCE; 429 stays RATE; real timeouts stay E_MODEL_ERROR; zh+en+7 built-in locales consistent.'
    : `\nFAIL: ${failures} invariant(s) broken.`,
)
process.exit(failures === 0 ? 0 : 1)
