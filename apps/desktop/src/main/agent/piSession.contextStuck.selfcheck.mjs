#!/usr/bin/env node
/**
 * Selfcheck — issue #13 ②③ (pi compaction diagnostics + stuck-context hint).
 *   node apps/desktop/src/main/agent/piSession.contextStuck.selfcheck.mjs
 *
 * ② `compaction_end.errorMessage` (pi 0.80.10 dist/core/agent-session.js:1547 —
 *    `Context overflow recovery failed after one compact-and-retry attempt.`)
 *    was dropped: the host treated compaction_end as a usage event and the user
 *    only ever saw the generic 模型调用失败 / E_MODEL_ERROR. Both seats must read
 *    it, and the wording must classify as E_CONTEXT_OVERFLOW (localized).
 *
 * ③ A single huge message never triggers pi's compaction (its cut point is
 *    `keepRecentTokens`, everything is in the kept window → prepareCompaction →
 *    undefined), so the gauge sits >100% with no signal. Both seats must emit
 *    ONE restrained notice (per 50% band) on a successful run end.
 *
 * Two layers, same shape as agentErrors.selfcheck.mjs:
 *  1. SOURCE assertions — the wiring must exist in BOTH seats and the pure
 *     decision must live in agentErrors.ts (shared, no electron/pi imports).
 *  2. BEHAVIOR on a JS replica whose two numeric constants + the overflow regex
 *     are read from the source, so the replica cannot silently drift.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')

const errorsSrc = read('agentErrors.ts')
const hostSrc = read('piSession.ts')
const workerSrc = read('sandbox/agentWorker.ts')
const i18nSrc = read('../../renderer/src/i18n/i18n.ts')
const bridgeSrc = read('../../renderer/src/hooks/useAgentBridge.ts')

let failures = 0
const check = (cond, label) => {
  if (cond) console.log('  ok -', label)
  else {
    failures++
    console.error('  FAIL-', label)
  }
}
/** Slice from a marker forward; throws (FAIL) when the marker is gone. */
const sliceFrom = (src, marker, len = 900) => {
  const i = src.indexOf(marker)
  if (i < 0) return ''
  return src.slice(i, i + len)
}

// ════════════════════════════════════════════════════════════════════════════
// 1. SOURCE — the shared pure decision lives in agentErrors.ts
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── shared pure functions (agentErrors.ts) ──')
check(errorsSrc.includes('export function shouldWarnContextStuck('), 'shouldWarnContextStuck is exported')
check(errorsSrc.includes('export function contextStuckWarnBucket('), 'contextStuckWarnBucket is exported')
check(errorsSrc.includes('export const CONTEXT_STUCK_PERCENT = 100'), 'threshold constant = 100')
check(errorsSrc.includes('export const CONTEXT_STUCK_BUCKET_PERCENT = 50'), 'bucket constant = 50')
check(
  errorsSrc.includes('export const CONTEXT_STUCK_DIAG_PHASE') && !errorsSrc.includes('CONTEXT_STUCK_NOTICE'),
  'no user-visible notice constant any more — a diag phase constant instead',
)
check(
  errorsSrc.includes('if (compactedThisRun) return false') &&
    errorsSrc.includes('percent < CONTEXT_STUCK_PERCENT'),
  'decision rejects compacted runs and <100% usage',
)
check(
  errorsSrc.includes('bucket !== lastWarnedBucket'),
  'decision throttles on the previous recorded bucket (no per-run noise)',
)
// The old notice was the jargon sentence the product decision removes: the
// HOST copy map (user-facing) may no longer advise switching models or starting
// a new task. Doc comments quoting the removed text are outside this slice.
const userCopySlice = errorsSrc.slice(
  errorsSrc.indexOf('const FRIENDLY_ZH'),
  errorsSrc.indexOf('export function classifyAgentError'),
)
const hostOverflowCopy = /E_CONTEXT_OVERFLOW:\s*\n?\s*'([^']*)'/.exec(userCopySlice)?.[1] ?? ''
check(
  hostOverflowCopy === '本轮内容较多，已自动精简后重试，仍未成功。',
  'E_CONTEXT_OVERFLOW host copy is the neutral retry sentence',
)
check(
  !/窗口|新开|更大|larger-context|context window|switch to/i.test(hostOverflowCopy),
  'host copy carries no jargon and no "switch model / new task" advice',
)

// ════════════════════════════════════════════════════════════════════════════
// 2. SOURCE — ② both seats read compaction_end.errorMessage
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ② compaction_end.errorMessage (both seats) ──')
for (const [name, src, ev] of [
  ['piSession.ts', hostSrc, 'event'],
  ['agentWorker.ts', workerSrc, 'e'],
]) {
  const branch = sliceFrom(src, `${ev}.type === 'compaction_end'`, 900)
  check(branch.length > 0, `${name}: compaction_end branch present`)
  check(branch.includes(`${ev}.errorMessage`), `${name}: reads ${ev}.errorMessage`)
  check(branch.includes(`!${ev}.aborted`), `${name}: guards !aborted (a user stop is not an error)`)
  check(branch.includes('lastErrorMessage ='), `${name}: records it as the run error text`)
  // Must NOT flip the run to error here: an aborted/successful end has no
  // errorMessage, but flipping lastStopReason would be the fragile way to do it.
  check(
    !branch.includes('lastStopReason = ') && !branch.includes('lastStopReason='),
    `${name}: does not set lastStopReason in the compaction_end branch`,
  )
}
// The recorded text must classify as the dedicated, actionable code.
check(
  errorsSrc.includes("code: 'E_CONTEXT_OVERFLOW'") && errorsSrc.includes('E_CONTEXT_OVERFLOW:'),
  'agentErrors: E_CONTEXT_OVERFLOW rule + zh copy exist',
)
check(
  /context overflow\|overflow recovery\|larger-context\|maximum context/.test(errorsSrc),
  'agentErrors: overflow regex covers pi’s wording',
)

// ════════════════════════════════════════════════════════════════════════════
// 3. SOURCE — ③ both seats emit the stuck-context notice on a successful end
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ③ stuck-context notice (both seats) ──')
for (const [name, src, ev] of [
  ['piSession.ts', hostSrc, 'event'],
  ['agentWorker.ts', workerSrc, 'e'],
]) {
  check(
    src.includes('const contextStuckWarnedBucket = new Map<string, number>()'),
    `${name}: per-session warned-bucket map at module scope`,
  )
  check(src.includes('let compactedThisRun = false'), `${name}: per-run compacted flag`)
  const start = sliceFrom(src, `${ev}.type === 'compaction_start'`, 200)
  check(start.includes('compactedThisRun = true'), `${name}: compaction_start sets the flag`)
  const end = sliceFrom(src, `${ev}.type === 'compaction_end'`, 900)
  check(end.includes('compactedThisRun = true'), `${name}: a successful end (result) sets the flag`)
  // The done-path hint block.
  const hint = sliceFrom(src, 'shouldWarnContextStuck(stuckUsage, compactedThisRun', 500)
  check(hint.length > 0, `${name}: done path calls shouldWarnContextStuck(usage, compactedThisRun, …)`)
  // The done-path signal is DIAG ONLY now: the pre-send slim handles the user
  // side silently, so no assistant_text notice / jargon sentence may exist.
  check(
    src.includes('contextStuckWarnBucket(stuckUsage)') &&
      src.includes('CONTEXT_STUCK_DIAG_PHASE') &&
      !src.includes('CONTEXT_STUCK_NOTICE'),
    `${name}: records a DIAG-only stuck signal (no user-visible notice)`,
  )
  check(
    src.includes('contextStuckWarnedBucket.set(sessionId, stuckBucket') &&
      src.includes('contextStuckWarnedBucket.get(sessionId)'),
    `${name}: records the warned bucket and reads it back`,
  )
  check(
    src.includes('contextStuckWarnedBucket.delete(sessionId)'),
    `${name}: <100% clears the record so a later stuck state warns again`,
  )
}
// The hint must sit on the SUCCESS end (after the terminal error branches).
check(
  hostSrc.indexOf('shouldWarnContextStuck(stuckUsage, compactedThisRun') >
    hostSrc.indexOf("if (lastStopReason === 'error')"),
  'piSession: hint is emitted on the done path, not the error path',
)

// ════════════════════════════════════════════════════════════════════════════
// 4. SOURCE — E_CONTEXT_OVERFLOW is localized everywhere the mechanism requires
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── E_CONTEXT_OVERFLOW localization ──')
const zhCopy = [...i18nSrc.matchAll(/'chat\.err\.E_CONTEXT_OVERFLOW':\s*\n?\s*'([^']*)'/g)].map((m) => m[1])
check(zhCopy.length === 2, `i18n.ts has zh + en copies (got ${zhCopy.length})`)
check(
  zhCopy[0] === '本轮内容较多，已自动精简后重试，仍未成功。',
  'zh copy is the neutral "already slimmed + retried" sentence',
)
check(
  /automatically trimmed and retried/.test(zhCopy[1] ?? ''),
  'en copy is the neutral "already slimmed + retried" sentence',
)
check(
  !/上下文已超出|模型窗口|context window|larger-context|new task/.test(zhCopy.join(' ')),
  'the terminal copy carries no jargon (window/model-switch advice removed)',
)
check(bridgeSrc.includes("'E_CONTEXT_OVERFLOW'"), 'renderer ERR_KEYS whitelists the code')
// Every shipped language pack must carry the NEW neutral sentence, not the old
// jargon one (the mechanism is identical in all locales).
const OLD_JARGON = {
  es: 'El contexto superó la ventana del modelo',
  ja: 'コンテキストがモデルのウィンドウを超え',
  ko: '컨텍스트가 모델 창을 초과했고',
  ru: 'Контекст превысил окно модели',
  vi: 'Ngữ cảnh đã vượt cửa sổ của model',
  'zh-hant': '上下文已超出模型視窗',
  ar: 'تجاوز السياق نافذة النموذج',
}
for (const code of ['es', 'ja', 'ko', 'ru', 'vi', 'zh-hant', 'ar']) {
  const pack = JSON.parse(read(`../../../resources/plugins/locale-${code}/hostLocales.json`))
  const v = pack[code]?.['chat.err.E_CONTEXT_OVERFLOW']
  check(
    typeof v === 'string' && v.length > 0 && !v.includes(OLD_JARGON[code]),
    `locale-${code} carries the new neutral copy (old jargon gone)`,
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 5. BEHAVIOR replica — constants/regex read from the source (drift guard)
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── behavior: shouldWarnContextStuck truth table ──')
const THRESHOLD = Number(/export const CONTEXT_STUCK_PERCENT = (\d+)/.exec(errorsSrc)[1])
const BUCKET = Number(/export const CONTEXT_STUCK_BUCKET_PERCENT = (\d+)/.exec(errorsSrc)[1])
check(THRESHOLD === 100 && BUCKET === 50, 'replica constants read from source')

const pct = (u) => {
  if (!u) return null
  if (typeof u.percent === 'number' && Number.isFinite(u.percent)) return u.percent
  if (typeof u.tokens === 'number' && Number.isFinite(u.tokens) && u.contextWindow > 0) {
    return (u.tokens / u.contextWindow) * 100
  }
  return null
}
const replicaBucket = (u) => {
  const p = pct(u)
  if (p === null || p < THRESHOLD) return null
  return Math.floor(p / BUCKET)
}
const replicaShould = (u, compacted, last) => {
  if (compacted) return false
  const b = replicaBucket(u)
  if (b === null) return false
  return b !== last
}

const win = (tokens, window) => ({ tokens, contextWindow: window, percent: (tokens / window) * 100 })

// The real-machine measurement: window 20000, one 46KB message → 26668 tokens.
check(replicaBucket(win(26668, 20000)) === 2, '133.34% falls in bucket 2')
check(replicaShould(win(26668, 20000), false) === true, '133% + no compaction → warn (first)')
check(replicaShould(win(26668, 20000), false, 2) === false, 'same bucket already warned → stay quiet')
check(replicaShould(win(32000, 20000), false, 2) === true, 'crossing to 160% (bucket 3) warns again')
check(replicaShould(win(26668, 20000), true) === false, 'compacted this run → never warn')
check(replicaShould(null, false) === false, 'unknown usage → never warn')
check(replicaShould(win(19999, 20000), false) === false, '99.995% → no warn')
check(replicaShould(win(20000, 20000), false) === true, 'exactly 100% → warn')
check(replicaBucket(win(1000, 20000)) === null, '<100% → no bucket (caller clears its record)')
// percent missing → tokens/window fallback; window unknown → no decision.
check(
  replicaShould({ tokens: 26668, contextWindow: 20000, percent: null }, false) === true,
  'percent null falls back to tokens/window',
)
check(
  replicaShould({ tokens: 26668, contextWindow: 0, percent: null }, false) === false,
  'unknown window (0) → never warn',
)

// The classification the terminal error now runs on (issue #13 ②): pi's exact
// 0.80.10 wording must map to E_CONTEXT_OVERFLOW, and a plain provider error
// must still fall through to E_MODEL_ERROR.
const OVERFLOW_RE = /context overflow|overflow recovery|larger-context|maximum context|context (length|window)|reduce.{0,12}context|too many tokens/i
const overflowReplica = (msg) => (OVERFLOW_RE.test(msg) ? 'E_CONTEXT_OVERFLOW' : 'E_MODEL_ERROR')
const piText =
  'Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.'
check(overflowReplica(piText) === 'E_CONTEXT_OVERFLOW', 'pi 0.80.10 overflow text → E_CONTEXT_OVERFLOW')
check(
  overflowReplica("This model's maximum context length is 20000 tokens") === 'E_CONTEXT_OVERFLOW',
  'raw provider "maximum context length" → E_CONTEXT_OVERFLOW',
)
check(overflowReplica('模型调用失败') === 'E_MODEL_ERROR', 'unrelated failure stays E_MODEL_ERROR')

console.log(
  failures === 0
    ? '\nPASS: ② compaction_end.errorMessage surfaces as E_CONTEXT_OVERFLOW; ③ the stuck-context signal is diag-only (both seats).'
    : `\nFAIL: ${failures} invariant(s) broken.`,
)
process.exit(failures === 0 ? 0 : 1)
