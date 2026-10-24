#!/usr/bin/env node
/**
 * agent/converseMessages.selfcheck.mjs — #165 多轮历史 ↔ pi `Message` 的**接缝**门。
 *
 * run（仓库根）：node apps/desktop/src/main/agent/converseMessages.selfcheck.mjs
 *
 * 为什么这条接缝必须有门：`judge.ts` 的循环只有在「历史真的传下去了」时才有意义。
 * 而这一层错一个字段名（`toolCallId` / `toolName` / `arguments`）不会抛错、不会报红，
 * 只会让 provider 收到一条它不认识的 toolResult —— 线上表现是模型**反复重调同一个
 * 工具直到撞护栏**，日志里看起来像「模型不听话」。所以这里按
 * `node_modules/@earendil-works/pi-ai/dist/types.d.ts` 的形状逐字段钉住：
 *
 *   A. user → `{role:'user', content, timestamp}`。
 *   B. assistant 纯文本 → 一个 text 块 + `stopReason:'stop'`；空文本 = 空 content。
 *   C. assistant 带 toolCalls → 每个调用一个 `{type:'toolCall', id, name, arguments}`，
 *      `stopReason:'toolUse'`；坏调用（无 name / 非对象）被跳过而不是抛。
 *   D. toolResult → `{role:'toolResult', toolCallId, toolName, content:[{type:'text',...}],
 *      isError, timestamp}`；缺 toolCallId 时是空串（不是 undefined，pi 要 string）。
 *   E. `usage` / `api` / `provider` / `model` 形状合法（AssistantMessage 的必填项）。
 *   F. **顺序与条数不变**：toPiMessages 保序、不合并、不丢；坏条目被跳过。
 *   G. **永不抛**：null / undefined / 非数组 / 数组里混 null ⇒ 不抛，降级成空数组。
 *   H. 一条 toolCall ↔ 一条 toolResult 能配对（这就是多轮能继续的前提）：
 *      把 judge 产出的那条历史喂进来，id 在两边一致。
 *   I. 源码级契约：`refineOnceLlm.ts` 的 makeConverse 真的调 `toPiMessages`
 *      （而不是自己偷偷拼成一条字符串），且 `makeRefineCompleteSimple` 的
 *      「拼成一条 user」的老行为**还在**（老调用方不能被顺手改坏）。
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
const { toPiMessage, toPiMessages } = await import('./converseMessages.ts')
const MODEL = { api: 'openai-completions', provider: 'openai', id: 'gpt-test' }
const NOW = 1_760_000_000_000

// ── A. user ─────────────────────────────────────────────────────────────────
{
  const m = toPiMessage({ role: 'user', content: 'hello' }, MODEL, NOW)
  check('user message keeps role/content', m.role === 'user' && m.content === 'hello', JSON.stringify(m))
  check('user message carries a timestamp', m.timestamp === NOW, m.timestamp)
  check('a non-string user content degrades to an empty string', toPiMessage({ role: 'user', content: 42 }, MODEL, NOW).content === '', JSON.stringify(toPiMessage({ role: 'user', content: 42 }, MODEL, NOW)))
}

// ── B. assistant 纯文本 ─────────────────────────────────────────────────────
{
  const m = toPiMessage({ role: 'assistant', content: 'thinking out loud' }, MODEL, NOW)
  check('a plain assistant turn becomes one text block', m.role === 'assistant' && m.content.length === 1 && m.content[0].type === 'text' && m.content[0].text === 'thinking out loud', JSON.stringify(m.content))
  check('a plain assistant turn has stopReason stop', m.stopReason === 'stop', m.stopReason)
  const empty = toPiMessage({ role: 'assistant', content: '' }, MODEL, NOW)
  check('an empty assistant text produces an empty content array (not a blank block)', empty.content.length === 0, JSON.stringify(empty.content))
}

// ── C. assistant 带 toolCalls ───────────────────────────────────────────────
{
  const m = toPiMessage(
    {
      role: 'assistant',
      content: 'let me look',
      toolCalls: [
        { id: 'c1', name: 'web_search', input: { query: 'q', maxResults: 3 } },
        // 没有 id：id 必须补空串（pi 的 ToolCall.id 是 string，不是可选）
        { name: 'web_extract', input: { url: 'https://e.com' } },
        // 没名字：跳过
        { id: 'c3', name: '', input: {} },
        // 参数不是对象：降级成 {}，而不是抛
        { id: 'c4', name: 'web_search', input: 'not-an-object' },
      ],
    },
    MODEL,
    NOW,
  )
  check('a text block comes first, then the tool calls', m.content[0]?.type === 'text' && m.content[1]?.type === 'toolCall', JSON.stringify(m.content.map((b) => b.type)))
  const calls = m.content.filter((b) => b.type === 'toolCall')
  check('nameless tool calls are dropped', calls.length === 3, calls.length)
  check('tool call keeps its id', calls[0]?.id === 'c1', calls[0]?.id)
  check('tool call keeps its name', calls[0]?.name === 'web_search', calls[0]?.name)
  check('tool call arguments are the input object verbatim', JSON.stringify(calls[0]?.arguments) === JSON.stringify({ query: 'q', maxResults: 3 }), JSON.stringify(calls[0]?.arguments))
  check('a missing tool-call id becomes an empty string (pi wants a string)', calls[1]?.id === '', JSON.stringify(calls[1]?.id))
  check('a non-object tool-call input degrades to {}', JSON.stringify(calls[2]?.arguments) === '{}', JSON.stringify(calls[2]?.arguments))
  check('a turn with tool calls is marked toolUse', m.stopReason === 'toolUse', m.stopReason)
}

// ── D. toolResult ───────────────────────────────────────────────────────────
{
  const m = toPiMessage({ role: 'toolResult', toolCallId: 'c1', toolName: 'web_search', content: 'rows…' }, MODEL, NOW)
  check('toolResult keeps its role', m.role === 'toolResult', m.role)
  check('toolResult maps toolCallId (pi casing)', m.toolCallId === 'c1', JSON.stringify(m.toolCallId))
  check('toolResult keeps toolName', m.toolName === 'web_search', m.toolName)
  check('toolResult content is a TextContent array (pi shape)', Array.isArray(m.content) && m.content.length === 1 && m.content[0].type === 'text' && m.content[0].text === 'rows…', JSON.stringify(m.content))
  check('toolResult defaults isError to false', m.isError === false, m.isError)
  check('toolResult carries a timestamp', typeof m.timestamp === 'number', m.timestamp)
  const missingId = toPiMessage({ role: 'toolResult', toolName: 'web_search', content: 'x' }, MODEL, NOW)
  check('a missing toolCallId becomes an empty string, not undefined', missingId.toolCallId === '', JSON.stringify(missingId.toolCallId))
  const errored = toPiMessage({ role: 'toolResult', toolCallId: 'c', toolName: 't', content: 'boom', isError: true }, MODEL, NOW)
  check('isError:true is carried through', errored.isError === true, errored.isError)
}

// ── E. AssistantMessage 必填项 ─────────────────────────────────────────────
{
  const m = toPiMessage({ role: 'assistant', content: 'x' }, MODEL, NOW)
  check('assistant carries api/provider/model', m.api === MODEL.api && m.provider === MODEL.provider && m.model === MODEL.id, JSON.stringify({ api: m.api, provider: m.provider, model: m.model }))
  check('assistant carries a zeroed usage object', m.usage && typeof m.usage.totalTokens === 'number' && typeof m.usage.cost?.total === 'number', JSON.stringify(m.usage))
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens']) {
    check(`usage.${key} is a number`, typeof m.usage[key] === 'number', typeof m.usage[key])
  }
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total']) {
    check(`usage.cost.${key} is a number`, typeof m.usage.cost[key] === 'number', typeof m.usage.cost[key])
  }
}

// ── F. 保序 / 不合并 / 不丢 ────────────────────────────────────────────────
{
  const history = [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1', toolCalls: [{ id: 't1', name: 'web_search', input: { query: 'q' } }] },
    { role: 'toolResult', toolCallId: 't1', toolName: 'web_search', content: 'r1' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't2', name: 'proactive_decide', input: { send: false } }] },
  ]
  const out = toPiMessages(history, MODEL, NOW)
  check('history order is preserved verbatim', JSON.stringify(out.map((m) => m.role)) === JSON.stringify(['user', 'assistant', 'toolResult', 'assistant']), JSON.stringify(out.map((m) => m.role)))
  check('no message is merged (4 in → 4 out)', out.length === 4, out.length)
  check('nothing is dropped', out[0].content === 'u1' && out[2].content?.[0]?.text === 'r1', JSON.stringify(out[0]))
  // 一堆坏条目混进来：跳过，但好的一条不少。
  const mixed = toPiMessages([null, { role: 'user', content: 'ok' }, undefined, { role: 'nonsense', content: 'x' }, 'string'], MODEL, NOW)
  check('malformed entries are skipped, good ones survive', mixed.length >= 1 && mixed.some((m) => m.role === 'user' && m.content === 'ok'), JSON.stringify(mixed.map((m) => m.role)))
}

// ── G. 永不抛 ───────────────────────────────────────────────────────────────
for (const bad of [null, undefined, 'nope', 42, {}, false]) {
  let threw = null
  let out = null
  try {
    out = toPiMessages(bad, MODEL, NOW)
  } catch (err) {
    threw = err
  }
  check(`toPiMessages(${JSON.stringify(bad)}) never throws`, threw === null, threw)
  check(`toPiMessages(${JSON.stringify(bad)}) yields an empty list`, Array.isArray(out) && out.length === 0, JSON.stringify(out))
}

// ── H. toolCall ↔ toolResult 能配对（多轮能继续的前提）───────────────────
{
  const history = [
    { role: 'user', content: 'digest' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'pair-1', name: 'web_search', input: { query: 'q' } }] },
    { role: 'toolResult', toolCallId: 'pair-1', toolName: 'web_search', content: 'rows' },
  ]
  const out = toPiMessages(history, MODEL, NOW)
  const callIds = out.flatMap((m) => (m.role === 'assistant' ? m.content.filter((b) => b.type === 'toolCall').map((b) => b.id) : []))
  const resultIds = out.flatMap((m) => (m.role === 'toolResult' ? [m.toolCallId] : []))
  check('every toolResult id has a matching toolCall id', JSON.stringify(callIds) === JSON.stringify(resultIds) && callIds.length === 1, JSON.stringify({ callIds, resultIds }))
}

// ── I. 源码级契约 ───────────────────────────────────────────────────────────
{
  const src = readFileSync(join(here, 'refineOnceLlm.ts'), 'utf8')
  check('makeConverse routes history through toPiMessages', /toPiMessages\(messages, modelRef/.test(src), 'makeConverse does not use toPiMessages')
  check('makeConverse passes the system prompt as context.systemPrompt', /systemPrompt: typeof systemPrompt === 'string'/.test(src), 'systemPrompt not mapped to context')
  check('makeConverse sets context.messages (a real history, not one fused turn)', /messages: toPiMessages\(/.test(src), 'context.messages missing')
  // 老端口的老行为必须还在：拼成一条 user。改坏它 = refineOnce/completeOnce 静默变样。
  check('makeRefineCompleteSimple still fuses system+user into ONE message (old callers unchanged)', /content: `\$\{systemPrompt\}\\n\\n\$\{body\}`/.test(src), 'the single-shot path was altered')
  check('the two ports share one model resolution (no duplicated auth block)', (src.match(/async function resolveRefineModel/g) ?? []).length === 1 && (src.match(/createRunModelRuntime\(/g) ?? []).length === 1, JSON.stringify({ resolve: (src.match(/resolveRefineModel/g) ?? []).length, runtime: (src.match(/createRunModelRuntime\(/g) ?? []).length }))
  check('makeConverse never throws on a failed round trip (returns stopReason error)', /stopReason: 'error'/.test(src), 'no error fallback')
  check('makeConverse raises maxTokens when tools are present (lane E rule)', /tools && tools.length > 0 \? 4096 : 2048/.test(src), 'maxTokens rule missing')
}

// ── J. 端到端：映射出来的历史真的能过 pi 的请求管线 ───────────────────────
//  前面 I 段钉的是「源码里调了 toPiMessages」，这里钉的是**结果**：把映射出来
//  的消息交给 pi 自己的 faux provider（不改网络、不读凭据），由 provider 侧
//  真的接收一次请求。字段名写错（toolCallId / arguments）在这一步会直接不成立
//  —— 因为 provider 拿不到那条 toolResult，或者拿不到 tool 的 arguments。
{
  const compat = await import('@earendil-works/pi-ai/compat')
  const reg = compat.registerFauxProvider({
    provider: 'converseSelfcheck',
    api: 'converse-selfcheck-api',
    models: [{ id: 'converse-selfcheck-1' }],
  })
  try {
    const seenContexts = []
    reg.setResponses([
      (ctx) => {
        seenContexts.push(JSON.parse(JSON.stringify(ctx)))
        return compat.fauxAssistantMessage([compat.fauxText('done')])
      },
    ])
    const model = reg.getModel('converse-selfcheck-1')
    const history = toPiMessages(
      [
        { role: 'user', content: 'LOCAL DIGEST' },
        { role: 'assistant', content: 'need to check', toolCalls: [{ id: 'c1', name: 'web_search', input: { query: 'deadline', maxResults: 3 } }] },
        { role: 'toolResult', toolCallId: 'c1', toolName: 'web_search', content: 'rows here', isError: false },
      ],
      { api: model.api, provider: model.provider, id: model.id },
      NOW,
    )
    const out = await compat.completeSimple(model, { systemPrompt: 'SYS', messages: history })
    check('a mapped history is accepted by a real pi provider round trip', out?.stopReason === 'stop' || out?.stopReason === 'toolUse', JSON.stringify(out?.stopReason))
    const got = seenContexts[0]
    check('the provider received all three messages (nothing collapsed into one)', got?.messages?.length === 3, JSON.stringify(got?.messages?.map?.((m) => m.role)))
    check('the provider received the toolResult with the matching id', got?.messages?.[2]?.role === 'toolResult' && got?.messages?.[2]?.toolCallId === 'c1', JSON.stringify(got?.messages?.[2]))
    check('the provider received the assistant tool call with its arguments', got?.messages?.[1]?.content?.some?.((b) => b.type === 'toolCall' && b.name === 'web_search' && b.arguments?.query === 'deadline'), JSON.stringify(got?.messages?.[1]?.content))
    check('the system prompt travelled as context.systemPrompt', got?.systemPrompt === 'SYS', got?.systemPrompt)
  } finally {
    reg.unregister()
  }
}

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
