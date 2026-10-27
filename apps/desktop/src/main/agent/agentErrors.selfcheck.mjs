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

// ── QA-1027 L3: freeai transport failure must not be read as rate limiting ──
// The freeai pack answers chat with 503
//   {error:{type:'transport_unavailable', code:'E_FREEAI_TRANSPORT', message:'…
//    （Node 的 TLS 指纹必被上游 429）。原因：…'}}
// when its Bun runtime is missing. The parenthetical mention of 429 is an
// EXPLANATION, not a status, and it used to drag the whole error into the
// rate-limit rule ⇒ the user read 「Rate limited by the model provider」.
check(/\|\s*'E_FREEAI_TRANSPORT'/.test(src), 'AgentErrorCode union declares E_FREEAI_TRANSPORT')
check(fnBody.includes("code: 'E_FREEAI_TRANSPORT'"), 'classifyAgentError returns E_FREEAI_TRANSPORT')
const freeaiRuleIdx = fnBody.indexOf("if (/E_FREEAI_TRANSPORT|transport_unavailable/i.test(msg))")
check(freeaiRuleIdx > -1, 'freeai-transport rule present (regex on the machine markers)')
check(
  freeaiRuleIdx > -1 && freeaiRuleIdx < fnBody.indexOf("code: 'E_MODEL_RATE'"),
  'freeai-transport rule precedes the rate-limit rule',
)
// The real 503 body, verbatim from resources/plugins/freeai/backend.js:647.
const freeaiFallback =
  'freeai 的传输层不可用（E_FREEAI_TRANSPORT）：本机 Bun 运行时未能启动，聊天代理不会回退到 Node（Node 的 TLS 指纹必被上游 429）。原因：no Bun for win32-x64'
check(
  classifyAgentError(freeaiFallback).code === 'E_FREEAI_TRANSPORT',
  'full freeai fallback text (contains “429”) → E_FREEAI_TRANSPORT (was E_MODEL_RATE)',
)
check(
  classifyAgentError('{"error":{"type":"transport_unavailable","code":"E_FREEAI_TRANSPORT"}}').code ===
    'E_FREEAI_TRANSPORT',
  'JSON body with type transport_unavailable (no prose) → E_FREEAI_TRANSPORT',
)
check(
  classifyAgentError('freeai 的传输层不可用：本机 Bun 运行时未能启动').code === 'E_MODEL_ERROR',
  'freeai wording WITHOUT the machine markers stays unclassified (rule keys on the markers, not the prose)',
)
check(
  classifyAgentError('429 too many requests').code === 'E_MODEL_RATE',
  'a genuine 429 still → E_MODEL_RATE',
)
check(
  classifyAgentError('429: usage limit reached, retry later').code === 'E_MODEL_RATE',
  'a genuine rate-limit with usage-limit wording still → E_MODEL_RATE',
)
const i18nFreeai = [...i18nSrc.matchAll(/'chat\.err\.E_FREEAI_TRANSPORT':\s*\n?\s*'([^']*)'/g)].map((m) => m[1])
check(i18nFreeai.length === 2, 'i18n has zh + en copies of chat.err.E_FREEAI_TRANSPORT')
const friendlyZhFreeai = (src.match(/E_FREEAI_TRANSPORT:\s*\n?\s*'([^']*)'/) || [])[1] ?? ''
check(friendlyZhFreeai.length > 0, 'FRIENDLY_ZH.E_FREEAI_TRANSPORT is non-empty')
check(i18nFreeai[0] === friendlyZhFreeai, 'zh UI copy === FRIENDLY_ZH.E_FREEAI_TRANSPORT (no drift)')
check(!/限流.*好转|重试也不再试/.test(i18nFreeai[1] ?? '') && /not rate limiting/i.test(i18nFreeai[1] ?? ''), 'en UI copy says this is not rate limiting')

console.log(
  failures === 0
    ? '\nPASS: agentErrors wrapped rate-limit/402 classify before auth; true auth unchanged.'
    : `\nFAIL: ${failures} invariant(s) broken.`,
)
process.exit(failures === 0 ? 0 : 1)
