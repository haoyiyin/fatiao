#!/usr/bin/env node
/**
 * proactive/judgePrompt.selfcheck.mjs — #165 主动消息：digest + prompt 的**纯字符串**门。
 *
 * run（仓库根）：node apps/desktop/src/main/agent/proactive/judgePrompt.selfcheck.mjs
 *                （需要 TS 语义时 node --import tsx <同文件>，两种跑法都绿过）
 *
 * 为什么门在这里：plan §3.2 说裁判 prompt 是**产品规格**（五类理由 + 四条过滤 +
 * 工具调用规则），不是随便一段文案。少一个 reason 字面量，那一类主动消息就永远
 * 发不出去；忘了「必须调用 proactive_decide」，模型就会用自然语言回答、等于天天
 * 不发（或者更糟：以为文本能决定发不发）。所以这里同时钉两份东西：
 * `digest.ts`（有界 + 新鲜度截断 + 空输入不抛）与 `judgePrompt.ts` + 工具 schema。
 *
 * 断言：
 *   A. digest：空输入也能构造（不抛），且含四个事实 section。
 *   B. digest **总上限 8000**：塞 200 条超长标题，输出 ≤ 8000，且留下的
 *      **全是最新的**（最旧那条的标题必须不在正文里 —— 这就是「按新鲜度截」）。
 *   C. digest 单字段上限：一条 10 万字符的标题不会把别的 section 挤掉。
 *   D. digest 确定性：同一批输入两次输出逐字节一致。
 *   E. prompt：五类 reason 字面量全在 system 里；四条 filter 字面量全在；
 *      `proactive_decide` 被点名；明确写了「不调用工具 = 不发」；旧输出格式
 *      （首行标题 / 空行 / 正文 / 80 字符）与 `[SILENT]` 概念都已删除。
 *   E2. 工具 schema：`send` 是 required boolean；title/body/reason/evidence 都声明了；
 *      reason 是五选一的枚举；evidence 的 kind 是五类且最多 5 条。
 *   F. prompt：system+user ≤ MAX_PROMPT_CHARS(20000)，digest 空也能构造。
 *   G. prompt：digest 被截断时，超长 digest 也不会让总长越界（硬截路径）。
 *   H. 负向对照（MUT）：把 MAX_DIGEST_CHARS 的截断循环短路 ⇒ B 必红；
 *      FATIAO_PROMPT_MUT=drop-tool 删掉工具名 ⇒ E 红。
 *
 * Mutation knobs（只影响本文件的内存 monkeypatch，绝不写回仓库）：
 *   FATIAO_PROMPT_MUT=no-truncate   跳过新鲜度截断循环 ⇒ B 红
 *   FATIAO_PROMPT_MUT=drop-reason   从 system 里删掉一个 reason 字面量 ⇒ E 红
 *   FATIAO_PROMPT_MUT=drop-tool     从 system 里删掉 proactive_decide ⇒ E 红
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MUT = process.env.FATIAO_PROMPT_MUT || ''
const here = dirname(fileURLToPath(import.meta.url))

// TS 无扩展名相对导入（./digest / ./judgePrompt）在 plain node 下要补 .ts。
const { registerHooks } = await import('node:module')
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
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 300)}`}`)
  }
}

const NOW = 1_760_000_000_000

// ── MUT: no-truncate — 把截断循环剥掉，B 必须变红 ─────────────────────────────
// 直接改源码文件是禁止的（会污染仓库），所以这里用「同一算法但不截断」的对照实现：
// 只有当 MUT 打开时，B 才会用这个对照实现来证明截断真的在起作用。
function buildDigestNoTruncate(digestModule, inputs, opts) {
  if (MUT !== 'no-truncate') return digestModule.buildDigest(inputs, opts)
  // 全量渲染（无上限）：模拟「实现忘了截断」。
  const rows = []
  for (const s of inputs.sessions ?? []) rows.push(`- session ${s.id} · ${s.title}`)
  for (const a of inputs.artifacts ?? []) rows.push(`- artifact ${a.id} · ${a.title}`)
  return ['LOCAL DIGEST', ...rows].join('\n')
}

const digestModule = await import('./digest.ts')
const promptModule = await import('./judgePrompt.ts')
const { buildDigest, MAX_DIGEST_CHARS, pickEvidence } = digestModule
const {
  buildJudgePrompt,
  JUDGE_SYSTEM_PROMPT,
  MAX_PROMPT_CHARS,
  PROACTIVE_REASONS,
  PROACTIVE_FILTERS,
  PROACTIVE_DECIDE_TOOL,
  PROACTIVE_DECIDE_TOOL_NAME,
  PROACTIVE_DECIDE_PARAMETERS,
  PROACTIVE_TOOL_EVIDENCE_KINDS,
  PROACTIVE_TOOL_EVIDENCE_MAX,
  PROACTIVE_TOOL_TITLE_MAX_CHARS,
  PROACTIVE_TOOL_BODY_MAX_CHARS,
  WEB_SEARCH_TOOL,
  WEB_SEARCH_TOOL_NAME,
  WEB_EXTRACT_TOOL,
  WEB_EXTRACT_TOOL_NAME,
  WEB_SEARCH_PARAMETERS,
  WEB_EXTRACT_PARAMETERS,
  WEB_SEARCH_MAX_RESULTS_DEFAULT,
  WEB_SEARCH_MAX_RESULTS_LIMIT,
} = promptModule

// ── A. 空输入构造 ────────────────────────────────────────────────────────────
check('MAX_DIGEST_CHARS is 8000 (§3.1)', MAX_DIGEST_CHARS === 8000, MAX_DIGEST_CHARS)
check('MAX_PROMPT_CHARS is 20000 (§3.2)', MAX_PROMPT_CHARS === 20000, MAX_PROMPT_CHARS)

let emptyDigest = ''
let emptyThrew = null
try {
  emptyDigest = buildDigest({}, { now: NOW })
} catch (err) {
  emptyThrew = err
}
check('buildDigest({}) does not throw (empty library is normal, §3.1)', emptyThrew === null, emptyThrew)
check('empty digest still has all four fact sections', ['RECENT SESSIONS', 'RECENT ARTIFACTS', 'RECENT AUTOMATION RUNS', 'RECENT APPROVALS'].every((h) => emptyDigest.includes(h)), emptyDigest.slice(0, 200))
check('empty digest says (none) instead of silently empty sections', (emptyDigest.match(/- \(none\)/g) ?? []).length === 4, emptyDigest)
check('empty digest is well under the cap', emptyDigest.length <= MAX_DIGEST_CHARS)

// ── B. 新鲜度截断 ─────────────────────────────────────────────────────────────
// 40 条（4 个 section × 10）每行都被字段级上限压到 ~150-200 字符，总量刚好在 8000
// 以下，所以「新鲜度截断」必须用一个更小的预算来驱动：`maxChars` 是 digest.ts
// 公开的自检开关（生产永远走 MAX_DIGEST_CHARS）。同一个算法、同一个摘行循环。
const HOUR = 3_600_000
const LONG = 'x'.repeat(290)
const mkBig = () => ({
  sessions: Array.from({ length: 10 }, (_, i) => ({
    id: `sess-${String(i).padStart(3, '0')}`,
    title: `${i === 0 ? 'OLDEST-SENTINEL ' : ''}${LONG}`,
    at: NOW - (40 - i) * HOUR,
  })),
  artifacts: Array.from({ length: 10 }, (_, i) => ({
    id: `art-${String(i).padStart(3, '0')}`,
    title: LONG,
    at: NOW - (30 - i) * HOUR,
  })),
  runs: Array.from({ length: 10 }, (_, i) => ({
    jobId: `job-${String(i).padStart(3, '0')}`,
    status: 'ok',
    at: NOW - (20 - i) * HOUR,
    message: LONG,
  })),
  approvals: Array.from({ length: 10 }, (_, i) => ({
    toolName: `tool-${String(i).padStart(3, '0')}`,
    allow: true,
    at: NOW - (10 - i) * HOUR,
    reason: LONG,
  })),
})
const bigInputs = mkBig()
const TIGHT_BUDGET = 2500
const bigDigest = buildDigestNoTruncate(digestModule, bigInputs, { now: NOW, maxChars: TIGHT_BUDGET })
check('a 40-item digest is clipped to the budget', bigDigest.length <= TIGHT_BUDGET, `${bigDigest.length} chars`)
check(
  'freshness truncation keeps the NEWEST items (oldest sentinel is gone)',
  !bigDigest.includes('OLDEST-SENTINEL'),
  bigDigest.slice(0, 300),
)
// 用宽一点的预算让会话 section 也在场，证明摘行是「先摘最旧」而不是「先摘整段」。
const midDigest = buildDigest(bigInputs, { now: NOW, maxChars: 6500 })
check(
  'a wider budget keeps the most recent session (truncation is per-row, not per-section)',
  midDigest.includes('sess-009') && !midDigest.includes('OLDEST-SENTINEL'),
  midDigest.slice(0, 300),
)
check(
  'the survivors are from the newest sections (approvals beat 40h-old sessions)',
  bigDigest.includes('RECENT APPROVALS') && bigDigest.includes('tool-009'),
  bigDigest.slice(0, 300),
)
check(
  'section counts reflect the rows actually shown (no lying "(10)" header)',
  /RECENT SESSIONS \(0\)/.test(bigDigest) && /RECENT APPROVALS \(\d+\)/.test(bigDigest),
  bigDigest.slice(0, 300),
)
check('truncation is announced to the model', /truncated \d+ older item/.test(bigDigest), bigDigest.slice(-160))
// 同一批输入按生产上限（8000）渲染也必须 ≤ 8000（字段级上限保证它装得下）。
const bigFull = buildDigest(bigInputs, { now: NOW })
check('the same 40 items fit under the production 8000 cap', bigFull.length <= MAX_DIGEST_CHARS, `${bigFull.length} chars`)

// ── C. 单字段上限：一条 10 万字符标题不挤掉其它 section ──────────────────────
const monster = buildDigest(
  {
    sessions: [{ id: 's-big', title: 'y'.repeat(100_000), at: NOW }],
    artifacts: [{ id: 'art-1', title: 'Quarterly deck', at: NOW - 1000, format: 'deck', status: 'final' }],
  },
  { now: NOW },
)
check('a 100k-char title is clipped, not fatal', monster.length <= MAX_DIGEST_CHARS, `${monster.length} chars`)
check('a 100k-char title does not evict other sections', monster.includes('Quarterly deck'), monster.slice(0, 200))

// ── D. 确定性 ────────────────────────────────────────────────────────────────
const determinismInputs = {
  sessions: [
    { id: 'b', title: 'B', at: NOW - 1000 },
    { id: 'a', title: 'A', at: NOW - 1000 },
  ],
  runs: [
    { jobId: 'j2', status: 'ok', at: NOW - 500 },
    { jobId: 'j1', status: 'fail', at: NOW - 500 },
  ],
  memorySummary: 'prefers short answers',
}
const det1 = buildDigest(determinismInputs, { now: NOW })
const det2 = buildDigest(determinismInputs, { now: NOW })
check('buildDigest is byte-identical for the same input (deterministic order)', det1 === det2)

// pickEvidence: 正文点名的排前面，其余按新鲜度；足够稳定
const ev = pickEvidence(
  {
    sessions: [{ id: 'sess-old', title: 'old chat', at: NOW - 999_000 }],
    artifacts: [{ id: 'art-new', title: 'fresh deck', at: NOW }],
  },
  'the deck you asked for',
  2,
)
check('pickEvidence returns at most `limit` rows', ev.length <= 2, JSON.stringify(ev))
check(
  'pickEvidence ranks the item named in the body first',
  ev[0]?.id === 'art-new',
  JSON.stringify(ev),
)

// ── E. prompt 规格字面量 ────────────────────────────────────────────────────
const mutatedSystem =
  MUT === 'drop-reason'
    ? JUDGE_SYSTEM_PROMPT.replace('new_opportunity', 'opportunity')
    : MUT === 'drop-tool'
      ? JUDGE_SYSTEM_PROMPT.split('proactive_decide').join('the tool')
      : JUDGE_SYSTEM_PROMPT
for (const reason of PROACTIVE_REASONS) {
  check(`system prompt names reason '${reason}'`, mutatedSystem.includes(reason))
}
for (const filter of PROACTIVE_FILTERS) {
  check(`system prompt names filter '${filter}'`, mutatedSystem.includes(filter))
}
// 工具调用是**唯一**的表达方式（用户定稿：文本约定已彻底删除）。
check('system prompt names the proactive_decide tool', mutatedSystem.includes('proactive_decide'))
check(
  'system prompt says the decision is expressed ONLY through the tool call',
  /expressed ONLY through the proactive_decide tool call/i.test(mutatedSystem),
  mutatedSystem.slice(0, 600),
)
check(
  'system prompt says a reply without the tool call means do not send',
  /without this tool call counts as "do not send"/i.test(mutatedSystem),
  mutatedSystem.slice(0, 900),
)
check(
  'system prompt tells the model to send=false instead of writing a silent note',
  /send: false\b/.test(mutatedSystem) && /Do not write a message, an explanation/i.test(mutatedSystem),
  mutatedSystem.slice(0, 1200),
)
check('system prompt says the default answer is silence', /default answer is silence/i.test(mutatedSystem))
check('system prompt refuses status reports / summaries', /Do not send summaries/i.test(mutatedSystem))
// 旧概念必须真的消失（不是「留着但不用」）。
check('system prompt has no [SILENT] token anymore', !/\[SILENT\]/.test(mutatedSystem))
check('system prompt no longer teaches a title-line/blank-line output format', !/Line 1 is the title/i.test(mutatedSystem) && !/Line 2 is blank/i.test(mutatedSystem))
check('judgePrompt.ts exports no SILENT_TOKEN', !('SILENT_TOKEN' in promptModule))
check('PROACTIVE_REASONS is exactly the five §1 enum values', PROACTIVE_REASONS.length === 5, PROACTIVE_REASONS.join(','))
check('PROACTIVE_FILTERS is exactly the four §3 filters', PROACTIVE_FILTERS.length === 4, PROACTIVE_FILTERS.join(','))

// ── E2. 工具 schema（「发不发」的唯一裁决面）────────────────────────────────
{
  const schema = PROACTIVE_DECIDE_PARAMETERS
  check('tool name is proactive_decide', PROACTIVE_DECIDE_TOOL.name === 'proactive_decide' && PROACTIVE_DECIDE_TOOL_NAME === 'proactive_decide', PROACTIVE_DECIDE_TOOL.name)
  check('tool has a non-empty description', typeof PROACTIVE_DECIDE_TOOL.description === 'string' && PROACTIVE_DECIDE_TOOL.description.length > 100, PROACTIVE_DECIDE_TOOL.description?.slice(0, 80))
  check('tool description says send:false means no message body', /send=false/.test(PROACTIVE_DECIDE_TOOL.description) && /Do not put a message/i.test(PROACTIVE_DECIDE_TOOL.description), PROACTIVE_DECIDE_TOOL.description.slice(0, 400))
  check('tool description says a reply without the call means do not send', /without this tool call means "do not send"/.test(PROACTIVE_DECIDE_TOOL.description), PROACTIVE_DECIDE_TOOL.description.slice(-300))
  check('schema type is object', schema.type === 'object', JSON.stringify(schema).slice(0, 120))
  check('send is the only required field', JSON.stringify(schema.required) === JSON.stringify(['send']), JSON.stringify(schema.required))
  check('send is declared as a boolean', schema.properties?.send?.type === 'boolean', JSON.stringify(schema.properties?.send))
  for (const field of ['title', 'body', 'reason', 'evidence']) {
    check(`schema declares '${field}'`, !!schema.properties?.[field], JSON.stringify(Object.keys(schema.properties ?? {})))
  }
  check('title/body are declared as strings with a maxLength', schema.properties.title.type === 'string' && schema.properties.title.maxLength === PROACTIVE_TOOL_TITLE_MAX_CHARS && schema.properties.body.type === 'string' && schema.properties.body.maxLength === PROACTIVE_TOOL_BODY_MAX_CHARS, JSON.stringify({ t: schema.properties.title, b: schema.properties.body }).slice(0, 300))
  const reasonJson = JSON.stringify(schema.properties.reason)
  check('reason is an enum of exactly the five §1 reasons', PROACTIVE_REASONS.every((r) => reasonJson.includes(`"const":"${r}"`)) && (reasonJson.match(/"const"/g) ?? []).length === 5, reasonJson.slice(0, 400))
  const evidenceJson = JSON.stringify(schema.properties.evidence)
  check('evidence is an array capped at 5', schema.properties.evidence.type === 'array' && schema.properties.evidence.maxItems === PROACTIVE_TOOL_EVIDENCE_MAX, JSON.stringify({ type: schema.properties.evidence.type, maxItems: schema.properties.evidence.maxItems }))
  check('evidence items declare kind + id', evidenceJson.includes('"kind"') && evidenceJson.includes('"id"'), evidenceJson.slice(0, 300))
  check('evidence kind is limited to the five §1 kinds', PROACTIVE_TOOL_EVIDENCE_KINDS.every((k) => evidenceJson.includes(`"const":"${k}"`)) && (evidenceJson.match(/"const"/g) ?? []).length === 5, evidenceJson.slice(0, 500))
  check('schema forbids extra properties', schema.additionalProperties === false, schema.additionalProperties)
}

// ── E3. 联网工具的 schema + system prompt 里的「先查再判」───────────────────
//  用户定稿：裁判判「值不值得打扰」时可以（也应该）主动联网。这里钉两件事：
//   ① 两个工具的参数对齐 ddgs 包（search: query + maxResults；extract: url）；
//   ② description / system prompt 把**使用边界**写清了（只在判断确实依赖外部
//      信息时用，不做泛泛的背景调研）；否则模型会把每次裁判都变成一次搜索。
{
  check('web_search tool is named web_search', WEB_SEARCH_TOOL.name === 'web_search' && WEB_SEARCH_TOOL_NAME === 'web_search', WEB_SEARCH_TOOL.name)
  check('web_extract tool is named web_extract', WEB_EXTRACT_TOOL.name === 'web_extract' && WEB_EXTRACT_TOOL_NAME === 'web_extract', WEB_EXTRACT_TOOL.name)

  const search = WEB_SEARCH_PARAMETERS
  check('web_search schema is an object with only query required', search.type === 'object' && JSON.stringify(search.required) === JSON.stringify(['query']), JSON.stringify(search.required))
  check('web_search.query is a string', search.properties?.query?.type === 'string', JSON.stringify(search.properties?.query))
  check('web_search.maxResults is an optional integer 1..20', search.properties?.maxResults?.type === 'integer' && search.properties?.maxResults?.minimum === 1 && search.properties?.maxResults?.maximum === 20, JSON.stringify(search.properties?.maxResults))
  check('WEB_SEARCH_MAX_RESULTS_LIMIT is 20 and the default is 5', WEB_SEARCH_MAX_RESULTS_LIMIT === 20 && WEB_SEARCH_MAX_RESULTS_DEFAULT === 5, `${WEB_SEARCH_MAX_RESULTS_LIMIT}/${WEB_SEARCH_MAX_RESULTS_DEFAULT}`)
  check('web_search forbids extra properties', search.additionalProperties === false, search.additionalProperties)

  const extract = WEB_EXTRACT_PARAMETERS
  check('web_extract schema requires only url', extract.type === 'object' && JSON.stringify(extract.required) === JSON.stringify(['url']), JSON.stringify(extract.required))
  check('web_extract.url is a string', extract.properties?.url?.type === 'string', JSON.stringify(extract.properties?.url))
  check('web_extract forbids extra properties', extract.additionalProperties === false, extract.additionalProperties)

  check('web_search description tells the model to use it only when the decision depends on it', /only when the answer would change your decision/i.test(WEB_SEARCH_TOOL.description), WEB_SEARCH_TOOL.description.slice(0, 260))
  check('web_search description forbids general background research', /Do NOT use it for general background research/i.test(WEB_SEARCH_TOOL.description), WEB_SEARCH_TOOL.description.slice(0, 320))
  check('web_search description points back at the decision tool', WEB_SEARCH_TOOL.description.includes(PROACTIVE_DECIDE_TOOL_NAME), WEB_SEARCH_TOOL.description.slice(-160))
  check('web_extract description carries the same only-if-it-matters rule', /only when it would change your decision/i.test(WEB_EXTRACT_TOOL.description), WEB_EXTRACT_TOOL.description.slice(0, 260))

  // system prompt：必须有「你有 web_search / web_extract」+「先查再判」+「查完仍不值得就 send:false」。
  check('system prompt names web_search', JUDGE_SYSTEM_PROMPT.includes(WEB_SEARCH_TOOL_NAME), 'missing web_search')
  check('system prompt names web_extract', JUDGE_SYSTEM_PROMPT.includes(WEB_EXTRACT_TOOL_NAME), 'missing web_extract')
  check('system prompt says do not judge from the ledger alone', /Do not judge from the ledger alone/i.test(JUDGE_SYSTEM_PROMPT), JUDGE_SYSTEM_PROMPT.slice(0, 200))
  check('system prompt says to search first, then decide', /Search, read the result, and then decide/i.test(JUDGE_SYSTEM_PROMPT), 'missing search-then-decide')
  check('system prompt keeps send:false as the outcome after a search', /still does not clear the bar, call proactive_decide with `send: false`/i.test(JUDGE_SYSTEM_PROMPT), 'missing silent-after-search rule')
  check('system prompt names an external-deadline example (why search matters)', /external deadline/i.test(JUDGE_SYSTEM_PROMPT), 'missing deadline example')
  check('system prompt forbids background reading', /do not search for background reading/i.test(JUDGE_SYSTEM_PROMPT), 'missing background-reading ban')
}

// ── F. prompt 长度 + 空 digest ──────────────────────────────────────────────
const p0 = buildJudgePrompt('', 0)
check('buildJudgePrompt("") does not throw and returns system+user', typeof p0.system === 'string' && typeof p0.user === 'string')
check('empty digest prompt is under the 20000 cap', p0.system.length + p0.user.length <= MAX_PROMPT_CHARS, p0.system.length + p0.user.length)
check('user prompt carries the "already sent today" count (§3.2)', /Messages you already sent today: 0/.test(p0.user), p0.user.slice(0, 200))
check('user prompt marks an empty digest explicitly', p0.user.includes('(empty)'), p0.user.slice(0, 300))

const p1 = buildJudgePrompt(bigDigest, 3)
check('prompt with a real digest is under the cap', p1.system.length + p1.user.length <= MAX_PROMPT_CHARS, p1.system.length + p1.user.length)
check('user prompt embeds the digest verbatim', p1.user.includes('RECENT SESSIONS'), p1.user.slice(0, 200))

// ── G. 超长 digest 的硬截路径 ────────────────────────────────────────────────
const giantDigest = 'z'.repeat(MAX_PROMPT_CHARS * 2)
const p2 = buildJudgePrompt(giantDigest, 1)
check('a 40k-char digest is clipped so system+user <= 20000', p2.system.length + p2.user.length <= MAX_PROMPT_CHARS, p2.system.length + p2.user.length)
check('the clipping is announced', p2.user.includes('clipped to fit'), p2.user.slice(-200))

// ── H. 源码级契约：tick/judge 真的用这些常量（防「常量改了没人用」）──────────
const tickSrc = readFileSync(join(here, 'tick.ts'), 'utf8')
const judgeSrc = readFileSync(join(here, 'judge.ts'), 'utf8')
check('tick.ts imports buildDigest from ./digest', /from '\.\/digest'/.test(tickSrc))
check('judge.ts routes through buildJudgePrompt (single source for the prompt)', /buildJudgePrompt/.test(judgeSrc))
check(
  'judge.ts drives every model round trip through one converse call site',
  (judgeSrc.match(/await converse\(/g) ?? []).length === 1,
  (judgeSrc.match(/await converse\(/g) ?? []).length,
)
check(
  'judge.ts is a bounded loop, not a one-shot call (multi-turn web lookups)',
  /for \(;;\)/.test(judgeSrc),
  'no loop in judge.ts',
)

// ── 结果 ────────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
