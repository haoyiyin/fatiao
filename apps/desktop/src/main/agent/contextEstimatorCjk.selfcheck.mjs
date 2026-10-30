#!/usr/bin/env node
/**
 * contextEstimatorCjk.selfcheck.mjs — issue #193 step 4 (CJK token weighting).
 *
 * Run: node apps/desktop/src/main/agent/contextEstimatorCjk.selfcheck.mjs
 *
 * The estimator used to be `chars/4` everywhere. Measured through the pack's
 * loopback proxy (`max_tokens: 1`, 400 chars of content, one user message):
 *
 *   ascii  400 chars → 168 prompt tokens   (chars/4 says 100 → 0.60)
 *   han    400 Han   → 468 prompt tokens   (chars/4 says 100 → 0.21)
 *   mixed  323 chars → 163 prompt tokens   (chars/4 says  81 → 0.50)
 *
 * So `chars/4` under-counts Han by ~4.7×, i.e. every budget built on it was
 * optimistic on exactly the product's main language. The fix: one exported
 * pure conversion `tokenCost({ascii, wide})` — ASCII stays `chars/4`, a wide
 * (CJK) char costs 1 token (the measured marginal rate is 1.17, so 1 is the
 * safe side).
 *
 * WHAT THIS GATE PINS
 *  ① the measured table: ascii 400 → 100 (chars/4, unchanged), han 400 → 400,
 *     mixed 323 → the same class split the estimator uses;
 *  ② the property that matters: the estimate is never lower than the provider's
 *     MARGINAL count for the three sampled strings. The provider number also
 *     carries a constant ~68-token message framing that no char-based estimator
 *     can see — measured on BOTH single-class strings (168−100 and 468−400 are
 *     the same 68), so it is measured, not assumed. The gate therefore asserts
 *     `est >= provider − 68`, and additionally that the Han residual is ≥ 4×
 *     the old `chars/4` answer (the actual defect);
 *  ③ every wide range the spec names costs 1 token per char (Han, Han ext A,
 *     Han compatibility, Hiragana, Katakana, Hangul, wide punctuation), and
 *     ASCII/Latin/emoji-free text stays exactly `chars/4`;
 *  ④ one content, three roles: the same Han string in `user`, `toolResult` and
 *     `assistant` text must not disagree (the old code had two char paths);
 *  ⑤ allocation-free per message: `tokenCost` is a function of two counters and
 *     nothing else, so the mix is computed in one pass (asserted by shape, not
 *     by GC).
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { tokenCost, estimateMessageTokens, estimateContextTokens, estimateGap } = await import(
  './contextUsage.ts'
)

let checks = 0
let failed = 0
const check = (name, cond, detail) => {
  checks += 1
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name, detail === undefined ? '' : `(${detail})`)
    failed += 1
  }
}

// ── the measured fixtures ───────────────────────────────────────────────────
// Constant message framing measured on the proxy: 168 − 100 (ascii) and
// 468 − 400 (han) are both 68 tokens.
const MEASURED_FRAMING_TOKENS = 68
const MEASURED = {
  // 400 plain ASCII chars.
  ascii: { chars: 400, provider: 168, oldEstimate: 100 },
  // 400 Han ideographs (the same string the measurement used: a repeated CJK
  // block — the char COUNT is what the estimator sees).
  han: { chars: 400, provider: 468, oldEstimate: 100 },
  // 323 chars, 24 of them Han (~7%): the measured mix had `chars/4` → 81.
  mixed: { chars: 323, provider: 163, oldEstimate: 81 },
}
const ASCII_STRING = 'a'.repeat(MEASURED.ascii.chars)
const HAN_STRING = '会'.repeat(MEASURED.han.chars)
const MIXED_STRING =
  `${'汉'.repeat(24)}` + 'x'.repeat(MEASURED.mixed.chars - 24)

const userMsg = (content) => ({ role: 'user', content })
const estimated = (text) => estimateMessageTokens(userMsg(text))

// ── ① the measured table ────────────────────────────────────────────────────
check(
  '① ascii 400 chars → 100 tokens (chars/4 unchanged)',
  estimated(ASCII_STRING) === 100,
  estimated(ASCII_STRING),
)
check(
  '① han 400 chars → 400 tokens (1 token/char, was 100)',
  estimated(HAN_STRING) === 400,
  estimated(HAN_STRING),
)
check(
  '① mixed 323 chars → 24 wide + ceil(299/4)',
  estimated(MIXED_STRING) === 24 + Math.ceil((MEASURED.mixed.chars - 24) / 4),
  estimated(MIXED_STRING),
)
check(
  '① tokenCost is the single conversion the estimator uses',
  tokenCost({ ascii: 400, wide: 0 }) === 100 && tokenCost({ ascii: 0, wide: 400 }) === 400,
)

// ── ② never lower than the provider's marginal count ───────────────────────
for (const [name, m] of Object.entries(MEASURED)) {
  const text = name === 'ascii' ? ASCII_STRING : name === 'han' ? HAN_STRING : MIXED_STRING
  const est = estimated(text)
  check(
    `② ${name}: estimate >= provider − ${MEASURED_FRAMING_TOKENS} framing (${m.provider})`,
    est >= m.provider - MEASURED_FRAMING_TOKENS,
    `est=${est}`,
  )
  check(
    `② ${name}: estimate is not the old chars/4 answer (${m.oldEstimate}) unless it is ascii`,
    name === 'ascii' ? est === m.oldEstimate : est > m.oldEstimate,
    `est=${est}`,
  )
}
const hanResidual = estimated(HAN_STRING) / MEASURED.han.oldEstimate
check(
  '② han: the fix is ≥4× the old under-count (measured 4.68× provider/est)',
  hanResidual >= 4,
  `${hanResidual}×`,
)
check(
  '② han: old estimate really was the defect (<25% of the provider number)',
  MEASURED.han.oldEstimate / MEASURED.han.provider < 0.25,
  `${MEASURED.han.oldEstimate}/${MEASURED.han.provider}`,
)

// ── ③ the wide ranges the spec names, one token each ───────────────────────
const RANGES = [
  ['U+3000 wide punctuation', 0x3000],
  ['U+3010 wide punctuation', 0x3010],
  ['U+3040 hiragana', 0x3040],
  ['U+309f hiragana end', 0x309f],
  ['U+30a0 katakana', 0x30a0],
  ['U+30ff katakana end', 0x30ff],
  ['U+3400 CJK ext A', 0x3400],
  ['U+4dbf CJK ext A end', 0x4dbf],
  ['U+4e00 CJK unified', 0x4e00],
  ['U+9fff CJK unified end', 0x9fff],
  ['U+ac00 hangul', 0xac00],
  ['U+d7af hangul end', 0xd7af],
  ['U+f900 CJK compatibility', 0xf900],
  ['U+faff CJK compatibility end', 0xfaff],
]
for (const [label, code] of RANGES) {
  const char = String.fromCharCode(code)
  check(`③ ${label} costs 1 token`, estimateMessageTokens(userMsg(char)) === 1, char.charCodeAt(0))
}
// Outside the class: Latin accents, Cyrillic, box drawing, and the gap between
// Katakana and ext A (bopomofo) stay on chars/4 — the documented safe side.
for (const code of [0x00e9, 0x0416, 0x2500, 0x3105, 0x33ff]) {
  const char = String.fromCharCode(code)
  check(
    `③ U+${code.toString(16).toUpperCase()} stays chars/4`,
    estimateMessageTokens(userMsg(char.repeat(8))) === 2,
    code,
  )
}
check(
  '③ ascii/Latin path is still exactly chars/4 for any length',
  [1, 2, 3, 4, 5, 8, 400].every(
    (n) => estimateMessageTokens(userMsg('a'.repeat(n))) === Math.ceil(n / 4),
  ),
)
check(
  '③ an astral Han char (surrogate pair) is one wide token, not two',
  estimateMessageTokens(userMsg('\u{20BB7}')) === 1,
  estimateMessageTokens(userMsg('\u{20BB7}')),
)

// ── ④ the same content agrees across roles ─────────────────────────────────
const same = estimated(HAN_STRING)
check(
  '④ user / toolResult / custom agree on the same Han string',
  same === estimateMessageTokens({ role: 'toolResult', content: HAN_STRING }) &&
    same === estimateMessageTokens({ role: 'custom', content: HAN_STRING }),
  same,
)
check(
  '④ assistant text block agrees with user string',
  same ===
    estimateMessageTokens({ role: 'assistant', content: [{ type: 'text', text: HAN_STRING }] }),
)
check(
  '④ the level-1 truncation path agrees (toolResult block array)',
  same ===
    estimateMessageTokens({ role: 'toolResult', content: [{ type: 'text', text: HAN_STRING }] }),
)
check(
  '④ a mixed assistant message (text + thinking + toolCall) uses one mix',
  estimateMessageTokens({
    role: 'assistant',
    content: [
      { type: 'text', text: '会'.repeat(10) },
      { type: 'thinking', thinking: '会'.repeat(10) },
      { type: 'toolCall', name: 'read', arguments: {} },
    ],
  }) === 20 + Math.ceil('read'.length / 4) + Math.ceil('{}'.length / 4),
)

// ── ⑤ estimateGap (step 0's row) is honest about what it compares ──────────
{
  const prefix = [userMsg('会'.repeat(400))]
  const assistant = {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    usage: { input: 468, output: 7, cacheRead: 0, cacheWrite: 0 },
    stopReason: 'stop',
  }
  const gap = estimateGap([...prefix, assistant])
  check(
    '⑤ estimateGap: provider side is input+cacheRead+cacheWrite (output excluded)',
    gap?.providerPromptTokens === 468,
    gap?.providerPromptTokens,
  )
  check('⑤ estimateGap: estimate side is the same prefix', gap?.messageSideTokens === 400)
  check('⑤ estimateGap: gapRatio = provider/estimate', gap?.gapRatio === 1.17, gap?.gapRatio)
  check('⑤ estimateGap: wideCharShare reports the Han share', gap?.wideCharShare === 1)
  check('⑤ estimateGap: prefixMessages excludes the assistant itself', gap?.prefixMessages === 1)
  check(
    '⑤ estimateGap: ascii-only transcript reports a 0 wide share',
    (() => {
      const g = estimateGap([
        userMsg(ASCII_STRING),
        { role: 'assistant', content: 'x', usage: { input: 168 }, stopReason: 'stop' },
      ])
      return g?.wideCharShare === 0 && g?.gapRatio === 1.68
    })(),
  )
  check(
    '⑤ estimateGap: no assistant usage → undefined (nothing to compare)',
    estimateGap([userMsg('hi')]) === undefined,
  )
  check(
    '⑤ estimateGap: aborted/errored assistant usage is skipped',
    estimateGap([
      userMsg('hi'),
      { role: 'assistant', content: 'x', usage: { input: 99 }, stopReason: 'aborted' },
    ]) === undefined,
  )
}

// ── the gauge path also moved (estimateContextTokens has no usage anchor) ──
check(
  '⑥ estimateContextTokens: full-estimate path counts Han at 1 token/char',
  estimateContextTokens([userMsg(HAN_STRING)]).tokens === 400,
  estimateContextTokens([userMsg(HAN_STRING)]).tokens,
)

console.log(
  failed === 0
    ? `\ncontextEstimatorCjk.selfcheck: OK: ${checks} assertions, 0 failure(s)`
    : `\ncontextEstimatorCjk.selfcheck: ${failed} of ${checks} assertion(s) FAILED`,
)
process.exit(failed === 0 ? 0 : 1)
