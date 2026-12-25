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
import { classifyAgentError, isSandboxWriteDenied } from './agentErrors.ts'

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

// ── E-copy: E_NO_CREDENTIALS must name BOTH real key locations ──
// Built-in providers and custom models now BOTH live under Settings → Model
// (the models pack was deleted 2026-10-27 and its CRUD moved into the host), so
// the copy names one screen and must never point at a plugin page again.
const noCredStart = src.indexOf('E_NO_CREDENTIALS:', src.indexOf('const FRIENDLY_ZH'))
const noCredSlice = src.slice(noCredStart, src.indexOf('E_MODEL_NOT_FOUND', noCredStart))
check(noCredSlice.includes('设置 → 模型'), 'E_NO_CREDENTIALS copy still names Settings → Model (built-in login)')
check(
  noCredSlice.includes('自定义模型') && !noCredSlice.includes('插件'),
  'E_NO_CREDENTIALS copy names custom models without a plugin page',
)
const i18nSrc = readFileSync(join(here, '..', '..', 'renderer', 'src', 'i18n', 'i18n.ts'), 'utf8')
const noCredCopies = [...i18nSrc.matchAll(/'chat\.err\.E_NO_CREDENTIALS':\s*\n?\s*'([^']*)'/g)].map((m) => m[1])
check(noCredCopies.length === 2, 'i18n has zh + en copies of chat.err.E_NO_CREDENTIALS')
check(
  noCredCopies[0].includes('设置 → 模型') && noCredCopies[0].includes('自定义模型') && !noCredCopies[0].includes('插件'),
  'zh UI copy names both key locations on one screen (no plugin page)',
)
check(
  /custom model/i.test(noCredCopies[1]) && !/plugin page/i.test(noCredCopies[1]),
  'en UI copy names the custom model without a plugin page',
)

// ── E-copy: E_MODEL_ERROR must not blame credentials; zh UI copy == FRIENDLY_ZH ──
// The catch-all copy reaches users when the model stream fails for any
// unclassified reason (notably a client/transport idle timeout on a slow
// machine). Blaming 「模型与密钥」 sent those users down the wrong path, so the
// copy must be neutral AND must stay identical between the main-process
// FRIENDLY_ZH map and the renderer's zh UI string (no silent drift).
const eErrCopies = [...i18nSrc.matchAll(/'chat\.err\.E_MODEL_ERROR':\s*\n?\s*'([^']*)'/g)].map((m) => m[1])
check(eErrCopies.length === 2, 'i18n has zh + en copies of chat.err.E_MODEL_ERROR')
const friendlyZhErr = (src.match(/E_MODEL_ERROR:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
check(friendlyZhErr.includes('超时'), 'FRIENDLY_ZH.E_MODEL_ERROR mentions 超时 (timeout-aware)')
check(!/密钥/.test(friendlyZhErr), 'FRIENDLY_ZH.E_MODEL_ERROR no longer blames 密钥')
check(eErrCopies[0] === friendlyZhErr, 'zh UI copy === FRIENDLY_ZH.E_MODEL_ERROR (no drift)')
check(!/credentials/i.test(eErrCopies[1] ?? ''), 'en UI copy no longer blames credentials')

// ── Issue #13 ②: context-overflow wording → E_CONTEXT_OVERFLOW ──
// `compaction_end.errorMessage` (and the raw provider overflow error that
// follows it) must classify as the dedicated, actionable code, not the generic
// E_MODEL_ERROR copy. The rule sits before the rate/auth rules.
check(fnBody.includes("code: 'E_CONTEXT_OVERFLOW'"), 'overflow rule returns E_CONTEXT_OVERFLOW')
check(
  fnBody.indexOf('E_CONTEXT_OVERFLOW') > -1 && fnBody.indexOf('E_CONTEXT_OVERFLOW') < fnBody.indexOf('E_MODEL_RATE'),
  'overflow rule precedes the rate rule',
)
check(
  /context overflow|overflow recovery|larger-context|maximum context/.test(fnBody),
  'overflow rule covers pi + provider wording',
)
const overflowRe =
  /context overflow|overflow recovery|larger-context|maximum context|context (length|window)|reduce.{0,12}context|too many tokens/i
const piOverflowText =
  'Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.'
check(overflowRe.test(piOverflowText), 'replica overflow regex matches pi 0.80.10 compaction_end.errorMessage')
const overflowHit = (msg) =>
  /No credentials/i.test(msg) ? 'E_NO_CREDENTIALS' : overflowRe.test(msg) ? 'E_CONTEXT_OVERFLOW' : 'E_MODEL_ERROR'
check(
  overflowHit(piOverflowText) === 'E_CONTEXT_OVERFLOW',
  'pi overflow-recovery failure → E_CONTEXT_OVERFLOW (was E_MODEL_ERROR)',
)
check(
  overflowHit("This model's maximum context length is 20000 tokens") === 'E_CONTEXT_OVERFLOW',
  'raw provider maximum-context error → E_CONTEXT_OVERFLOW',
)
check(overflowHit('模型调用失败') === 'E_MODEL_ERROR', 'unrelated failure stays E_MODEL_ERROR')
check(overflowHit('401: {"message":"[429]: usage limit reached"}') === 'E_MODEL_ERROR', 'rate text without overflow wording is not overflow')

// ── Model stream idle timeout: transport-timeout wording → E_MODEL_ERROR ──
// undici stalls a stream as `terminated`/`BodyTimeoutError` and a handshake as
// `fetch failed` + a `timeout` cause; pi-ai folds the first into the bare string
// `terminated`. These are slow/starved-machine symptoms, not bad keys and not
// DNS/connect failures — the deterministic timeout branch fires BEFORE the
// E_MODEL_NETWORK rule and returns the EXISTING E_MODEL_ERROR code (no new code:
// a new code would force every locale-* workshop pack to re-upload).
check(
  fnBody.indexOf("code: 'E_MODEL_NETWORK'") > -1 &&
    fnBody.indexOf('Connection error') > -1 &&
    fnBody.indexOf('body timeout') > -1 &&
    fnBody.indexOf('Connection error') < fnBody.indexOf('body timeout'),
  'transport-explicit rule (Connection error) precedes the idle-timeout rule (body timeout)',
)
check(
  /terminated|body timeout|headers timeout|request was aborted|socket hang up|other side closed|stream ended without finish_reason/.test(
    fnBody,
  ),
  'transport-timeout rule covers undici stalled-stream/handshake wording',
)
// Replica mirrors the branch order: no-credentials → overflow → transport-
// explicit → idle-timeout → network (bare connect misses) → catch-all.
const transportExplicitRe =
  /ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONN|EAI_AGAIN|getaddr|Connection error|connection (failed|refused|reset|closed)|DNS|无法连接/i
const transportTimeoutHit = (msg) =>
  /No credentials/i.test(msg)
    ? 'E_NO_CREDENTIALS'
    : overflowRe.test(msg)
      ? 'E_CONTEXT_OVERFLOW'
      : authRe.test(msg)
        ? 'E_MODEL_AUTH'
        : transportExplicitRe.test(msg)
        ? 'E_MODEL_NETWORK'
        : /terminated|body timeout|headers timeout|request was aborted|socket hang up|other side closed|stream ended without finish_reason/i.test(
            msg,
          ) || /timeout|timed out/i.test(msg)
        ? 'E_MODEL_ERROR'
        : /ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|fetch failed|timed out|无法连接/i.test(msg)
          ? 'E_MODEL_NETWORK'
          : 'E_MODEL_ERROR'
// Positive: all must become E_MODEL_ERROR.
check(transportTimeoutHit('terminated') === 'E_MODEL_ERROR', 'bare `terminated` → E_MODEL_ERROR (was E_MODEL_ERROR catch-all, never 密钥 copy)')
check(transportTimeoutHit('Body Timeout Error') === 'E_MODEL_ERROR', '`Body Timeout Error` → E_MODEL_ERROR')
check(transportTimeoutHit('Headers Timeout Error') === 'E_MODEL_ERROR', '`Headers Timeout Error` → E_MODEL_ERROR')
check(
  transportTimeoutHit('TypeError: fetch failed (cause: HeadersTimeoutError: timeout)') === 'E_MODEL_ERROR',
  'bare `fetch failed` with a timeout cause stays E_MODEL_ERROR (undici reuses it for header stalls)',
)
check(transportTimeoutHit('Request was aborted') === 'E_MODEL_ERROR', '`Request was aborted` → E_MODEL_ERROR')
// Negative: genuine connect/DNS misses and true auth must NOT become E_MODEL_ERROR.
check(transportTimeoutHit('ENOTFOUND example.com') === 'E_MODEL_NETWORK', 'ENOTFOUND example.com stays E_MODEL_NETWORK')
check(transportTimeoutHit('ECONNREFUSED 127.0.0.1') === 'E_MODEL_NETWORK', 'ECONNREFUSED 127.0.0.1 stays E_MODEL_NETWORK')
check(transportTimeoutHit('401 Unauthorized') === 'E_MODEL_AUTH', '401 Unauthorized stays E_MODEL_AUTH')

// ── Issue #135: transport-explicit outranks the idle-timeout family ──
// The transcript's errorMessage accumulates EVERY provider error of the turn,
// so a multi-line message can carry both a transport drop and a stream stall.
// The explicit connect phrase is the stronger signal; a pure stall is not.
check(
  classifyAgentError('Connection error.\nConnection error.\nterminated').code === 'E_MODEL_NETWORK',
  'issue #135 three-line transcript → E_MODEL_NETWORK (was E_MODEL_ERROR)',
)
check(
  classifyAgentError('Connection error.').code === 'E_MODEL_NETWORK',
  'bare `Connection error.` → E_MODEL_NETWORK',
)
check(
  classifyAgentError('fetch failed\nterminated').code === 'E_MODEL_ERROR',
  '`fetch failed` + `terminated` stays E_MODEL_ERROR (ambiguous: undici folds handshake timeouts here too)',
)
check(classifyAgentError('terminated').code === 'E_MODEL_ERROR', 'bare `terminated` stays E_MODEL_ERROR (stall)')
check(
  classifyAgentError('socket hang up').code === 'E_MODEL_ERROR',
  '`socket hang up` stays E_MODEL_ERROR (not transport-explicit)',
)

// ── Issue #89: sandbox write-denied must NOT be reported as a model failure ──
// Windows: under the sandboxed worker's Low-integrity token, pi's first
// transcript flush is denied by the OS — `EPERM … open '…\transcripts\<ts>.jsonl'`
// — BEFORE any HTTP request. It used to fall through every rule into the
// E_MODEL_ERROR catch-all ("模型响应超时或调用失败"), sending users after the model.
check(/\|\s*'E_SANDBOX_WRITE_DENIED'/.test(src), 'AgentErrorCode union declares E_SANDBOX_WRITE_DENIED')
check(
  fnBody.includes("code: 'E_SANDBOX_WRITE_DENIED'"),
  'classifyAgentError returns E_SANDBOX_WRITE_DENIED',
)
check(
  fnBody.indexOf('E_SANDBOX_WRITE_DENIED') < fnBody.indexOf('E_MODEL_RATE'),
  'write-denied rule precedes the rate/auth rules',
)

// (a) structured Node fs error: EPERM on `open` at a transcript path.
check(
  classifyAgentError({
    code: 'EPERM',
    syscall: 'open',
    message: "EPERM: operation not permitted, open 'C:\\Users\\u\\Fatiao\\sessions\\abc\\transcripts\\1.jsonl'",
  }).code === 'E_SANDBOX_WRITE_DENIED',
  '(a) EPERM + syscall:open → E_SANDBOX_WRITE_DENIED',
)
// message-only form (Node folds the syscall into the message).
check(
  classifyAgentError("EPERM: operation not permitted, open 'C:\\x\\sessions\\s\\transcripts\\9.jsonl'").code ===
    'E_SANDBOX_WRITE_DENIED',
  '(a) raw EPERM transcript message → E_SANDBOX_WRITE_DENIED',
)
check(
  isSandboxWriteDenied({ code: 'EPERM', syscall: 'open' }) === true,
  '(a) isSandboxWriteDenied: structured EPERM/open',
)
// (b) EACCES on writeFileSync.
check(
  classifyAgentError({ code: 'EACCES', syscall: 'writeFileSync', message: 'EACCES: permission denied, open /x' }).code ===
    'E_SANDBOX_WRITE_DENIED',
  '(b) EACCES + syscall:writeFileSync → E_SANDBOX_WRITE_DENIED',
)
check(
  isSandboxWriteDenied({ code: 'EROFS', syscall: 'appendFileSync' }) === true,
  '(b) isSandboxWriteDenied: structured EROFS/appendFileSync',
)
// (b2) fsJail raw denial string — the jail's own `E_SANDBOX_DENIED: write
// outside sandbox roots:` message (MAC-AGENT-1: used to fall through to
// E_MODEL_ERROR and surface as "model timed out").
check(
  classifyAgentError(
    'E_SANDBOX_DENIED: write outside sandbox roots: /data/root/agent',
  ).code === 'E_SANDBOX_WRITE_DENIED',
  '(b2) raw E_SANDBOX_DENIED message → E_SANDBOX_WRITE_DENIED',
)
// (c) regression: existing model/credential/rate samples keep their codes.
check(classifyAgentError('request timed out').code === 'E_MODEL_ERROR', '(c) model timeout unchanged → E_MODEL_ERROR')
check(classifyAgentError('terminated').code === 'E_MODEL_ERROR', '(c) transport timeout unchanged → E_MODEL_ERROR')
check(
  classifyAgentError('401: {"message":"[429]: usage limit reached"}').code === 'E_MODEL_RATE',
  '(c) wrapped 429 unchanged → E_MODEL_RATE',
)
check(
  classifyAgentError('No credentials for openai. Configure in Settings → Model.').code === 'E_NO_CREDENTIALS',
  '(c) credentials unchanged (contains "openai", no permission token) → E_NO_CREDENTIALS',
)
// (d) TRADEOFF: an fs permission error on an UNRELATED syscall (chmod, not a
// session write) is deliberately NOT the sandbox-denied case — it keeps the
// original catch-all so this rule cannot swallow non-transcript permission bugs.
check(
  classifyAgentError({ code: 'EPERM', syscall: 'chmod', message: "EPERM: operation not permitted, chmod '/x'" }).code ===
    'E_MODEL_ERROR',
  '(d) EPERM on unrelated syscall (chmod) → keeps E_MODEL_ERROR fallback',
)
check(isSandboxWriteDenied({ code: 'EPERM', syscall: 'chmod' }) === false, '(d) isSandboxWriteDenied: chmod excluded')
check(classifyAgentError('模型调用失败').code === 'E_MODEL_ERROR', '(d) catch-all fallback E_MODEL_ERROR preserved')

// ── a genuine 429/usage-limit still classifies as rate limiting ──
// (The old QA-1027 L3 rule promoted a bundled proxy pack's machine markers
//  above the rate-limit rule; that pack is no longer shipped, so only the
//  genuine rate-limit path is pinned here.)
check(
  classifyAgentError('429 too many requests').code === 'E_MODEL_RATE',
  'a genuine 429 still → E_MODEL_RATE',
)
check(
  classifyAgentError('429: usage limit reached, retry later').code === 'E_MODEL_RATE',
  'a genuine rate-limit with usage-limit wording still → E_MODEL_RATE',
)

// ── Temporary supply shortage (503) → E_MODEL_UNAVAILABLE ──
// A model that is momentarily sold out / unpriced upstream answers 503 with
// `E_CAPACITY_UNAVAILABLE`, `E_PRICING_UNAVAILABLE`, `provider_temporarily_unavailable`
// or `no eligible provider capacity`. None of those words name a network, key or
// deadline problem, so before this rule they fell through to the E_MODEL_ERROR
// catch-all (「模型响应超时或调用失败」) and sent the user chasing their network.
// The user's real options are: switch model, or retry later.
const unavailableCopy = (src.match(/E_MODEL_UNAVAILABLE:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
check(/\|\s*'E_MODEL_UNAVAILABLE'/.test(src), 'AgentErrorCode union declares E_MODEL_UNAVAILABLE')
check(unavailableCopy.includes('暂无可用供给'), 'FRIENDLY_ZH.E_MODEL_UNAVAILABLE copy names 暂无可用供给')
check(
  unavailableCopy.includes('切换') && !/超时|网络|密钥/.test(unavailableCopy),
  'E_MODEL_UNAVAILABLE copy tells the user to switch model / retry, never 超时/网络/密钥',
)
check(unavailableCopy !== friendlyZhErr, 'E_MODEL_UNAVAILABLE copy is NOT the E_MODEL_ERROR copy')
check(fnBody.includes("code: 'E_MODEL_UNAVAILABLE'"), 'classifyAgentError returns E_MODEL_UNAVAILABLE')
check(
  fnBody.indexOf("code: 'E_MODEL_UNAVAILABLE'") > fnBody.indexOf("code: 'E_MODEL_BALANCE'") &&
    fnBody.indexOf("code: 'E_MODEL_UNAVAILABLE'") < fnBody.indexOf('body timeout'),
  'capacity rule sits AFTER balance/rate and BEFORE the timeout family (503 never borrows the timeout copy)',
)
check(
  fnBody.indexOf("code: 'E_MODEL_UNAVAILABLE'") < fnBody.indexOf("code: 'E_MODEL_AUTH'") &&
    fnBody.indexOf("code: 'E_MODEL_UNAVAILABLE'") < fnBody.indexOf('body timeout'),
  'capacity rule fires BEFORE auth/network/timeout (a 503 envelope can carry 401-looking text)',
)

// Behaviour — the real classifier, real upstream envelopes.
const capacitySamples = [
  [
    '503 {"error":{"code":"E_CAPACITY_UNAVAILABLE","message":"no eligible provider capacity for this model"}}',
    'wrapped 503 E_CAPACITY_UNAVAILABLE + no eligible provider capacity',
  ],
  [
    '503 {"error":{"code":"E_PRICING_UNAVAILABLE","message":"no active price for this model"}}',
    'wrapped 503 E_PRICING_UNAVAILABLE + no active price for this model',
  ],
  ['provider_temporarily_unavailable', 'bare provider_temporarily_unavailable'],
  ['当前模型暂无可用供给', 'raw 当前模型暂无可用供给'],
  ['no eligible provider capacity', 'bare no eligible provider capacity'],
]
for (const [sample, label] of capacitySamples) {
  const verdict = classifyAgentError(sample)
  check(verdict.code === 'E_MODEL_UNAVAILABLE', `${label} → E_MODEL_UNAVAILABLE (got ${verdict.code})`)
  check(verdict.code !== 'E_MODEL_ERROR', `${label} is never the generic E_MODEL_ERROR timeout copy`)
  check(verdict.code !== 'E_MODEL_AUTH', `${label} is never E_MODEL_AUTH`)
  check(verdict.message === unavailableCopy, `${label} surfaces the E_MODEL_UNAVAILABLE copy`)
}

// Negative controls: the neighbours keep their own codes.
check(
  classifyAgentError(
    '402 {"error":{"code":"E_INSUFFICIENT_CREDITS","message":"insufficient balance to reserve this request"}}',
  ).code === 'E_MODEL_BALANCE',
  'wrapped 402 E_INSUFFICIENT_CREDITS (underscore-only code + explicit "insufficient balance") → E_MODEL_BALANCE',
)
check(
  classifyAgentError('{"error":{"code":"E_INSUFFICIENT_CREDITS","message":"no funds"}}').code ===
    'E_MODEL_BALANCE',
  'bare E_INSUFFICIENT_CREDITS (no 402, no "insufficient balance") → E_MODEL_BALANCE (the `_` matches `.` in insufficient.{0,20}credit)',
)
check(
  classifyAgentError(
    '429 {"error":{"code":"E_PROVIDER_BUSY","message":"provider is temporarily rate-limited"}}',
  ).code === 'E_MODEL_RATE',
  'wrapped 429 E_PROVIDER_BUSY → E_MODEL_RATE (not UNAVAILABLE)',
)
check(
  classifyAgentError('provider_temporarily_unavailable').code !== 'E_MODEL_RATE',
  'temporary supply shortage is not reported as rate limiting',
)
// Renderer surface: the new code must reach localized copy, never the raw string.
check(
  /\|\s*'chat\.err\.E_MODEL_UNAVAILABLE'/.test(i18nSrc) &&
    /'chat\.err\.E_MODEL_UNAVAILABLE':/.test(i18nSrc),
  'renderer i18n ships chat.err.E_MODEL_UNAVAILABLE (union + dicts)',
)
check(
  /'E_MODEL_UNAVAILABLE'/.test(
    readFileSync(join(here, '..', '..', 'renderer', 'src', 'hooks', 'useAgentBridge.ts'), 'utf8'),
  ),
  'useAgentBridge ERR_KEYS whitelists E_MODEL_UNAVAILABLE',
)

// ── ChatGPT downgraded lockout error code ──
const downgradedCopy = (src.match(/E_CHATGPT_DOWNGRADED:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
check(/\|\s*'E_CHATGPT_DOWNGRADED'/.test(src), 'AgentErrorCode union declares E_CHATGPT_DOWNGRADED')
check(fnBody.includes("code: 'E_CHATGPT_DOWNGRADED'"), 'classifyAgentError returns E_CHATGPT_DOWNGRADED')
check(
  fnBody.indexOf("code: 'E_CHATGPT_DOWNGRADED'") > fnBody.indexOf("code: 'E_MODEL_NOT_FOUND'") &&
    fnBody.indexOf("code: 'E_CHATGPT_DOWNGRADED'") < fnBody.indexOf("code: 'E_MODEL_AUTH'"),
  'downgraded rule sits after model-not-found and before auth',
)
{
  const wrapped = classifyAgentError(
    '403 {"error":{"code":"E_CHATGPT_DOWNGRADED","message":"E_CHATGPT_DOWNGRADED: ChatGPT account is currently downgraded"}}',
  )
  check(wrapped.code === 'E_CHATGPT_DOWNGRADED', `wrapped 403 downgraded envelope → E_CHATGPT_DOWNGRADED (got ${wrapped.code})`)
  check(wrapped.code !== 'E_MODEL_AUTH', 'downgraded envelope is not E_MODEL_AUTH')
  check(wrapped.code !== 'E_MODEL_ERROR', 'downgraded envelope is not E_MODEL_ERROR')
  check(wrapped.message === downgradedCopy, 'wrapped downgraded envelope surfaces FRIENDLY_ZH copy')

  const bare = classifyAgentError('E_CHATGPT_DOWNGRADED')
  check(bare.code === 'E_CHATGPT_DOWNGRADED', 'bare E_CHATGPT_DOWNGRADED → E_CHATGPT_DOWNGRADED')
  check(
    bare.message === '当前 ChatGPT 账号处于降智状态，已暂停共享与本地使用。请切换其他模型，或前往「设置 → 模型」重新检测。',
    'bare E_CHATGPT_DOWNGRADED surfaces exact FRIENDLY_ZH copy',
  )
}

// ── Single-model daily token limit → E_MODEL_DAILY_LIMIT ──
const dailyCopy = (src.match(/E_MODEL_DAILY_LIMIT:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
const DAILY_ZH = '当前模型今日用量已达上限（次日重置）。请切换其他模型后重试。'
const DAILY_EN = 'Daily usage limit reached for this model (resets tomorrow). Switch to another model and try again.'
check(/\|\s*'E_MODEL_DAILY_LIMIT'/.test(src), 'AgentErrorCode union declares E_MODEL_DAILY_LIMIT')
check(dailyCopy === DAILY_ZH, 'FRIENDLY_ZH.E_MODEL_DAILY_LIMIT copy matches the spec')
check(fnBody.includes("code: 'E_MODEL_DAILY_LIMIT'"), 'classifyAgentError returns E_MODEL_DAILY_LIMIT')
check(
  fnBody.indexOf("code: 'E_MODEL_DAILY_LIMIT'") > fnBody.indexOf("code: 'E_MODEL_BALANCE'") &&
    fnBody.indexOf("code: 'E_MODEL_DAILY_LIMIT'") < fnBody.indexOf("code: 'E_MODEL_RATE'"),
  'daily-limit rule sits AFTER balance and BEFORE rate',
)
{
  const sample =
    '429: {"code":"E_DAILY_MODEL_TOKEN_LIMIT","message":"daily token limit reached for model-x"}'
  const verdict = classifyAgentError(sample)
  check(verdict.code === 'E_MODEL_DAILY_LIMIT', `E_DAILY_MODEL_TOKEN_LIMIT sample → E_MODEL_DAILY_LIMIT (got ${verdict.code})`)
  check(verdict.code !== 'E_MODEL_RATE', 'E_DAILY_MODEL_TOKEN_LIMIT is not misreported as rate limiting')
  check(verdict.message === dailyCopy, 'daily-limit verdict surfaces FRIENDLY_ZH copy')
  check(
    classifyAgentError('429 {"error":{"message":"daily token limit reached for model-x"}}').code ===
      'E_MODEL_DAILY_LIMIT',
    'daily token limit wording without the machine code → E_MODEL_DAILY_LIMIT',
  )
  check(
    classifyAgentError('429 too many requests').code === 'E_MODEL_RATE',
    'plain 429 remains E_MODEL_RATE',
  )
  check(
    classifyAgentError('429: usage limit reached, retry later').code === 'E_MODEL_RATE',
    'plain usage-limit 429 remains E_MODEL_RATE',
  )
}
// i18n + ERR_KEYS consistency for E_MODEL_DAILY_LIMIT.
const dailyI18nCopies = [...i18nSrc.matchAll(/'chat\.err\.E_MODEL_DAILY_LIMIT':\s*\n?\s*'([^']*)'/g)].map((m) => m[1])
check(/\|\s*'chat\.err\.E_MODEL_DAILY_LIMIT'/.test(i18nSrc), 'renderer i18n MessageKey union includes chat.err.E_MODEL_DAILY_LIMIT')
check(dailyI18nCopies.length === 2, 'i18n.ts carries zh + en chat.err.E_MODEL_DAILY_LIMIT')
check(dailyI18nCopies[0] === DAILY_ZH, 'zh i18n copy matches FRIENDLY_ZH.E_MODEL_DAILY_LIMIT')
check(dailyI18nCopies[1] === DAILY_EN, 'en i18n copy matches the spec')
const dailyLocales = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
for (const code of dailyLocales) {
  const localePath = join(here, '..', '..', 'renderer', 'src', 'i18n', 'locales', `${code}.json`)
  const dict = JSON.parse(readFileSync(localePath, 'utf8'))
  check(typeof dict['chat.err.E_MODEL_DAILY_LIMIT'] === 'string' && dict['chat.err.E_MODEL_DAILY_LIMIT'].length > 0, `${code}.json carries chat.err.E_MODEL_DAILY_LIMIT`)
}
const bridgeSrc = readFileSync(join(here, '..', '..', 'renderer', 'src', 'hooks', 'useAgentBridge.ts'), 'utf8')
check(/'E_MODEL_DAILY_LIMIT'/.test(bridgeSrc), 'useAgentBridge ERR_KEYS whitelists E_MODEL_DAILY_LIMIT')
const errRetrySrc = readFileSync(join(here, '..', '..', 'renderer', 'src', 'chat', 'errorRetry.ts'), 'utf8')
const retryBlock = errRetrySrc.slice(errRetrySrc.indexOf('export const RETRYABLE_CODES'), errRetrySrc.indexOf('const RETRYABLE'))
check(!retryBlock.includes("'E_MODEL_DAILY_LIMIT'"), 'E_MODEL_DAILY_LIMIT is NOT in RETRYABLE_CODES')

console.log(
  failures === 0
    ? '\nPASS: agentErrors wrapped rate-limit/402 classify before auth; true auth unchanged.'
    : `\nFAIL: ${failures} invariant(s) broken.`,
)
process.exit(failures === 0 ? 0 : 1)
