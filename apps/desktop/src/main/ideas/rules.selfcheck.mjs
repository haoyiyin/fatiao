#!/usr/bin/env node
/**
 * rules.selfcheck — 灵感页模板规则（#169，spec §4 Lane C）。
 *
 * run:
 *   node --import tsx apps/desktop/src/main/ideas/rules.selfcheck.mjs
 *   node apps/desktop/src/main/ideas/rules.selfcheck.mjs        （纯 node 也行：
 *   本文件不 import electron；`--import tsx` 只用于解析 .ts 后缀）
 *
 * 打的是**真**实现（`./rules.ts`），不 mock、不复制逻辑。
 *
 * 覆盖：
 *   ① 空库 ⇒ **恰好 3 条**（不是 ≥3），每条 title/why/prompt/evidence 都非空，
 *      source 全是 'generic'，id 唯一且固定（1/2/3）。
 *   ② 有会话 + 产物 ⇒ 会话规则与产物规则命中（templateId 命中），evidence 非空且
 *      kind 对得上；evidence.label 用的是真实标题。
 *   ③ 五类来源都能各出一条：plugins / skills / runs / approvals / knowledgeBases。
 *   ④ 确定性：同一份输入跑两遍 ⇒ id 序列完全相同；把**输入数组顺序颠倒**再跑一遍
 *      ⇒ id 序列仍然相同（不依赖输入顺序 / Map 迭代序）。
 *   ⑤ 有真实素材时**不混入**通用起点（generic 一条都没有）。
 *   ⑥ 每条卡都满足 §1 的形状：id/title/why/prompt 非空字符串、evidence 非空数组、
 *      kind ∈ 五个合法值、source ∈ 六个合法值；id 全页唯一。
 *   ⑦ 模板规则表 ≥ 8 条且五类齐全（源码级：IDEA_RULE_IDS）。
 *   ⑧ 坏数据不抛：字段类型全错、空对象、null-ish 数组 ⇒ 退化成空库 3 条。
 *   ⑨ 上限：素材很多时最多 MAX_IDEAS 条。
 *   ⑩ 种子 emoji（#177）：`ICON_BY_SOURCE` 五类全覆盖、两两不同、`iconForSource`
 *      兑底；`deriveIdeas`（**模板侧**）的卡用它当种子。注意：这**不是**对模型的
 *      白名单 —— 改写输出（`rewriteIdeas`）的 icon 由模型自选，断言在
 *      rewrite.selfcheck ⑩（那里反向钉住「output icon ≠ ICON_BY_SOURCE[source]」）。
 *   ⑪ 插件/技能**轮换**（QA-1026 §3.4）：同一份素材 + 不同 `recentIds` ⇒ 换一个插件/
 *      技能；同一份素材 + 同一个 `recentIds` ⇒ 完全相同的输出；最近用过的优先；
 *      唯一候选时仍然出卡；脏 recentIds 不抛；规则数 ≥8 与空库 3 条不变。
 *
 * 负向对照（§0 规则 3）：删掉 `deriveIdeas` 里的空库兜底
 *   `if (usable.length === 0) return genericStarters(locale)` → ① 的三条断言全红
 *   （返回 []）。报告里记录了 revert 命令 + 变红原文 + 还原 sha256。
 */

import assert from 'node:assert/strict'

const { deriveIdeas, genericStarters, IDEA_RULE_IDS, MAX_IDEAS, GENERIC_STARTER_COUNT, ideaCopy, ICON_BY_SOURCE, iconForSource } = await import('./rules.ts')

/** 空素材（与 sources.ts#emptyIdeaSources 同形状；这里内联，避免把 store 依赖拉进来，
 *  好让本门在**普通 node** 下也能跑 —— §0 规则 5）。 */
const emptyIdeaSources = () => ({
  sessions: [],
  artifacts: [],
  plugins: [],
  skills: [],
  records: [],
})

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

const ID_RE = /^[A-Za-z0-9._:-]+$/
const LEGAL_KINDS = new Set(['session', 'artifact', 'record', 'plugin'])
const LEGAL_SOURCES = new Set(['session', 'artifact', 'record', 'plugin', 'generic'])

/** 一份「什么都有」的素材（每类来源至少一条真实数据）。 */
function richSources() {
  return {
    sessions: [
      { id: 's-new', title: '季度复盘', updatedAt: 2000, artifactCount: 0 },
      { id: 's-old', title: '差旅报销', updatedAt: 1000, artifactCount: 2 },
    ],
    artifacts: [
      { id: 'a-draft', sessionId: 's-old', title: '报销明细', format: 'sheet', status: 'draft', updatedAt: 3000 },
      { id: 'a-final', sessionId: 's-old', title: '差旅报告', format: 'doc', status: 'final', updatedAt: 2500 },
    ],
    plugins: [
      { slug: 'models', name: '模型', enabled: true, toolsCount: 3 },
      { slug: 'off', name: '关掉的', enabled: false, toolsCount: 9 },
    ],
    skills: [
      { slug: 'fatiao-slides', name: '演示文稿', enabled: true },
      { slug: 'disabled-skill', name: '没启用', enabled: false },
    ],
    records: [
      // 有产出 ⇒ record.recap；会话 id 不在 sessions 里且没产出 ⇒ record.revisit
      { id: 'usage:r-idle', sessionId: 'r-idle', sessionTitle: '周末计划', kind: 'chat', ts: 6000, artifactCount: 0 },
      { id: 'usage:r-done', sessionId: 'r-done', sessionTitle: '年度总结', kind: 'artifact', ts: 5500, artifactCount: 4 },
    ],
  }
}

const ids = (cards) => cards.map((c) => c.id)

try {
  // ── ① 空库 ⇒ 恰好 3 条 ──────────────────────────────────────────────────
  check('① 空库 ⇒ 恰好 3 条（不是 ≥3）', () => {
    const cards = deriveIdeas(emptyIdeaSources(), { locale: 'zh' })
    assert.equal(cards.length, GENERIC_STARTER_COUNT, `期望 3 条，实际 ${cards.length}`)
    assert.equal(cards.length, 3)
  })

  check('① 空库 3 条全部 title/why/prompt 非空', () => {
    const cards = deriveIdeas(emptyIdeaSources(), { locale: 'zh' })
    for (const c of cards) {
      for (const field of ['title', 'why', 'prompt']) {
        assert.equal(typeof c[field], 'string', `${c.id}.${field} 不是字符串`)
        assert.ok(c[field].trim().length > 0, `${c.id}.${field} 是空串`)
      }
    }
  })

  check('① 空库 3 条 evidence 全部非空（§4 硬要求）', () => {
    const cards = deriveIdeas(emptyIdeaSources(), { locale: 'zh' })
    for (const c of cards) {
      assert.ok(Array.isArray(c.evidence) && c.evidence.length > 0, `${c.id} evidence 为空`)
      for (const e of c.evidence) {
        assert.ok(LEGAL_KINDS.has(e.kind), `${c.id} 的 evidence.kind 非法: ${e.kind}`)
        assert.ok(typeof e.id === 'string' && e.id.length > 0, `${c.id} 的 evidence.id 为空`)
        assert.ok(typeof e.label === 'string' && e.label.length > 0, `${c.id} 的 evidence.label 为空`)
      }
    }
  })

  check("① 空库 3 条 source 全是 'generic'，id 固定且唯一", () => {
    const cards = deriveIdeas(emptyIdeaSources(), { locale: 'zh' })
    assert.deepEqual(cards.map((c) => c.source), ['generic', 'generic', 'generic'])
    assert.deepEqual(ids(cards), ['generic.starter:1', 'generic.starter:2', 'generic.starter:3'])
    assert.equal(new Set(ids(cards)).size, 3)
  })

  check('① 空库的 3 条内容互不相同（不是同一条复制三份）', () => {
    const cards = deriveIdeas(emptyIdeaSources(), { locale: 'zh' })
    assert.equal(new Set(cards.map((c) => c.title)).size, 3, 'title 有重复')
    assert.equal(new Set(cards.map((c) => c.prompt)).size, 3, 'prompt 有重复')
  })

  check('① genericStarters() 本身也是恰好 3 条（导出函数与 deriveIdeas 一致）', () => {
    assert.equal(genericStarters('zh').length, 3)
    assert.equal(genericStarters('en').length, 3)
  })

  // ── ② 会话 / 产物规则命中，evidence 非空 ────────────────────────────────
  check('② 有会话 ⇒ session.resume 命中且 evidence 指向该会话', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const resume = cards.find((c) => c.templateId === 'session.resume')
    assert.ok(resume, '没有 session.resume 卡')
    assert.equal(resume.source, 'session')
    assert.equal(resume.evidence.length, 1)
    assert.equal(resume.evidence[0].kind, 'session')
    assert.equal(resume.evidence[0].id, 's-new', '应指向最近的会话 s-new')
    assert.equal(resume.evidence[0].label, '季度复盘', 'evidence.label 必须是真实标题')
    assert.ok(resume.prompt.includes('季度复盘'), 'prompt 里应带上会话标题')
  })

  check('② 有会话且无产物 ⇒ session.organize 命中', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const organize = cards.find((c) => c.templateId === 'session.organize')
    assert.ok(organize, '没有 session.organize 卡')
    assert.equal(organize.evidence[0].id, 's-new')
  })

  check('② 产物草稿 ⇒ artifact.finalize 命中且 format/date 填进 why', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const fin = cards.find((c) => c.templateId === 'artifact.finalize')
    assert.ok(fin, '没有 artifact.finalize 卡')
    assert.equal(fin.source, 'artifact')
    assert.equal(fin.evidence[0].kind, 'artifact')
    assert.equal(fin.evidence[0].id, 'a-draft')
    assert.ok(fin.why.includes('sheet'), `why 里应带 format：${fin.why}`)
    assert.ok(/\d{4}-\d{2}-\d{2}/.test(fin.why), `why 里应带本地日期：${fin.why}`)
  })

  check('② 产物 ⇒ artifact.transform 命中（与 finalize 不同一条）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const tr = cards.find((c) => c.templateId === 'artifact.transform')
    assert.ok(tr, '没有 artifact.transform 卡')
    assert.ok(tr.evidence.length > 0)
    assert.notEqual(tr.id, cards.find((c) => c.templateId === 'artifact.finalize')?.id)
  })

  check('② 所有真实规则的 evidence 都非空', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    for (const c of cards) assert.ok(c.evidence.length > 0, `${c.id} evidence 为空`)
  })

  // ── ③ 五类来源各出一条 ──────────────────────────────────────────────────
  check('③ 插件规则命中（enabled 的才出，evidence.kind=plugin）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const p = cards.find((c) => c.templateId === 'plugin.try')
    assert.ok(p, '没有 plugin.try 卡')
    assert.equal(p.evidence[0].kind, 'plugin')
    assert.equal(p.evidence[0].id, 'plugin:models')
    assert.ok(!cards.some((c) => c.evidence.some((e) => e.id === 'plugin:off')), 'enabled=false 的插件不该出现')
  })

  check('③ 技能规则命中（enabled 的才出）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const s = cards.find((c) => c.templateId === 'skill.try')
    assert.ok(s, '没有 skill.try 卡')
    assert.equal(s.evidence[0].id, 'skill:fatiao-slides')
    assert.ok(!cards.some((c) => c.evidence.some((e) => e.id === 'skill:disabled-skill')))
  })

  check('③ 记录规则命中（聊过没产出 → record.revisit，evidence.kind=record）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const rv = cards.find((c) => c.templateId === 'record.revisit')
    assert.ok(rv, '没有 record.revisit 卡')
    assert.equal(rv.source, 'record')
    assert.equal(rv.evidence[0].kind, 'record')
    assert.equal(rv.evidence[0].id, 'r-idle', 'evidence 应指向那个会话')
    assert.equal(rv.evidence[0].label, '周末计划', 'evidence.label 用真实会话标题')
    assert.ok(rv.prompt.includes('周末计划'))
  })

  check('③ 记录规则命中（有产出 → record.recap，why 带计数）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const rc = cards.find((c) => c.templateId === 'record.recap')
    assert.ok(rc, '没有 record.recap 卡')
    assert.equal(rc.evidence[0].id, 'r-done')
    assert.ok(rc.why.includes('4'), `why 里应带产物计数：${rc.why}`)
  })

  // ── ④ 确定性 ────────────────────────────────────────────────────────────
  check('④ 同一份输入跑两遍 ⇒ id 序列完全相同', () => {
    const a = ids(deriveIdeas(richSources(), { locale: 'zh' }))
    const b = ids(deriveIdeas(richSources(), { locale: 'zh' }))
    assert.deepEqual(a, b)
  })

  check('④ 输入数组顺序颠倒 ⇒ id 序列仍然完全相同（不依赖输入顺序）', () => {
    const forward = richSources()
    const reversed = {
      sessions: [...forward.sessions].reverse(),
      artifacts: [...forward.artifacts].reverse(),
      plugins: [...forward.plugins].reverse(),
      skills: [...forward.skills].reverse(),
      records: [...forward.records].reverse(),
    }
    assert.deepEqual(ids(deriveIdeas(forward, { locale: 'zh' })), ids(deriveIdeas(reversed, { locale: 'zh' })))
  })

  check('④ 空库跑两遍也完全相同', () => {
    assert.deepEqual(ids(deriveIdeas(emptyIdeaSources(), { locale: 'zh' })), ids(deriveIdeas(emptyIdeaSources(), { locale: 'zh' })))
  })

  // ── ⑤ 有真实素材时不混 generic ──────────────────────────────────────────
  check('⑤ 有真实素材时 generic 一条都不出现（空库兜底不泄漏）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    assert.equal(cards.filter((c) => c.source === 'generic').length, 0)
    assert.equal(cards.filter((c) => c.templateId === 'generic.starter').length, 0)
  })

  // ── ⑥ §1 形状 ──────────────────────────────────────────────────────────
  check('⑥ 每张卡都满足 §1 形状（字段/枚举/id 唯一）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    assert.ok(cards.length > 0)
    for (const c of cards) {
      assert.equal(typeof c.id, 'string')
      assert.ok(ID_RE.test(c.id), `id 含非法字符: ${c.id}`)
      assert.equal(typeof c.title, 'string')
      assert.ok(c.title.trim().length > 0)
      assert.equal(typeof c.why, 'string')
      assert.ok(c.why.trim().length > 0)
      assert.equal(typeof c.prompt, 'string')
      assert.ok(c.prompt.trim().length > 0)
      assert.ok(Array.isArray(c.evidence) && c.evidence.length > 0)
      assert.ok(LEGAL_SOURCES.has(c.source), `source 非法: ${c.source}`)
      // batch2 §4 C3：icon 是本地字段，每张卡都必须带一个非空 emoji。
      assert.equal(typeof c.icon, 'string', `icon 不是字符串: ${c.id}`)
      assert.ok(c.icon.trim().length > 0, `icon 是空串: ${c.id}`)
    }
    assert.equal(new Set(ids(cards)).size, cards.length, 'id 有重复')
  })

  // ── ⑦ 规则表 ≥ 8 且五类齐全 ─────────────────────────────────────────────
  check('⑦ 模板规则 ≥ 8 条', () => {
    assert.ok(IDEA_RULE_IDS.length >= 8, `规则只有 ${IDEA_RULE_IDS.length} 条`)
  })

  check('⑦ 规则表覆盖四类来源（session/artifact/record/plugin）', () => {
    const joined = IDEA_RULE_IDS.join(' ')
    assert.ok(/session\./.test(joined), '缺 session 规则')
    assert.ok(/artifact\./.test(joined), '缺 artifact 规则')
    assert.ok(/record\./.test(joined), '缺 record 规则')
    assert.ok(/plugin\.|skill\./.test(joined), '缺 plugin 规则')
    assert.ok(!/automation\.|approval\.|kb\./.test(joined), '外部插件来源应已删除')
  })

  check('⑦ 每条规则在 richSources 上真的能命中（不是死代码）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const hits = new Set(cards.map((c) => c.templateId))
    for (const id of ['session.resume', 'session.organize', 'artifact.finalize', 'artifact.transform', 'record.revisit', 'record.recap', 'plugin.try', 'skill.try']) {
      assert.ok(hits.has(id), `规则 ${id} 在富素材上没命中`)
    }
  })

  // ── ⑧ 坏数据不抛 ────────────────────────────────────────────────────────
  check('⑧ 字段类型全错 ⇒ 退化成空库 3 条，不抛', () => {
    const junk = {
      sessions: [{ id: 1, title: null, updatedAt: 'x', artifactCount: {} }],
      artifacts: [null, 42, 'x'],
      plugins: [{ slug: 12 }],
      skills: [{}],
      records: [{ id: 'r', sessionId: null, ts: 'x' }],
    }
    const cards = deriveIdeas(junk, { locale: 'zh' })
    assert.equal(cards.length, 3)
    assert.equal(cards[0].source, 'generic')
  })

  check('⑧ 各路是 null / 缺键 ⇒ 空库 3 条，不抛', () => {
    const cards = deriveIdeas({ sessions: null, artifacts: undefined }, { locale: 'zh' })
    assert.equal(cards.length, 3)
  })

  check('⑧ 空对象 sources ⇒ 空库 3 条', () => {
    assert.equal(deriveIdeas({}, { locale: 'zh' }).length, 3)
  })

  check('⑧ locale 缺省 ⇒ 用 zh 模板，不抛', () => {
    const cards = deriveIdeas(emptyIdeaSources())
    assert.equal(cards.length, 3)
    assert.ok(cards[0].title.length > 0)
  })

  // ── ⑨ 上限 ─────────────────────────────────────────────────────────────
  check(`⑨ 素材爆炸时最多 ${MAX_IDEAS} 条`, () => {
    const many = {
      ...emptyIdeaSources(),
      sessions: Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, title: `标题${i}`, updatedAt: 1000 + i, artifactCount: 0 })),
      artifacts: Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, sessionId: `s${i}`, title: `产物${i}`, format: 'doc', status: 'draft', updatedAt: 1000 + i })),
    }
    const cards = deriveIdeas(many, { locale: 'zh' })
    assert.ok(cards.length <= MAX_IDEAS, `超过上限: ${cards.length}`)
  })

  // ── ⑩ emoji **种子**图标：五个 source 全覆盖、都非空、两两不同 ────────────
  //
  // #177 的边界（重要）：`ICON_BY_SOURCE` 仍存在，但它只是**模板卡/改写底稿**的
  // 种子 icon（`rewrite.ts#buildRewriteInput` 会把它们带给模型当提示），**不是**
  // 对模型的白名单、也**不是**画面上 icon 的来源。所以本节只断言 `deriveIdeas`
  // （模板这一侧）的输出；**改写输出**（`rewriteIdeas`）的 icon 由模型决定，不许
  // 断言它等于 `ICON_BY_SOURCE[source]` —— 那条反向断言在 rewrite.selfcheck ⑩。
  check('⑩ ICON_BY_SOURCE 覆盖全部 5 个 source（一个不漏）', () => {
    const expected = ['session', 'artifact', 'record', 'plugin', 'generic']
    assert.equal(expected.length, 5)
    for (const s of expected) {
      assert.ok(s in ICON_BY_SOURCE, `缺 ${s} 的 icon`)
      assert.equal(typeof ICON_BY_SOURCE[s], 'string', `${s}.icon 不是字符串`)
      assert.ok(ICON_BY_SOURCE[s].trim().length > 0, `${s}.icon 是空串`)
    }
    assert.equal(Object.keys(ICON_BY_SOURCE).length, 5, `多配了未知 source: ${Object.keys(ICON_BY_SOURCE).join(',')}`)
  })

  check('⑩ 五个 icon 两两不同（不是同一个 emoji 凑数）', () => {
    const values = Object.values(ICON_BY_SOURCE)
    assert.equal(new Set(values).size, values.length, `icon 有重复: ${values.join(' ')}`)
  })

  check('⑩ 指定的五个 emoji 一字不差（session 💬 / artifact 📄 / record 🕘 / plugin 🧩 / generic ✨）', () => {
    assert.equal(ICON_BY_SOURCE.session, '💬')
    assert.equal(ICON_BY_SOURCE.artifact, '📄')
    assert.equal(ICON_BY_SOURCE.record, '🕘')
    assert.equal(ICON_BY_SOURCE.plugin, '🧩')
    assert.equal(ICON_BY_SOURCE.generic, '✨')
  })

  check('⑩ iconForSource 未知/脏输入 ⇒ 退回 generic 的 icon（绝不返回空串）', () => {
    for (const junk of [undefined, null, '', 'nope', 42, {}, []]) {
      const got = iconForSource(junk)
      assert.equal(typeof got, 'string')
      assert.ok(got.length > 0, `iconForSource(${JSON.stringify(junk)}) 返回空串`)
      assert.equal(got, ICON_BY_SOURCE.generic)
    }
    assert.equal(iconForSource('record'), ICON_BY_SOURCE.record)
  })

  check('⑩ 模板卡的 icon 是**种子**（= ICON_BY_SOURCE[source]）—— 只对 deriveIdeas 成立', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    for (const c of cards) {
      assert.equal(c.icon, ICON_BY_SOURCE[c.source], `${c.id} 的种子 icon 与 source 不匹配: ${c.icon} vs ${ICON_BY_SOURCE[c.source]}`)
    }
    const seen = new Set(cards.map((c) => c.source))
    assert.ok(seen.size >= 4, `富素材只覆盖了 ${[...seen].join(',')}`)
  })

  check('⑩ 种子 icon 只是十个字符以内的单个 emoji（能当输入提示用）', () => {
    for (const [source, icon] of Object.entries(ICON_BY_SOURCE)) {
      assert.ok(icon.length <= 16, `${source} 的种子 icon 太长: ${icon.length}`)
      assert.equal(icon, icon.trim(), `${source} 的种子 icon 带空白`)
    }
  })

  check('⑩ 空库 3 条通用起点用 generic 的种子 ✨', () => {
    const cards = deriveIdeas(emptyIdeaSources(), { locale: 'zh' })
    for (const c of cards) assert.equal(c.icon, ICON_BY_SOURCE.generic, `${c.id} icon=${c.icon}`)
  })

  // ── ⑪ 插件/技能轮换（QA-1026 §3.4：不再永远推字母序第一条） ─────────────
  //
  // 用户报的现象：插件/技能建议**永远**是同样的第一条，因为旧实现是
  // `minBy(plugins, slug)` / `minBy(skills, slug)`。现在改成确定性排序
  // （上一轮建议过的靠后 → 最近用过 → 工具多 → slug 升序），并把上一轮的卡片 id
  // 作为 `recentIds` 传进来轮换。
  const manyPlugins = () => {
    const src = richSources()
    return {
      ...src,
      plugins: [
        { slug: 'alpha-plugin', name: 'A', enabled: true, toolsCount: 1 },
        { slug: 'beta-plugin', name: 'B', enabled: true, toolsCount: 2 },
        { slug: 'gamma-plugin', name: 'C', enabled: true, toolsCount: 3 },
      ],
      skills: [
        { slug: 'alpha-skill', name: 'AS', enabled: true },
        { slug: 'beta-skill', name: 'BS', enabled: true },
        { slug: 'gamma-skill', name: 'GS', enabled: true },
      ],
    }
  }
  const cardByTemplate = (cards, templateId) => cards.find((c) => c.templateId === templateId)
  const slugOf = (card) => (card ? String(card.id).slice(String(card.templateId).length + 1) : '')

  check('⑪ 同一份素材 + 同一个 recentIds 跑两遍 ⇒ id 序列完全相同（确定性）', () => {
    const src = manyPlugins()
    const a = ids(deriveIdeas(src, { locale: 'zh', recentIds: ['plugin.try:beta-plugin'] }))
    const b = ids(deriveIdeas(src, { locale: 'zh', recentIds: ['plugin.try:beta-plugin'] }))
    assert.deepEqual(a, b)
  })

  check('⑪ 同一份素材 + 不同 recentIds ⇒ 插件卡换人（轮换）', () => {
    const src = manyPlugins()
    const first = deriveIdeas(src, { locale: 'zh' })
    const firstPlugin = cardByTemplate(first, 'plugin.try')
    assert.ok(firstPlugin, '没有 plugin.try 卡')
    // 第二轮：把上一轮建议过的 slug 作为 recentIds 传进去
    const second = deriveIdeas(src, { locale: 'zh', recentIds: first.map((c) => c.id) })
    const secondPlugin = cardByTemplate(second, 'plugin.try')
    assert.ok(secondPlugin, '第二轮没有 plugin.try 卡')
    assert.notEqual(secondPlugin.evidence[0].id, firstPlugin.evidence[0].id, `两轮推了同一个插件：${firstPlugin.evidence[0].id}`)
    assert.notEqual(slugOf(secondPlugin), slugOf(firstPlugin))
  })

  check('⑪ 同一份素材 + 不同 recentIds ⇒ 技能卡换人（轮换）', () => {
    const src = manyPlugins()
    const first = deriveIdeas(src, { locale: 'zh' })
    const firstSkill = cardByTemplate(first, 'skill.try')
    assert.ok(firstSkill, '没有 skill.try 卡')
    const second = deriveIdeas(src, { locale: 'zh', recentIds: first.map((c) => c.id) })
    const secondSkill = cardByTemplate(second, 'skill.try')
    assert.ok(secondSkill, '第二轮没有 skill.try 卡')
    assert.notEqual(secondSkill.evidence[0].id, firstSkill.evidence[0].id, `两轮推了同一个技能：${firstSkill.evidence[0].id}`)
  })

  check('⑪ 连推多轮 ⇒ 相邻两轮永远不推同一个插件（轮换生效）', () => {
    const src = manyPlugins()
    const seen = []
    let recentIds = [] // 缓存里只有**上一轮**的 cards（这就是生产里能拿到的信息）
    for (let i = 0; i < 6; i++) {
      const cards = deriveIdeas(src, { locale: 'zh', recentIds })
      const p = cardByTemplate(cards, 'plugin.try')
      assert.ok(p, `第 ${i + 1} 轮没有 plugin.try 卡`)
      const slug = slugOf(p)
      if (seen.length > 0) assert.notEqual(slug, seen[seen.length - 1], `第 ${i} / ${i + 1} 轮推了同一个插件：${slug}`)
      seen.push(slug)
      for (const cand of [slug]) assert.ok(src.plugins.some((x) => x.slug === cand), `推了候选外的 slug：${cand}`)
      recentIds = cards.map((c) => c.id)
    }
    assert.ok(new Set(seen).size >= 2, `6 轮只推了 ${new Set(seen).size} 个插件：${seen.join(',')}`)
  })

  check('⑪ 历史越全，轮换越彻底（连续三轮传累积 recentIds ⇒ 三个都推到）', () => {
    const src = manyPlugins()
    const seen = []
    let history = []
    for (let i = 0; i < 3; i++) {
      const cards = deriveIdeas(src, { locale: 'zh', recentIds: history })
      const p = cardByTemplate(cards, 'plugin.try')
      assert.ok(p, `第 ${i + 1} 轮没有 plugin.try 卡`)
      seen.push(slugOf(p))
      // 累积：调用方愿意记住更多历史时，轮换就更彻底（cache.ts 只存上一轮，这里演示上界）
      history = [...history, ...cards.map((c) => c.id)]
    }
    assert.equal(new Set(seen).size, 3, `三轮推了重复的插件：${seen.join(',')}`)
    for (const slug of seen) {
      assert.ok(src.plugins.some((p) => p.slug === slug), `推了候选外的 slug：${slug}`)
    }
  })

  check('⑪ 只有唯一候选时 recentIds 命中也不出空卡（不会为了轮换而丢卡）', () => {
    const src = {
      ...emptyIdeaSources(),
      plugins: [{ slug: 'only-one', name: '唯一', enabled: true, toolsCount: 1 }],
      skills: [{ slug: 'only-skill', name: '唯一技能', enabled: true }],
    }
    const cards = deriveIdeas(src, { locale: 'zh', recentIds: ['plugin.try:only-one', 'skill.try:only-skill'] })
    assert.ok(cardByTemplate(cards, 'plugin.try'), '唯一候选也要出卡')
    assert.ok(cardByTemplate(cards, 'skill.try'), '唯一候选也要出卡')
    assert.equal(slugOf(cardByTemplate(cards, 'plugin.try')), 'only-one')
  })

  check('⑪ 「最近用过」优先：lastUsedAt 更大的插件先推（即使 slug 字母序靠后）', () => {
    const src = {
      ...emptyIdeaSources(),
      plugins: [
        { slug: 'aaa-plugin', name: 'A', enabled: true, toolsCount: 9, lastUsedAt: 0 },
        { slug: 'zzz-plugin', name: 'Z', enabled: true, toolsCount: 1, lastUsedAt: 9_000 },
      ],
      skills: [
        { slug: 'aaa-skill', name: 'AS', enabled: true, lastUsedAt: 0 },
        { slug: 'zzz-skill', name: 'ZS', enabled: true, lastUsedAt: 9_000 },
      ],
    }
    const cards = deriveIdeas(src, { locale: 'zh' })
    assert.equal(slugOf(cardByTemplate(cards, 'plugin.try')), 'zzz-plugin', '最近用过的插件没优先')
    assert.equal(slugOf(cardByTemplate(cards, 'skill.try')), 'zzz-skill', '最近用过的技能没优先')
  })

  check('⑪ 「最近用过」也遵守轮换：上一轮推过就换下一个', () => {
    const src = {
      ...emptyIdeaSources(),
      plugins: [
        { slug: 'zzz-plugin', name: 'Z', enabled: true, toolsCount: 1, lastUsedAt: 9_000 },
        { slug: 'aaa-plugin', name: 'A', enabled: true, toolsCount: 1, lastUsedAt: 1_000 },
      ],
      skills: [],
    }
    const first = deriveIdeas(src, { locale: 'zh' })
    assert.equal(slugOf(cardByTemplate(first, 'plugin.try')), 'zzz-plugin')
    const second = deriveIdeas(src, { locale: 'zh', recentIds: first.map((c) => c.id) })
    assert.equal(slugOf(cardByTemplate(second, 'plugin.try')), 'aaa-plugin', '最近用过的那个上一轮推过，应换下一个')
  })

  check('⑪ 没有使用信号时退回「工具多优先」，仍然确定', () => {
    const src = {
      ...emptyIdeaSources(),
      plugins: [
        { slug: 'aaa-plugin', name: 'A', enabled: true, toolsCount: 1 },
        { slug: 'zzz-plugin', name: 'Z', enabled: true, toolsCount: 5 },
      ],
      skills: [],
    }
    const a = deriveIdeas(src, { locale: 'zh' })
    const b = deriveIdeas(src, { locale: 'zh' })
    assert.equal(slugOf(cardByTemplate(a, 'plugin.try')), 'zzz-plugin', '工具多的没优先')
    assert.deepEqual(ids(a), ids(b))
  })

  check('⑪ recentIds 是脏数据（非数组 / 非字符串 / 空串）⇒ 不抛，退化成首轮', () => {
    const src = manyPlugins()
    const baseline = ids(deriveIdeas(src, { locale: 'zh' }))
    for (const junk of [null, undefined, 'x', 42, [null, 1, {}, ''], [[]]]) {
      assert.deepEqual(ids(deriveIdeas(src, { locale: 'zh', recentIds: junk })), baseline, `recentIds=${JSON.stringify(junk)} 改变了输出`)
    }
  })

  check('⑪ recentIds 里只认本模板前缀（别的卡的 id 不影响插件选择）', () => {
    const src = manyPlugins()
    const baseline = ids(deriveIdeas(src, { locale: 'zh' }))
    const noise = ['session.resume:s1', 'artifact.finalize:a1', 'plugin.try:', 'skill.try']
    assert.deepEqual(ids(deriveIdeas(src, { locale: 'zh', recentIds: noise })), baseline)
  })

  check('⑪ 规则数仍然 ≥ 8（轮换改造没删规则）', () => {
    assert.ok(IDEA_RULE_IDS.length >= 8, `规则只有 ${IDEA_RULE_IDS.length} 条`)
  })

  check('⑪ 空库 3 条通用起点的 invariant 不受 recentIds 影响', () => {
    const cards = deriveIdeas(emptyIdeaSources(), { locale: 'zh', recentIds: ['plugin.try:whatever', 'skill.try:whatever'] })
    assert.equal(cards.length, GENERIC_STARTER_COUNT)
    assert.deepEqual(ids(cards), ['generic.starter:1', 'generic.starter:2', 'generic.starter:3'])
  })

  // ── 模板文案表自身 ─────────────────────────────────────────────────────
  check('文案表 zh/en 都存在且非空（未知 key 原样回 key）', () => {
    for (const locale of ['zh', 'en']) {
      assert.ok(ideaCopy(locale, 'generic.starter.1.title').length > 0)
      assert.ok(ideaCopy(locale, 'generic.starter.1.prompt').length > 0)
    }
    assert.notEqual(ideaCopy('zh', 'generic.starter.1.title'), ideaCopy('en', 'generic.starter.1.title'))
    assert.equal(ideaCopy('zh', 'no.such.key'), 'no.such.key')
  })
} finally {
  /* 本自检不建临时目录（纯内存），无需清理。 */
}

console.log(`\nideas/rules.selfcheck: ${passed} ok, ${failures} failed`)
if (failures > 0) process.exit(1)
