#!/usr/bin/env node
/**
 * activityRows.selfcheck — QA-1026 §3（动态页「审批」档渲染成 0 行）+ §5（`1 requests`）的门。
 *
 * run: node apps/desktop/src/renderer/src/activity/activityRows.selfcheck.mjs
 *
 * 打的是**真实现**，不是复制品：从 `ActivityPage.tsx` 的
 * `/* @activity-rows-pure-start *\/ … /* @activity-rows-pure-end *\/` 之间把纯函数整块抠出来
 * （`unwrapRows` / `num` / `toEventRow` / `toDecisions` / `toApprovalRow` / `toArtifactRow` /
 * `readActivity` / `requestCountKey` …），用 `node:module` 的 `stripTypeScriptTypes` 剥掉类型，
 * 在裸 node 里直接跑。页面本身 import react/antd/electron 桥，进不了这个进程；纯函数不需要。
 *
 * 覆盖：
 *  A. `unwrapRows` 吃**三种** IPC 信封形状（`{ok,value:{items}}` / `{ok,value:[...]}` / 裸数组）
 *     —— 每一种都必须 `ok:true` 且行数 > 0。
 *  B. `decisions[].ts` 是**字符串**时，`toApprovalRow` 仍然产出一行，且 decisions 不为空
 *     （旧代码在这里把整行丢掉 = 真机审批档 0 行）。
 *  C. 组标题缺失时行**不消失**（用中性句兜底），ts 是字符串时行也不消失。
 *  D. 真正不可用的行（无 ts / 无 artifactId / 无 sessionId）仍然丢 —— 放宽的是表示形式，不是校验。
 *  E. `readActivity` 端到端：三种形状 × 字符串 ts 都要返回 `ok:true` + 非零行；空 payload 不 warn，
 *     非空但被 map 全丢掉要 `console.warn`（真机日志留痕）。
 *  F. §5 文案：`requestCountKey(0|1|2)` 分别指向 复数/单数/复数 键，按真实 `t()` 渲染出的英文
 *     必须是 `0 requests` / `1 request` / `2 requests`。
 *  G. 负向对照（源码守卫）：`unwrapRows` 必须同时提到 `Array.isArray(value)` 与 `value.items`；
 *     `toDecisions` 必须用 `num(o.ts)` 而不是旧的一刀切；`renderEventRow` 必须走 `requestCountKey`。
 *
 * 负向对照（改坏什么 → 哪条断言红）：
 *   · 把 `unwrapRows` 改回只认 `{ok,value:{items}}` → A/B/C/E 全红（这是本次真机缺陷的形状）。
 *   · 把 `toDecisions` 的 `num(o.ts)` 改回 `isFiniteNum(o.ts) … continue` → B/E 红。
 *   · 把 `requestCountKey` 删掉、调用点改回单个 `activity.event.requests` → F/G 红。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const pagePath = join(HERE, 'ActivityPage.tsx')
const pageRaw = readFileSync(pagePath, 'utf8')

let passed = 0
let failed = 0
/** 同步断言（行为断言与源码守卫都用它）。 */
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${name}: ${(err && err.message) || err}`)
  }
}
/** 异步断言：`readActivity` 是 async，必须真的 await（否则永远是假绿）。 */
async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${name}: ${(err && err.message) || err}`)
  }
}

// ── 从真源码里抠出纯函数块 ────────────────────────────────────────────────────
const BEGIN = '/* @activity-rows-pure-start'
const END = '/* @activity-rows-pure-end */'
const beginAt = pageRaw.indexOf(BEGIN)
const endAt = pageRaw.indexOf(END)
check('源码里有 @activity-rows-pure-start / -end 标记对（自检的取样契约）', () => {
  assert.ok(beginAt >= 0, 'start marker missing')
  assert.ok(endAt > beginAt, 'end marker missing/after start')
})
if (beginAt < 0 || endAt <= beginAt) {
  console.error('\ncannot slice the pure block; aborting')
  process.exit(1)
}

const blockTs = pageRaw.slice(beginAt, endAt)
const blockJs = stripTypeScriptTypes(blockTs, { mode: 'transform' })

/**
 * 捕获一段 async 里发出的 `console.warn`：替换 / 恢复 console.warn 必须严格成对，
 * 否则后面的断言会看到别人的 warn（并发/顺序两种跑法都不许漏）。
 */
function captureWarn(fn) {
  const calls = []
  const origWarn = console.warn
  console.warn = (...args) => calls.push(args)
  const p = (async () => {
    try {
      await fn()
    } finally {
      console.warn = origWarn
    }
  })()
  Object.defineProperty(p, 'count', {
    get() {
      return calls.length
    },
  })
  p.calls = calls
  return p
}

/** 一个最小 `t()`：只做 `{n}` 替换（真 t() 在 i18n.ts 里就是这一条规则）。 */
function makeT(dict) {
  return (locale, key, vars) => {
    const raw = dict[key]
    if (typeof raw !== 'string') return key
    let out = raw
    for (const [k, v] of Object.entries(vars ?? {})) out = out.replace(`{${k}}`, String(v))
    return out
  }
}

const EN_STUB = {
  'activity.event.requests': '{n} requests',
  'activity.event.requestOne': '1 request',
  'activity.event.artifacts': '{n} deliverables',
  'activity.approval.groupTitleMixed': 'Handled {n} actions',
  'activity.approval.allowed': 'Allowed {n}',
  'activity.approval.denied': 'Denied {n}',
}
const stubT = makeT(EN_STUB)

function loadPure(tImpl) {
  // eslint-disable-next-line no-new-func
  return new Function(
    't',
    `${blockJs}\nreturn { str, optStr, num, count, unwrapRows, toEventRow, toDecisions, toApprovalRow, toArtifactRow, readActivity, requestCountKey }`,
  )(tImpl)
}

const pure = loadPure(stubT)

// ── A. unwrapRows：三种信封形状 ──────────────────────────────────────────────
const SHAPES = [
  ['{ok,value:{items}}', (rows) => ({ ok: true, value: { items: rows } })],
  ['{ok,value:[...]}', (rows) => ({ ok: true, value: rows })],
  ['bare array', (rows) => rows],
]
for (const [label, wrap] of SHAPES) {
  check(`A unwrapRows 接受 ${label}（ok:true + 行数 > 0）`, () => {
    const out = pure.unwrapRows(wrap([{ ts: 1, title: 'a' }, { ts: 2, title: 'b' }]))
    assert.equal(out.ok, true, `${label}: ok must be true`)
    assert.equal(out.rows.length, 2, `${label}: expected 2 rows, got ${out.rows.length}`)
  })
}

check('A unwrapRows 仍然拒绝 ok:false / 认不出的形状（放宽的是信封，不是校验）', () => {
  for (const bad of [
    { ok: false, value: { items: [{ ts: 1 }] } },
    { ok: true, value: { items: 'nope' } },
    { ok: true, value: 42 },
    null,
    undefined,
    'string',
    7,
  ]) {
    const out = pure.unwrapRows(bad)
    assert.equal(out.ok, false, `should reject: ${JSON.stringify(bad)}`)
    assert.deepEqual(out.rows, [], 'rejected shape must yield no rows')
  }
})

check('A unwrapRows 跳过 null / 数组 / 原始值条目（行级校验没被放松）', () => {
  const out = pure.unwrapRows({ ok: true, value: { items: [null, [], 3, 'x', { ts: 1 }] } })
  assert.equal(out.ok, true)
  assert.equal(out.rows.length, 1, 'only the plain object survives')
})

// ── B/C. 审批行：字符串 ts 的 decisions + 缺标题 ─────────────────────────────
/** 一条主进程真的会发的组行（`approvalGroups.ts` 的 ApprovalGroupRow 形状）。 */
const groupRow = (over = {}) => ({
  id: 'run:r1',
  ts: 1_700_000_000_000,
  allowCount: 2,
  denyCount: 1,
  title: 'Edit report.docx',
  detail: '2 allowed · 1 denied',
  decisions: [
    { ts: 1_700_000_000_000, title: 'Edit report.docx', allow: true },
    { ts: 1_700_000_000_100, title: 'Run npm test', allow: true },
    { ts: 1_700_000_000_200, title: 'Read /etc/hosts', allow: false },
  ],
  ...over,
})

check('B decisions[].ts 是字符串 ⇒ 行保留且 decisions 不丢（真机 0 行的根因）', () => {
  const row = pure.toApprovalRow(
    groupRow({
      decisions: [
        { ts: '1700000000000', title: 'Edit report.docx', allow: true },
        { ts: '1700000000100', title: 'Run npm test', allow: true },
        { ts: '1700000000200', title: 'Read /etc/hosts', allow: false },
      ],
    }),
    'en',
  )
  assert.ok(row, 'grouped row with string decision ts must NOT be dropped')
  assert.equal(row.decisions.length, 3, 'all three decisions must survive')
  assert.deepEqual(
    row.decisions.map((d) => d.ts),
    [1_700_000_000_000, 1_700_000_000_100, 1_700_000_000_200],
    'string ts must be coerced with Number(), not dropped',
  )
  assert.equal(row.allowCount, 2)
  assert.equal(row.denyCount, 1)
})

check('B 组行自身的 ts 是字符串 ⇒ 行保留（toApprovalRow 用 num()）', () => {
  const row = pure.toApprovalRow(groupRow({ ts: '1700000000000' }), 'en')
  assert.ok(row, 'row must survive a string top-level ts')
  assert.equal(row.ts, 1_700_000_000_000)
})

check('B decisions 里没有 ts 的条目 ⇒ 退回组时间戳，句子保留', () => {
  const row = pure.toApprovalRow(
    groupRow({ decisions: [{ title: 'Edit a.txt', allow: true }, { title: 'Read b.txt', allow: false }] }),
    'en',
  )
  assert.ok(row)
  assert.equal(row.decisions.length, 2, 'no-ts decisions are kept')
  assert.deepEqual(row.decisions.map((d) => d.ts), [1_700_000_000_000, 1_700_000_000_000])
})

check('C 组标题缺失 ⇒ 行保留，用中性句兜底（「行在、句子短」）', () => {
  const row = pure.toApprovalRow(groupRow({ title: '' }), 'en')
  assert.ok(row, 'missing title must NOT drop the row')
  assert.equal(row.title, 'Handled 3 actions', 'fallback copy comes from the existing i18n key')
  assert.ok(row.decisions.every((d) => d.title.length > 0), 'empty decision sentences get the group title')
})

check('C grouped:false 老形状（无 decisions / 无计数）仍退化成一条决策', () => {
  const row = pure.toApprovalRow({ ts: 1, title: 'Ran the npm command', allow: true }, 'en')
  assert.ok(row)
  assert.equal(row.decisions.length, 1)
  assert.equal(row.decisions[0].title, 'Ran the npm command')
  assert.equal(row.allowCount, 1)
  assert.equal(row.denyCount, 0)
})

check('C 计数是字符串也能读（跨 IPC 的同一类退化）', () => {
  const row = pure.toApprovalRow(groupRow({ allowCount: '2', denyCount: '1' }), 'en')
  assert.ok(row)
  assert.equal(row.allowCount, 2)
  assert.equal(row.denyCount, 1)
})

// ── D. 真正不可用的行仍然丢 ─────────────────────────────────────────────────
check('D 没有 ts / ts 是垃圾 ⇒ 审批行与产物行仍然丢（只放宽表示形式）', () => {
  for (const ts of [undefined, null, '', 'abc', {}, [], Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(pure.toApprovalRow(groupRow({ ts }), 'en'), null, `approval row should drop ts=${JSON.stringify(ts)}`)
    assert.equal(
      pure.toArtifactRow({ ts, artifactId: 'a1', sessionId: 's1' }),
      null,
      `artifact row should drop ts=${JSON.stringify(ts)}`,
    )
  }
})

check('D 事件行仍要求 sessionId + summary；产物行仍要求 artifactId + sessionId', () => {
  const base = { ts: 1, sessionId: 's1', summary: 'did a thing' }
  assert.ok(pure.toEventRow(base), 'sane event row survives')
  assert.equal(pure.toEventRow({ ...base, sessionId: '' }), null, 'no sessionId ⇒ dropped')
  assert.equal(pure.toEventRow({ ...base, summary: '' }), null, 'no summary ⇒ dropped')
  assert.ok(pure.toArtifactRow({ ts: 1, artifactId: 'a1', sessionId: 's1' }), 'sane artifact row survives')
  assert.equal(pure.toArtifactRow({ ts: 1, sessionId: 's1' }), null, 'no artifactId ⇒ dropped')
  assert.equal(pure.toArtifactRow({ ts: 1, artifactId: 'a1' }), null, 'no sessionId ⇒ dropped')
})

// ── E. readActivity 端到端（三种形状 × 字符串 ts）───────────────────────────
const APPROVAL_ROWS = [
  groupRow({ id: 'run:r1', ts: '1700000000000' }),
  groupRow({
    id: 'run:r2',
    ts: '1700000001000',
    decisions: [{ ts: '1700000001000', title: 'Run npm test', allow: true }],
  }),
]

const ARTIFACT_ROWS = [
  { id: 'art:1', artifactId: 'a1', sessionId: 's1', title: 'report.docx', format: 'doc', status: 'final', ts: '1700000000000', exists: true },
  { id: 'art:2', artifactId: 'a2', sessionId: 's1', title: 'deck.pptx', format: 'deck', status: 'draft', ts: '1700000001000', exists: true },
]

const EVENT_ROWS = [
  { id: 'e1', ts: '1700000000000', sessionId: 's1', title: 't', summary: 'sent 3 messages', messageCount: '3', artifactCount: 0 },
  { id: 'e2', ts: '1700000001000', sessionId: 's1', title: 't', summary: 'sent 1 message', messageCount: 1, artifactCount: 0 },
]

/** 三路 × 三种信封形状：全都要 ok:true + 非零行（下面用 await 顺序跑）。 */
const CASES = []
for (const [shapeLabel, wrap] of SHAPES) {
  CASES.push([`${shapeLabel} / approvals`, () => Promise.resolve(wrap(APPROVAL_ROWS)), (row) => pure.toApprovalRow(row, 'en'), 2])
  CASES.push([`${shapeLabel} / artifacts`, () => Promise.resolve(wrap(ARTIFACT_ROWS)), pure.toArtifactRow, 2])
  CASES.push([`${shapeLabel} / events`, () => Promise.resolve(wrap(EVENT_ROWS)), pure.toEventRow, 2])
}

const caseResults = []
for (const [label, call, map, want] of CASES) {
  const warned = []
  const origWarn = console.warn
  console.warn = (...args) => warned.push(args)
  const res = await pure.readActivity(call, map, label)
  console.warn = origWarn
  caseResults.push({ label, res, want, warned })
}

for (const { label, res, want, warned } of caseResults) {
  check(`E readActivity(${label}) ⇒ ok:true + ${want} 行、零 warn`, () => {
    assert.equal(res.ok, true, `${label}: ok must be true`)
    assert.equal(res.rows.length, want, `${label}: expected ${want} rows, got ${res.rows.length}`)
    assert.equal(warned.length, 0, `${label}: no warning expected, got ${JSON.stringify(warned)}`)
  })
}

await checkAsync('E readActivity 空 payload ⇒ ok:true + 0 行，且不 warn（空不是异常）', async () => {
  for (const [shapeLabel, wrap] of SHAPES) {
    const warned = captureWarn(async () => {
      const res = await pure.readActivity(() => Promise.resolve(wrap([])), pure.toArtifactRow, `empty ${shapeLabel}`)
      assert.equal(res.ok, true)
      assert.equal(res.rows.length, 0)
    })
    await warned
    assert.equal(warned.count, 0, 'an empty list is not a mapping failure')
  }
})

const dropResults = []
for (const [shapeLabel, wrap] of SHAPES) {
  const warned = []
  const origWarn = console.warn
  console.warn = (...args) => warned.push(args)
  const res = await pure.readActivity(
    () => Promise.resolve(wrap([{ ts: 'nope', artifactId: 'a1', sessionId: 's1' }, { ts: 1 }])),
    pure.toArtifactRow,
    `drop ${shapeLabel}`,
  )
  console.warn = origWarn
  dropResults.push({ shapeLabel, res, warned })
}
for (const { shapeLabel, res, warned } of dropResults) {
  check(`E readActivity(${shapeLabel}) 非空 payload 被全丢掉 ⇒ ok:true + 0 行 + console.warn 留痕`, () => {
    assert.equal(res.ok, true, 'a mapper drop is not a read failure')
    assert.equal(res.rows.length, 0)
    assert.equal(warned.length, 1, 'exactly one console.warn must be emitted')
    assert.match(String(warned[0][0]), /activity/i, 'warning must name the activity feed')
  })
}

await checkAsync('E readActivity 抛错/缺 API ⇒ ok:false + 0 行 + warn（不把 reject 漏出去）', async () => {
  let res = null
  const cap = captureWarn(async () => {
    res = await pure.readActivity(() => Promise.reject(new Error('no preload')), pure.toArtifactRow, 'boom')
  })
  await cap
  assert.equal(res.ok, false)
  assert.deepEqual(res.rows, [])
  assert.equal(cap.count, 1)
})

// ── F. §5 文案：0/1/2 ⇒ 0 requests / 1 request / 2 requests ─────────────────
check('F requestCountKey：只有 n===1 走单数键，0 与 2 走复数键', () => {
  assert.equal(pure.requestCountKey(0), 'activity.event.requests')
  assert.equal(pure.requestCountKey(1), 'activity.event.requestOne')
  assert.equal(pure.requestCountKey(2), 'activity.event.requests')
  assert.equal(pure.requestCountKey(3), 'activity.event.requests')
})

check('F 用 stub 表渲染：0/1/2 ⇒ "0 requests" / "1 request" / "2 requests"', () => {
  const render = (n) => stubT('en', pure.requestCountKey(n), { n })
  assert.equal(render(0), '0 requests')
  assert.equal(render(1), '1 request')
  assert.equal(render(2), '2 requests')
})

/**
 * 真 `i18n.ts` 的英文表：**跨 lane 读取**。lane D 负责定义 `activity.event.requestOne`；
 * 它可能正在编辑同一棵树，所以这里整段包在 try/catch 里，读不到就记一条 open item，
 * 绝不让本 lane 的绿灯依赖别人半成品的文件。
 */
let i18nEn = null
let i18nNote = ''
try {
  const i18nSrc = readFileSync(join(HERE, '..', 'i18n', 'i18n.ts'), 'utf8')
  const startMarker = 'const en: Record<MessageKey, string> = {'
  const s = i18nSrc.indexOf(startMarker)
  if (s < 0) throw new Error('en dict marker not found')
  const open = i18nSrc.indexOf('{', s)
  let i = open
  let depth = 0
  for (; i < i18nSrc.length; i++) {
    const c = i18nSrc[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        i++
        break
      }
    }
  }
  i18nEn = Function('return ' + i18nSrc.slice(open, i))()
} catch (err) {
  i18nNote = `i18n.ts not readable as expected (${(err && err.message) || err})`
}

if (i18nEn && typeof i18nEn['activity.event.requestOne'] === 'string') {
  check('F 真 i18n.ts（en）里 0/1/2 ⇒ "0 requests" / "1 request" / "2 requests"', () => {
    const realT = makeT(i18nEn)
    assert.equal(realT('en', pure.requestCountKey(0), { n: 0 }), '0 requests')
    assert.equal(realT('en', pure.requestCountKey(1), { n: 1 }), '1 request')
    assert.equal(realT('en', pure.requestCountKey(2), { n: 2 }), '2 requests')
  })
} else {
  // 不是失败：单数键由 lane D 拥有（本 lane 不许改 i18n.ts）。记成 open item。
  i18nNote = i18nNote || 'i18n.ts has no `activity.event.requestOne` yet (lane D owns that key)'
  console.log(
    `SKIP F 真 i18n.ts 单数键尚未定义 —— open item: ${i18nNote}. ` +
      '调用点已经按单数键实现（requestCountKey 已断言），lane D 补键后这条会自动转成硬断言。',
  )
}

// ── G. 源码守卫（负向对照会打这里的形状）───────────────────────────────────
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
}
const page = stripComments(pageRaw)

check('G unwrapRows 同时认 value 数组与 value.items（三种形状的源码形状）', () => {
  const at = page.indexOf('function unwrapRows')
  const end = page.indexOf('function toEventRow')
  assert.ok(at >= 0 && end > at, 'unwrapRows not found')
  const body = page.slice(at, end)
  assert.match(body, /Array\.isArray\(r\)/, 'bare-array branch missing')
  assert.match(body, /Array\.isArray\(value\)/, '`{ok,value:[...]}` branch missing')
  assert.match(body, /value as \{ items\?: unknown \}\)\.items|\.items\)/, '`{ok,value:{items}}` branch missing')
  assert.match(body, /r\.ok !== true/, 'ok:false must still be rejected')
})

check('G toDecisions 用 num(o.ts) 强转，不再一刀切丢行', () => {
  const at = page.indexOf('function toDecisions')
  const end = page.indexOf('function fallbackApprovalTitle')
  assert.ok(at >= 0 && end > at, 'toDecisions not found')
  const body = page.slice(at, end)
  assert.match(body, /const ts = num\(o\.ts\)/, 'ts must be coerced with num()')
  assert.ok(!/isFiniteNum\(o\.ts\)/.test(body), 'the old reject-everything gate must be gone')
  // 唯一允许的 `continue` 是「条目根本不是对象」那道门；别再冒出第二条（title/ts 过滤）。
  const guardCount = (body.match(/if \(!d \|\| typeof d !== 'object' \|\| Array\.isArray\(d\)\) continue/g) || []).length
  const continueCount = (body.match(/\bcontinue\b/g) || []).length
  assert.equal(guardCount, 1, 'the non-object guard must be there exactly once')
  assert.equal(continueCount, 1, `only the non-object guard may skip an entry (found ${continueCount} continue(s))`)
})

check('G toApprovalRow 不再用 title 空值 / ts 校验丢整行', () => {
  const at = page.indexOf('function toApprovalRow')
  const end = page.indexOf('function toArtifactRow')
  assert.ok(at >= 0 && end > at, 'toApprovalRow not found')
  const body = page.slice(at, end)
  assert.match(body, /const ts = num\(row\.ts\)/, 'top-level ts must be coerced')
  assert.match(body, /fallbackApprovalTitle\(/, 'missing title must fall back, not drop the row')
  assert.ok(!/if \(title\.length === 0\) return null/.test(body), 'title-emptiness must not drop the row')
})

check('G readActivity 在「非空 payload 全被丢掉」时 console.warn', () => {
  const at = page.indexOf('async function readActivity')
  const end = page.indexOf('function requestCountKey')
  assert.ok(at >= 0 && end > at, 'readActivity not found')
  const body = page.slice(at, end)
  assert.match(body, /rows\.length > 0/, 'must distinguish empty payload from mapped-away rows')
  assert.match(body, /console\.warn\(/, 'must leave a log line')
})

check('G 事件行的请求数走 requestCountKey（调用点没有写死单个键）', () => {
  const at = page.indexOf('const renderEventRow')
  const end = page.indexOf('const renderApprovalRow')
  assert.ok(at >= 0 && end > at, 'renderEventRow not found')
  const body = page.slice(at, end)
  assert.match(body, /requestCountKey\(row\.messageCount\)/, 'call site must pick the key via requestCountKey')
  assert.ok(
    !/t\(locale, 'activity\.event\.requests', \{ n: row\.messageCount \}\)/.test(body),
    'the old single-key call site must be gone',
  )
})

check('G requestCountKey 只在 n === 1 时给单数键', () => {
  assert.match(page, /function requestCountKey\(n: number\): string \{\s*return n === 1 \? 'activity\.event\.requestOne' : 'activity\.event\.requests'/)
})

// ── 结果 ────────────────────────────────────────────────────────────────────
console.log(`\nactivityRows.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
