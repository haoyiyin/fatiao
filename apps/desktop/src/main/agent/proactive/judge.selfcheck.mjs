#!/usr/bin/env node
/**
 * proactive/judge.selfcheck.mjs — #165 裁判的 **多轮工具循环 + fail-closed** 门。
 *
 * run（仓库根）：node apps/desktop/src/main/agent/proactive/judge.selfcheck.mjs
 *
 * 这个门盯两件事：
 *   ① **模型胡说绝不能变成一次打扰**（plan §3.3），而且「不发」只由 `proactive_decide`
 *      工具调用表达（用户定稿：彻底去掉 `[SILENT]` 文本约定）；
 *   ② **判决前可以联网查证，且没有人为的轮数上限**（用户定稿：「加，不限制轮数」）。
 *      只有两条**工程护栏**（时间预算 / 模型调用上限）兜住「跑飞」，撞上就当作「不发」。
 *
 * 断言分组：
 *   A. 没有 toolCall（纯文本「静默」/「今天没事」/ 空串 / null / 随意闲聊）→
 *      `send:false, why:'no-tool-call'`。
 *   B. **关键回归**：旧泄露样本（多行解释型漂移）→ 全部 `send:false`。
 *   C. 工具名错 → `malformed`；input 非对象 / send 非 boolean（`'true'` 字符串）→ `malformed`。
 *   D. `send:false`（带再多多余字段）→ 仍然 `send:false, why:'send-false'`。
 *   E. `send:true` 缺 title / 缺 body / title 全空白 / body 纯标点 → `malformed`。
 *   F. `send:true` 完整 → `send:true`，title/body/reason/evidence 正确，截断正确
 *      （title 80、body 2000），reason 不在枚举 → `'changed'`。
 *   G. 模型抛错 / 超时 / 返回 null / 返回非对象 → `send:false, why:'no-model'`，不抛。
 *   H. **第一轮就决定 ⇒ 模型只被调用 1 次**，且这次调用**带上了**终点工具定义。
 *   I. 源码级契约：judge.ts 里没有任何文本解析路径（`parseJudgeOutput` / `SILENT_RE`
 *      均已删除），且只有一个 `await converse(` 调用点（循环里那一处）。
 *   J. **联网查证**（本次新增，用户定稿的核心）：
 *      J1. 先 `web_search` → 拿到结果 → 再 `proactive_decideFromToolCalls({send:true})` ⇒ 发，
 *          模型被调用 2 次，**模型的 query 真的传给了注入的执行函数**，第二轮历史里
 *          有 assistant(toolCalls) + toolResult。
 *      J2. 连搜 **5 轮**才决定 ⇒ 仍然正常发（**证明没有人为轮数上限**），调用 6 次。
 *      J3. 搜索执行函数**抛错** ⇒ 错误作为 `isError` 的 toolResult 回给模型，循环继续，
 *          最终仍能做决定（tick 不挂）。
 *      J4. 搜索执行函数**一直抛错且模型一直重试** ⇒ 撞 `JUDGE_GUARDRAIL_MAX_MODEL_CALLS`
 *          ⇒ `{send:false, why:'budget'}`，不抛，且有诊断日志。
 *      J5. 撞 **wall-clock deadline** ⇒ `{send:false, why:'budget'}`，不抛。
 *      J6. 模型调了一个**未知工具名** ⇒ 回一条「没有这个工具」的 toolResult 并继续；
 *          一直这样 ⇒ 撞预算。
 *      J7. 搜索端口**未注入** ⇒ 模型连 `web_search` / `web_extract` 都看不到
 *          （不给它用不了的工具），纯本地照常判。
 *      J8. `web_extract` 走同一个端口；toolResult 被裁到
 *          `JUDGE_TOOL_RESULT_MAX_CHARS` 并明确告知。
 *      J9. 护栏常量是「工程兜底」而非产品限制：名字带 `GUARDRAIL_`，值是 90s / 8。
 *   K. 负向对照（做法见文件末尾注释）：把 `judge.ts` 的
 *      `JUDGE_GUARDRAIL_MAX_MODEL_CALLS` 真的改成 1（不是本文件里的开关），
 *      J2（连搜 5 轮）必须变红。
 */
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

let failures = 0
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const mod = await import('./judge.ts')
const {
  judge,
  decideFromToolCalls,
  JUDGE_TITLE_MAX_CHARS,
  JUDGE_BODY_MAX_CHARS,
  JUDGE_GUARDRAIL_TICK_BUDGET_MS,
  JUDGE_GUARDRAIL_MAX_MODEL_CALLS,
  JUDGE_TOOL_RESULT_MAX_CHARS,
} = mod
const { PROACTIVE_REASONS, PROACTIVE_DECIDE_TOOL, PROACTIVE_DECIDE_TOOL_NAME, WEB_SEARCH_TOOL_NAME, WEB_EXTRACT_TOOL_NAME } =
  await import('./judgePrompt.ts')

/** 深拷贝消息历史（用来在回调里留一份快照，断言历史真的往下传了）。 */
function snapshot(messages) {
  return JSON.parse(JSON.stringify(Array.isArray(messages) ? messages : []))
}

/**
 * 用脚本化的假 `converse` 跑完整 judge 路径。
 *
 * `script` 可以是：
 *   · 单个回复（字符串 = 只说了这句话；对象 = 原样当模型返回值）；
 *   · 回复数组 = **按顺序**返回（最后一项会一直重复，用于「模型一直调同一个工具」）；
 *   · 函数 `(callIndex, args) => reply` = 完全动态（用于断言「第 N 轮才决定」）。
 *
 * 每次往返都记下 `{ systemPrompt, messages, tools }`，断言靠它。
 */
function makeConverse(script, hooks = {}) {
  const queue = Array.isArray(script) ? [...script] : [script]
  const callLog = []
  const converse = async (args) => {
    const index = callLog.length + 1
    callLog.push({
      systemPrompt: args?.systemPrompt,
      messages: snapshot(args?.messages),
      tools: (args?.tools ?? []).map((t) => t?.name),
      toolObjects: args?.tools,
    })
    hooks.onCall?.(index, args)
    let step
    if (typeof script === 'function') step = await script(index, args)
    else step = queue.length > 1 ? queue.shift() : queue[0]
    if (typeof step === 'function') step = await step(index, args)
    if (typeof step === 'string') return { text: step, toolCalls: [] }
    if (step === null || step === undefined || typeof step !== 'object') return step
    return { toolCalls: [], ...step }
  }
  return {
    converse,
    log: callLog,
    get calls() {
      return callLog.length
    },
    lastTools: () => callLog[callLog.length - 1]?.tools ?? null,
    lastMessages: () => callLog[callLog.length - 1]?.messages ?? [],
  }
}

/** 老的便捷包装：返回 `{res, calls, seenTools}`（A–G 段沿用）。 */
async function judgeWith(reply, opts = {}) {
  const h = makeConverse(reply)
  const res = await judge('LOCAL DIGEST ...', h.converse, opts)
  return { res, calls: h.calls, seenTools: h.lastTools(), log: h.log, harness: h }
}

/** 工具调用形状的便捷构造。 */
const call = (input, name = PROACTIVE_DECIDE_TOOL_NAME, id) =>
  [id === undefined ? { name, input } : { id, name, input }]
const good = { send: true, title: 'Launch deck is ready', body: 'The deck you asked for finished exporting.', reason: 'changed' }

// ── A. 没有 toolCall → no-tool-call ─────────────────────────────────────────
const NO_TOOL = [
  '',
  '   \n\n  ',
  '静默',
  '今天没事',
  'Nothing to report.',
  { text: 'I have nothing to say.' },
  { text: 'Title line\n\nA body with no tool call.', stopReason: 'stop' },
]
for (const raw of NO_TOOL) {
  const { res } = await judgeWith(raw)
  check(`judge(${JSON.stringify(raw)?.slice(0, 40)}) → send:false/no-tool-call`, res.send === false && res.why === 'no-tool-call', JSON.stringify(res))
}
// toolCalls 存在但是空数组 / 非数组 → 也是没有调用（「模型没给调用」而不是「模型不可用」）
for (const reply of [{ text: '', toolCalls: [] }, { text: '', toolCalls: 'nope' }, { text: '' }]) {
  const { res } = await judgeWith(reply)
  check(`judge(${JSON.stringify(reply)}) → no-tool-call`, res.send === false && res.why === 'no-tool-call', JSON.stringify(res))
}
check('an empty toolCall list is not a tool call', decideFromToolCalls([]).send === false && decideFromToolCalls([]).why === 'no-tool-call', JSON.stringify(decideFromToolCalls([])))

// ── B. 关键回归：旧文本约定的泄露样本必须全部不发 ─────────────────────────
//  这四行是用户实测泄露的原样样本（旧解析器把它们当「标题 + 正文」发了）。
//  现在它们既没有 toolCall，也就永远不可能变成一条消息。
const LEAK_SAMPLES = [
  '静默\n\n今天没有新进展，也没有到期的事。',
  'Nothing to report.\n\nAll runs succeeded; no approvals are waiting.',
  '无需打扰\n\n当前没有需要你决定的事。',
  'I will stay silent.\n\nNothing in the digest clears the bar today.',
]
for (const raw of LEAK_SAMPLES) {
  const { res } = await judgeWith({ text: raw })
  check(`leak sample ${JSON.stringify(raw.slice(0, 24))} → send:false`, res.send === false, JSON.stringify(res))
  check(`leak sample ${JSON.stringify(raw.slice(0, 24))} → why is no-tool-call`, res.why === 'no-tool-call', res.why)
}

// ── C. 工具名错 / input 形状错 → malformed ─────────────────────────────────
check('a tool call with the wrong name is malformed', decideFromToolCalls(call({ send: true, title: 'x', body: 'y' }, 'notify')).why === 'malformed', JSON.stringify(decideFromToolCalls(call({ send: true, title: 'x', body: 'y' }, 'notify'))))
for (const bad of [null, undefined, 'string input', 42, [], true]) {
  const got = decideFromToolCalls(call(bad))
  check(`non-object input ${JSON.stringify(bad)} → malformed`, got.send === false && got.why === 'malformed', JSON.stringify(got))
}
for (const bad of ['true', 1, null, undefined, {}, []]) {
  const got = decideFromToolCalls(call({ send: bad, title: 'x', body: 'y' }))
  check(`send:${JSON.stringify(bad)} (not boolean) → malformed`, got.send === false && got.why === 'malformed', JSON.stringify(got))
}

// ── D. send:false 无论如何都发不发（多余字段一律忽略）──────────────────────
check('send:false with no other fields → send-false', decideFromToolCalls(call({ send: false })).why === 'send-false', JSON.stringify(decideFromToolCalls(call({ send: false }))))
const falseWithJunk = decideFromToolCalls(call({ send: false, title: '静默', body: '今天没有新进展。', reason: 'changed', extra: 1 }))
check('send:false WITH a title/body still does not send', falseWithJunk.send === false, JSON.stringify(falseWithJunk))
check('send:false with junk reports why=send-false (not malformed)', falseWithJunk.why === 'send-false', JSON.stringify(falseWithJunk))
const falseInJudge = await judgeWith({ text: '静默\n\n今天没有新进展。', toolCalls: call({ send: false, title: '静默', body: '今天没有新进展。' }) })
check('a send:false tool call wins over leaked text in the same reply', falseInJudge.res.send === false && falseInJudge.res.why === 'send-false', JSON.stringify(falseInJudge.res))

// ── E. send:true 但字段不齐 → malformed ───────────────────────────────────
const BAD_SEND_TRUE = [
  { send: true },
  { send: true, body: 'The deck is ready.' },
  { send: true, title: 'Deck ready' },
  { send: true, title: '   ', body: 'The deck is ready.' },
  { send: true, title: '!!!', body: 'The deck is ready.' },
  { send: true, title: 'Deck ready', body: '' },
  { send: true, title: 'Deck ready', body: '   \n\t ' },
  { send: true, title: 'Deck ready', body: '--- ***' },
  { send: true, title: 42, body: 'The deck is ready.' },
  { send: true, title: 'Deck ready', body: ['not', 'a', 'string'] },
]
for (const input of BAD_SEND_TRUE) {
  const got = decideFromToolCalls(call(input))
  check(`send:true incomplete ${JSON.stringify(input).slice(0, 70)} → malformed`, got.send === false && got.why === 'malformed', JSON.stringify(got))
}

// ── F. send:true 完整 → 发，字段正确 + 截断正确 ────────────────────────────
const ok = decideFromToolCalls(call(good))
check('a complete tool call yields send:true', ok.send === true, JSON.stringify(ok))
check('title is carried through', ok.send && ok.title === 'Launch deck is ready', ok.send && ok.title)
check('body is carried through', ok.send && ok.body === good.body, ok.send && ok.body)
check('reason is carried through', ok.send && ok.reason === 'changed', ok.send && ok.reason)
check('reason is one of the §1 enum values', ok.send && PROACTIVE_REASONS.includes(ok.reason), ok.send && ok.reason)
check('evidence defaults to an empty array when omitted', ok.send && Array.isArray(ok.evidence) && ok.evidence.length === 0, JSON.stringify(ok.send && ok.evidence))

// 四种合法 reason 都认得
for (const reason of PROACTIVE_REASONS) {
  const got = decideFromToolCalls(call({ ...good, reason }))
  check(`reason '${reason}' is accepted verbatim`, got.send && got.reason === reason, got.send && got.reason)
}
// 非法 reason ⇒ 兜底 'changed'（不因此拒发：内容是真的，理由分类只是元数据）
for (const bad of ['urgent', '', null, 42, 'CHANGED ']) {
  const got = decideFromToolCalls(call({ ...good, reason: bad }))
  check(`illegal reason ${JSON.stringify(bad)} falls back to 'changed'`, got.send && got.reason === 'changed', got.send && got.reason)
}

// 截断：title 80 / body 2000（工具 schema 允许 180 / 2000，最终以 judge 为准）
const longTitle = decideFromToolCalls(call({ ...good, title: 'T'.repeat(200) }))
check('title is clipped to JUDGE_TITLE_MAX_CHARS', longTitle.send && longTitle.title.length === JUDGE_TITLE_MAX_CHARS, longTitle.send && longTitle.title.length)
check('JUDGE_TITLE_MAX_CHARS is 80', JUDGE_TITLE_MAX_CHARS === 80, JUDGE_TITLE_MAX_CHARS)
const longBody = decideFromToolCalls(call({ ...good, body: 'b'.repeat(5000) }))
check('body is clipped to JUDGE_BODY_MAX_CHARS', longBody.send && longBody.body.length === JUDGE_BODY_MAX_CHARS, longBody.send && longBody.body.length)
check('JUDGE_BODY_MAX_CHARS is 2000', JUDGE_BODY_MAX_CHARS === 2000, JUDGE_BODY_MAX_CHARS)
const multilineTitle = decideFromToolCalls(call({ ...good, title: 'Deck\nready' }))
check('a newline inside the title is flattened to one line', multilineTitle.send && multilineTitle.title === 'Deck ready', multilineTitle.send && multilineTitle.title)
const multilineBody = decideFromToolCalls(call({ ...good, body: 'line one\nline two\nline three' }))
check('multi-line bodies keep every line', multilineBody.send && ['line one', 'line two', 'line three'].every((l) => multilineBody.body.includes(l)), multilineBody.send && multilineBody.body)

// evidence：合法行保留，非法 kind / 空 id / 重复 / 超 5 条被裁
const ev = decideFromToolCalls(
  call({
    ...good,
    evidence: [
      { kind: 'artifact', id: 'art-1' },
      { kind: 'nope', id: 'x' },
      { kind: 'session', id: '' },
      { kind: 'artifact', id: 'art-1' },
      { kind: 'session', id: 'sess-1' },
      { kind: 'run', id: 'job-1' },
      { kind: 'kb', id: 'kb-1' },
      { kind: 'plugin', id: 'p-1' },
      { kind: 'run', id: 'job-2' },
    ],
  }),
)
check('evidence keeps only well-formed rows', ev.send && JSON.stringify(ev.evidence) === JSON.stringify([{ kind: 'artifact', id: 'art-1' }, { kind: 'session', id: 'sess-1' }, { kind: 'run', id: 'job-1' }, { kind: 'kb', id: 'kb-1' }, { kind: 'plugin', id: 'p-1' }]), JSON.stringify(ev.send && ev.evidence))
check('evidence is capped at 5', ev.send && ev.evidence.length === 5, ev.send && ev.evidence.length)

// ── G. 模型抛错 / 超时 / null → no-model，永不抛 ───────────────────────────
let thrownErr = null
let thrownRes = null
try {
  thrownRes = await judge('digest', async () => {
    throw new Error('provider 500')
  })
} catch (err) {
  thrownErr = err
}
check('a throwing model does not propagate', thrownErr === null, thrownErr)
check('a throwing model → send:false/no-model', thrownRes?.send === false && thrownRes?.why === 'no-model', JSON.stringify(thrownRes))

const timeoutThrown = await judge('digest', async () => {
  const err = new Error('The operation was aborted due to timeout')
  err.name = 'TimeoutError'
  throw err
})
check('a timeout → send:false/no-model', timeoutThrown.send === false && timeoutThrown.why === 'no-model', JSON.stringify(timeoutThrown))

// 往返本身失败（stopReason=error）但没抛：也是 no-model，不是「模型选择不说话」。
const errorRound = await judge('digest', async () => ({ text: '', toolCalls: [], stopReason: 'error' }))
check('a round trip that reports stopReason=error → send:false/no-model', errorRound.send === false && errorRound.why === 'no-model', JSON.stringify(errorRound))
const abortedRound = await judge('digest', async () => ({ text: '', toolCalls: [], stopReason: 'aborted' }))
check('a round trip that reports stopReason=aborted → send:false/no-model', abortedRound.send === false && abortedRound.why === 'no-model', JSON.stringify(abortedRound))

for (const reply of [null, undefined, 'a string', 42]) {
  // 字符串回复会被 judgeWith 包成 { text }，所以这里用对象形状单测「坏返回」。
  const res = reply === 'a string' ? await judge('digest', async () => 'a string') : (await judgeWith(reply)).res
  check(`model reply ${JSON.stringify(reply)} → send:false/no-model`, res.send === false && res.why === 'no-model', JSON.stringify(res))
}
const noModel = await judge('digest', null)
check('no model at all → send:false/no-model', noModel.send === false && noModel.why === 'no-model', JSON.stringify(noModel))
const undefModel = await judge('digest', undefined)
check('undefined model → send:false/no-model', undefModel.send === false && undefModel.why === 'no-model', JSON.stringify(undefModel))
const badPrompt = await judge('digest', async () => ({ text: '', toolCalls: call(good) }), {
  buildPrompt: () => {
    throw new Error('prompt bug')
  },
})
check('a throwing prompt builder → send:false (never sends on a broken prompt)', badPrompt.send === false, JSON.stringify(badPrompt))

// ── H. **第一轮就决定 ⇒ 模型只被调用 1 次**，工具定义真的随着调用过去了 ────
{
  const { res, calls, seenTools, harness } = await judgeWith({ text: '', toolCalls: call(good) })
  check('deciding in the first round costs exactly one LLM call', calls === 1, calls)
  check('the single call carries the proactive_decide tool', Array.isArray(seenTools) && seenTools.length === 1 && seenTools[0] === PROACTIVE_DECIDE_TOOL_NAME, JSON.stringify(seenTools))
  check('the tool passed to the model is PROACTIVE_DECIDE_TOOL itself', harness.log[0]?.toolObjects?.[0] === PROACTIVE_DECIDE_TOOL, 'different object')
  check('the judged result is send:true on that single call', res.send === true, JSON.stringify(res))
  check('the outcome reports modelCalls=1 for diagnostics', res.modelCalls === 1, res.modelCalls)
  check('the first round is a single user message (no fused system-in-user hack)', harness.log[0]?.messages?.length === 1 && harness.log[0]?.messages?.[0]?.role === 'user', JSON.stringify(harness.log[0]?.messages))
  check('the system prompt travels as systemPrompt, not inside messages', typeof harness.log[0]?.systemPrompt === 'string' && harness.log[0].systemPrompt.includes('proactive-judgment layer'), String(harness.log[0]?.systemPrompt).slice(0, 80))
}
{
  const h = makeConverse({ text: '静默', toolCalls: [] })
  const res = await judge('LOCAL DIGEST', h.converse)
  check('a silent judgment also costs exactly one call', h.calls === 1, h.calls)
  check('judge reports promptChars for diagnostics', typeof res.promptChars === 'number' && res.promptChars > 0, res.promptChars)
}

// ── I. 源码级契约：文本约定已经被彻底删除 ────────────────────────────────
{
  const judgeSrc = readFileSync(join(here, 'judge.ts'), 'utf8')
  const promptSrc = readFileSync(join(here, 'judgePrompt.ts'), 'utf8')
  check('judge.ts exports no parseJudgeOutput (text parsing is gone)', !/parseJudgeOutput/.test(judgeSrc))
  check('judge.ts has no SILENT_RE regex', !/SILENT_RE/.test(judgeSrc))
  check('judgePrompt.ts exports no SILENT_TOKEN', !/SILENT_TOKEN/.test(promptSrc))
  // 注释里可以记录「旧约定为什么被删」，但**可执行代码**里一个残留都不许有。
  const codeOnly = (src) =>
    src
      .split('\n')
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .join('\n')
  const OLD_TOKEN = /\[SILENT\]|SILENT_TOKEN|SILENT_RE/
  check('judge.ts code never references the old [SILENT] token/parser', !OLD_TOKEN.test(codeOnly(judgeSrc)), codeOnly(judgeSrc).match(/.*SILENT.*/)?.[0])
  check('judgePrompt.ts code never references the old [SILENT] token/parser', !OLD_TOKEN.test(codeOnly(promptSrc)), codeOnly(promptSrc).match(/.*SILENT.*/)?.[0])
  check('judge.ts routes through buildJudgePrompt (single source for the prompt)', /buildJudgePrompt/.test(judgeSrc))
  // 多轮：只有一个 `await converse(` 调用点，且它就在循环体里。
  check('judge.ts has exactly one converse call site', (judgeSrc.match(/await converse\(/g) ?? []).length === 1, (judgeSrc.match(/await converse\(/g) ?? []).length)
  check('judge.ts drives that call site from a loop (multi-turn, not one-shot)', /for \(;;\)/.test(judgeSrc) && judgeSrc.indexOf('for (;;)') < judgeSrc.indexOf('await converse('), `loop@${judgeSrc.indexOf('for (;;)')} converse@${judgeSrc.indexOf('await converse(')}`)
  check('judge.ts has no product-level round cap (no MAX_ROUNDS / no `maxRounds`)', !/maxRounds|MAX_ROUNDS/i.test(judgeSrc))
  check('the only caps are named as guardrails', /JUDGE_GUARDRAIL_TICK_BUDGET_MS/.test(judgeSrc) && /JUDGE_GUARDRAIL_MAX_MODEL_CALLS/.test(judgeSrc))
}

// ── J. 联网查证：多轮工具循环 ─────────────────────────────────────────────
/** 一个把每次调用记录下来、并可按参数决定回什么的假搜索端口。 */
function makeWebTools(opts = {}) {
  const searches = []
  const extracts = []
  const webTools = {
    search: async (args) => {
      searches.push(args)
      if (opts.throwSearch) throw new Error(opts.throwSearch === true ? 'network down' : String(opts.throwSearch))
      return { ok: true, text: `RESULTS for ${args.query}` }
    },
    extract: async (args) => {
      extracts.push(args)
      if (opts.throwExtract) throw new Error('extract blew up')
      return { ok: true, text: opts.extractText ?? `PAGE ${args.url}` }
    },
  }
  return { webTools, searches, extracts }
}

// J1. 先搜一次，再决定「发」。
{
  const { webTools, searches } = makeWebTools()
  const h = makeConverse(
    (index) =>
      index === 1
        ? { text: 'Need the deadline.', toolCalls: [{ id: 'c1', name: 'web_search', input: { query: 'visa lottery deadline 2026', maxResults: 3 } }] }
        : { text: '', toolCalls: [{ id: 'c2', name: PROACTIVE_DECIDE_TOOL_NAME, input: { ...good, reason: 'time_sensitive' } }] },
  )
  const res = await judge('LOCAL DIGEST ...', h.converse, { webTools })
  check('J1 search-then-decide → send:true', res.send === true, JSON.stringify(res))
  check('J1 costs exactly two model calls', h.calls === 2, h.calls)
  check('J1 reports modelCalls=2 / webCalls=1', res.modelCalls === 2 && res.webCalls === 1, JSON.stringify({ m: res.modelCalls, w: res.webCalls }))
  check('J1 the model query really reached the injected search executor', searches.length === 1 && searches[0]?.query === 'visa lottery deadline 2026', JSON.stringify(searches))
  check('J1 maxResults is carried to the executor (clamped, defaulted)', searches[0]?.maxResults === 3, JSON.stringify(searches[0]))
  check('J1 the first call offers proactive_decide + both web tools', JSON.stringify(h.log[0]?.tools) === JSON.stringify([PROACTIVE_DECIDE_TOOL_NAME, WEB_SEARCH_TOOL_NAME, WEB_EXTRACT_TOOL_NAME]), JSON.stringify(h.log[0]?.tools))
  const secondCall = h.log[1]?.messages ?? []
  check('J1 the second round carries the history: user → assistant(toolCall) → toolResult', secondCall.length === 3 && secondCall[0]?.role === 'user' && secondCall[1]?.role === 'assistant' && secondCall[2]?.role === 'toolResult', JSON.stringify(secondCall.map((m) => m.role)))
  check('J1 the assistant turn keeps the tool call (so the provider sees the pair)', secondCall[1]?.toolCalls?.[0]?.name === 'web_search', JSON.stringify(secondCall[1]))
  check('J1 the toolResult carries the search output back to the model', String(secondCall[2]?.content).includes('RESULTS for visa lottery deadline 2026'), String(secondCall[2]?.content).slice(0, 200))
  check('J1 the toolResult is not marked as an error', secondCall[2]?.isError === false, secondCall[2]?.isError)
  check('J1 the toolResult keeps the toolCallId', secondCall[2]?.toolCallId === 'c1', secondCall[2]?.toolCallId)
  check('J1 the toolResult names the tool', secondCall[2]?.toolName === 'web_search', secondCall[2]?.toolName)
}

// J2. **连搜 5 轮**才决定 ⇒ 仍然正常发（证明没有人为轮数上限）。
{
  const { webTools, searches } = makeWebTools()
  const h = makeConverse((index) =>
    index <= 5
      ? { text: `round ${index}`, toolCalls: [{ id: `s${index}`, name: 'web_search', input: { query: `q${index}` } }] }
      : { text: '', toolCalls: [{ name: PROACTIVE_DECIDE_TOOL_NAME, input: { ...good, title: 'Deadline tomorrow' } }] },
  )
  const res = await judge('LOCAL DIGEST ...', h.converse, { webTools })
  check('J2 five search rounds then decide → still sends (no artificial round cap)', res.send === true, JSON.stringify(res))
  check('J2 that took six model calls', h.calls === 6, h.calls)
  check('J2 all five searches really ran', searches.length === 5 && searches.map((s) => s.query).join(',') === 'q1,q2,q3,q4,q5', JSON.stringify(searches.map((s) => s.query)))
  check('J2 the sixth round saw 1 + 5*2 = 11 history messages', (h.log[5]?.messages ?? []).length === 11, (h.log[5]?.messages ?? []).length)
  check('J2 reports webCalls=5', res.webCalls === 5, res.webCalls)
}

// J3. 搜索执行函数抛错 ⇒ 错误作为 toolResult 回给模型，循环继续，最终仍能做决定。
{
  const { webTools, searches } = makeWebTools({ throwSearch: 'network down' })
  const h = makeConverse((index) =>
    index === 1
      ? { text: '', toolCalls: [{ id: 'e1', name: 'web_search', input: { query: 'deadline' } }] }
      : { text: '', toolCalls: [{ name: PROACTIVE_DECIDE_TOOL_NAME, input: { send: false } }] },
  )
  let threw = null
  let res = null
  try {
    res = await judge('LOCAL DIGEST ...', h.converse, { webTools })
  } catch (err) {
    threw = err
  }
  check('J3 a throwing search executor does not throw out of judge', threw === null, threw)
  check('J3 the search did run (and blew up)', searches.length === 1, searches.length)
  check('J3 the loop continued and the model still decided (send-false)', res?.send === false && res?.why === 'send-false', JSON.stringify(res))
  check('J3 that took two model calls', h.calls === 2, h.calls)
  const toolResult = (h.log[1]?.messages ?? [])[2]
  check('J3 the error is handed back to the model as an isError toolResult', toolResult?.isError === true, JSON.stringify(toolResult))
  check('J3 the toolResult contains the real error text', /network down/.test(String(toolResult?.content)), String(toolResult?.content))
}

// J4. 一直抛错 + 一直重试 ⇒ 撞 JUDGE_GUARDRAIL_MAX_MODEL_CALLS ⇒ budget，不抛。
{
  const { webTools } = makeWebTools({ throwSearch: 'network down' })
  const warns = []
  // 模型永远重试同一个搜索 —— 没有护栏就会永远转下去。
  const h = makeConverse({ text: '', toolCalls: [{ id: 'x', name: 'web_search', input: { query: 'again' } }] })
  let threw = null
  let res = null
  const started = Date.now()
  try {
    res = await judge('LOCAL DIGEST ...', h.converse, { webTools, warn: (m, d) => warns.push({ m, d }) })
  } catch (err) {
    threw = err
  }
  check('J4 an endless search retry loop does not throw', threw === null, threw)
  check('J4 it stops at exactly JUDGE_GUARDRAIL_MAX_MODEL_CALLS', h.calls === JUDGE_GUARDRAIL_MAX_MODEL_CALLS, h.calls)
  check('J4 it reports send:false/why=budget (fail-closed)', res?.send === false && res?.why === 'budget', JSON.stringify(res))
  check('J4 the guardrail leaves a diagnostic log explaining why nothing was sent', warns.length > 0 && /guardrail/.test(warns[0]?.m ?? ''), JSON.stringify(warns[0]))
  check('J4 the diagnostic names the cap that fired', /maxCalls/.test(JSON.stringify(warns[0]?.d ?? {})), JSON.stringify(warns[0]?.d))
  check('J4 it returned promptly instead of spinning (wall clock under 5s)', Date.now() - started < 5000, Date.now() - started)
}

// J5. 撞 wall-clock deadline ⇒ budget，不抛。
{
  const { webTools } = makeWebTools()
  // 每次看表都往前跳 100s ⇒ 第一次检查就过 deadline。
  let ticks = 0
  const now = () => {
    ticks += 1
    return 1_000_000 + (ticks - 1) * 100_000
  }
  const h = makeConverse({ text: '', toolCalls: [{ id: 'x', name: 'web_search', input: { query: 'slow' } }] })
  const warns = []
  let res = null
  let threw = null
  try {
    res = await judge('LOCAL DIGEST ...', h.converse, { webTools, now, warn: (m, d) => warns.push({ m, d }) })
  } catch (err) {
    threw = err
  }
  check('J5 blowing the wall-clock budget does not throw', threw === null, threw)
  check('J5 it reports send:false/why=budget', res?.send === false && res?.why === 'budget', JSON.stringify(res))
  check('J5 no model call was made after the deadline check', h.calls <= 1, h.calls)
  check('J5 the diagnostic names the deadline', /deadline/.test(JSON.stringify(warns[0]?.d ?? {})), JSON.stringify(warns[0]?.d))
}
// J5b. deadline 在**中途**到期：搜一轮之后就被叫停。
{
  const { webTools, searches } = makeWebTools()
  // 前两次看表（deadline 计算 + 第一次循环检查）不跳，第三次（第一轮搜完）跳。
  const stamps = [0, 0, 200_000]
  let i = 0
  const now = () => {
    const v = stamps[Math.min(i, stamps.length - 1)]
    i += 1
    return 1_000_000 + v
  }
  const h = makeConverse({ text: '', toolCalls: [{ id: 'x', name: 'web_search', input: { query: 'slow' } }] })
  const res = await judge('LOCAL DIGEST ...', h.converse, { webTools, now, warn: () => {} })
  check('J5b a mid-loop deadline stops the loop and fails closed', res.send === false && res.why === 'budget', JSON.stringify(res))
  check('J5b exactly one search happened before the deadline fired', searches.length === 1 && h.calls === 1, JSON.stringify({ s: searches.length, c: h.calls }))
}

// J6. 未知工具名 ⇒ 回一条「没有这个工具」的 toolResult 并继续；一直这样 ⇒ 撞预算。
{
  const { webTools, searches } = makeWebTools()
  const h = makeConverse((index) =>
    index === 1
      ? { text: '', toolCalls: [{ id: 'u1', name: 'web_browse', input: { url: 'https://example.com' } }] }
      : { text: '', toolCalls: [{ name: PROACTIVE_DECIDE_TOOL_NAME, input: { send: false } }] },
  )
  const res = await judge('LOCAL DIGEST ...', h.converse, { webTools })
  check('J6 an unknown tool name does not blow up the judgment', res.send === false && res.why === 'send-false', JSON.stringify(res))
  check('J6 the unknown tool was reported back to the model', /no tool named "web_browse"/.test(String((h.log[1]?.messages ?? [])[2]?.content)), String((h.log[1]?.messages ?? [])[2]?.content))
  check('J6 the unknown tool result is flagged as an error', (h.log[1]?.messages ?? [])[2]?.isError === true, JSON.stringify((h.log[1]?.messages ?? [])[2]))
  check('J6 an unknown tool never reaches the real search executor', searches.length === 0, searches.length)
}
{
  // 一直调未知工具 ⇒ 撞护栏（同样的兜底，不是另一条路径）。
  const h = makeConverse({ text: '', toolCalls: [{ id: 'u', name: 'nope_tool', input: {} }] })
  const res = await judge('LOCAL DIGEST ...', h.converse, { warn: () => {} })
  check('J6b endless unknown-tool calls hit the same guardrail', res.send === false && res.why === 'budget', JSON.stringify(res))
  check('J6b it stopped at the model-call cap', h.calls === JUDGE_GUARDRAIL_MAX_MODEL_CALLS, h.calls)
}

// J7. 搜索端口未注入 ⇒ 模型看不到搜索工具，纯本地照常判。
{
  const h = makeConverse({ text: '', toolCalls: call(good) })
  const res = await judge('LOCAL DIGEST ...', h.converse)
  check('J7 without a web port the model is NOT offered web_search/web_extract', JSON.stringify(h.log[0]?.tools) === JSON.stringify([PROACTIVE_DECIDE_TOOL_NAME]), JSON.stringify(h.log[0]?.tools))
  check('J7 a local-only judgment still works', res.send === true, JSON.stringify(res))
}
{
  // 只注入了 search、没注入 extract ⇒ 只给 search（不给用不了的工具）。
  const h = makeConverse({ text: '', toolCalls: call(good) })
  await judge('LOCAL DIGEST ...', h.converse, { webTools: { search: async () => ({ ok: true, text: 'x' }) } })
  check('J7b a search-only port exposes only web_search', JSON.stringify(h.log[0]?.tools) === JSON.stringify([PROACTIVE_DECIDE_TOOL_NAME, WEB_SEARCH_TOOL_NAME]), JSON.stringify(h.log[0]?.tools))
}

// J8. web_extract 走同一个端口；toolResult 被裁到上限并明确告知。
{
  const longText = 'A'.repeat(JUDGE_TOOL_RESULT_MAX_CHARS + 500)
  const { webTools, extracts } = makeWebTools({ extractText: longText })
  const h = makeConverse((index) =>
    index === 1
      ? { text: '', toolCalls: [{ id: 'x1', name: 'web_extract', input: { url: 'https://example.com/a' } }] }
      : { text: '', toolCalls: [{ name: PROACTIVE_DECIDE_TOOL_NAME, input: { send: false } }] },
  )
  const res = await judge('LOCAL DIGEST ...', h.converse, { webTools })
  check('J8 web_extract reaches the injected extractor with the url', extracts.length === 1 && extracts[0]?.url === 'https://example.com/a', JSON.stringify(extracts))
  check('J8 extract-then-decide completes (send-false here)', res.send === false && res.why === 'send-false', JSON.stringify(res))
  const toolResult = (h.log[1]?.messages ?? [])[2]
  check('J8 an oversized tool result is clipped', String(toolResult?.content).length <= JUDGE_TOOL_RESULT_MAX_CHARS + 80, String(toolResult?.content).length)
  check('J8 the clipping is announced to the model (not silently truncated)', /truncated to fit/.test(String(toolResult?.content)), String(toolResult?.content).slice(-120))
}
// J8b. 端口返回 ok:false（不是抛错）也必须当失败回给模型。
{
  const webTools = { search: async () => ({ ok: false, text: 'backend is installing' }) }
  const h = makeConverse((index) =>
    index === 1
      ? { text: '', toolCalls: [{ id: 'b1', name: 'web_search', input: { query: 'q' } }] }
      : { text: '', toolCalls: [{ name: PROACTIVE_DECIDE_TOOL_NAME, input: { send: false } }] },
  )
  await judge('LOCAL DIGEST ...', h.converse, { webTools })
  const toolResult = (h.log[1]?.messages ?? [])[2]
  check('J8b an ok:false outcome becomes an isError toolResult', toolResult?.isError === true, JSON.stringify(toolResult))
  check('J8b the backend message reaches the model', /backend is installing/.test(String(toolResult?.content)), String(toolResult?.content))
}
// J8c. 空 query / 空 url 在 judge 侧就被挡住（不乱烧一次真实的搜索调用）。
{
  const { webTools, searches, extracts } = makeWebTools()
  const h = makeConverse((index) =>
    index === 1
      ? {
          text: '',
          toolCalls: [
            { id: 'a', name: 'web_search', input: { query: '   ' } },
            { id: 'b', name: 'web_extract', input: { url: '' } },
          ],
        }
      : { text: '', toolCalls: [{ name: PROACTIVE_DECIDE_TOOL_NAME, input: { send: false } }] },
  )
  const res = await judge('LOCAL DIGEST ...', h.converse, { webTools })
  check('J8c empty query/url never reach the executors', searches.length === 0 && extracts.length === 0, JSON.stringify({ s: searches.length, e: extracts.length }))
  const msgs = h.log[1]?.messages ?? []
  check('J8c both bad calls still get an isError toolResult each', msgs.filter((m) => m.role === 'toolResult' && m.isError === true).length === 2, JSON.stringify(msgs.map((m) => m.role)))
  check('J8c the judgment still finishes', res.send === false && res.why === 'send-false', JSON.stringify(res))
}
// J8d. 一轮里多个工具调用：**全部**执行，并各自回一条 toolResult（顺序与调用一致）。
{
  const { webTools, searches, extracts } = makeWebTools()
  const h = makeConverse((index) =>
    index === 1
      ? {
          text: '',
          toolCalls: [
            { id: 'm1', name: 'web_search', input: { query: 'one' } },
            { id: 'm2', name: 'web_search', input: { query: 'two' } },
            { id: 'm3', name: 'web_extract', input: { url: 'https://e.com' } },
          ],
        }
      : { text: '', toolCalls: [{ name: PROACTIVE_DECIDE_TOOL_NAME, input: { send: false } }] },
  )
  const res = await judge('LOCAL DIGEST ...', h.converse, { webTools })
  check('J8d every parallel tool call in one round is executed', searches.length === 2 && extracts.length === 1, JSON.stringify({ s: searches.length, e: extracts.length }))
  const results = (h.log[1]?.messages ?? []).filter((m) => m.role === 'toolResult')
  check('J8d one toolResult per call, in call order', results.length === 3 && results.map((r) => r.toolCallId).join(',') === 'm1,m2,m3', JSON.stringify(results.map((r) => r.toolCallId)))
  check('J8d webCalls counts all three', res.webCalls === 3, res.webCalls)
}

// J9. 护栏是「工程兜底」：常量名与数值都能被读者一眼认出来。
{
  check('J9 the wall-clock guardrail is 90s', JUDGE_GUARDRAIL_TICK_BUDGET_MS === 90_000, JUDGE_GUARDRAIL_TICK_BUDGET_MS)
  check('J9 the model-call guardrail is 8', JUDGE_GUARDRAIL_MAX_MODEL_CALLS === 8, JUDGE_GUARDRAIL_MAX_MODEL_CALLS)
  const src = readFileSync(join(here, 'judge.ts'), 'utf8')
  check('J9 both guardrails are exported constants named GUARDRAIL (not product settings)', /export const JUDGE_GUARDRAIL_TICK_BUDGET_MS/.test(src) && /export const JUDGE_GUARDRAIL_MAX_MODEL_CALLS/.test(src))
  check('J9 the budget outcome is its own diagnostic value', /'budget'/.test(src))
  // 护栏必须能被执行：改小 maxCalls 立刻生效（J2 的负向对照就是靠它变红的）。
  const { webTools } = makeWebTools()
  const h = makeConverse({ text: '', toolCalls: [{ id: 'x', name: 'web_search', input: { query: 'q' } }] })
  const res = await judge('LOCAL DIGEST ...', h.converse, { webTools, maxCalls: 2, warn: () => {} })
  check('J9 a lowered maxCalls is honoured (guardrail is live, not decorative)', res.why === 'budget' && h.calls === 2, JSON.stringify({ why: res.why, calls: h.calls }))
}

// ── 负向对照（怎么证明 J2 这条断言是活的）─────────────────────────────────
//
// 本文件**没有**任何「让门自己变松」的开关（`process.env` 一个都没读）：那类开关
// 一旦留在门里，红色就不再证明实现坏了，只证明开关被拨了。所以负向对照靠**真的
// 改被测代码**，跑完还原：
//
//   $ cp judge.ts /tmp/judge.baseline.ts
//   $ sha256sum judge.ts                      # 基线
//   $ sed -i 's/JUDGE_GUARDRAIL_MAX_MODEL_CALLS = 8/JUDGE_GUARDRAIL_MAX_MODEL_CALLS = 1/' judge.ts
//   $ sha256sum judge.ts                      # 变异
//   $ node judge.selfcheck.mjs; echo EXIT=$?  # J2（连搜 5 轮）必须 FAIL，exit 1
//   $ cp /tmp/judge.baseline.ts judge.ts
//   $ sha256sum judge.ts                      # 必须与基线逐字节相同
//
// 期望的红色（变异后）：J1 / J2 / J3 / J6 全线以
// `{"send":false,"why":"budget",...,"modelCalls":1}` 变红 —— 因为「查 5 轮」和
// 「搜完再决定」都至少要 2 次往返。J2 是这次负向对照的靶心。

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
