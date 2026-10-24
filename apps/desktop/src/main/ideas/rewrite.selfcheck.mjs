#!/usr/bin/env node
/**
 * rewrite.selfcheck — 灵感卡 LLM 改写（#169，spec §4 Lane C）。
 *
 * run: node apps/desktop/src/main/ideas/rewrite.selfcheck.mjs
 *      （纯 node 即可：rewrite.ts 不 import electron）
 *
 * 打的是**真**实现（`./rewrite.ts`）+ 真的 `deriveIdeas`（`./rules.ts`）产出卡，
 * 只有 `completeSimple` 是假的（一个记录入参、按剧本返回的桩）。
 *
 * 覆盖：
 *   ① 合法 JSON ⇒ 字段补齐：title/why/prompt 用模型文字，id/evidence/source 保持
 *      **本地规则**的原值（模型改不到证据 —— 这是安全边界）。
 *   ② 乱码 / 空串 / 非数组 / 长度不符 / 字段缺失 / 只有围栏没内容 ⇒ **一律**退回
 *      RawIdea 直用，且**条数不变**（§4 硬要求：不空屏、不抛）。
 *   ③ completeSimple 抛异常 / 返回 null / 根本不是函数 ⇒ 同样退回，不抛。
 *   ④ 超长输入被截到 ≤ 12000 字符（断言**真正发出**的 user 文本长度），并且被截掉
 *      的那些卡仍然原样出现在结果里（条数不变）。
 *   ⑤ **只调一次** completeSimple（计数器 === 1），不重试不循环。
 *   ⑥ 模型文字按上限截断（title ≤ 80 / why ≤ 120 / prompt ≤ 400）。
 *   ⑦ 围栏 ```json 也能解析（宽容）；数组前后的寒暄也能跳过。
 *   ⑧ 字段顺序 / index 乱序：只要 index 对得上就能正确合并到原卡。
 *   ⑨ 空数组入参 ⇒ []（不调模型）。
 *
 * 负向对照（§0 规则 3）：
 *   - 把 `parseRewriteOutput` 的失败返回从 `null` 改成「返回空数组」→ ② 的部分断言红。
 *   - 把 `if (!parsed) return fallback()` 删掉 → ② 全部变红（空白卡 / 抛异常）。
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
} = await import('./rewrite.ts')
const { deriveIdeas } = await import('./rules.ts')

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

/** 合法回答：给每个 index 一份改写文字。 */
function goodJson(count, { reverse = false, fence = false, prefix = '' } = {}) {
  const items = []
  for (let i = 0; i < count; i++) {
    items.push({ index: i, title: `新标题${i}`, why: `新理由${i}`, prompt: `新指令${i}` })
  }
  if (reverse) items.reverse()
  const body = JSON.stringify(items)
  return fence ? `\`\`\`json\n${body}\n\`\`\`` : `${prefix}${body}`
}

try {
  // ── ① 合法 JSON ⇒ 字段补齐 ──────────────────────────────────────────────
  await checkAsync('① 合法 JSON ⇒ title/why/prompt 来自模型，id/evidence/source 来自本地', async () => {
    const raw = rawIdeas(5)
    const fn = stub(goodJson(raw.length))
    const cards = await rewriteIdeas(raw, fn, { locale: 'zh' })
    assert.equal(cards.length, raw.length, '条数必须不变')
    for (let i = 0; i < raw.length; i++) {
      assert.equal(cards[i].id, raw[i].id, `id 必须还是本地规则的：${cards[i].id}`)
      assert.equal(cards[i].source, raw[i].source)
      assert.deepEqual(cards[i].evidence, raw[i].evidence, 'evidence 不许被模型改写')
      assert.equal(cards[i].title, `新标题${i}`)
      assert.equal(cards[i].why, `新理由${i}`)
      assert.equal(cards[i].prompt, `新指令${i}`)
    }
  })

  await checkAsync('① 结果里没有排序内部字段（templateId/priority/sortTs 不进 IPC）', async () => {
    const raw = rawIdeas(3)
    const cards = await rewriteIdeas(raw, stub(goodJson(raw.length)), { locale: 'zh' })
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

  // ── ② 各种坏输出 ⇒ 退回 RawIdea，条数不变 ───────────────────────────────
  const badOutputs = [
    ['乱码', 'lorem ipsum dolor sit amet'],
    ['空串', ''],
    ['只有空白', '   \n\t '],
    ['JSON 对象不是数组', '{"items":[]}'],
    ['数组长度不符', JSON.stringify([{ index: 0, title: 'a', why: 'b', prompt: 'c' }])],
    ['数组元素缺字段', JSON.stringify([{ index: 0, title: 'a' }, { index: 1, why: 'b', prompt: 'c' }])],
    ['字段是空串', JSON.stringify([{ index: 0, title: '', why: '', prompt: '' }, { index: 1, title: 'a', why: 'b', prompt: 'c' }])],
    ['index 越界', JSON.stringify([{ index: 99, title: 'a', why: 'b', prompt: 'c' }, { index: 0, title: 'a', why: 'b', prompt: 'c' }])],
    ['index 重复', JSON.stringify([{ index: 0, title: 'a', why: 'b', prompt: 'c' }, { index: 0, title: 'd', why: 'e', prompt: 'f' }])],
    ['未闭合的 JSON', '[{"index":0,"title":"a"'],
    ['返回 null', null],
    ['返回 undefined', undefined],
  ]

  for (const [name, text] of badOutputs) {
    await checkAsync(`② ${name} ⇒ 退回 RawIdea（条数不变、字段非空）`, async () => {
      const raw = rawIdeas(2)
      const cards = await rewriteIdeas(raw, stub(text), { locale: 'zh' })
      assert.equal(cards.length, raw.length, `条数变了：${cards.length} != ${raw.length}`)
      for (let i = 0; i < raw.length; i++) {
        assert.equal(cards[i].title, raw[i].title, '坏输出必须原样退回，不许半套')
        assert.equal(cards[i].why, raw[i].why)
        assert.equal(cards[i].prompt, raw[i].prompt)
        assert.ok(cards[i].prompt.trim().length > 0, '不许出空 prompt')
      }
    })
  }

  await checkAsync('② 模型抛异常 ⇒ 退回 RawIdea，不抛、条数不变', async () => {
    const raw = rawIdeas(2)
    const cards = await rewriteIdeas(raw, stub('', { throws: true }), { locale: 'zh' })
    assert.equal(cards.length, raw.length)
    assert.equal(cards[0].title, raw[0].title)
  })

  await checkAsync('② completeSimple 是 null / undefined / 非函数 ⇒ 直接原样返回，不抛', async () => {
    const raw = rawIdeas(2)
    for (const fn of [null, undefined, 42, 'nope']) {
      const cards = await rewriteIdeas(raw, fn, { locale: 'zh' })
      assert.equal(cards.length, raw.length)
      assert.equal(cards[0].title, raw[0].title)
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
    // 造一批超长卡（每张 prompt 撑到 400 字符上限 × 若干张 ⇒ 一定超预算）。
    const raw = syntheticRaw(40, { titleLen: 60, whyLen: 100, promptLen: 380 })
    const fn = stub(goodJson(1))
    await rewriteIdeas(raw, fn, { locale: 'zh' })
    assert.ok(fn.calls.user.length > 0, '模型没收到任何输入')
    assert.ok(
      fn.calls.user.length <= MAX_REWRITE_INPUT_CHARS,
      `发出的输入 ${fn.calls.user.length} 字符 > 上限 ${MAX_REWRITE_INPUT_CHARS}`,
    )
  })

  await checkAsync('④ 被截掉的卡仍然出现在结果里（条数不变、内容原样）', async () => {
    const raw = syntheticRaw(40, { titleLen: 60, whyLen: 100, promptLen: 380 })
    const fn = stub(goodJson(1))
    const cards = await rewriteIdeas(raw, fn, { locale: 'zh' })
    assert.equal(cards.length, raw.length, '截断不许丢卡（用户会看到少了几张）')
    const last = raw.length - 1
    assert.equal(cards[last].title, raw[last].title, '预算外的卡必须原样保留')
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
      { index: 0, title: 'T'.repeat(500), why: 'W'.repeat(500), prompt: 'P'.repeat(2000) },
      { index: 1, title: 'ok', why: 'ok', prompt: 'ok' },
    ])
    const cards = await rewriteIdeas(raw, stub(long), { locale: 'zh' })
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
    for (let i = 0; i < raw.length; i++) {
      assert.equal(cards[i].id, raw[i].id)
      assert.equal(cards[i].title, `新标题${i}`, `index ${i} 合并错了：${cards[i].title}`)
    }
  })

  // ── ⑦ 其它 ─────────────────────────────────────────────────────────────
  await check('⑦ buildRewritePrompt 里钉住了 JSON 数组 + 三个字段 + 长度上限', () => {
    const p = buildRewritePrompt('zh')
    assert.ok(p.includes('JSON array'), 'prompt 没要求 JSON 数组')
    assert.ok(p.includes('"index"'), 'prompt 没要求 index')
    assert.ok(p.includes('"title"') && p.includes('"why"') && p.includes('"prompt"'))
    assert.ok(p.includes(String(MAX_TITLE_CHARS)), 'prompt 没带 title 上限')
    assert.ok(p.includes('中文'), 'zh 请求应要求中文输出')
    assert.ok(buildRewritePrompt('en').includes('English'), 'en 请求应要求英文输出')
  })

  await check('⑩ rewrite prompt / 送模型输入里都**没有** icon（C3：icon 是本地字段）', () => {
    const prompt = buildRewritePrompt('zh') + '\n' + buildRewritePrompt('en')
    assert.ok(!/icon/i.test(prompt), 'rewrite prompt 里出现了 icon')
    assert.ok(!/emoji/i.test(prompt), 'rewrite prompt 里出现了 emoji')
    const { text } = buildRewriteInput(rawIdeas(5))
    assert.ok(!/icon/i.test(text), '送模型的 user 文本里出现了 icon')
    assert.ok(!/emoji/i.test(text), '送模型的 user 文本里出现了 emoji')
    // 反向对照：文本里确实有 title/why/prompt（证明上面不是"空字符串当然没有"）
    assert.ok(/"title"/.test(text) && /"why"/.test(text) && /"prompt"/.test(text))
    // 每个输入项只有这 5 个键，一个都不多（模型无从得知 emoji）
    const parsed = JSON.parse(text)
    assert.ok(Array.isArray(parsed) && parsed.length > 0)
    const allowed = new Set(['index', 'title', 'why', 'prompt', 'evidence'])
    for (const item of parsed) {
      for (const k of Object.keys(item)) assert.ok(allowed.has(k), `送模型的卡多了未知字段: ${k}`)
      assert.ok(!('icon' in item), '送模型的卡带了 icon')
    }
  })

  await check('⑩ 模型改写后 icon 保留本地值（模型改不到），文字却真的被改了', async () => {
    const raw = rawIdeas(4)
    const before = raw.map((r) => r.icon)
    const cards = await rewriteIdeas(
      raw,
      async (_sys, msgs) => {
        const input = JSON.parse(String(msgs?.[0]?.content ?? '[]'))
        return {
          text: JSON.stringify(
            input.map((it) => ({ index: it.index, title: `改写标题${it.index}`, why: `改写理由${it.index}`, prompt: `改写指令${it.index}` })),
          ),
        }
      },
      { locale: 'zh' },
    )
    assert.equal(cards.length, raw.length)
    for (let i = 0; i < cards.length; i++) {
      assert.equal(typeof cards[i].icon, 'string', `card ${i} 没有 icon`)
      assert.ok(cards[i].icon.length > 0, `card ${i} icon 是空串`)
      assert.equal(cards[i].icon, before[i], `card ${i} 的 icon 被改写了: ${before[i]} → ${cards[i].icon}`)
    }
    assert.ok(cards.every((c) => c.title.startsWith('改写标题')), '对照组失败：文字没被改写')
    // 模型就算**主动**塞一个 icon 字段也进不来（parseRewriteOutput 只认三个文字字段）
    const sneaky = await rewriteIdeas(
      raw,
      async (_sys, msgs) => {
        const input = JSON.parse(String(msgs?.[0]?.content ?? '[]'))
        return {
          text: JSON.stringify(input.map((it) => ({ index: it.index, title: 'T', why: 'W', prompt: 'P', icon: '🔥' }))),
        }
      },
      { locale: 'zh' },
    )
    assert.ok(sneaky.every((c, i) => c.icon === before[i]), '模型塞的 icon 居然生效了')
    assert.ok(!sneaky.some((c) => c.icon === '🔥'))
  })

  await check('⑦ toIdeaCard 深拷贝 evidence（不与 RawIdea 共享引用）', () => {
    const raw = rawIdeas(1)
    const card = toIdeaCard(raw[0])
    card.evidence[0].label = 'mutated'
    assert.notEqual(raw[0].evidence[0].label, 'mutated', 'evidence 被共享引用了')
  })

  await check('⑦ rewriteIdeas 对 null raw 不抛，返回 []', async () => {
    assert.deepEqual(await rewriteIdeas(null, null, { locale: 'zh' }), [])
    assert.deepEqual(await rewriteIdeas(undefined, stub('[]'), { locale: 'zh' }), [])
  })
} finally {
  /* 纯内存夹具，无临时目录。 */
}

console.log(`\nideas/rewrite.selfcheck: ${passed} ok, ${failures} failed`)
if (failures > 0) process.exit(1)
