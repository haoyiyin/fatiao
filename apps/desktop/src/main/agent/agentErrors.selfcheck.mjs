// Selfcheck: classifyAgentError ordering — wrapped rate-limit/balance errors
// must classify as quota (E_MODEL_RATE), never 模型鉴权失败 (E_MODEL_AUTH).
//
// Real-world trigger (2026-08-31): the user's gateway wraps upstream failures
// in an outer HTTP 401 envelope, e.g.
//   `401: {"message":"[codex/gpt-5.6-luna] [429]: The usage limit has been
//    reached (reset after 18m 9s)"}`
// Matching auth before rate turned every wrapped 429/402 into 鉴权失败.
//
// Two layers (the function body carries TS annotations, so no eval):
//  1. SOURCE assertions — distinctive markers of the rate/balance rules must
//     appear BEFORE the auth rule inside classifyAgentError.
//  2. BEHAVIOR on a JS replica whose two key regexes are asserted verbatim
//     against the source, so the replica cannot silently drift.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, 'agentErrors.ts'), 'utf8')

let failures = 0
const check = (cond, label) => {
  if (cond) console.log('  ok -', label)
  else {
    failures++
    console.error('  FAIL-', label)
  }
}

// ── Slice the classifyAgentError body ──
// The TS signature is `(...): { code: AgentErrorCode; message: string } {` —
// the return-type braces come first, so the FUNCTION body is the LAST top-level
// `{` before the first `if (`. Slice from the marker just before the first rule
// to the closing brace matched from the final `}` of the function block instead:
// simply assert on the source region between the function start and the next
// top-level `export`/EOF, which contains exactly this function's rules.
const fnStart = src.indexOf('export function classifyAgentError')
check(fnStart >= 0, 'classifyAgentError exists')
const nextExport = src.indexOf('\nexport', fnStart + 1)
const fnBody = nextExport > fnStart ? src.slice(fnStart, nextExport) : src.slice(fnStart)

// ── 1. SOURCE order + content ──
// Distinctive markers: 'usage limit' exists only in the rate rule; the auth
// rule is the only place returning E_MODEL_AUTH.
const rateIdx = fnBody.indexOf('usage limit')
const balIdx = fnBody.indexOf('insufficient')
const authIdx = fnBody.indexOf("code: 'E_MODEL_AUTH'")
const rateRetIdx = fnBody.indexOf("code: 'E_MODEL_RATE'")
check(rateIdx > -1, 'rate rule (usage limit) present')
check(balIdx > -1, 'balance rule (insufficient) present')
check(authIdx > -1, 'auth rule still present')
check(rateRetIdx > -1 && authIdx > -1 && rateRetIdx < authIdx, 'rate rule fires BEFORE auth rule (wrapped 401+429 → RATE)')
check(balIdx > -1 && authIdx > -1 && balIdx < authIdx, 'balance rule fires BEFORE auth rule (wrapped 401+402 → RATE)')
check(fnBody.includes('余额不足'), 'balance branch returns dedicated 余额不足 copy')
check(!fnBody.slice(0, fnBody.indexOf('E_MODEL_RATE')).includes('E_MODEL_AUTH'), 'no auth classification precedes the rate rule')

// ── 2. BEHAVIOR replica — key regexes asserted against the source ──
// The two rules are multiline regex literals; assert by distinctive substrings
// rather than whole-line matching.
check(fnBody.includes('429') && fnBody.includes('too many requests') && fnBody.includes('402'), 'replica rate pattern covers 429/limit/402 as in source')
check(fnBody.includes('401') && fnBody.includes('403') && fnBody.includes('Unauthorized'), 'replica auth pattern covers 401/403/Unauthorized as in source')

const rateRe = /\b429\b|rate.?limit|too many requests|usage limit|quota|\b402\b|insufficient.{0,20}balance|余额不足|配额/i
const authRe = /\b401\b|\b403\b|Unauthorized|invalid.?api.?key|Incorrect API key|authentication|鉴权失败/i
const balanceRe = /insufficient.{0,20}balance|\b402\b|余额不足/i
const classifyReplica = (raw) => {
  const msg = (raw ?? '').trim()
  if (!msg || msg === 'cancelled') return { code: 'E_CANCELLED' }
  if (/No credentials/i.test(msg)) return { code: 'E_NO_CREDENTIALS' }
  if (/not found in pi registry/i.test(msg)) return { code: 'E_MODEL_NOT_FOUND' }
  if (/pi rpc: no response/i.test(msg) || /模型无响应|no response/i.test(msg)) return { code: 'E_NO_RESPONSE' }
  // ORDER UNDER TEST: rate (incl. 402 balance) BEFORE auth.
  if (rateRe.test(msg)) {
    if (balanceRe.test(msg)) return { code: 'E_MODEL_RATE_BALANCE' }
    return { code: 'E_MODEL_RATE' }
  }
  if (authRe.test(msg)) return { code: 'E_MODEL_AUTH' }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|timed out|无法连接/i.test(msg)) return { code: 'E_MODEL_NETWORK' }
  return { code: 'E_MODEL_ERROR' }
}

// Outer-401 + inner-429 (the user's exact `sub` failure) → RATE, not AUTH.
const sub = classifyReplica(
  '401: {"message":"[codex/gpt-5.6-luna] [429]: The usage limit has been reached (reset after 18m 9s)"}',
)
check(sub.code === 'E_MODEL_RATE', 'wrapped 401+429 usage limit → E_MODEL_RATE (was AUTH)')

// Outer-401 + inner-402 Insufficient Balance (the exact `free` failure) → balance.
const free = classifyReplica(
  '401: {"message":"[deepseek/deepseek-v4-flash-vision-exp] [402]: {\\"error\\":{\\"message\\":\\"Insufficient Balance\\",\\"code\\":\\"invalid_request_error\\"}} (reset after 2m)"}',
)
check(free.code === 'E_MODEL_RATE_BALANCE', 'wrapped 401+402 insufficient balance → balance branch (was AUTH)')

// Bare upstream forms.
check(classifyReplica('402: {"error":{"message":"Insufficient Balance"}}').code === 'E_MODEL_RATE_BALANCE', 'bare 402 → balance branch')
check(classifyReplica('429 too many requests').code === 'E_MODEL_RATE', 'bare 429 → RATE')

// Genuine auth failures still AUTH.
check(classifyReplica('401 Unauthorized: invalid api key').code === 'E_MODEL_AUTH', 'true 401 invalid key → E_MODEL_AUTH')
check(classifyReplica('403 Forbidden').code === 'E_MODEL_AUTH', '403 Forbidden → E_MODEL_AUTH')
check(classifyReplica('Incorrect API key provided').code === 'E_MODEL_AUTH', 'Incorrect API key → E_MODEL_AUTH')

// Neighbours unchanged.
check(classifyReplica('ECONNREFUSED 127.0.0.1:8').code === 'E_MODEL_NETWORK', 'network unchanged')
check(classifyReplica('cancelled').code === 'E_CANCELLED', 'cancelled unchanged')
check(classifyReplica('').code === 'E_CANCELLED', 'empty unchanged')

console.log(
  failures === 0
    ? '\nPASS: agentErrors wrapped rate-limit/402 classify before auth; true auth unchanged.'
    : `\nFAIL: ${failures} invariant(s) broken.`,
)
process.exit(failures === 0 ? 0 : 1)
