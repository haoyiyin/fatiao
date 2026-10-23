// Run: node --import tsx apps/desktop/src/renderer/src/activity/activityTimeline.selfcheck.mjs
//
// 活动页时间线纯函数（spec §2.4 / §5 B2.2）的自检。打的是**真**实现
// （`./activityTimeline.ts`），不 mock、不复制逻辑。
//
// 覆盖：
//   规则 1  会话 ts = firstMessageAt ?? updatedAt；未发送草稿（firstMessageAt 缺失
//           且 messages 为空）不产出
//   规则 2  会话 title 原样透传（空串允许），detail 不填
//   规则 3  审批 title = toolName、detail = reason、allow 透传
//   规则 4  自动化 title = tool ?? jobId、detail = message（缺失则不填）
//   规则 5  ts 降序；同 ts 按 id 升序（确定性，不依赖任何插入/迭代顺序）
//   规则 6  limit 默认 100、Math.max(1, Math.floor(limit))、非数字/<=0/NaN 回默认
//   规则 7  三条 lane 都必须出现
//   另加    空输入 ⇒ []；limit 边界 1 / 0 / NaN / undefined；同 ts 跑两遍结果一致；
//           id 唯一；坏数据不 throw
//   负向对照 ①「未发送草稿不进」那条守卫在源码里必须存在（删掉 ⇒ 这条红）
//           ②「同 ts 按 id 升序」的比较器必须真的在起作用（退化成只比 ts ⇒ 红）

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const { buildActivityTimeline } = await import('./activityTimeline.ts')

const HERE = fileURLToPath(new URL('.', import.meta.url))

let failures = 0
let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failures++
    console.error(`FAIL ${name}: ${err.message}`)
  }
}

const T = 1_700_000_000_000 // 固定基准，绝不用 Date.now()

const sess = (id, extra = {}) => ({
  id,
  title: id,
  updatedAt: T,
  messages: [{}],
  ...extra,
})
const approval = (ts, toolName, allow, extra = {}) => ({
  ts,
  toolName,
  allow,
  source: 'auto',
  reason: `why:${toolName}`,
  ...extra,
})
const run = (ts, jobId, extra = {}) => ({ ts, jobId, status: 'ok', ...extra })

const one = (sessions = [], automation = [], approvals = [], opts) =>
  buildActivityTimeline({ sessions, automation, approvals }, opts)

// ── 规则 1：会话 ts 与「未发送草稿不算记录」────────────────────────────────────
check('R1 session ts = firstMessageAt ?? updatedAt', () => {
  const a = sess('a', { firstMessageAt: T + 500 })
  const b = sess('b', { updatedAt: T - 500 }) // 无 firstMessageAt ⇒ 退回 updatedAt
  const out = one([a, b])
  assert.equal(out.length, 2)
  assert.deepEqual(
    out.map((i) => [i.id, i.ts]),
    [
      ['session:a', T + 500],
      ['session:b', T - 500],
    ],
    'firstMessageAt 优先，缺失退回 updatedAt，并按 ts 降序',
  )
})

check('R1 firstMessageAt=0 也算「存在」（不许当 falsy 丢掉）', () => {
  const out = one([sess('epoch', { firstMessageAt: 0, updatedAt: T })])
  assert.equal(out.length, 1, 'firstMessageAt=0 是合法时间戳，必须产出')
  assert.equal(out[0].ts, 0, 'ts 取 firstMessageAt，不是 updatedAt')
})

check('R1 未发送草稿不产出：firstMessageAt 缺失且 messages 为空', () => {
  assert.deepEqual(one([sess('draft', { messages: [] })]), [], 'messages=[] ⇒ 一条都不许有')
  assert.deepEqual(
    one([sess('draft', { messages: undefined })]),
    [],
    'messages 缺失 ⇒ 同样算空 ⇒ 不产出',
  )
  assert.deepEqual(one([{ id: 'draft', title: 'draft', updatedAt: T }]), [], '完全没有 messages 键')
  // 对比：只要有一条消息，即便没有 firstMessageAt 也算记录
  assert.equal(one([sess('live', { messages: [{}] })]).length, 1)
  // 对比：没有消息但有 firstMessageAt（历史行）也照样算记录
  assert.equal(one([sess('historic', { messages: [], firstMessageAt: T })]).length, 1)
})

// ── 规则 2：会话 title 原样透传，detail 不填 ──────────────────────────────────
check('R2 session title 原样透传（含空串），detail 不填', () => {
  const out = one([sess('s1', { title: '  大小写 与空格 ' }), sess('s2', { title: '' })])
  assert.equal(out.length, 2, '空 title 也要产出（由页面兜底）')
  const s1 = out.find((i) => i.id === 'session:s1')
  assert.equal(s1.title, '  大小写 与空格 ', 'title 必须逐字透传：不许 trim、不许换默认文案')
  assert.equal(s1.kind, 'session')
  assert.equal(s1.detail, undefined, '会话项不填 detail')
  assert.ok(!('detail' in s1), 'detail 这个键都不该出现')
  assert.equal(s1.sessionId, 's1')
  assert.equal(out.find((i) => i.id === 'session:s2').title, '', '空串 title 原样给出')
})

// ── 规则 3：审批 title/detail/allow ───────────────────────────────────────────
check('R3 approval title = toolName, detail = reason, allow 透传', () => {
  const out = one(
    [],
    [],
    [approval(T, 'bash', true), approval(T - 1, 'write', false, { reason: '', sessionId: 's9' })],
  )
  assert.equal(out.length, 2)
  const allowRow = out.find((i) => i.title === 'bash')
  assert.equal(allowRow.kind, 'approval')
  assert.equal(allowRow.detail, 'why:bash', 'detail = reason')
  assert.equal(allowRow.allow, true, 'allow 原样透传')
  assert.equal(allowRow.ts, T)
  const denyRow = out.find((i) => i.title === 'write')
  assert.equal(denyRow.allow, false, 'allow=false 必须还在（不许被 falsy 吞掉）')
  assert.equal(denyRow.detail, '', 'reason 空串也照 reason 给')
  assert.equal(denyRow.sessionId, 's9', 'sessionId 透传，供页面跳转')
})

// ── 规则 4：自动化 title/detail ───────────────────────────────────────────────
check('R4 automation title = tool ?? jobId, detail = message（缺失不填）', () => {
  const out = one(
    [],
    [run(T, 'jobA', { tool: 'crawl', message: '跑了 3 页' }), run(T - 1, 'jobB')],
    [],
  )
  assert.equal(out.length, 2)
  const withTool = out.find((i) => i.id.includes('jobA'))
  assert.equal(withTool.kind, 'automation')
  assert.equal(withTool.title, 'crawl', '有 tool 用 tool')
  assert.equal(withTool.detail, '跑了 3 页')
  assert.equal(withTool.ts, T)
  const noTool = out.find((i) => i.id.includes('jobB'))
  assert.equal(noTool.title, 'jobB', '没 tool 退回 jobId')
  assert.equal(noTool.detail, undefined, 'message 缺失 ⇒ detail 不填')
  assert.ok(!('detail' in noTool), 'detail 键都不该出现')
  // tool 是空串 ⇒ 等同缺失（否则行上只剩 kind 标签 + 时间，看不出是哪条记录）
  const blankTool = one([], [run(T, 'jobC', { tool: '' })])
  assert.equal(blankTool[0].title, 'jobC', '空 tool 串退回 jobId')
})

// ── 规则 5：排序 ──────────────────────────────────────────────────────────────
check('R5 合并后按 ts 降序', () => {
  const out = one(
    [sess('old', { firstMessageAt: T - 10_000 }), sess('new', { firstMessageAt: T + 10_000 })],
    [run(T)],
    [approval(T + 1, 'bash', true)],
  )
  assert.deepEqual(out.map((i) => i.ts), [T + 10_000, T + 1, T, T - 10_000])
})

check('R5 同 ts 按 id 升序（确定性；跑两遍结果一致）', () => {
  const input = {
    // 同一个 ts 上堆三条 lane，且**故意乱序**给出，顺序只能由 id 决定
    sessions: [sess('zz', { firstMessageAt: T }), sess('aa', { firstMessageAt: T })],
    automation: [run(T, 'm', { tool: 'tool-m' })],
    approvals: [approval(T, 'c', true)],
  }
  const first = buildActivityTimeline(input)
  const second = buildActivityTimeline(input)
  assert.deepEqual(first, second, '同一输入跑两遍必须逐字相同')
  const ids = first.map((i) => i.id)
  assert.deepEqual(ids, [...ids].sort(), '同 ts 的 id 必须升序：' + ids.join(','))
  assert.equal(new Set(ids).size, ids.length, 'id 不许重复')
})

check('R5 同 ts 的顺序与数组传入顺序无关（不许依赖插入顺序）', () => {
  const a = {
    sessions: [sess('s1', { firstMessageAt: T }), sess('s2', { firstMessageAt: T })],
    automation: [run(T, 'jobB')],
    approvals: [approval(T, 'toolA')],
  }
  const b = {
    sessions: [sess('s2', { firstMessageAt: T }), sess('s1', { firstMessageAt: T })],
    automation: [run(T, 'jobB')],
    approvals: [approval(T, 'toolA')],
  }
  assert.deepEqual(
    buildActivityTimeline(a).map((i) => i.id),
    buildActivityTimeline(b).map((i) => i.id),
    '把会话数组倒过来必须得到同样的输出顺序',
  )
})

// ── 规则 6：limit ─────────────────────────────────────────────────────────────
check('R6 limit 默认 100', () => {
  const many = Array.from({ length: 130 }, (_, i) => sess(`s${i}`, { firstMessageAt: T + i }))
  assert.equal(one(many).length, 100, '不传 opts 必须截到 100')
  assert.equal(one(many, [], [], {}).length, 100, '传空 opts 同样 100')
  assert.equal(one(many, [], [], { limit: undefined }).length, 100, 'limit=undefined ⇒ 默认')
})

check('R6 limit 边界：1 / 0 / NaN / 负数 / 小数', () => {
  const three = [sess('a'), sess('b'), sess('c')].map((s, i) => ({ ...s, firstMessageAt: T + i }))
  assert.equal(one(three, [], [], { limit: 1 }).length, 1, 'limit=1 给 1 条')
  assert.equal(one(three, [], [], { limit: 0 }).length, 3, 'limit=0 非法 ⇒ 默认 100（这里三条全在）')
  assert.equal(one(three, [], [], { limit: NaN }).length, 3, 'limit=NaN 非法 ⇒ 默认')
  assert.equal(one(three, [], [], { limit: -5 }).length, 3, 'limit<0 非法 ⇒ 默认')
  assert.equal(one(three, [], [], { limit: Infinity }).length, 3, 'limit=Infinity 非法 ⇒ 默认')
  assert.equal(one(three, [], [], { limit: '2' }).length, 3, 'limit 非数字 ⇒ 默认')
  assert.equal(one(three, [], [], { limit: 2.9 }).length, 2, '2.9 ⇒ Math.floor ⇒ 2')
  assert.equal(one(three, [], [], { limit: 0.4 }).length, 1, '0.4 ⇒ floor=0 ⇒ Math.max(1,0)=1')
  assert.equal(one(three, [], [], { limit: 999 }).length, 3, 'limit 超过条数 ⇒ 全给')
})

check('R6 截断保留的是最新的 limit 条（先排序后截断）', () => {
  const many = Array.from({ length: 10 }, (_, i) => sess(`s${i}`, { firstMessageAt: T + i }))
  const out = one(many, [], [], { limit: 3 })
  assert.deepEqual(out.map((i) => i.ts), [T + 9, T + 8, T + 7])
})

// ── 规则 7 + 空输入 ───────────────────────────────────────────────────────────
check('R7 三条 lane 同时出现，没有「只做会话」的捷径', () => {
  const out = one([sess('s')], [run(T + 1, 'j')], [approval(T + 2, 'bash', false)])
  assert.deepEqual([...out.map((i) => i.kind)].sort(), ['approval', 'automation', 'session'])
  assert.equal(out.length, 3)
})

check('空输入 ⇒ []', () => {
  assert.deepEqual(one(), [])
  assert.deepEqual(one([], [], []), [])
  assert.deepEqual(buildActivityTimeline({ sessions: [], automation: [], approvals: [] }, { limit: 1 }), [])
})

check('只有单条 lane 有数据时也正常出（另外两条空）', () => {
  assert.equal(one([sess('only')]).length, 1)
  assert.equal(one([], [run(T, 'j')]).length, 1)
  assert.equal(one([], [], [approval(T, 't', true)]).length, 1)
})

check('坏数据不 throw（null 条目 / 缺字段 / 整个 input 缺字段）', () => {
  assert.deepEqual(
    buildActivityTimeline({ sessions: [null], automation: [undefined], approvals: [null] }),
    [],
    '全是 null/undefined 条目必须得 []，不许抛',
  )
  const out = buildActivityTimeline({ sessions: [sess('ok'), null], automation: [], approvals: [] })
  assert.equal(out.length, 1)
  assert.deepEqual(buildActivityTimeline({}), [], '整个 input 缺字段也不能炸')
  // 缺字段的审批行：不猜 toolName、不跳过 —— 产出 title 空串行、ts 退到 0（排在最后）。
  const broken = buildActivityTimeline({ sessions: [], automation: [], approvals: [{}] })
  assert.equal(broken.length, 1, '坏行不丢（要不要丢由页面在取数侧决定），但形状必须合法')
  assert.equal(broken[0].ts, 0)
  assert.equal(broken[0].kind, 'approval')
})

// ── 负向对照（源码守卫）────────────────────────────────────────────────────────
// 删掉「未发送草稿不进」那行守卫 ⇒ 下面这条必须红（行为断言在 R1 那条里，这里是
// 第二道锁：源码里必须真的存在这条守卫，注释掉/删掉都会被扫到）。
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
}

check('NEGATIVE source guard: 草稿排除守卫仍在 activityTimeline.ts 里', () => {
  const src = stripComments(readFileSync(`${HERE}activityTimeline.ts`, 'utf8'))
  assert.match(
    src,
    /first\s*===\s*null\s*&&\s*messageCount\([^)]*\)\s*===\s*0\s*\)\s*continue/,
    '规则 1 的守卫（firstMessageAt 缺失且 messages 为空 ⇒ continue）被删了',
  )
})

check('NEGATIVE source guard: 同 ts 的 id 升序比较器仍在', () => {
  const src = stripComments(readFileSync(`${HERE}activityTimeline.ts`, 'utf8'))
  assert.match(
    src,
    /items\.sort\([\s\S]{0,240}b\.ts\s*-\s*a\.ts[\s\S]{0,240}a\.id\s*<\s*b\.id/,
    '排序必须同时比 ts（降序）与 id（升序），只剩 ts 比较就退化成插入顺序',
  )
})

check('NEGATIVE source guard: limit 的默认值与 Math.max/Math.floor 仍在', () => {
  const src = stripComments(readFileSync(`${HERE}activityTimeline.ts`, 'utf8'))
  assert.match(src, /const DEFAULT_LIMIT = 100/, '默认 limit 必须是 100')
  assert.match(src, /Math\.max\(1,\s*Math\.floor\(limit\)\)/, 'limit 必须走 Math.max(1, Math.floor(limit))')
})

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed`)
  process.exit(1)
}
console.log(`\nAll activityTimeline selfchecks passed (${passed} checks)`)
