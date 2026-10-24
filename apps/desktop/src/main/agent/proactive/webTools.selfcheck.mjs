#!/usr/bin/env node
/**
 * proactive/webTools.selfcheck.mjs — #165 裁判联网查证的**生产适配层**门。
 *
 * run（仓库根）：node apps/desktop/src/main/agent/proactive/webTools.selfcheck.mjs
 *
 * 为什么这个文件需要单独的门：`judge.selfcheck.mjs` 打的是**端口契约**（用假执行
 * 函数），证明不了「真的接到 ddgs 包上能不能用」。而这一层恰好是最容易悄悄坏掉的
 * 地方 —— 参数名写错（`maxResults` vs `max-results`）、把 ddgs 的 gate 状态
 * （`{status:'installing'}`，首次使用要装 60MB 私有 Python）当成搜索结果、把
 * `{ok:false}` 当成正文回给模型。任何一条都会让裁判拿脏事实下判断。
 *
 * 断言：
 *   A. 工具名就是 ddgs 包声明的两个原生工具（`plugin.ddgs.search` / `.extract`）。
 *   B. search：query 原样转发、`maxResults` 翻成 ddgs 认识的 `max-results`；
 *      越界（0 / 99 / NaN）被夹到 1..20，缺省走 5。
 *   C. search：正常的 `{results:[...]}` 被压成模型好读的编号行（title / url / snippet），
 *      条数按上限裁，snippet 超长被裁并带省略号。
 *   D. search：空结果 ⇒ `ok:true` + 「No results for …」（不是错误，是个真事实）。
 *   E. search：ddgs 的 gate 状态（installing / error）⇒ `ok:false`，**绝不**当成结果。
 *   F. extract：url 转发、正文包在「Content of <url>」里、`truncated` 明确告知。
 *   G. extract：非 http(s) url 在本地就被拒（不浪费一次真实抓取）。
 *   H. **永不抛**：invoke 抛错 / 返回 `{ok:false}` / 返回 null / 返回怪形状 ⇒
 *      全部 `ok:false` + 可读 text；没有任何一条路径 reject。
 *   I. invoke 未注入（`undefined`）⇒ 每个调用都回 `ok:false` 的「不可用」而不是抛。
 *   J. 端口形状真的能被 `judge.ts` 消费：把本文件产出的端口喂给真 `judge`，
 *      模型搜一次再决定 ⇒ 注入的 invoke 收到的是 ddgs 参数、judge 拿到的是脏/净文本。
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
const {
  makeProactiveWebTools,
  DDGS_SEARCH_TOOL,
  DDGS_EXTRACT_TOOL,
  WEB_TOOL_MAX_RESULT_ROWS,
  WEB_TOOL_SNIPPET_MAX_CHARS,
} = await import('./webTools.ts')
const { WEB_SEARCH_MAX_RESULTS_DEFAULT } = await import('./judgePrompt.ts')

/** 记录每次 invoke 的假宿主；`reply` 决定返回什么。 */
function makeInvoke(reply) {
  const calls = []
  const invoke = async (name, args) => {
    calls.push({ name, args })
    if (reply instanceof Error) throw reply
    return typeof reply === 'function' ? reply(name, args) : reply
  }
  return { invoke, calls }
}

// ── A. 工具名对齐 ddgs 包声明的原生工具 ─────────────────────────────────────
{
  check('the search tool name matches the ddgs pack', DDGS_SEARCH_TOOL === 'plugin.ddgs.search', DDGS_SEARCH_TOOL)
  check('the extract tool name matches the ddgs pack', DDGS_EXTRACT_TOOL === 'plugin.ddgs.extract', DDGS_EXTRACT_TOOL)
  // 真去读包的 tools.json：工具名一旦改名，这行先红，而不是等到线上裁判查不到东西。
  const packTools = JSON.parse(readFileSync(join(here, '..', '..', '..', '..', 'resources', 'plugins', 'ddgs', 'tools.json'), 'utf8'))
  const names = (packTools.tools ?? []).map((t) => t.name).sort()
  check('the ddgs pack really declares search + extract', JSON.stringify(names) === JSON.stringify(['extract', 'search', 'status']), JSON.stringify(names))
  const searchSpec = (packTools.tools ?? []).find((t) => t.name === 'search')
  check('the ddgs search schema still takes query + max-results', JSON.stringify(searchSpec?.parameters?.required) === JSON.stringify(['query']) && Object.keys(searchSpec?.parameters?.properties ?? {}).includes('max-results'), JSON.stringify(searchSpec?.parameters?.required))
}

// ── B. search 参数翻译 ──────────────────────────────────────────────────────
{
  const { invoke, calls } = makeInvoke({ ok: true, value: { results: [{ title: 'T', url: 'https://e.com', snippet: 'S' }] } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  const out = await tools.search({ query: '  deadline 2026  ', maxResults: 3 })
  check('search forwards the trimmed query verbatim', calls[0]?.args?.query === 'deadline 2026', JSON.stringify(calls[0]?.args))
  check('search translates maxResults → ddgs "max-results"', calls[0]?.args?.['max-results'] === 3, JSON.stringify(calls[0]?.args))
  check('search calls the ddgs search tool', calls[0]?.name === DDGS_SEARCH_TOOL, calls[0]?.name)
  check('a normal result set comes back ok:true', out.ok === true, JSON.stringify(out))
}
for (const [given, expected] of [
  [0, 1],
  [-5, 1],
  [99, 20],
  [NaN, WEB_SEARCH_MAX_RESULTS_DEFAULT],
  [undefined, WEB_SEARCH_MAX_RESULTS_DEFAULT],
  [2.6, 3],
]) {
  const { invoke, calls } = makeInvoke({ ok: true, value: { results: [] } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  await tools.search({ query: 'q', maxResults: given })
  check(`search clamps maxResults ${String(given)} → ${expected}`, calls[0]?.args?.['max-results'] === expected, calls[0]?.args?.['max-results'])
}

// ── C. 结果格式化 ───────────────────────────────────────────────────────────
{
  const many = Array.from({ length: 20 }, (_, i) => ({
    title: `Title ${i}`,
    url: `https://e.com/${i}`,
    snippet: 's'.repeat(WEB_TOOL_SNIPPET_MAX_CHARS + 50),
  }))
  const { invoke } = makeInvoke({ ok: true, value: { results: many } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  const out = await tools.search({ query: 'many', maxResults: 20 })
  const rows = String(out.text).split('\n').filter((l) => /^\d+\. /m.test(l))
  check('search caps the rows handed to the model', rows.length === WEB_TOOL_MAX_RESULT_ROWS, rows.length)
  check('search announces how many results there were', /Search results for "many" \(20\)/.test(String(out.text)), String(out.text).slice(0, 120))
  check('search includes url lines', String(out.text).includes('https://e.com/0'), String(out.text).slice(0, 200))
  check('an over-long snippet is clipped with an ellipsis', String(out.text).includes('…'), String(out.text).length)
  // 结果里的换行/缩进被压平（否则会打乱编号行的可读性）。
  const messy = await makeProactiveWebTools({ dataRoot: '/x', invoke: async () => ({ ok: true, value: { results: [{ title: 'a\n  b', url: 'u', snippet: 'c\n\td' }] } }) }).search({ query: 'q' })
  check('title/snippet whitespace is collapsed', /1\. a b/.test(String(messy.text)) && /c d/.test(String(messy.text)), String(messy.text))
}

// ── D. 空结果不是错误 ───────────────────────────────────────────────────────
{
  const { invoke } = makeInvoke({ ok: true, value: { results: [] } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  const out = await tools.search({ query: 'nothing here' })
  check('an empty result set is ok:true (it is a fact, not a failure)', out.ok === true, JSON.stringify(out))
  check('the empty result is stated explicitly to the model', /No results for "nothing here"/.test(out.text), out.text)
}

// ── E. ddgs 的 gate 状态绝不能被当成结果 ────────────────────────────────────
for (const status of ['installing', 'error']) {
  const { invoke } = makeInvoke({ ok: true, value: { status, message: 'downloading the private Python runtime' } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  const out = await tools.search({ query: 'q' })
  check(`a ${status} gate status is an error, not a search result`, out.ok === false, JSON.stringify(out))
  check(`the ${status} gate message reaches the model`, /downloading the private Python runtime/.test(out.text), out.text)
}

// ── F. extract 格式化 ───────────────────────────────────────────────────────
{
  const { invoke, calls } = makeInvoke({ ok: true, value: { content: '  the article body  ', chars: 18, truncated: true } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  const out = await tools.extract({ url: 'https://e.com/a' })
  check('extract calls the ddgs extract tool', calls[0]?.name === DDGS_EXTRACT_TOOL, calls[0]?.name)
  check('extract forwards the url', calls[0]?.args?.url === 'https://e.com/a', JSON.stringify(calls[0]?.args))
  check('extract wraps the body with the source url', /Content of https:\/\/e\.com\/a/.test(out.text), out.text.slice(0, 120))
  check('extract trims the body', String(out.text).includes('the article body'), out.text)
  check('extract tells the model when the pack truncated the page', /the pack truncated it/.test(out.text), out.text)
}
{
  const { invoke } = makeInvoke({ ok: true, value: { content: '', chars: 0 } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  const out = await tools.extract({ url: 'https://e.com/empty' })
  check('an empty extraction is an error (there is nothing to read)', out.ok === false, JSON.stringify(out))
}

// ── G. 非 http(s) url 在本地就被拒 ─────────────────────────────────────────
for (const bad of ['', '   ', 'file:///etc/passwd', 'javascript:alert(1)', 'example.com']) {
  const { invoke, calls } = makeInvoke({ ok: true, value: { content: 'x' } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  const out = await tools.extract({ url: bad })
  check(`extract rejects ${JSON.stringify(bad)} without calling the pack`, out.ok === false && calls.length === 0, JSON.stringify({ out, calls: calls.length }))
}
{
  const { invoke, calls } = makeInvoke({ ok: true, value: { results: [] } })
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  const out = await tools.search({ query: '   ' })
  check('search rejects an empty query without calling the pack', out.ok === false && calls.length === 0, JSON.stringify({ out, calls: calls.length }))
}

// ── H. 永不抛 ───────────────────────────────────────────────────────────────
const BAD_INVOKES = [
  new Error('ECONNREFUSED'),
  { ok: false, message: 'plugin not found or disabled: ddgs' },
  { ok: false },
  null,
  undefined,
  'a string',
  { ok: true, value: null },
  { ok: true, value: { nonsense: true } },
]
for (const reply of BAD_INVOKES) {
  const { invoke } = makeInvoke(reply)
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  let threw = null
  let out = null
  try {
    out = await tools.search({ query: 'q' })
  } catch (err) {
    threw = err
  }
  check(`search never throws when invoke returns ${String(reply instanceof Error ? 'Error' : JSON.stringify(reply)).slice(0, 40)}`, threw === null, threw)
  check(`…and reports ok:false instead`, out?.ok === false, JSON.stringify(out))
  check(`…with a non-empty message for the model`, typeof out?.text === 'string' && out.text.length > 0, JSON.stringify(out))
}
{
  const { invoke } = makeInvoke(new Error('extract blew up'))
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  let threw = null
  let out = null
  try {
    out = await tools.extract({ url: 'https://e.com/x' })
  } catch (err) {
    threw = err
  }
  check('extract never throws when the pack blows up', threw === null, threw)
  check('extract surfaces the real error text to the model', /extract blew up/.test(out?.text ?? ''), out?.text)
}

// ── I. invoke 未注入 ⇒ 「不可用」而不是崩 ───────────────────────────────────
for (const missing of [undefined, null, {}]) {
  const tools = makeProactiveWebTools({ dataRoot: '/x', invoke: missing })
  const s = await tools.search({ query: 'q' })
  const e = await tools.extract({ url: 'https://e.com/x' })
  check(`search with invoke=${String(missing)} reports unavailable`, s.ok === false && /not available/.test(s.text), JSON.stringify(s))
  check(`extract with invoke=${String(missing)} reports unavailable`, e.ok === false && /not available/.test(e.text), JSON.stringify(e))
}

// ── J. 真的能被 judge.ts 消费 ───────────────────────────────────────────────
{
  const { judge } = await import('./judge.ts')
  const { invoke, calls } = makeInvoke({ ok: true, value: { results: [{ title: 'Deadline', url: 'https://e.com/d', snippet: 'closes tomorrow' }] } })
  const webTools = makeProactiveWebTools({ dataRoot: '/x', invoke })
  let round = 0
  const converse = async ({ tools: offered }) => {
    round += 1
    if (round === 1) {
      // 端口真的把搜索工具暴露给了模型。
      if (!offered?.some?.((t) => t.name === 'web_search')) throw new Error('web_search was not offered')
      return { text: '', toolCalls: [{ id: 'a1', name: 'web_search', input: { query: 'deadline' } }] }
    }
    return { text: '', toolCalls: [{ id: 'a2', name: 'proactive_decide', input: { send: true, title: 'Deadline tomorrow', body: 'The thing you wait for closes tomorrow.', reason: 'time_sensitive' } }] }
  }
  const res = await judge('DIGEST', converse, { webTools })
  check('the production adapter plugs into judge without any shim', res.send === true, JSON.stringify(res))
  check('the adapter actually hit the ddgs pack once', calls.length === 1 && calls[0]?.name === DDGS_SEARCH_TOOL, JSON.stringify(calls))
}

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
