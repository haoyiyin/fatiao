#!/usr/bin/env node
/**
 * activityRows.selfcheck — QA-1026 §3（动态页「审批」档渲染成 0 行）+ §5（`1 requests`）的门。
 *
 * run: node apps/desktop/src/renderer/src/activity/activityRows.selfcheck.mjs
 *
 * 打的是**真实现**，不是复制品：从 `ActivityPage.tsx` 的
 * `/* @activity-rows-pure-start *\/ … /* @activity-rows-pure-end *\/` 之间把纯函数整块抠出来
 * （`unwrapRows` / `num` / `toEventRow` / `toDecisions` / `toApprovalRow` / `toArtifactRow` /
 * `readActivity` / `eventCopyItems` / `mergeEventCopy` …），用 `node:module` 的
 * `stripTypeScriptTypes` 剥掉类型，在裸 node 里直接跑。页面本身 import react/antd/electron 桥，
 * 进不了这个进程；纯函数不需要。
 *
 * #177（spec「Lane A — event LLM copy」）：页面**不再**自己拼「N 次请求 · M 份产物」。
 * 事件行的两行文字都来自主进程（`summary` / `subtitle`），后台改写完成后主进程推
 * `activity:events-updated`、页面按 id 就地换字。所以：
 *   - F 段从「requestCountKey 选择器」改写为「事件行的两行文案来自主进程」；
 *     `requestCountKey` 现在只住在 `i18n.ts`（跨 lane 只读，缺失不算失败）；
 *   - H 段是 #177 新增：`toEventRow` 读 `subtitle`（缺失 ⇒ 空串）、`eventCopyItems`
 *     忽略坏 payload、`mergeEventCopy` 只换两行文字且不重排。
 *   - H2 段是 #177 addendum 2 新增：`toEventRow` 读 `emoji`（缺失 ⇒ 空串）、
 *     `eventCopyItems` 收下 `emoji`、`mergeEventCopy` 一起换 `emoji`，且**空 emoji 的推送
 *     不置 `copyReady`**（没有 emoji 的行画不出来）。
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
 *  F. §5 文案（#177 改写）：事件行的第一行 = `row.summary`，第二行 = `row.subtitle`，
 *     页面**不**再 join 计数。`activity.event.requests` / `requestOne` 两条键仍住在
 *     `i18n.ts`（跨 lane 只读；`pluralCopy.selfcheck.mjs` 守着它们）。
 *  G. 负向对照（源码守卫）：`unwrapRows` 必须同时提到 `Array.isArray(value)` 与 `value.items`；
 *     `toDecisions` 必须用 `num(o.ts)` 而不是旧的一刀切；`renderEventRow` 不许再拼计数。
 *  H. #177：`toEventRow` 读 `subtitle`；`eventCopyItems` 只吃 `{items:[{id,title,subtitle}]}`；
 *     `mergeEventCopy` 按 id 换两行文字、不动 ts/顺序/计数；空/坏输入原样返回同一个数组。
 *
 * 负向对照（改坏什么 → 哪条断言红）：
 *   · 把 `unwrapRows` 改回只认 `{ok,value:{items}}` → A/B/C/E 全红（这是本次真机缺陷的形状）。
 *   · 把 `toDecisions` 的 `num(o.ts)` 改回 `isFiniteNum(o.ts) … continue` → B/E 红。
 *   · 把 `renderEventRow` 改回自己拼计数（`t(locale, 'activity.event.requests', …)`）
 *     → F/G 红。
 *   · 把 `toEventRow` 的 `subtitle: str(row.subtitle)` 删掉 → H「toEventRow 读 subtitle」红。
 *   · 把 `mergeEventCopy` 的 `byId.get(row.id)` 换成按索引合并 → H「按 id 合并不按顺序」红。
 *   · 删掉 `onActivityEventsUpdated` 的订阅 → `activityPageWiring.selfcheck` 的 #177 段红。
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
    `${blockJs}\nreturn { str, optStr, num, count, unwrapRows, toEventRow, toDecisions, toApprovalRow, toArtifactRow, readActivity, eventCopyItems, mergeEventCopy }`,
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

// ── F. #177：事件行的两行文案都来自主进程（页面不再拼计数）────────────────
//
// 旧形状是页面自己 join「N 次请求 · M 份产物」（`requestCountKey` + `activity.event.artifacts`）。
// #177 之后：第一行 = `row.summary`（模板句或 LLM 改写后的自然句），第二行 = `row.subtitle`
// （模板 = 空串，LLM 可能填一句细节）。计数只以**字段**存在，不再进可见文案。
// `requestCountKey` 现在只住在 `i18n.ts`（本 lane 不许改它，`pluralCopy.selfcheck.mjs` 守着）。

check('F toEventRow 读第二行 subtitle（缺字段 / 脏值 ⇒ 空串）', () => {
  const base = { id: 'e1', ts: 1, sessionId: 's1', summary: '生成了季度演示文稿' }
  assert.equal(pure.toEventRow({ ...base, subtitle: '用户要求 3 页，产出 1 份' })?.subtitle, '用户要求 3 页，产出 1 份')
  assert.equal(pure.toEventRow(base)?.subtitle, '', 'missing subtitle must default to empty string')
  assert.equal(pure.toEventRow({ ...base, subtitle: 42 })?.subtitle, '', 'non-string subtitle must default to empty')
  assert.equal(pure.toEventRow({ ...base, subtitle: null })?.subtitle, '')
})

check('F toEventRow 仍要求 ts + sessionId + 非空 summary（第二行空不丢行）', () => {
  assert.equal(pure.toEventRow({ ts: 1, sessionId: 's1', summary: '' }), null, 'empty summary ⇒ dropped')
  const row = pure.toEventRow({ ts: 1, sessionId: 's1', summary: 'ok', subtitle: '' })
  assert.ok(row, 'an empty subtitle must NOT drop the row')
  assert.equal(row.subtitle, '')
})

/**
 * 真 `i18n.ts` 的英文表：**跨 lane 读取**。`activity.event.requests` /
 * `activity.event.requestOne` 由 i18n.ts 拥有（本 lane 不许改它），所以整段包在
 * try/catch 里 —— 读不到就记一条 open item，绝不让本 lane 的绿灯依赖别人半成品的文件。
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
  check('F 两条计数键仍住在 i18n.ts（#177 明确「Do not delete the keys」）', () => {
    assert.equal(typeof i18nEn['activity.event.requests'], 'string')
    assert.equal(typeof i18nEn['activity.event.requestOne'], 'string')
  })
  check('F 计数键的渲染规则没变（0/1/2 ⇒ 0 requests / 1 request / 2 requests）', () => {
    const realT = makeT(i18nEn)
    const key = (n) => (n === 1 ? 'activity.event.requestOne' : 'activity.event.requests')
    assert.equal(realT('en', key(0), { n: 0 }), '0 requests')
    assert.equal(realT('en', key(1), { n: 1 }), '1 request')
    assert.equal(realT('en', key(2), { n: 2 }), '2 requests')
  })
} else {
  // 不是失败：这两条键由 i18n.ts 拥有（本 lane 不许改那个文件）。记成 open item。
  i18nNote = i18nNote || 'i18n.ts has no `activity.event.requestOne` (owned by i18n.ts, not this lane)'
  console.log(`SKIP F 真 i18n.ts 计数键读不到 —— open item: ${i18nNote}`)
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
  const end = page.indexOf('function eventCopyItems')
  assert.ok(at >= 0 && end > at, 'readActivity not found')
  const body = page.slice(at, end)
  assert.match(body, /rows\.length > 0/, 'must distinguish empty payload from mapped-away rows')
  assert.match(body, /console\.warn\(/, 'must leave a log line')
})

check('G 事件行不再自己拼计数（两行文字都来自主进程）', () => {
  const at = page.indexOf('const renderEventRow')
  const end = page.indexOf('const renderApprovalRow')
  assert.ok(at >= 0 && end > at, 'renderEventRow not found')
  const body = page.slice(at, end)
  assert.match(body, /title=\{row\.summary\}/, 'first line must be row.summary')
  assert.match(body, /subtitle=\{row\.subtitle\}/, 'second line must be row.subtitle')
  assert.ok(!/requestCountKey/.test(body), 'the count selector must be gone from the call site')
  assert.ok(!/activity\.event\.artifacts/.test(body), 'the deliverables join must be gone from the call site')
  assert.ok(!/\.join\(/.test(body), 'the call site must not join parts anymore')
})

check('G 页面里既没有本地 requestCountKey 实现，也没有它的调用点（键仍由 i18n.ts 拥有）', () => {
  assert.ok(!/function requestCountKey/.test(page), 'local requestCountKey() must be deleted')
  assert.ok(!/requestCountKey\(/.test(page), 'no call site may remain')
  assert.ok(!/'activity\.event\.requests'/.test(page), 'the page must not reference the count key directly')
})

// ── H. #177：后台改写推送（activity:events-updated）的两条纯函数 ───────────
// #177 addendum：copyReady 是布尔门。只有**真布尔 true** 才算就绪；
// 缺失 / false / 字符串 `'true'`（IPC 序列化写错的形状）/ 1 / null 都是 false。
check('H toEventRow 读 copyReady（只有布尔 true 算就绪，缺失/脏值 ⇒ false）', () => {
  const base = { id: 'e1', ts: 1, sessionId: 's1', summary: '生成了季度演示文稿' }
  assert.equal(pure.toEventRow({ ...base, copyReady: true })?.copyReady, true, 'true ⇒ true')
  assert.equal(pure.toEventRow({ ...base, copyReady: false })?.copyReady, false, 'false ⇒ false')
  assert.equal(pure.toEventRow(base)?.copyReady, false, 'missing copyReady must default to false (hidden)')
  for (const dirty of ['true', 'false', 1, 0, null, undefined, {}, []]) {
    assert.equal(
      pure.toEventRow({ ...base, copyReady: dirty })?.copyReady,
      false,
      `copyReady=${JSON.stringify(dirty)} must normalize to false`,
    )
  }
})

check('H eventCopyItems 吃 {items:[{id,title,subtitle,emoji}]}', () => {
  const items = pure.eventCopyItems({
    items: [
      { id: 'e1', title: '生成了季度演示文稿', subtitle: '用户要求 3 页，产出 1 份', emoji: '📊' },
      { id: 'e2', title: '改了封面', subtitle: '', emoji: '🎃' },
    ],
  })
  assert.equal(items.length, 2)
  assert.deepEqual(items[0], {
    id: 'e1',
    title: '生成了季度演示文稿',
    subtitle: '用户要求 3 页，产出 1 份',
    emoji: '📊',
  })
  assert.equal(items[1].subtitle, '')
  assert.equal(items[1].emoji, '🎃')
})

// #177 addendum 2：emoji 缺失 / 脏值 ⇒ 空串（由 mergeEventCopy 决定「空 emoji 不置 ready」）。
check('H2 eventCopyItems 缺 emoji / 脏值 ⇒ 空串（不猜、不造占位符）', () => {
  const items = pure.eventCopyItems({
    items: [
      { id: 'e1', title: 't', subtitle: '' },
      { id: 'e2', title: 't', subtitle: '', emoji: 42 },
      { id: 'e3', title: 't', subtitle: '', emoji: '' },
    ],
  })
  assert.deepEqual(items.map((it) => it.emoji), ['', '', ''])
})

check('H eventCopyItems 忽略坏 payload（非对象 / items 不是数组 / 老宿主）', () => {
  for (const bad of [null, undefined, 42, 'x', [], {}, { items: 'nope' }, { items: null }, { items: 42 }]) {
    assert.deepEqual(pure.eventCopyItems(bad), [], JSON.stringify(bad))
  }
})

check('H eventCopyItems 丢掉行内不合规的条目（缺 id / 缺 title）', () => {
  const items = pure.eventCopyItems({
    items: [null, [], 3, { id: '', title: 't', subtitle: '' }, { id: 'e1', title: '', subtitle: 'x' }, { id: 'e2', title: 'ok', subtitle: '' }],
  })
  assert.equal(items.length, 1, JSON.stringify(items))
  assert.equal(items[0].id, 'e2')
})

check('H mergeEventCopy 按 id 换掉两行文字（不是按顺序）', () => {
  const rows = [
    { id: 'a', ts: 300, sessionId: 's', title: 't', summary: '模板 A', subtitle: '', emoji: '', messageCount: 2, artifactCount: 1, copyReady: false, kind: 'event' },
    { id: 'b', ts: 200, sessionId: 's', title: 't', summary: '模板 B', subtitle: '', emoji: '', messageCount: 1, artifactCount: 0, copyReady: false, kind: 'event' },
  ]
  // 顺序刻意与 rows 相反：混淆的话（按索引合并）会把 A 的文案贴到 B 上。
  const merged = pure.mergeEventCopy(rows, [
    { id: 'b', title: 'LLM B', subtitle: '细节 B', emoji: '🎃' },
    { id: 'a', title: 'LLM A', subtitle: '细节 A', emoji: '📊' },
  ])
  assert.deepEqual(merged.map((r) => r.id), ['a', 'b'], 'order must not change')
  assert.equal(merged[0].summary, 'LLM A')
  assert.equal(merged[0].subtitle, '细节 A')
  assert.equal(merged[1].summary, 'LLM B')
  assert.equal(merged[1].subtitle, '细节 B')
  assert.deepEqual(merged.map((r) => r.emoji), ['📊', '🎃'], 'emoji must travel with the copy')
  assert.equal(merged[0].ts, 300, 'ts must not move')
  assert.equal(merged[0].messageCount, 2, 'counts must not be rewritten')
})

// #177 addendum：merge 不只是「换文字」，它把行从 hidden 变成可画（copyReady:true）。
check('H mergeEventCopy 把命中的行置 copyReady:true（行才允许上屏）', () => {
  const rows = [
    { id: 'a', ts: 300, sessionId: 's', title: 't', summary: '模板 A', subtitle: '', emoji: '', messageCount: 2, artifactCount: 1, copyReady: false, kind: 'event' },
    { id: 'b', ts: 200, sessionId: 's', title: 't', summary: '模板 B', subtitle: '', emoji: '', messageCount: 1, artifactCount: 0, copyReady: false, kind: 'event' },
  ]
  const merged = pure.mergeEventCopy(rows, [{ id: 'a', title: 'LLM A', subtitle: '', emoji: '📊' }])
  assert.equal(merged[0].copyReady, true, 'a matched row must become copyReady')
  assert.equal(merged[1].copyReady, false, 'an unmatched row must stay hidden')
  assert.notEqual(merged, rows, 'copyReady false -> true is a real change')
})

check('H mergeEventCopy 文字没变但 copyReady 还是 false ⇒ 也要换对象（否则行永不出现）', () => {
  const rows = [
    { id: 'a', ts: 1, sessionId: 's', title: 't', summary: '同一句', subtitle: '', emoji: '', messageCount: 1, artifactCount: 0, copyReady: false, kind: 'event' },
  ]
  const merged = pure.mergeEventCopy(rows, [{ id: 'a', title: '同一句', subtitle: '', emoji: '📊' }])
  assert.notEqual(merged, rows, 'identity here would leave the row invisible forever')
  assert.equal(merged[0].copyReady, true)
})

// #177 addendum 2：空 emoji 的推送**不置** copyReady —— 没有 emoji 的行画不出来。
check('H2 mergeEventCopy：emoji 为空的推送不置 copyReady（行继续 hidden）', () => {
  const rows = [
    { id: 'a', ts: 1, sessionId: 's', title: 't', summary: '模板 A', subtitle: '', emoji: '', messageCount: 1, artifactCount: 0, copyReady: false, kind: 'event' },
  ]
  for (const bad of [undefined, '', '   ']) {
    const merged = pure.mergeEventCopy(rows, [{ id: 'a', title: 'LLM A', subtitle: '', emoji: bad }])
    assert.equal(merged, rows, `empty emoji (${JSON.stringify(bad)}) must leave the row untouched`)
    assert.equal(merged[0].copyReady, false, 'an emoji-less push must NOT make the row paintable')
  }
})

check('H2 mergeEventCopy：emoji 变了也算变（换新对象，不吞掉表情更新）', () => {
  const rows = [
    { id: 'a', ts: 1, sessionId: 's', title: 't', summary: '同一句', subtitle: '', emoji: '📊', messageCount: 1, artifactCount: 0, copyReady: true, kind: 'event' },
  ]
  const merged = pure.mergeEventCopy(rows, [{ id: 'a', title: '同一句', subtitle: '', emoji: '🦑' }])
  assert.notEqual(merged, rows, 'an emoji change is a real change')
  assert.equal(merged[0].emoji, '🦑')
})

check('H2 toEventRow 读 emoji（缺字段 / 脏值 ⇒ 空串；空 emoji 不丢行）', () => {
  const base = { id: 'e1', ts: 1, sessionId: 's1', summary: '生成了季度演示文稿' }
  assert.equal(pure.toEventRow({ ...base, emoji: '📊' })?.emoji, '📊')
  assert.equal(pure.toEventRow(base)?.emoji, '', 'missing emoji must default to empty string')
  assert.equal(pure.toEventRow({ ...base, emoji: 42 })?.emoji, '', 'non-string emoji must default to empty')
  assert.ok(pure.toEventRow({ ...base, emoji: '' }), 'an empty emoji must NOT drop the row (it stays hidden later)')
})

check('H mergeEventCopy 不认识 / 空 / 坏输入 ⇒ 原样返回同一个数组（一次 setState 都不该多）', () => {
  const rows = [{ id: 'a', ts: 1, sessionId: 's', title: 't', summary: 'x', subtitle: '', emoji: '📊', messageCount: 1, artifactCount: 0, copyReady: true, kind: 'event' }]
  assert.equal(pure.mergeEventCopy(rows, []), rows, 'empty items ⇒ identity')
  assert.equal(pure.mergeEventCopy(rows, [{ id: 'zzz', title: 'nope', subtitle: '', emoji: '🎃' }]), rows, 'unknown id ⇒ identity')
  assert.equal(pure.mergeEventCopy(rows, null), rows)
  const same = pure.mergeEventCopy(rows, [{ id: 'a', title: 'x', subtitle: '', emoji: '📊' }])
  assert.equal(same, rows, 'no actual change ⇒ identity (skip the re-render)')
})

check('H 页面订阅 onActivityEventsUpdated，并在卸载时 off()', () => {
  assert.match(page, /onActivityEventsUpdated/, 'the subscription must be wired')
  assert.match(page, /return \(\) => \{\s*\n\s*if \(typeof off === 'function'\) off\(\)/, 'cleanup must call off()')
  assert.match(page, /setEvents\(\(prev\) => mergeEventCopy\(prev, items\)\)/, 'the merge must go through setEvents')
})

// ── 结果 ────────────────────────────────────────────────────────────────────
console.log(`\nactivityRows.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
