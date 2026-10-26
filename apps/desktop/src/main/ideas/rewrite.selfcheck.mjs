#!/usr/bin/env node
/**
 * rewrite.selfcheck — 灵感卡 LLM 改写（#169 spec §4 Lane C，#177 重写为 fail-closed）。
 *
 * run: node apps/desktop/src/main/ideas/rewrite.selfcheck.mjs
 *      （纯 node 即可：rewrite.ts 不 import electron）
 *
 * 打的是**真**实现（`./rewrite.ts`）+ 真的 `deriveIdeas`（`./rules.ts`）产出卡，
 * 只有 `completeSimple` 是假的（一个记录入参、按剧本返回的桩）。
 *
 * #177 的产品口径（用户原话：「灵感也要和动态一样，只用 llm 生成文案，生成好了才
 * 画出来，emoji 也由 llm 自由发挥，不要限制」）：
 *   ① 合法 JSON ⇒ 字段补齐：icon/title/why/prompt **全部**来自模型，
 *      id/evidence/source 保持**本地规则**的原值（模型改不到证据 —— 安全边界）。
 *   ② 乱码 / 空串 / 非数组 / 长度不符 / 字段缺失 / 缺 icon / icon 空串 / 只有围栏
 *      没内容 ⇒ **一律返回 `[]`**（不再退回 RawIdea 模板卡）。
 *   ③ completeSimple 抛异常 / 返回 null / 根本不是函数 ⇒ **`[]`**，不抛。
 *   ④ 超长输入被截到 ≤ 12000 字符（断言**真正发出**的 user 文本长度），并且预算外
 *      的卡**不在**结果里（模板绝不外泄）。
 *   ⑤ **只调一次** completeSimple（计数器 === 1），不重试不循环。
 *   ⑥ 文字按上限截断（title ≤ 80 / why ≤ 120 / prompt ≤ 400）。
 *   ⑦ 围栏 ```json 也能解析（宽容）；数组前后的寒暄也能跳过。
 *   ⑧ 字段顺序 / index 乱序：只要 index 对得上就能正确合并到原卡。
 *   ⑨ 空数组入参 ⇒ []（不调模型）。
 *   ⑩ **icon 自由发挥**：模型挑任何 emoji 都算合法（不在 💬📄🕘🧩✨ 里也行），
 *      prompt 里也没有「不许改 icon」这种限制。
 *
 * 负向对照（§0 规则 3）：
 *   - 把 fail 路径改回 `return fallback()`（返回模板卡）→ ② 全部变红。
 *   - 把 `parseRewriteOutput` 里的 icon 必填检查删掉 → ② 「缺 icon」那条红。
 *   - 把 `if (!parsed) return []` 删掉 → ② 全部变红（空白卡 / 抛异常）。
 *   - 把 `MAX_REWRITE_INPUT_CHARS` 改成 999999 → ④ 的截断断言变红。
 *   报告里给了实际执行的那条 revert 命令 + 变红原文 + 还原 sha256。
 */

import assert from 'node:assert/strict'

const {
  rewriteIdeas,
  buildRewriteInput,
  buildRewritePrompt,
  toIdeaCard,
  MAX_REWRITE_INPUT_CHARS,
  MAX_TITLE_CHARS,
  MAX_WHY_CHARS,
  MAX_PROMPT_CHARS,
  MAX_ICON_CHARS,
} = await import('./rewrite.ts')
const { deriveIdeas, ICON_BY_SOURCE } = await import('./rules.ts')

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
async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failures++
    console.error(`FAIL ${name}: ${err.message}`)
  }
}

/** 一份有真实素材的输入 ⇒ 拿到多张 RawIdea（条数 > 3，好测截断/乱序）。 */
function rawIdeas(count = 5) {
  const sources = {
    sessions: Array.from({ length: count }, (_, i) => ({
      id: `s${i}`,
      title: `会话标题${i}`,
      updatedAt: 9000 - i,
      artifactCount: 0,
    })),
    artifacts: Array.from({ length: count }, (_, i) => ({
      id: `a${i}`,
      sessionId: `s${i}`,
      title: `产物标题${i}`,
      format: 'doc',
      status: 'draft',
      updatedAt: 8000 - i,
    })),
    plugins: [{ slug: 'models', name: '模型', enabled: true, toolsCount: 3 }],
    skills: [{ slug: 'pdf', name: 'PDF', enabled: true }],
    runs: [
      { jobId: 'job-a', ts: 5000, status: 'fail', tool: 'bash' },
      { jobId: 'job-b', ts: 5001, status: 'ok', tool: 'bash' },
    ],
    approvals: [{ ts: 6000, toolName: 'write', allow: false, source: 'ask' }],
    knowledgeBases: [{ id: 'kb-1', name: '资料', fileCount: 3 }],
  }
  return deriveIdeas(sources, { locale: 'zh' })
}

/** 造一批**不受 MAX_IDEAS 限制**的合成 RawIdea（专测截断/超长）。 */
function syntheticRaw(count, { titleLen = 10, promptLen = 10, whyLen = 10 } = {}) {
  const out = []
  for (let i = 0; i < count; i++) {
    out.push({
      id: `synth:${i}`,
      icon: '✨',
      title: `T${i}`.padEnd(titleLen, 't'),
      why: `W${i}`.padEnd(whyLen, 'w'),
      prompt: `P${i}`.padEnd(promptLen, 'p'),
      evidence: [{ kind: 'session', id: `s${i}`, label: `会话${i}` }],
      source: 'session',
      templateId: 'session.resume',
      priority: 0,
      sortTs: 1000 - i,
    })
  }
  return out
}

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

/** #177：模型自己挑的 emoji 池 —— 故意**不**等于 ICON_BY_SOURCE 的五个值。 */
const MODEL_ICONS = ['🎃', '🪄', '🧠', '🫧', '🧊', '🐙']

/** 合法回答：给每个 index 一份改写文字 + 模型自选 icon（没有白名单）。 */
function goodJson(count, { reverse = false, fence = false, prefix = '', icons = MODEL_ICONS } = {}) {
  const items = []
  for (let i = 0; i < count; i++) {
    items.push({
      index: i,
      icon: icons[i % icons.length],
      title: `新标题${i}`,
      why: `新理由${i}`,
      prompt: `新指令${i}`,
    })
  }
  if (reverse) items.reverse()
  const body = JSON.stringify(items)
  return fence ? `\`\`\`json\n${body}\n\`\`\`` : `${prefix}${body}`
}

try {
  // ── ① 合法 JSON ⇒ 字段补齐 ──────────────────────────────────────────────
  await checkAsync('① 合法 JSON ⇒ icon/title/why/prompt 来自模型，id/evidence/source 来自本地', async () => {
    const raw = rawIdeas(5)
    const fn = stub(goodJson(raw.length))
    const cards = await rewriteIdeas(raw, fn, { locale: 'zh' })
    assert.equal(cards.length, raw.length, '条数必须不变（模型全量成功）')
    for (let i = 0; i < raw.length; i++) {
      assert.equal(cards[i].id, raw[i].id, `id 必须还是本地规则的：${cards[i].id}`)
      assert.equal(cards[i].source, raw[i].source)
      assert.deepEqual(cards[i].evidence, raw[i].evidence, 'evidence 不许被模型改写')
      assert.equal(cards[i].title, `新标题${i}`)
      assert.equal(cards[i].why, `新理由${i}`)
      assert.equal(cards[i].prompt, `新指令${i}`)
      assert.equal(cards[i].icon, MODEL_ICONS[i % MODEL_ICONS.length], `icon 必须来自模型：${cards[i].icon}`)
    }
  })

  await checkAsync('① 结果里没有排序内部字段（templateId/priority/sortTs 不进 IPC）', async () => {
    const raw = rawIdeas(3)
    const cards = await rewriteIdeas(raw, stub(goodJson(raw.length)), { locale: 'zh' })
    assert.ok(cards.length > 0)
    for (const c of cards) {
      assert.equal('templateId' in c, false, 'IdeaCard 不该带 templateId')
      assert.equal('priority' in c, false)
      assert.equal('sortTs' in c, false)
    }
  })

  await checkAsync('① 字段文字真的变了（不是原样返回）', async () => {
    const raw = rawIdeas(3)
    const cards = await rewriteIdeas(raw, stub(goodJson(raw.length)), { locale: 'zh' })
    assert.notEqual(cards[0].title, raw[0].title)
    assert.notEqual(cards[0].prompt, raw[0].prompt)
  })

  // ── ② 各种坏输出 ⇒ []（#177 fail-closed，不再退回模板卡） ────────────────
  const badOutputs = [
    ['乱码', 'lorem ipsum dolor sit amet'],
    ['空串', ''],
    ['只有空白', '   \n\t '],
    ['JSON 对象不是数组', '{"items":[]}'],
    ['数组长度不符', JSON.stringify([{ index: 0, icon: '🎃', title: 'a', why: 'b', prompt: 'c' }])],
    ['数组元素缺字段', JSON.stringify([{ index: 0, icon: '🎃', title: 'a' }, { index: 1, icon: '🎃', why: 'b', prompt: 'c' }])],
    [
      '字段是空串',
      JSON.stringify([
        { index: 0, icon: '🎃', title: '', why: '', prompt: '' },
        { index: 1, icon: '🎃', title: 'a', why: 'b', prompt: 'c' },
      ]),
    ],
    ['index 越界', JSON.stringify([{ index: 99, icon: '🎃', title: 'a', why: 'b', prompt: 'c' }, { index: 0, icon: '🎃', title: 'a', why: 'b', prompt: 'c' }])],
    [
      'index 重复',
      JSON.stringify([
        { index: 0, icon: '🎃', title: 'a', why: 'b', prompt: 'c' },
        { index: 0, icon: '🎃', title: 'd', why: 'e', prompt: 'f' },
      ]),
    ],
    ['未闭合的 JSON', '[{"index":0,"title":"a"'],
    ['返回 null', null],
    ['返回 undefined', undefined],
  ]

  for (const [name, text] of badOutputs) {
    await checkAsync(`② ${name} ⇒ 返回 []（绝不退回模板卡）`, async () => {
      const raw = rawIdeas(2)
      const cards = await rewriteIdeas(raw, stub(text), { locale: 'zh' })
      assert.deepEqual(cards, [], `坏输出必须 fail-closed，实际拿到 ${cards.length} 张：${JSON.stringify(cards.map((c) => c.id))}`)
    })
  }

  // #177 新增：icon 是**必填**字段。这一组用长度完全可控的 syntheticRaw(2)，
  // 每份坏输出都是**恰好两张卡、只有 icon 那一处坏** —— 否则「条数不符」会先把
  // 整批拒掉，icon 的那条断言就成了假绿（这是写这轮测试时实际踩到的坑）。
  const twoCards = () => syntheticRaw(2)
  const good = { title: 'a', why: 'b', prompt: 'c' }
  const iconBad = [
    ['缺 icon 字段', [{ index: 0, ...good }, { index: 1, icon: '🎃', ...good }]],
    ['icon 是空串', [{ index: 0, icon: '', ...good }, { index: 1, icon: '🎃', ...good }]],
    ['icon 只有空白', [{ index: 0, icon: '   ', ...good }, { index: 1, icon: '🎃', ...good }]],
    ['icon 不是字符串', [{ index: 0, icon: 42, ...good }, { index: 1, icon: '🎃', ...good }]],
    ['icon 是 null', [{ index: 0, icon: null, ...good }, { index: 1, icon: '🎃', ...good }]],
    ['icon 超长（> 16 字符）', [{ index: 0, icon: '🎃'.repeat(20), ...good }, { index: 1, icon: '🎃', ...good }]],
  ]

  for (const [name, items] of iconBad) {
    await checkAsync(`② ${name} ⇒ 整批拒，返回 []`, async () => {
      const raw = twoCards()
      const cards = await rewriteIdeas(raw, stub(JSON.stringify(items)), { locale: 'zh' })
      // 对照组：同样两张卡、icon 都合规时**能**成功 —— 证明下面是 icon 在起作用，
      // 而不是“这份夹具本来就跑不过”。
      const fixed = items.map((it, i) => ({ ...it, icon: typeof it.icon === 'string' && it.icon.trim() && it.icon.length <= 16 ? it.icon : '🎃', index: i }))
      const okCards = await rewriteIdeas(raw, stub(JSON.stringify(fixed)), { locale: 'zh' })
      assert.equal(okCards.length, 2, '对照组失败：修好 icon 后应该能出两张卡')
      assert.deepEqual(cards, [], `icon 坏掉时必须 []，实际 ${cards.length} 张`)
    })
  }

  await checkAsync('② 模型抛异常 ⇒ 返回 []，不抛', async () => {
    const raw = rawIdeas(2)
    const cards = await rewriteIdeas(raw, stub('', { throws: true }), { locale: 'zh' })
    assert.deepEqual(cards, [])
  })

  await checkAsync('② completeSimple 是 null / undefined / 非函数 ⇒ 返回 []，不抛', async () => {
    const raw = rawIdeas(2)
    for (const fn of [null, undefined, 42, 'nope']) {
      const cards = await rewriteIdeas(raw, fn, { locale: 'zh' })
      assert.deepEqual(cards, [], `fn=${String(fn)} 时居然返回了 ${cards.length} 张卡`)
    }
  })

  await checkAsync('② 空数组入参 ⇒ []，且一次都不调模型', async () => {
    const fn = stub('[]')
    const cards = await rewriteIdeas([], fn, { locale: 'zh' })
    assert.deepEqual(cards, [])
    assert.equal(fn.calls.n, 0, '空入参不该调模型')
  })

  // ── ③ 只调一次 ──────────────────────────────────────────────────────────
  await checkAsync('③ 正常路径只调一次 completeSimple（不重试不循环）', async () => {
    const raw = rawIdeas(3)
    const fn = stub(goodJson(raw.length))
    await rewriteIdeas(raw, fn, { locale: 'zh' })
    assert.equal(fn.calls.n, 1, `调了 ${fn.calls.n} 次`)
  })

  await checkAsync('③ 坏输出也只调一次（不重试）', async () => {
    const raw = rawIdeas(3)
    const fn = stub('garbage')
    await rewriteIdeas(raw, fn, { locale: 'zh' })
    assert.equal(fn.calls.n, 1, `调了 ${fn.calls.n} 次`)
  })

  // ── ④ 超长输入截断 ─────────────────────────────────────────────────────
  await checkAsync('④ 超长输入：真正发出的 user 文本 ≤ 12000 字符', async () => {
    const raw = syntheticRaw(40, { titleLen: 60, whyLen: 100, promptLen: 380 })
    const fn = stub(goodJson(1))
    await rewriteIdeas(raw, fn, { locale: 'zh' })
    assert.ok(fn.calls.user.length > 0, '模型没收到任何输入')
    assert.ok(
      fn.calls.user.length <= MAX_REWRITE_INPUT_CHARS,
      `发出的输入 ${fn.calls.user.length} 字符 > 上限 ${MAX_REWRITE_INPUT_CHARS}`,
    )
  })

  await checkAsync('④ 预算外的卡**不在**结果里（#177：不许拿模板卡凑数）', async () => {
    const raw = syntheticRaw(40, { titleLen: 60, whyLen: 100, promptLen: 380 })
    const fn = stub(goodJson(1))
    const cards = await rewriteIdeas(raw, fn, { locale: 'zh' })
    // 模型回的是 goodJson(1)（只有 index 0）而实际送进去的卡数 > 1 ⇒ 长度不符 ⇒ []。
    assert.deepEqual(cards, [], `预算外/条数不符时必须 []，实际 ${cards.length} 张`)
  })

  await check('④ buildRewriteInput 自己就守住上限（不依赖调用方）', () => {
    const raw = syntheticRaw(40, { titleLen: 60, whyLen: 100, promptLen: 380 })
    const { text, included } = buildRewriteInput(raw)
    assert.ok(text.length <= MAX_REWRITE_INPUT_CHARS, `${text.length} > ${MAX_REWRITE_INPUT_CHARS}`)
    assert.ok(included.length > 0, '一张都没送进去')
    assert.ok(included.length < raw.length, `这批卡本该装不下全部（included=${included.length}）`)
  })

  await check('④ 上限常量就是 12000（§4 写死的数字）', () => {
    assert.equal(MAX_REWRITE_INPUT_CHARS, 12000)
  })

  // ── ⑤ 截断 ─────────────────────────────────────────────────────────────
  await checkAsync('⑤ 模型给的长文字被按上限截断', async () => {
    const raw = syntheticRaw(2)
    const long = JSON.stringify([
      { index: 0, icon: '🎃', title: 'T'.repeat(500), why: 'W'.repeat(500), prompt: 'P'.repeat(2000) },
      { index: 1, icon: '🪄', title: 'ok', why: 'ok', prompt: 'ok' },
    ])
    const cards = await rewriteIdeas(raw, stub(long), { locale: 'zh' })
    assert.equal(cards.length, 2)
    assert.equal(cards[0].title, 'T'.repeat(MAX_TITLE_CHARS))
    assert.equal(cards[0].title.length, MAX_TITLE_CHARS, `title 长度 ${cards[0].title.length}`)
    assert.equal(cards[0].why.length, MAX_WHY_CHARS, `why 长度 ${cards[0].why.length}`)
    assert.equal(cards[0].prompt.length, MAX_PROMPT_CHARS, `prompt 长度 ${cards[0].prompt.length}`)
  })

  // ── ⑥ 宽容解析 ─────────────────────────────────────────────────────────
  await checkAsync('⑥ ```json 围栏也能解析', async () => {
    const raw = rawIdeas(3)
    const cards = await rewriteIdeas(raw, stub(goodJson(raw.length, { fence: true })), { locale: 'zh' })
    assert.equal(cards[0].title, '新标题0')
  })

  await checkAsync('⑥ 数组前后有寒暄也能解析', async () => {
    const raw = rawIdeas(3)
    const cards = await rewriteIdeas(raw, stub(goodJson(raw.length, { prefix: '好的，这是改写结果：\n' })), { locale: 'zh' })
    assert.equal(cards[0].title, '新标题0')
  })

  await checkAsync('⑥ index 乱序也能正确合并到原卡', async () => {
    const raw = rawIdeas(3)
    const cards = await rewriteIdeas(raw, stub(goodJson(raw.length, { reverse: true })), { locale: 'zh' })
    assert.equal(cards.length, raw.length)
    for (let i = 0; i < raw.length; i++) {
      assert.equal(cards[i].id, raw[i].id)
      assert.equal(cards[i].title, `新标题${i}`, `index ${i} 合并错了：${cards[i].title}`)
    }
  })

  // ── ⑦ prompt 内容 ──────────────────────────────────────────────────────
  await check('⑦ buildRewritePrompt 里钉住了 JSON 数组 + 四个字段 + 长度上限', () => {
    const p = buildRewritePrompt('zh')
    assert.ok(p.includes('JSON array'), 'prompt 没要求 JSON 数组')
    assert.ok(p.includes('"index"'), 'prompt 没要求 index')
    assert.ok(p.includes('"icon"'), 'prompt 没要求 icon（#177 模型自选 emoji）')
    assert.ok(p.includes('"title"') && p.includes('"why"') && p.includes('"prompt"'))
    assert.ok(p.includes(String(MAX_TITLE_CHARS)), 'prompt 没带 title 上限')
    assert.ok(p.includes(String(MAX_ICON_CHARS)), 'prompt 没带 icon 长度上限')
    assert.ok(p.includes('emoji'), 'prompt 没说要 emoji')
    assert.ok(p.includes('中文'), 'zh 请求应要求中文输出')
    assert.ok(buildRewritePrompt('en').includes('English'), 'en 请求应要求英文输出')
  })

  await check('⑩ prompt 里**没有**「不许改 icon / icon 是本地字段」这类限制（#177 自由发挥）', () => {
    const prompt = buildRewritePrompt('zh') + '\n' + buildRewritePrompt('en')
    assert.ok(!/do not (?:change|modify|touch)/i.test(prompt), 'prompt 里出现了「别改」这类限制')
    assert.ok(!/icon is local/i.test(prompt), 'prompt 里出现了「icon is local」')
    assert.ok(!/cannot change/i.test(prompt), 'prompt 里出现了 cannot change')
    // 也不许把五个本地 emoji 当白名单写进 prompt。
    for (const emoji of Object.values(ICON_BY_SOURCE)) {
      assert.ok(!prompt.includes(emoji), `prompt 里出现了白名单 emoji ${emoji}`)
    }
    assert.ok(/no allowed list|any emoji|no whitelist/i.test(prompt), 'prompt 没明确说「没有白名单」')
  })

  // ── ⑩ icon 自由发挥（没有白名单） ────────────────────────────────────────
  await checkAsync('⑩ 模型挑任何 emoji 都算合法（不在五个本地 emoji 里也行）', async () => {
    // 用 syntheticRaw（长度完全可控）：deriveIdeas 的条数取决于模板命中数，不是入参。
    const raw = syntheticRaw(4)
    const icons = ['🎃', '🪄', '🧠', '🫧']
    const cards = await rewriteIdeas(raw, stub(goodJson(raw.length, { icons })), { locale: 'zh' })
    assert.equal(cards.length, raw.length)
    for (let i = 0; i < cards.length; i++) {
      assert.equal(cards[i].icon, icons[i], `第 ${i} 张卡的 icon 不是模型给的那个`)
      // #177：**不是**本地映射 —— 这里反过来钉住「输出 icon 由模型决定」。
      assert.notEqual(cards[i].icon, ICON_BY_SOURCE[cards[i].source], `输出 icon 居然是本地映射值 ${cards[i].icon}`)
    }
  })

  await checkAsync('⑩ 送模型的输入里带**种子** icon（给模型当提示），但输出 icon 完全由模型决定', async () => {
    const raw = rawIdeas(3)
    const seeds = raw.map((r) => r.icon)
    const fn = stub(goodJson(raw.length, { icons: ['🎃', '🎃', '🎃'] }))
    const cards = await rewriteIdeas(raw, fn, { locale: 'zh' })
    // 输入侧：每张卡都带了 icon 种子。
    const sent = JSON.parse(fn.calls.user)
    for (const item of sent) {
      assert.equal(typeof item.icon, 'string')
      assert.ok(item.icon.length > 0, '送模型的卡里没有种子 icon')
    }
    assert.deepEqual(sent.map((it) => it.icon), seeds, '种子 icon 应该是本地规则给的那几个')
    // 输出侧：全部是模型给的 🎃，和种子无关。
    assert.ok(cards.every((c) => c.icon === '🎃'), `输出 icon 没跟模型走：${cards.map((c) => c.icon).join(',')}`)
  })

  await checkAsync('⑩ 模型给 ZWJ 组合 emoji（多 code point）也收（≤ 16 字符）', async () => {
    const raw = syntheticRaw(2)
    const family = '👨‍👩‍👧‍👦'
    assert.ok(family.length <= MAX_ICON_CHARS, `夹具自己就超了上限：${family.length}`)
    const cards = await rewriteIdeas(raw, stub(goodJson(raw.length, { icons: [family] })), { locale: 'zh' })
    assert.equal(cards.length, 2)
    assert.equal(cards[0].icon, family)
    assert.equal(cards[1].icon, family)
  })

  await check('⑦ toIdeaCard 深拷贝 evidence（不与 RawIdea 共享引用）', () => {
    const raw = rawIdeas(1)
    const card = toIdeaCard(raw[0])
    card.evidence[0].label = 'mutated'
    assert.notEqual(raw[0].evidence[0].label, 'mutated', 'evidence 被共享引用了')
  })

  await check('⑦ toIdeaCard 保留 RawIdea 的种子 icon（模板转换用，不是产品输出路径）', () => {
    const raw = rawIdeas(1)
    assert.equal(toIdeaCard(raw[0]).icon, raw[0].icon)
  })

  await checkAsync('⑦ rewriteIdeas 对 null raw 不抛，返回 []', async () => {
    assert.deepEqual(await rewriteIdeas(null, null, { locale: 'zh' }), [])
    assert.deepEqual(await rewriteIdeas(undefined, stub('[]'), { locale: 'zh' }), [])
  })
} finally {
  /* 纯内存夹具，无临时目录。 */
}

console.log(`\nideas/rewrite.selfcheck: ${passed} ok, ${failures} failed`)
if (failures > 0) process.exit(1)
