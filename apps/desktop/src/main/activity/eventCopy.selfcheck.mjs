#!/usr/bin/env node
/**
 * eventCopy.selfcheck — #177 事件行的 LLM 文案改写（spec「Lane A — event LLM copy」）。
 *
 * run（仓库根）:
 *   node --import tsx apps/desktop/src/main/activity/eventCopy.selfcheck.mjs
 *
 * 打的是**真**实现 `./eventCopy.ts`：只有 `completeSimple` 是假的（一个记录入参、
 * 按剧本返回的桩）。纯 node，不 import electron。
 *
 * 覆盖：
 *   ① 合法 JSON ⇒ summary/subtitle/emoji 用模型给的；id/ts/sessionId/messageCount/
 *      artifactCount/kind 一律保持本地值（模型编不出计数）。
 *   ② 各种坏输出 ⇒ **整批**退回模板（summary = 原模板、subtitle = ''、items = []）：
 *      乱码 / 空串 / 非数组 / 条数不对 / id 对不上 / id 顺序换了 / title 空 /
 *      title 里写「1 次请求」/ subtitle 只是一句裸计数（`1 次请求`）/ **emoji 缺失**（#177 addendum 2）。
 *      **只要有一条不合规，整批都不采用**（半套改写比不改写更混乱）。
 *   ③ completeSimple 抛异常 / 返回 null / 不是函数 ⇒ 同样退回，不抛。
 *   ④ 输入 ≤ 12000 字符（断言**真正发出**的 user 文本长度），被截掉的事件保留模板；
 *      每条消息截到 200 字、每组最多 8 条（断言发出的 JSON 里的长度）。
 *   ⑤ 调用次数：首次成功 ⇒ **只调一次**；只有「非空文本 + 整批解析拒收 + 有更短输入」
 *      才重试**唯一一次**（QA-1029c #197）；空响应 / 抛异常 / 没有模型 / 1 条事件 ⇒ 不重试。
 *   ⑤b 重试的输入必须**更短**（首次那批的前一半），成功后只采用重试那一批的条目，
 *      其余行留在 `copyReady:false`；`reason` / `attempts` / `included` / `missed` 机读可辨。
 *   ⑥ 模型文字按上限截断（title ≤ 80 / subtitle ≤ 120）；subtitle 空串是合法的。
 *   ⑦ 围栏 ```json 也能解析（宽容）；数组前后的寒暄也能跳过。
 *   ⑧ system prompt 真的写下了 spec 的那几条硬规则（line1 无括号计数 / 禁止
 *      `N 次请求` / bare request-count 不算 detail / 不编造时长与文件 / 语言跟 locale /
 *      只回 JSON 数组）；中文 vs 英文确实切了语言。
 *   ⑨ 行数/顺序不变（渲染端按顺序渲染，改写在尾部也不重排）；空输入 ⇒ [] 且不调模型。
 *
 * 负向对照（改坏什么 → 哪条断言红；parent 会重放）：
 *   A. 把 `parseEventCopyOutput` 的 `return null` 改成 `return []`（解析失败当空数组）
 *      → ② 的「非 JSON ⇒ 整批退回模板」红（`items` 非空 / summary 被改）。
 *   B. 把 `if (subtitle.length > 0 && isBareRequestCount(subtitle)) return null` 删掉
 *      → ② 的「bare request-count subtitle ⇒ 整批拒绝」红。
 *   C. 把 `if (TITLE_COUNT_RE.test(title)) return null` 删掉
 *      → ② 的「title 里带 N 次请求 ⇒ 整批拒绝」红。
 *   D. 把 `MAX_EVENT_COPY_INPUT_CHARS` 改成 999999 → ④ 的截断断言红。
 *   E. 把 `MAX_EVENT_MESSAGES` 改成 99 → ④ 的「每组最多 8 条」红。
 *   F. （#177 addendum）把 `copyRow` 里的 `copyReady: row.copyReady === true` 删掉 / 改成
 *      `copyReady: true` ⇒ ①「模板行原样返回时 copyReady 保持 false」+ ⑨「整批失败 ⇒ 行
 *      都留在 copyReady:false」红（这就退回旧的「模板句立刻上屏」）。
 *   G. 把成功分支的 `copyReady: true` 去掉 ⇒ ①「改写成功的行 copyReady === true」红
 *      （行永远不出现）。
 *   H. （#177 addendum 2）把 `parseEventCopyOutput` 里的 `if (!emoji || emoji.length > 16) return null`
 *      删掉 ⇒ ②「emoji 缺失 ⇒ 整批丢弃」红 + ①「成功条目带 emoji」红（旧行为 = 没有表情的行也能上屏）。
 *   I. （QA-1029c #197）删掉 `rewriteEventCopies` 里那段重试的 `if (retry.threw)…`
 *      / 整个 `if (!parsed && built.included.length >= 2) { … }` 块 ⇒ ⑤b「首次回垃圾、
 *      重试回合法 JSON ⇒ 条目落地」红（只剩 1 次调用、0 条落地）。
 *   J. （QA-1029c #197）把重试输入从 `built.included.slice(0, half)` 改成 `built.included`
 *      ⇒ ⑤b 的 `retrySent.length === 2` 红（重试必须更短，否则等于同样的赌注再掷一次）。
 *   K. （QA-1029c #197）把重试上限从「1 次」改成循环/多次 ⇒ ⑤b「重试也只有一次」红
 *      （硬上限 2 次调用）。
 *   L. （QA-1029c #197）把空响应也当可重试（把 `if (!first.text.trim()) return …` 删掉）
 *      ⇒ ⑤「空响应 ⇒ 不重试」红（空响应 = 模型/额度问题，再问一次只是浪费一次调用）。
 */
import assert from 'node:assert/strict'

const {
  rewriteEventCopies,
  buildEventCopyInput,
  buildEventCopyPrompt,
  isBareRequestCount,
  MAX_EVENT_COPY_INPUT_CHARS,
  MAX_EVENT_TITLE_CHARS,
  MAX_EVENT_SUBTITLE_CHARS,
  MAX_EVENT_EMOJI_CHARS,
  MAX_EVENT_MESSAGE_CHARS,
  MAX_EVENT_MESSAGES,
} = await import('./eventCopy.ts')

let passed = 0
let failed = 0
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

// ── fixtures ────────────────────────────────────────────────────────────────
/** 一行模板事件（形状 = events.ts#ActivityEventRow，#177 起带 subtitle:'' + copyReady:false）。 */
function row(n, over = {}) {
  return {
    id: `event:s1:${1000 + n}`,
    ts: 5000 + n,
    sessionId: 's1',
    title: `主题${n}`,
    summary: `让 Fatiao 处理主题${n}`,
    subtitle: '',
    messageCount: 2,
    artifactCount: 1,
    emoji: '',
    copyReady: false,
    kind: 'event',
    ...over,
  }
}
/** 与 rows 一一对应的改写事实。 */
function fact(n, over = {}) {
  return {
    id: `event:s1:${1000 + n}`,
    topic: `主题${n}`,
    artifactCount: 1,
    messageCount: 2,
    messages: [`做一套主题${n}的幻灯片`, `把主题${n}的第 2 页改一下`],
    ...over,
  }
}
const rowsOf = (n) => Array.from({ length: n }, (_, i) => row(i))
const factsOf = (n) => Array.from({ length: n }, (_, i) => fact(i))

/** 记录调用次数的假 completeSimple。 */
function stub(text, opts = {}) {
  const calls = { n: 0, system: '', user: '' }
  const fn = async (systemPrompt, userMessages) => {
    calls.n++
    calls.system = systemPrompt
    calls.user = userMessages.map((m) => (typeof m === 'string' ? m : m?.content ?? '')).join('\n')
    if (opts.throws) throw new Error('模型 502')
    return text === undefined ? null : { text }
  }
  fn.calls = calls
  return fn
}

/**
 * 按脚本顺序回答的假模型（QA-1029c #197 的「唯一一次重试」用）：
 * 第 1 次回 `script[0]`，第 2 次回 `script[1]`……用完了就重复最后一个；
 * 脚本项 `'THROW'` = 这一次抛异常。同时记下**每一次**真正发出去的 user 文本
 * （重试的输入必须比首次短）。
 */
function sequenceStub(script) {
  const calls = { n: 0, system: '', user: '', users: [] }
  const fn = async (systemPrompt, userMessages) => {
    const user = userMessages.map((m) => (typeof m === 'string' ? m : m?.content ?? '')).join('\n')
    calls.n++
    calls.system = systemPrompt
    calls.user = user
    calls.users.push(user)
    const step = script[Math.min(calls.n - 1, script.length - 1)]
    if (step === 'THROW') throw new Error('模型 502')
    return step === undefined || step === null ? null : { text: step }
  }
  fn.calls = calls
  return fn
}

/**
 * 回显式假模型：**按收到的 user 文本**逐条回一份合规回答。
 * 为什么不用固定剧本：预算截断后真正发出去的事件数事先不知道，回答必须跟它逐条对齐，
 * 否则测的就变成「条数不对 ⇒ 整批丢弃」而不是截断语义本身。
 */
function echoStub() {
  const calls = { n: 0, system: '', user: '' }
  const fn = async (systemPrompt, userMessages) => {
    calls.n++
    calls.system = systemPrompt
    calls.user = userMessages.map((m) => (typeof m === 'string' ? m : m?.content ?? '')).join('\n')
    let sent = []
    try {
      sent = JSON.parse(calls.user)
    } catch {
      sent = []
    }
    const items = sent.map((it, i) => ({ id: it.id, title: `改写的标题 ${i}`, subtitle: '', emoji: '🧩' }))
    return { text: JSON.stringify(items) }
  }
  fn.calls = calls
  return fn
}

/** 合法回答：给每条事件一份改写文案（id 逐字对齐）。 */
function goodJson(count, { reverse = false, fence = false, prefix = '', subtitles, emojis } = {}) {
  const items = []
  for (let i = 0; i < count; i++) {
    items.push({
      id: `event:s1:${1000 + i}`,
      title: `生成了主题${i}的幻灯片`,
      subtitle: subtitles ? subtitles[i] ?? '' : `用户要求做一套主题${i}的幻灯片，产出 1 份`,
      // #177 addendum 2：emoji 是必填项（模型按事件内容自由发挥；这里只是 stub）。
      emoji: emojis ? emojis[i] ?? '' : '📊',
    })
  }
  if (reverse) items.reverse()
  const body = JSON.stringify(items)
  return fence ? `\`\`\`json\n${body}\n\`\`\`` : `${prefix}${body}`
}

try {
  // ── ① 合法 JSON ⇒ 两行文案来自模型，其余字段来自本地 ─────────────────────
  await checkAsync('① 合法 JSON ⇒ summary/subtitle 来自模型，id/计数/kind 来自本地', async () => {
    const rows = rowsOf(3)
    const fn = stub(goodJson(3))
    const out = await rewriteEventCopies(rows, factsOf(3), fn, { locale: 'zh' })
    assert.equal(out.rows.length, 3, '行数必须不变')
    assert.equal(out.items.length, 3, '三条都改写成功')
    for (let i = 0; i < 3; i++) {
      assert.equal(out.rows[i].id, rows[i].id, 'id 必须还是本地的')
      assert.equal(out.rows[i].ts, rows[i].ts)
      assert.equal(out.rows[i].sessionId, rows[i].sessionId)
      assert.equal(out.rows[i].messageCount, rows[i].messageCount, 'messageCount 不许被模型改')
      assert.equal(out.rows[i].artifactCount, rows[i].artifactCount, 'artifactCount 不许被模型改')
      assert.equal(out.rows[i].kind, 'event')
      assert.equal(out.rows[i].summary, `生成了主题${i}的幻灯片`)
      assert.equal(out.rows[i].subtitle, `用户要求做一套主题${i}的幻灯片，产出 1 份`)
    }
  })

  await checkAsync('① 改写成功的行 copyReady === true（渲染端才允许上屏）', async () => {
    const out = await rewriteEventCopies(rowsOf(3), factsOf(3), stub(goodJson(3)), { locale: 'zh' })
    for (const r of out.rows) assert.equal(r.copyReady, true, 'rewritten row must be copyReady')
  })

  await checkAsync('① 模板行原样返回时 copyReady 保持 false（布尔，不是字符串）', async () => {
    // 模型只回一条：第二条没被改写 ⇒ 走 copyRow 原样返回，必须还是 false。
    const rows = rowsOf(2)
    const one = JSON.stringify([{ id: rows[0].id, title: '改写的甲', subtitle: '', emoji: '🧩' }])
    const out = await rewriteEventCopies(rows, factsOf(1), stub(one), { locale: 'zh' })
    assert.equal(out.rows.length, 2)
    assert.equal(out.rows[0].copyReady, true, 'rewritten row')
    assert.equal(out.rows[1].copyReady, false, 'untouched template row must stay hidden')
    // copyRow 只认「真布尔 true」：'true' 字符串 / 1 / undefined 都是 false。
    for (const dirty of ['true', 1, null, undefined, 0]) {
      const out2 = await rewriteEventCopies([row(0, { copyReady: dirty })], [fact(0)], stub(goodJson(0)), { locale: 'zh' })
      assert.equal(out2.rows[0].copyReady, false, `dirty copyReady ${String(dirty)} must normalize to false`)
    }
  })

  await checkAsync('① 结果里没有原始消息字段（messages 不进返回的行）', async () => {
    const out = await rewriteEventCopies(rowsOf(2), factsOf(2), stub(goodJson(2)), { locale: 'zh' })
    for (const r of out.rows) assert.equal('messages' in r, false, 'messages 不该出现在行上')
    // 文案里出现「做一套主题」是模型写的，正常；要钉的是**原始消息数组**不跟着行走。
    assert.equal(JSON.stringify(out.rows).includes('把主题0的第 2 页改一下'), false, '原文不该出现在结果里')
  })

  await checkAsync('① items 只带 {id,title,subtitle,emoji}（推送 payload 的形状）', async () => {
    const out = await rewriteEventCopies(rowsOf(2), factsOf(2), stub(goodJson(2)), { locale: 'zh' })
    for (const it of out.items) assert.deepEqual(Object.keys(it).sort(), ['emoji', 'id', 'subtitle', 'title'])
  })

  // #177 addendum 2：emoji 由 LLM 给，成功行必须带上它（渲染端左列是 20px 裸 emoji）。
  await checkAsync('① 成功条目带 emoji，且行上也写上了同一枚（渲染端才画得出来）', async () => {
    const out = await rewriteEventCopies(rowsOf(2), factsOf(2), stub(goodJson(2, { emojis: ['📊', '🎃'] })), {
      locale: 'zh',
    })
    assert.deepEqual(out.items.map((it) => it.emoji), ['📊', '🎃'])
    assert.deepEqual(out.rows.map((r) => r.emoji), ['📊', '🎃'])
    for (const it of out.items) assert.ok(it.emoji.length > 0 && it.emoji.length <= MAX_EVENT_EMOJI_CHARS)
  })

  // #177 addendum 2：**没有白名单** —— 任何 emoji（含 ZWJ 序列）都收，只要非空且够短。
  await checkAsync('① emoji 没有白名单（任意 emoji / ZWJ 序列都收）', async () => {
    const out = await rewriteEventCopies(
      rowsOf(3),
      factsOf(3),
      stub(goodJson(3, { emojis: ['🦑', '👨‍👩‍👧‍👦', '🧪'] })),
      { locale: 'zh' },
    )
    assert.deepEqual(out.items.map((it) => it.emoji), ['🦑', '👨‍👩‍👧‍👦', '🧪'])
    assert.equal(out.rows.every((r) => r.copyReady === true), true)
  })

  await checkAsync('① 输入行没被就地改（模板行原样传给调用方）', async () => {
    const rows = rowsOf(2)
    const before = JSON.stringify(rows)
    await rewriteEventCopies(rows, factsOf(2), stub(goodJson(2)), { locale: 'zh' })
    assert.equal(JSON.stringify(rows), before, '入参行被改写了')
  })

  // ── ② 坏输出 ⇒ 整批退回模板 ─────────────────────────────────────────────
  await checkAsync('② 非 JSON（lorem ipsum）⇒ 整批退回模板（assert equal）', async () => {
    const rows = rowsOf(2)
    const out = await rewriteEventCopies(rows, factsOf(2), stub('lorem ipsum dolor sit amet'), { locale: 'zh' })
    assert.equal(out.items.length, 0, '不合规 ⇒ 一条都不采用')
    assert.equal(JSON.stringify(out.rows.map((r) => r.summary)), JSON.stringify(rows.map((r) => r.summary)))
    assert.equal(out.rows.every((r) => r.subtitle === ''), true)
  })

  const emptyThen = async (text) => {
    const rows = rowsOf(2)
    const out = await rewriteEventCopies(rows, factsOf(2), stub(text), { locale: 'zh' })
    return { rows, out, templated: JSON.stringify(out.rows.map((r) => r.summary)) === JSON.stringify(rows.map((r) => r.summary)) }
  }
  for (const [label, text] of [
    ['空串', ''],
    ['只有空白', '   \n\t '],
    ['非数组（对象）', '{"id":"x","title":"y","subtitle":""}'],
    ['数组里是原始值', '[1,2]'],
  ]) {
    await checkAsync(`② ${label} ⇒ 整批退回模板`, async () => {
      const { out, templated } = await emptyThen(text)
      assert.equal(out.items.length, 0)
      assert.equal(templated, true)
      assert.equal(out.rows.every((r) => r.subtitle === ''), true)
    })
  }

  await checkAsync('② 条数不对（少一条；重试也一样）⇒ 整批丢弃，模板全留', async () => {
    // 2 条事件 ⇒ 首次整批被拒后会拿「更短的一半」重试一次；两次都不对 ⇒ 全留模板。
    const rows = rowsOf(2)
    const fn = sequenceStub([goodJson(1), 'still not json'])
    const out = await rewriteEventCopies(rows, factsOf(2), fn, { locale: 'zh' })
    assert.equal(out.items.length, 0)
    assert.equal(JSON.stringify(out.rows.map((r) => r.summary)), JSON.stringify(rows.map((r) => r.summary)))
    assert.equal(out.rows.every((r) => r.subtitle === ''), true)
    assert.equal(fn.calls.n, 2, 'one retry only')
  })

  await checkAsync('② id 对不上（换了 id）⇒ 整批丢弃', async () => {
    const text = JSON.stringify([
      { id: 'event:s1:999999', title: '甲', subtitle: '' },
      { id: 'event:s1:888888', title: '乙', subtitle: '' },
    ])
    const { out, templated } = await emptyThen(text)
    assert.equal(out.items.length, 0)
    assert.equal(templated, true)
  })

  await checkAsync('② id 顺序换了 ⇒ 整批丢弃（same ids, same order 是硬要求）', async () => {
    const text = JSON.stringify([
      { id: 'event:s1:1001', title: '乙', subtitle: '' },
      { id: 'event:s1:1000', title: '甲', subtitle: '' },
    ])
    const { out, templated } = await emptyThen(text)
    assert.equal(out.items.length, 0)
    assert.equal(templated, true)
  })

  await checkAsync('② title 空串 ⇒ 整批丢弃', async () => {
    const text = JSON.stringify([
      { id: 'event:s1:1000', title: '', subtitle: '' },
      { id: 'event:s1:1001', title: '乙', subtitle: '' },
    ])
    const { out, templated } = await emptyThen(text)
    assert.equal(out.items.length, 0)
    assert.equal(templated, true)
  })

  await checkAsync('② title 里写「1 次请求」⇒ 整批丢弃（line 1 不许带请求计数）', async () => {
    const text = JSON.stringify([
      { id: 'event:s1:1000', title: '处理了 1 次请求', subtitle: '', emoji: '📊' },
      { id: 'event:s1:1001', title: '乙', subtitle: '', emoji: '🎃' },
    ])
    const { out, templated } = await emptyThen(text)
    assert.equal(out.items.length, 0)
    assert.equal(templated, true)
  })

  await checkAsync('② title 里写「3 requests」⇒ 整批丢弃（en 侧同一条规则）', async () => {
    const text = JSON.stringify([
      { id: 'event:s1:1000', title: 'Handled 3 requests', subtitle: '', emoji: '📊' },
      { id: 'event:s1:1001', title: 'B', subtitle: '', emoji: '🎃' },
    ])
    const { out, templated } = await emptyThen(text)
    assert.equal(out.items.length, 0)
    assert.equal(templated, true)
  })

  await checkAsync('② subtitle 只是一句裸计数（1 次请求）⇒ 拒整批，模板留着', async () => {
    const text = JSON.stringify([
      { id: 'event:s1:1000', title: '甲', subtitle: '1 次请求', emoji: '📊' },
      { id: 'event:s1:1001', title: '乙', subtitle: '做了一套幻灯片', emoji: '🎃' },
    ])
    const { out, templated } = await emptyThen(text)
    assert.equal(out.items.length, 0, 'bare-count subtitle must reject the WHOLE batch')
    assert.equal(templated, true)
    assert.equal(out.rows.every((r) => r.subtitle === ''), true)
  })

  await checkAsync('② subtitle 是裸英文计数（3 requests）⇒ 拒整批', async () => {
    const { out, templated } = await emptyThen(
      JSON.stringify([
        { id: 'event:s1:1000', title: 'A', subtitle: '3 requests', emoji: '📊' },
        { id: 'event:s1:1001', title: 'B', subtitle: '', emoji: '🎃' },
      ]),
    )
    assert.equal(out.items.length, 0)
    assert.equal(templated, true)
  })

  // #177 addendum 2：emoji 缺失 / 空 / 超长 ⇒ 与 title 缺失同级：整批丢弃（行不可画）。
  for (const [label, bad] of [
    ['缺 emoji 字段', { id: 'event:s1:1000', title: '甲', subtitle: '' }],
    ['emoji 是空串', { id: 'event:s1:1000', title: '甲', subtitle: '', emoji: '' }],
    ['emoji 只有空白', { id: 'event:s1:1000', title: '甲', subtitle: '', emoji: '   ' }],
    ['emoji 是 17 字符', { id: 'event:s1:1000', title: '甲', subtitle: '', emoji: 'x'.repeat(MAX_EVENT_EMOJI_CHARS + 1) }],
    ['emoji 不是字符串', { id: 'event:s1:1000', title: '甲', subtitle: '', emoji: 42 }],
  ]) {
    await checkAsync(`② ${label} ⇒ 整批丢弃、模板全留（emoji 是必填项）`, async () => {
      const text = JSON.stringify([bad, { id: 'event:s1:1001', title: '乙', subtitle: '', emoji: '📊' }])
      const { out, templated } = await emptyThen(text)
      assert.equal(out.items.length, 0, 'missing/empty emoji must reject the WHOLE batch')
      assert.equal(templated, true)
      assert.equal(out.rows.every((r) => r.emoji === ''), true, 'template rows carry no emoji')
      assert.equal(out.rows.every((r) => r.copyReady === false), true)
    })
  }

  await checkAsync('② subtitle 空串是合法的（nothing informative ⇒ empty）', async () => {
    const out = await rewriteEventCopies(rowsOf(2), factsOf(2), stub(goodJson(2, { subtitles: ['', ''] })), {
      locale: 'zh',
    })
    assert.equal(out.items.length, 2, 'empty subtitle must be accepted')
    assert.equal(out.rows.every((r) => r.subtitle === ''), true)
    assert.equal(out.rows[0].summary, '生成了主题0的幻灯片')
  })

  // ── ③ completeSimple 抛 / null / 不是函数 ───────────────────────────────
  await checkAsync('③ completeSimple 抛异常 ⇒ 模板整批留着，不抛', async () => {
    const rows = rowsOf(2)
    const out = await rewriteEventCopies(rows, factsOf(2), stub('unused', { throws: true }), { locale: 'zh' })
    assert.equal(out.items.length, 0)
    assert.equal(JSON.stringify(out.rows.map((r) => r.summary)), JSON.stringify(rows.map((r) => r.summary)))
  })

  await checkAsync('③ completeSimple 返回 null ⇒ 模板整批留着', async () => {
    const rows = rowsOf(2)
    const out = await rewriteEventCopies(rows, factsOf(2), stub(undefined), { locale: 'zh' })
    assert.equal(out.items.length, 0)
    assert.equal(JSON.stringify(out.rows.map((r) => r.summary)), JSON.stringify(rows.map((r) => r.summary)))
  })

  await checkAsync('③ completeSimple 不是函数（null / undefined / 数字）⇒ 模板整批留着', async () => {
    for (const bad of [null, undefined, 42, 'no']) {
      const rows = rowsOf(2)
      const out = await rewriteEventCopies(rows, factsOf(2), bad, { locale: 'zh' })
      assert.equal(out.items.length, 0, `completeSimple=${String(bad)}`)
      assert.equal(JSON.stringify(out.rows.map((r) => r.summary)), JSON.stringify(rows.map((r) => r.summary)))
      assert.equal(out.rows.every((r) => r.subtitle === ''), true)
    }
  })

  // ── ④ 预算 / 截断 ───────────────────────────────────────────────────────
  await checkAsync(`④ 输入 ≤ ${MAX_EVENT_COPY_INPUT_CHARS} 字符（断言真正发出的文本）+ 被截的事件保留模板`, async () => {
    const big = '很长的用户消息'.repeat(100) // 700 字一条
    const n = 70
    const rows = rowsOf(n)
    const facts = Array.from({ length: n }, (_, i) => fact(i, { messages: [big, big, big, big, big, big, big, big] }))
    // 回答必须与**真正发出去**的集合逐条对齐，所以按收到的 user 文本现造（不预设条数）。
    const fn = echoStub()
    const out = await rewriteEventCopies(rows, facts, fn, { locale: 'zh' })
    assert.ok(fn.calls.n === 1, 'must call completeSimple exactly once')
    assert.ok(fn.calls.user.length > 0, 'user text must be non-empty')
    assert.ok(
      fn.calls.user.length <= MAX_EVENT_COPY_INPUT_CHARS,
      `sent ${fn.calls.user.length} chars, budget ${MAX_EVENT_COPY_INPUT_CHARS}`,
    )
    assert.equal(out.rows.length, n, '条数永远不变（截掉的事件保留模板）')
    // 真正发出去的条数 < n ⇒ 后面那些一定还是模板句。
    const sent = JSON.parse(fn.calls.user)
    assert.ok(sent.length < n, `expected the budget to truncate, sent ${sent.length}/${n}`)
    assert.equal(out.items.length, sent.length, '只有送进去的事件才可能被改写')
    for (let i = sent.length; i < n; i++) {
      assert.equal(out.rows[i].summary, rows[i].summary, `row ${i} must keep its template`)
      assert.equal(out.rows[i].subtitle, '')
    }
  })

  await checkAsync(`④ 每条消息截到 ${MAX_EVENT_MESSAGE_CHARS} 字、每组最多 ${MAX_EVENT_MESSAGES} 条`, async () => {
    const long = 'x'.repeat(5000)
    const facts = [fact(0, { messages: Array.from({ length: 20 }, () => long) })]
    const { text, included } = buildEventCopyInput(facts)
    assert.equal(included.length, 1, 'one event fits')
    assert.equal(included[0].messages.length, MAX_EVENT_MESSAGES, 'messages must be clipped to 8 texts')
    for (const m of included[0].messages) assert.equal(m.length, MAX_EVENT_MESSAGE_CHARS, 'each message clipped to 200')
    assert.ok(text.length <= MAX_EVENT_COPY_INPUT_CHARS, `input ${text.length} over budget`)
    assert.equal(MAX_EVENT_MESSAGES, 8)
    assert.equal(MAX_EVENT_MESSAGE_CHARS, 200)
  })

  await checkAsync('④ 单个事件就超预算 ⇒ 一条都不送、模板全留（不调模型语义）', async () => {
    const huge = 'y'.repeat(MAX_EVENT_COPY_INPUT_CHARS * 2)
    // 单条消息会被截到 200，所以用很多事件 + 长 topic 制造超预算。
    const facts = Array.from({ length: 400 }, (_, i) =>
      fact(i, { topic: huge.slice(0, 500), messages: [huge.slice(0, 500)] }),
    )
    const rows = Array.from({ length: 400 }, (_, i) => row(i))
    const fn = echoStub()
    const out = await rewriteEventCopies(rows, facts, fn, { locale: 'zh' })
    assert.ok(fn.calls.user.length <= MAX_EVENT_COPY_INPUT_CHARS)
    assert.equal(out.rows.length, 400)
    const sent = JSON.parse(fn.calls.user)
    assert.ok(sent.length < 400, 'the budget must cut the tail off')
  })

  // ── ⑤ 只调一次 ─────────────────────────────────────────────────────────
  // ── ⑤ 调用次数：首次 + 最多一次重试（QA-1029c #197）─────────────────────
  //
  // 严格解析器**不**放宽：重试只是把「非空但整批被拒」的第一次换成
  // 「更短的输入再问一次」。空响应 / 抛异常 / 没有更短输入 ⇒ 一次都不重试。
  await checkAsync('⑤ 首次成功 ⇒ 只调一次 completeSimple（不重试、不循环）', async () => {
    const fn = stub(goodJson(3))
    await rewriteEventCopies(rowsOf(3), factsOf(3), fn, { locale: 'zh' })
    assert.equal(fn.calls.n, 1, `expected 1 call, got ${fn.calls.n}`)
  })

  await checkAsync('⑤ 非空但不是 JSON + 没有更短输入（1 条）⇒ 不重试，只调一次', async () => {
    const fn = stub('not json at all')
    const out = await rewriteEventCopies(rowsOf(1), factsOf(1), fn, { locale: 'zh' })
    assert.equal(fn.calls.n, 1, `1-event page has no shorter batch: expected 1 call, got ${fn.calls.n}`)
    assert.equal(out.attempts, 1)
    assert.equal(out.reason, 'unparseable')
  })

  await checkAsync('⑤ 空响应 / 模型抛异常 / 没有模型 ⇒ 不重试（一次都不多问）', async () => {
    for (const [label, fn] of [
      ['空串', stub('')],
      ['只有空白', stub('   \n\t ')],
      ['null', stub(undefined)],
      ['抛异常', stub('unused', { throws: true })],
      ['不是函数', null],
    ]) {
      const out = await rewriteEventCopies(rowsOf(3), factsOf(3), fn, { locale: 'zh' })
      const n = fn && fn.calls ? fn.calls.n : 0
      assert.equal(n, label === '不是函数' ? 0 : 1, `${label}: must not retry, called ${n}`)
      assert.equal(out.items.length, 0, label)
    }
  })

  // ── ⑤b 唯一那次重试：输入必须**更短**，成功了就只采用重试的那一批 ────────
  await checkAsync('⑤b 首次回垃圾、重试回合法 JSON ⇒ 重试只送前一半事件且条目落地', async () => {
    const rows = rowsOf(4)
    // 第 2 次调用按收到的事件逐条回一份合法回答（条数必须与**这次**输入对齐）。
    const fn = (() => {
      const calls = { n: 0, system: '', users: [] }
      const f = async (systemPrompt, userMessages) => {
        const user = userMessages.map((m) => (typeof m === 'string' ? m : m?.content ?? '')).join('\n')
        calls.n++
        calls.system = systemPrompt
        calls.users.push(user)
        if (calls.n === 1) return { text: 'Sure! Here are the lines: (not json)' }
        const sent = JSON.parse(user)
        return {
          text: JSON.stringify(sent.map((it) => ({ id: it.id, title: `重试写好的 ${it.id}`, subtitle: '', emoji: '🧩' }))),
        }
      }
      f.calls = calls
      return f
    })()
    const out = await rewriteEventCopies(rows, factsOf(4), fn, { locale: 'zh' })
    assert.equal(fn.calls.n, 2, `expected exactly 2 calls, got ${fn.calls.n}`)
    const firstSent = JSON.parse(fn.calls.users[0])
    const retrySent = JSON.parse(fn.calls.users[1])
    assert.equal(firstSent.length, 4, 'first attempt gets the whole page')
    assert.equal(retrySent.length, 2, 'retry must get a SHORTER batch (half)')
    assert.deepEqual(retrySent.map((it) => it.id), firstSent.slice(0, 2).map((it) => it.id), 'retry = the head of the page')
    assert.equal(out.items.length, 2, 'only the retried batch can be rewritten')
    assert.equal(out.attempts, 2)
    assert.equal(out.reason, null, 'a successful retry is not a miss')
    assert.equal(out.included, 2)
    assert.equal(out.missed, 2, 'the tail rows keep their template (copyReady stays false)')
    for (const it of out.items) assert.match(it.title, /^重试写好的/)
    const byId = new Map(out.rows.map((r) => [r.id, r]))
    for (let i = 0; i < 2; i++) assert.equal(byId.get(rows[i].id).copyReady, true, `row ${i} painted`)
    for (let i = 2; i < 4; i++) {
      assert.equal(byId.get(rows[i].id).copyReady, false, `row ${i} must stay hidden`)
      assert.equal(byId.get(rows[i].id).summary, rows[i].summary, `row ${i} keeps its template`)
    }
  })

  await checkAsync('⑤b 重试也只有一次（第 2 次还是垃圾 ⇒ 放弃，不再问第 3 次）', async () => {
    const fn = sequenceStub(['garbage one', 'garbage two', goodJson(1)])
    const out = await rewriteEventCopies(rowsOf(4), factsOf(4), fn, { locale: 'zh' })
    assert.equal(fn.calls.n, 2, `hard cap: 2 attempts, got ${fn.calls.n}`)
    assert.equal(out.items.length, 0)
    assert.equal(out.reason, 'unparseable')
  })

  await checkAsync('⑤b 重试那次抛异常 ⇒ 也只是一条 miss（不吞成“成功”）', async () => {
    const fn = sequenceStub(['garbage one', 'THROW'])
    const out = await rewriteEventCopies(rowsOf(4), factsOf(4), fn, { locale: 'zh' })
    assert.equal(fn.calls.n, 2)
    assert.equal(out.items.length, 0)
    assert.equal(out.reason, 'model-threw')
  })

  await checkAsync('⑤b 失败原因机读可辨（no-model / no-input / model-threw / empty-response / unparseable）', async () => {
    assert.equal((await rewriteEventCopies(rowsOf(2), factsOf(2), null, { locale: 'zh' })).reason, 'no-model')
    assert.equal((await rewriteEventCopies(rowsOf(2), [], stub(goodJson(2)), { locale: 'zh' })).reason, 'no-input')
    assert.equal((await rewriteEventCopies(rowsOf(2), factsOf(2), stub('x', { throws: true }), { locale: 'zh' })).reason, 'model-threw')
    assert.equal((await rewriteEventCopies(rowsOf(2), factsOf(2), stub(''), { locale: 'zh' })).reason, 'empty-response')
    assert.equal((await rewriteEventCopies(rowsOf(1), factsOf(1), stub('nope'), { locale: 'zh' })).reason, 'unparseable')
    const ok = await rewriteEventCopies(rowsOf(2), factsOf(2), stub(goodJson(2)), { locale: 'zh' })
    assert.equal(ok.reason, null, 'success has no reason')
    assert.equal(ok.missed, 0)
  })

  // ── ⑥ 上限截断 ─────────────────────────────────────────────────────────
  await checkAsync(`⑥ title ≤ ${MAX_EVENT_TITLE_CHARS} / subtitle ≤ ${MAX_EVENT_SUBTITLE_CHARS}`, async () => {
    const text = JSON.stringify([
      { id: 'event:s1:1000', title: '标'.repeat(500), subtitle: '细'.repeat(1000), emoji: '📊' },
      { id: 'event:s1:1001', title: '乙', subtitle: '', emoji: '🎃' },
    ])
    const out = await rewriteEventCopies(rowsOf(2), factsOf(2), stub(text), { locale: 'zh' })
    assert.equal(out.items.length, 2)
    assert.equal(out.rows[0].summary.length, MAX_EVENT_TITLE_CHARS)
    assert.equal(out.rows[0].subtitle.length, MAX_EVENT_SUBTITLE_CHARS)
    assert.equal(MAX_EVENT_TITLE_CHARS, 80)
    assert.equal(MAX_EVENT_SUBTITLE_CHARS, 120)
  })

  // ── ⑦ 宽容解析 ─────────────────────────────────────────────────────────
  await checkAsync('⑦ ```json 围栏也能解析', async () => {
    const out = await rewriteEventCopies(rowsOf(2), factsOf(2), stub(goodJson(2, { fence: true })), { locale: 'zh' })
    assert.equal(out.items.length, 2)
  })

  await checkAsync('⑦ 数组前的寒暄也能跳过', async () => {
    const out = await rewriteEventCopies(rowsOf(2), factsOf(2), stub(goodJson(2, { prefix: 'Sure! Here you go:\n' })), {
      locale: 'zh',
    })
    assert.equal(out.items.length, 2)
  })

  // ── ⑧ system prompt 的硬规则 ────────────────────────────────────────────
  check('⑧ buildEventCopyPrompt(zh) 写下了 spec 的全部硬规则', () => {
    const p = buildEventCopyPrompt('zh')
    assert.match(p, /JSON array ONLY/, 'must demand a JSON array only')
    assert.match(p, /no prose, no markdown fences/, 'must forbid prose/fences')
    assert.match(p, /No parenthetical counts/, 'line-1 rule: no parenthetical counts')
    assert.match(p, /N 次请求/, 'must name the forbidden request-count phrasing')
    assert.match(p, /N request\(s\)/, 'must name the English request-count phrasing')
    assert.match(p, /bare request-count/i, 'bare request-count is not detail')
    assert.match(p, /Never invent a duration/i, 'must forbid inventing a duration')
    assert.match(p, /file that is not in the messages/i, 'must forbid inventing files')
    assert.match(p, /contradicts artifactCount/i, 'must not contradict artifactCount')
    assert.match(p, /subtitle may be empty/i, 'empty subtitle must be legal')
    assert.match(p, /Never mention the model/i, 'must not mention the model/instruction')
    assert.match(p, /中文/, 'zh locale ⇒ write in Chinese')
    assert.match(p, new RegExp(`title <= ${MAX_EVENT_TITLE_CHARS}`), 'title cap must be stated')
    assert.match(p, new RegExp(`subtitle <= ${MAX_EVENT_SUBTITLE_CHARS}`), 'subtitle cap must be stated')
    // #177 addendum 2：prompt 必须要求 emoji，并且明确「模型自由挑、没有白名单」。
    assert.match(p, /"emoji": string/, 'the JSON shape must include emoji')
    assert.match(p, /emoji/i, 'prompt must mention emoji')
    assert.match(p, /NO fixed or whitelisted emoji set/i, 'emoji must be the model\'s free choice (no whitelist)')
    assert.match(p, new RegExp(`<= ${MAX_EVENT_EMOJI_CHARS} chars`), 'emoji length cap must be stated')
    assert.equal(/do not change (the )?emoji/i.test(p), false, 'prompt must NOT forbid changing the emoji')
  })

  check('⑧ buildEventCopyPrompt(en) 用 English（不写中文）', () => {
    const p = buildEventCopyPrompt('en')
    assert.match(p, /\(the same language as the locale\)/)
    assert.match(p, /Write in English/)
    assert.equal(/Write in 中文/.test(p), false)
  })

  check('⑧ 未知 / 脏 locale ⇒ English（与 i18n 的「非 zh 一律 en」同一条规则）', () => {
    for (const loc of ['', 'fr', 'ja', null, undefined, 42]) {
      assert.match(buildEventCopyPrompt(loc), /Write in English/, `locale=${String(loc)}`)
    }
    assert.match(buildEventCopyPrompt('zh-CN'), /Write in 中文/)
  })

  check('⑧ isBareRequestCount 只认「只有计数」的句子', () => {
    for (const yes of ['1 次请求', '3 requests', '12 个请求', '1 request.', '2 messages']) {
      assert.equal(isBareRequestCount(yes), true, yes)
    }
    for (const no of ['用户要求做一套幻灯片', '3 requests about the deck', '', '共 3 次请求，产出 1 份产物', null, 42]) {
      assert.equal(isBareRequestCount(no), false, String(no))
    }
  })

  // ── ⑨ 形状 / 空输入 ────────────────────────────────────────────────────
  await checkAsync('⑨ 空行数组 ⇒ [] 且一次模型都不调', async () => {
    const fn = stub(goodJson(0))
    const out = await rewriteEventCopies([], [], fn, { locale: 'zh' })
    assert.deepEqual(out.rows, [])
    assert.deepEqual(out.items, [])
    assert.equal(fn.calls.n, 0, 'no rows ⇒ no model call')
  })

  await checkAsync('⑨ 行序在改写成败两种情况下都不变（渲染端按顺序画）', async () => {
    const rows = rowsOf(4)
    const ok = await rewriteEventCopies(rows, factsOf(4), stub(goodJson(4)), { locale: 'zh' })
    const bad = await rewriteEventCopies(rows, factsOf(4), stub('nope'), { locale: 'zh' })
    assert.deepEqual(ok.rows.map((r) => r.id), rows.map((r) => r.id))
    assert.deepEqual(bad.rows.map((r) => r.id), rows.map((r) => r.id))
  })

  await checkAsync('⑨ rows 是脏值（非数组）⇒ 不抛、返回空', async () => {
    for (const bad of [null, undefined, 'x', 42, {}]) {
      const out = await rewriteEventCopies(bad, [], stub(goodJson(0)), { locale: 'zh' })
      assert.deepEqual(out.rows, [])
      assert.deepEqual(out.items, [])
    }
  })

  await checkAsync('⑨ facts 与 rows 对不上时不崩（只改 id 能对上的那几条）', async () => {
    const rows = rowsOf(2)
    // 只送第一条的事实；第二条没有事实 ⇒ 模型只看到 1 条 ⇒ 回 1 条也合法。
    const out = await rewriteEventCopies(rows, [fact(0)], stub(goodJson(1)), { locale: 'zh' })
    assert.equal(out.rows.length, 2)
    assert.equal(out.rows[0].summary, '生成了主题0的幻灯片')
    assert.equal(out.items.length, 1)
  })

  await checkAsync('⑨ 整批失败（模型抛 / 非 JSON / 无模型）⇒ 每一行都留在 copyReady:false', async () => {
    const cases = [
      stub('not json at all'),
      stub(undefined),
      stub(goodJson(2), { throws: true }),
      null,
      undefined,
      'not a function',
    ]
    for (const fn of cases) {
      const out = await rewriteEventCopies(rowsOf(2), factsOf(2), fn, { locale: 'zh' })
      assert.equal(out.items.length, 0, '什么都不能采用')
      for (const r of out.rows) assert.equal(r.copyReady, false, '模板行必须 hidden')
    }
  })
} finally {
  /* nothing to clean up */
}

console.log(`\neventCopy.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
