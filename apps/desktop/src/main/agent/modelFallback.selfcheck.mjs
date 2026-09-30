#!/usr/bin/env node
/**
 * modelFallback.selfcheck.mjs — run:
 *   node apps/desktop/src/main/agent/modelFallback.selfcheck.mjs
 *
 * Locks the "run this turn on a larger-window model of the SAME provider" seam:
 *
 *   ① SELECTOR (`pickLargerWindowModel`) — same provider only; strictly larger
 *      window (`>`, never `>=`); must hold `requiredTokens`; among the viable
 *      candidates the SMALLEST window wins; equal windows break on the model id
 *      so the answer is order-independent; the current model is never a
 *      candidate; a missing/non-numeric/≤ 0 window never participates; no
 *      candidate → null; garbage input → null (never a throw).
 *   ② MINIMAL PAYLOAD — system prompt + tool declarations (chars/4) + the LAST
 *      user message + retry headroom; an unknown window is never "too small".
 *   ③ ROWS (`collectModelWindowRows`) — auth-gated, retired-id filtered, never
 *      throws on a broken registry.
 *   ④ WIRING — BOTH seats call the selector, measure the minimal payload, keep
 *      the untouched overflow classification, switch for this attempt only, at
 *      most once per run, record the model that REALLY ran, and emit ONE
 *      user-visible line whose copy is an i18n KEY (zh/en + the 7 packs).
 *
 * Reverse-verification (each mutation was run once, expected to FAIL, then
 * restored byte-identically — see the task report):
 *   · `window <= currentWindow` → `window < currentWindow` (i.e. an equal window
 *     becomes acceptable) reddens "equal window is not a candidate";
 *   · dropping the `providerId` guard reddens the cross-provider case.
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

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

const {
  MODEL_SWITCHED_NOTICE_KEY,
  MODEL_FALLBACK_PHASE,
  MINIMAL_PAYLOAD_RESERVE_TOKENS,
  pickLargerWindowModel,
  minimalPayloadTokens,
  minimalPayloadExceedsWindow,
  lastUserMessageTokens,
  collectModelWindowRows,
} = await import('./modelFallback.ts')
const { AGGRESSIVE_RESERVE_TOKENS } = await import('./contextSlim.ts')

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')
const fbSrc = read('modelFallback.ts')
const hostSrc = read('piSession.ts')
const workerSrc = read('sandbox/agentWorker.ts')
const typesSrc = read('types.ts')
const bridgeSrc = read('../../renderer/src/hooks/useAgentBridge.ts')
const i18nSrc = read('../../renderer/src/i18n/i18n.ts')
const errorsSrc = read('agentErrors.ts')

let checks = 0
let failed = 0
const check = (name, cond) => {
  checks += 1
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failed += 1
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ════════════════════════════════════════════════════════════════════════════
// ① SELECTOR
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ① pickLargerWindowModel ──')

const row = (providerId, modelId, contextWindow) => ({ providerId, modelId, contextWindow })
const q = (extra = {}) => ({ providerId: 'p1', modelId: 'small', requiredTokens: 100, ...extra })

// baseline candidate set: same provider, three larger windows, one smaller.
const rows = [
  row('p1', 'small', 8000),
  row('p1', 'mid', 32000),
  row('p1', 'big', 200000),
  row('p1', 'tiny', 4000),
]
check('picks the SMALLEST viable larger window', pickLargerWindowModel(rows, q())?.modelId === 'mid')
check(
  'requiredTokens rules out a larger-but-too-small model',
  pickLargerWindowModel(rows, q({ requiredTokens: 100000 }))?.modelId === 'big',
)
check('no candidate can hold requiredTokens → null', pickLargerWindowModel(rows, q({ requiredTokens: 500000 })) === null)
check('a window equal to the current one is NEVER a candidate', pickLargerWindowModel([row('p1', 'twin', 8000)], q({ currentWindow: 8000 })) === null)
check(
  'strictly larger by ONE token is already enough',
  pickLargerWindowModel([row('p1', 'small', 8000), row('p1', 'plus1', 8001)], q())?.modelId === 'plus1',
)
check(
  'a smaller window is never chosen',
  pickLargerWindowModel([row('p1', 'small', 8000), row('p1', 'tiny', 4000)], q()) === null,
)

// (1) same provider only
const crossProvider = [
  row('p2', 'huge', 400000),
  row('p1', 'small', 8000),
  row('p1', 'mid', 32000),
]
check('cross-provider models are never selected', pickLargerWindowModel(crossProvider, q())?.providerId === 'p1')
check(
  'cross-provider ONLY → null (never silently change account/key)',
  pickLargerWindowModel([row('p2', 'huge', 400000)], q({ currentWindow: 8000 })) === null,
)

// (4) the current model itself is excluded, even with a stale/bigger own row
const selfRow = [row('p1', 'small', 999999), row('p1', 'mid', 32000)]
check(
  'the current model is excluded even when its own row looks bigger',
  pickLargerWindowModel(selfRow, q({ currentWindow: 8000 }))?.modelId === 'mid',
)

// (5) unusable windows never participate
const badWindows = [
  row('p1', 'noWindow', undefined),
  row('p1', 'zero', 0),
  row('p1', 'negative', -5),
  row('p1', 'nan', NaN),
  row('p1', 'infinity', Infinity),
  row('p1', 'string', '200000'),
]
check('missing/non-numeric/≤ 0 windows are never candidates', pickLargerWindowModel(badWindows, q({ currentWindow: 8000 })) === null)
check(
  'a garbage row among good ones does not block the answer',
  pickLargerWindowModel([...badWindows, row('p1', 'mid', 32000)], q({ currentWindow: 8000 }))?.modelId === 'mid',
)

// (3) determinism: input order must not matter (ties → modelId ascending)
const tie = [
  row('p1', 'small', 8000),
  row('p1', 'zeta', 32000),
  row('p1', 'alpha', 32000),
  row('p1', 'mid', 32000),
]
check('equal windows break on the model id (lexicographic)', pickLargerWindowModel(tie, q())?.modelId === 'alpha')
check(
  'the answer is independent of the row order',
  eq(pickLargerWindowModel(tie, q()), pickLargerWindowModel([...tie].reverse(), q())) &&
    eq(
      pickLargerWindowModel(rows, q()),
      pickLargerWindowModel([...rows].reverse(), q()),
    ),
)
const once = pickLargerWindowModel(rows, q())
check('same input twice → identical output', eq(once, pickLargerWindowModel(rows, q())))
check('the input row object is not mutated / not the same reference', once !== rows[1] && eq(rows[1], row('p1', 'mid', 32000)))

// (7) current window: live value wins; else the current model's own row
check(
  'the LIVE currentWindow wins over the current model row',
  pickLargerWindowModel([row('p1', 'small', 1000), row('p1', 'mid', 32000)], q({ currentWindow: 64000 })) === null,
)
check(
  'the current model row supplies the window when no live value is given',
  pickLargerWindowModel([row('p1', 'small', 8000), row('p1', 'mid', 32000)], q())?.modelId === 'mid',
)
check(
  'unknown current window (no live value, no usable row) → null',
  pickLargerWindowModel([row('p1', 'mid', 32000)], q()) === null,
)
check(
  'an unusable live currentWindow falls back to the row',
  pickLargerWindowModel([row('p1', 'mid', 32000), row('p1', 'small', 8000)], q({ currentWindow: 0 }))?.modelId === 'mid',
)

// garbage in → null out (never a throw)
check('rows = null → null', pickLargerWindowModel(null, q()) === null)
check('rows = undefined → null', pickLargerWindowModel(undefined, q()) === null)
check('rows = {} (not an array) → null', pickLargerWindowModel({}, q()) === null)
check('query = null → null', pickLargerWindowModel(rows, null) === null)
check('empty modelId → null', pickLargerWindowModel(rows, { providerId: 'p1', modelId: '', requiredTokens: 1 }) === null)
check('non-finite requiredTokens → null', pickLargerWindowModel(rows, q({ requiredTokens: NaN })) === null)
check('never throws on hostile rows', (() => {
  try {
    pickLargerWindowModel([null, 4, 'x', row('p1', 'ok', 64000)], q())
    return true
  } catch {
    return false
  }
})())

// purity: the selector body carries no I/O, clock or randomness
const pickBody = fbSrc.slice(
  fbSrc.indexOf('export function pickLargerWindowModel('),
  fbSrc.indexOf('/** Input of the "smallest possible request" estimate. */'),
)
check('selector body is pure (no fs / await / clock / randomness)', pickBody.length > 0 && !/\bawait\b|readFileSync|node:fs|Date\.now|Math\.random|new Date/.test(pickBody))
check('selector is exported from a module-level (non-class) function', /export function pickLargerWindowModel\(/.test(fbSrc))

// ════════════════════════════════════════════════════════════════════════════
// ② MINIMAL PAYLOAD
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ② smallest possible request ──')

const userMsg = (chars) => ({ role: 'user', content: 'x'.repeat(chars) })
const toolMsg = (chars) => ({ role: 'toolResult', toolCallId: 't', content: 'y'.repeat(chars) })

check('reserve default is the aggressive retry headroom', MINIMAL_PAYLOAD_RESERVE_TOKENS === AGGRESSIVE_RESERVE_TOKENS && MINIMAL_PAYLOAD_RESERVE_TOKENS === 512)
check('only the LAST user message counts (older turns are droppable)', lastUserMessageTokens([userMsg(4000), toolMsg(40000), userMsg(40)]) === 10)
check('no user message → 0 pinned tokens', lastUserMessageTokens([toolMsg(400)]) === 0)
check('non-array messages → 0', lastUserMessageTokens(undefined) === 0 && lastUserMessageTokens('x') === 0)
const minimal = minimalPayloadTokens([userMsg(4000), userMsg(40)], { systemPromptChars: 4000 })
check('payload = ceil(chars/4) + last user message + reserve', minimal === 1000 + 10 + MINIMAL_PAYLOAD_RESERVE_TOKENS)
check(
  'an explicit reserve replaces the default',
  minimalPayloadTokens([userMsg(40)], { systemPromptChars: 4000, reserveTokens: 0 }) === 1000 + 10,
)
check('garbage input → still a number (never a throw)', Number.isFinite(minimalPayloadTokens(null, null)))
check('the system side alone counts when there is no user turn', minimalPayloadTokens([], { systemPromptChars: 400 }) === 100 + MINIMAL_PAYLOAD_RESERVE_TOKENS)

// the trigger itself
const payload = Array.from({ length: 40 }, () => userMsg(400)) // last = 100 tokens
const systemPromptChars = 4000 // → 1000 tokens
const need = minimalPayloadTokens(payload, { systemPromptChars })
check('exactly-fits window → false (it CAN still fit)', minimalPayloadExceedsWindow(payload, { window: need, systemPromptChars }) === false)
check('one token short → true (nothing can be slimmed further)', minimalPayloadExceedsWindow(payload, { window: need - 1, systemPromptChars }) === true)
check('unknown window → false (never guess)', minimalPayloadExceedsWindow(payload, { window: 0, systemPromptChars }) === false)
check('non-numeric window → false', minimalPayloadExceedsWindow(payload, { window: NaN, systemPromptChars }) === false)
check('undefined input → false', minimalPayloadExceedsWindow(payload, undefined) === false)

// ════════════════════════════════════════════════════════════════════════════
// ③ ROW COLLECTION (auth gate + retired filter + never throws)
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ③ collectModelWindowRows ──')

const fakeRuntime = {
  providers: [
    { id: 'p1', models: [row('p1', 'a', 8000).modelId && { id: 'a', contextWindow: 8000 }, { id: 'b', contextWindow: 32000 }] },
    { id: 'p2', models: [{ id: 'c', contextWindow: 400000 }] },
  ],
  authed: new Set(['p1']),
  getProviders() {
    return this.providers
  },
  getModels(providerId) {
    return this.providers.find((p) => p.id === providerId)?.models ?? []
  },
  hasConfiguredAuth(providerId) {
    return this.authed.has(providerId)
  },
}
const collected = collectModelWindowRows(fakeRuntime)
check('rows carry providerId + modelId + window', eq(collected, [row('p1', 'a', 8000), row('p1', 'b', 32000)]))
check('providers without usable auth are skipped', !collected.some((r) => r.providerId === 'p2'))
check('a runtime without hasConfiguredAuth counts every provider', collectModelWindowRows({ getProviders: () => [{ id: 'p2' }], getModels: () => [{ id: 'c', contextWindow: 400000 }] }).length === 1)
check('a broken registry yields no rows (never a throw)', eq(collectModelWindowRows({ getProviders: () => { throw new Error('boom') }, getModels: () => [] }), []))
check('garbage runtime → []', eq(collectModelWindowRows(null), []) && eq(collectModelWindowRows({}), []))
check('rows feed the selector end-to-end', pickLargerWindowModel(collected, { providerId: 'p1', modelId: 'a', requiredTokens: 100 })?.modelId === 'b')

// ════════════════════════════════════════════════════════════════════════════
// ④ WIRING — both seats
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ④ wiring (both seats) ──')

for (const [name, src] of [
  ['piSession.ts', hostSrc],
  ['agentWorker.ts', workerSrc],
]) {
  check(`${name}: calls the selector and binds its result`, src.includes('const picked = pickLargerWindowModel(rows, {') && src.includes('if (!picked) return false'))
  check(`${name}: binds the result to a resolvable model`, src.includes('resolveModel(modelRuntime, picked.providerId, picked.modelId)'))
  check(`${name}: builds candidate rows from the seat's own registry`, src.includes('collectModelWindowRows(modelRuntime, { keep: { providerId, modelId } })'))
  check(`${name}: measures the smallest possible payload from live messages`, src.includes('minimalPayloadTokens(messages, { systemPromptChars })'))
  check(`${name}: system side = composed prompt + active tool declarations`, src.includes('const systemPromptChars = composeSystemPrompt().length + toolDeclarationChars(session)'))
  check(`${name}: only fires when even that cannot fit (shared predicate)`, src.includes('if (!minimalPayloadExceedsWindow(messages, { window, systemPromptChars })) return false'))
  check(`${name}: requires the live provider/model/window`, src.includes("if (!providerId || !modelId || !(typeof window === 'number' && window > 0)) return false"))
  check(`${name}: re-points the session for THIS attempt only`, src.includes('await session.setModel(next)'))
  check(`${name}: at most ONE switch per run`, src.includes('let modelSwitched = false') && src.includes('if (modelSwitched) return false'))
  check(`${name}: overflow classification untouched (inserted before the break)`, src.includes("if (verdict.code !== 'E_CONTEXT_OVERFLOW') break"))
  check(`${name}: no candidate → the existing end path (neutral failure copy)`, src.includes('if (!(await switchToLargerWindowModel())) break'))
  check(
    `${name}: records the model that REALLY runs this turn`,
    src.includes('phase: MODEL_FALLBACK_PHASE') &&
      src.includes('to: {') &&
      src.includes('MODEL_FALLBACK_PHASE,') &&
      src.includes('MODEL_SWITCHED_NOTICE_KEY,'),
  )
  check(`${name}: ONE user-visible line on the assistant_text channel`, src.includes("kind: 'assistant_text'") && src.includes('noticeKey: MODEL_SWITCHED_NOTICE_KEY'))
  check(`${name}: never persists a model choice`, !/setMainSettings|writeFileSync/.test(src))
}
check('both seats share ONE selector module', hostSrc.includes("} from './modelFallback'") && workerSrc.includes("} from '../modelFallback'"))

// the terminal copy is UNCHANGED (the fallback is inserted before it)
const friendlySlice = errorsSrc.slice(errorsSrc.indexOf('const FRIENDLY_ZH'), errorsSrc.indexOf('export function classifyAgentError'))
check(
  'agentErrors.ts keeps the neutral "already slimmed + retried" sentence',
  friendlySlice.includes("'本轮内容较多，已自动精简后重试，仍未成功。'"),
)
check('agentErrors.ts keeps the overflow regex untouched', /larger-context\|maximum context\|context \(length\|window\)/.test(errorsSrc))
check('agentErrors.ts carries no model-switch copy (main cannot localize)', !errorsSrc.includes('MODEL_SWITCHED_NOTICE_KEY'))

// the event carries the key; the renderer resolves it
check('AgentEvent carries noticeKey', /noticeKey\?: string/.test(typesSrc))
check(
  'the renderer resolves noticeKey through i18n (never shows the raw key)',
  /event\.kind === 'assistant_text' && \(event\.text \|\| event\.noticeKey\)/.test(bridgeSrc) &&
    /t\(locale, event\.noticeKey\)/.test(bridgeSrc),
)
check('main emits the key, not a sentence (no UI language in the seats)', !hostSrc.includes('已自动改用另一个模型') && !workerSrc.includes('已自动改用另一个模型'))

// ════════════════════════════════════════════════════════════════════════════
// ⑤ COPY — one neutral line, zh/en + the 7 shipped packs, no jargon anywhere
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ⑤ notice copy ──')

check('MODEL_SWITCHED_NOTICE_KEY is the new i18n key', MODEL_SWITCHED_NOTICE_KEY === 'chat.notice.modelSwitched')
check('MODEL_FALLBACK_PHASE is a diag phase, not user copy', MODEL_FALLBACK_PHASE === 'context.model_fallback')
const zhCopy = [...i18nSrc.matchAll(/'chat\.notice\.modelSwitched':\s*\n?\s*'([^']*)'/g)].map((m) => m[1])
check(`i18n.ts carries zh + en copies (got ${zhCopy.length})`, zhCopy.length === 2)
check('zh copy is the neutral "completed with a different model" line', zhCopy[0] === '本轮内容较多，已自动改用另一个模型完成。')
check('en copy is the neutral line', /different model/.test(zhCopy[1] ?? ''))
check('MESSAGE_KEYS whitelist picks the key up (built from the zh dict)', /export const MESSAGE_KEYS: ReadonlySet<string> = new Set\(Object\.keys\(zh\)\)/.test(i18nSrc))
const JARGON = /窗口|压缩|上下文长度|context window|compact|token|tokens|window/i
check('no jargon in the zh/en copy', !JARGON.test(zhCopy.join(' ')))
const PACKS = ['es', 'ja', 'ko', 'ru', 'vi', 'zh-hant', 'ar']
for (const code of PACKS) {
  const pack = JSON.parse(read(`../../../resources/plugins/locale-${code}/hostLocales.json`))
  const value = pack[code]?.['chat.notice.modelSwitched']
  const locales = Object.keys(pack)
  check(
    `locale-${code} carries the notice (single-locale file, non-empty, no jargon)`,
    typeof value === 'string' && value.length > 0 && !JARGON.test(value) && locales.length === 1 && locales[0] === code,
  )
}

// ════════════════════════════════════════════════════════════════════════════
// ⑥ END-TO-END scenario — the real-machine shape from #13 (window too small for
//    even the smallest request), through the seat's exact call chain.
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ⑥ end-to-end: window 8000 vs the smallest request ──')

{
  // One huge user turn (46 KB) plus droppable history, a composed prompt + tool
  // declarations of ~12 000 chars, the user's model at an 8 000 window.
  const history = [userMsg(40000), toolMsg(120000)]
  const live = [...history, userMsg(46000)]
  const systemPromptChars = 12000
  const window = 8000
  const required = minimalPayloadTokens(live, { systemPromptChars })
  check('the smallest request exceeds the 8000 window', minimalPayloadExceedsWindow(live, { window, systemPromptChars }) === true)
  check(
    'the trigger does not depend on the droppable history size',
    minimalPayloadTokens(live, { systemPromptChars }) === minimalPayloadTokens([userMsg(46000)], { systemPromptChars }),
  )
  const registry = {
    getProviders: () => [{ id: 'deepseek' }, { id: 'other' }],
    getModels: (id) =>
      id === 'deepseek'
        ? [
            { id: 'chat-small', contextWindow: 8000 },
            { id: 'chat-mid', contextWindow: 64000 },
            { id: 'chat-big', contextWindow: 128000 },
          ]
        : [{ id: 'chat-huge', contextWindow: 1000000 }],
    hasConfiguredAuth: () => true,
  }
  const rows2 = collectModelWindowRows(registry)
  const picked = pickLargerWindowModel(rows2, {
    providerId: 'deepseek',
    modelId: 'chat-small',
    requiredTokens: required,
    currentWindow: window,
  })
  check('the seat would run the turn on the smallest sufficient same-provider model', picked?.modelId === 'chat-mid')
  check('…and never on the other provider, however big its window', picked?.providerId === 'deepseek')
  check('the picked window really holds the smallest request', (picked?.contextWindow ?? 0) >= required)
  check('a model that cannot hold it is never picked', picked?.modelId !== 'chat-small' && required > 8000)
  check(
    'no same-provider row can hold it → null (the existing neutral failure copy)',
    pickLargerWindowModel(
      [{ providerId: 'deepseek', modelId: 'chat-small', contextWindow: 8000 }],
      { providerId: 'deepseek', modelId: 'chat-small', requiredTokens: required, currentWindow: window },
    ) === null,
  )
}

console.log(
  failed === 0
    ? `\nPASS: ${checks} assertions — selector, minimal-payload trigger, rows, both seats, one neutral localized notice.`
    : `\nFAIL: ${failed} of ${checks} invariant(s) broken.`,
)
process.exit(failed === 0 ? 0 : 1)
