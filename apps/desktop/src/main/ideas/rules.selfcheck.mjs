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
  runs: [],
  approvals: [],
  knowledgeBases: [],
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
const LEGAL_KINDS = new Set(['session', 'artifact', 'run', 'kb', 'plugin'])
const LEGAL_SOURCES = new Set(['session', 'artifact', 'plugin', 'automation', 'kb', 'generic'])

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
    runs: [
      { jobId: 'job-ok', ts: 4000, status: 'ok', tool: 'bash' },
      { jobId: 'job-fail', ts: 5000, status: 'fail', tool: 'bash', message: 'exit 1' },
    ],
    approvals: [
      { ts: 6000, toolName: 'write', allow: false, source: 'ask' },
      { ts: 5500, toolName: 'read', allow: true, source: 'rules' },
    ],
    knowledgeBases: [{ id: 'kb-1', name: '产品资料', fileCount: 7 }],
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

  check('③ 自动化规则命中（失败的 run → troubleshoot，evidence.kind=run）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const tt = cards.find((c) => c.templateId === 'automation.troubleshoot')
    assert.ok(tt, '没有 automation.troubleshoot 卡')
    assert.equal(tt.source, 'automation')
    assert.equal(tt.evidence[0].kind, 'run')
    assert.ok(tt.evidence[0].id.startsWith('job-fail'))
    assert.ok(tt.why.includes('job-fail') || tt.prompt.includes('job-fail'))
  })

  check('③ 自动化规则命中（成功的 run → schedule）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const sc = cards.find((c) => c.templateId === 'automation.schedule')
    assert.ok(sc, '没有 automation.schedule 卡')
    assert.ok(sc.evidence[0].id.startsWith('job-ok'))
  })

  check('③ 审批规则命中（被拒的审批 → rethink）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const r = cards.find((c) => c.templateId === 'approval.rethink')
    assert.ok(r, '没有 approval.rethink 卡')
    assert.ok(r.prompt.includes('write'), `prompt 里应带工具名：${r.prompt}`)
    assert.ok(r.evidence[0].id.startsWith('approval:'))
  })

  check('③ 知识库规则命中（kb.ask + kb.review，evidence.kind=kb）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const ask = cards.find((c) => c.templateId === 'kb.ask')
    const review = cards.find((c) => c.templateId === 'kb.review')
    assert.ok(ask, '没有 kb.ask 卡')
    assert.ok(review, '没有 kb.review 卡')
    assert.equal(ask.evidence[0].kind, 'kb')
    assert.equal(ask.evidence[0].id, 'kb-1')
    assert.ok(ask.why.includes('7'), `why 里应带文件数：${ask.why}`)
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
      runs: [...forward.runs].reverse(),
      approvals: [...forward.approvals].reverse(),
      knowledgeBases: [...forward.knowledgeBases].reverse(),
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

  check('⑦ 规则表覆盖五类来源（session/artifact/plugin/automation/kb）', () => {
    const joined = IDEA_RULE_IDS.join(' ')
    assert.ok(/session\./.test(joined), '缺 session 规则')
    assert.ok(/artifact\./.test(joined), '缺 artifact 规则')
    assert.ok(/plugin\.|skill\./.test(joined), '缺 plugin 规则')
    assert.ok(/automation\.|approval\./.test(joined), '缺 automation 规则')
    assert.ok(/kb\./.test(joined), '缺 kb 规则')
  })

  check('⑦ 每条规则在 richSources 上真的能命中（不是死代码）', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    const hits = new Set(cards.map((c) => c.templateId))
    for (const id of ['session.resume', 'session.organize', 'artifact.finalize', 'artifact.transform', 'plugin.try', 'skill.try', 'automation.troubleshoot', 'automation.schedule', 'approval.rethink', 'kb.ask', 'kb.review']) {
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
      runs: [{ jobId: 'j', ts: 'x' }],
      approvals: [{}],
      knowledgeBases: [{ id: null }],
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

  // ── ⑩ emoji 图标：六个 source 全覆盖、都非空、且随来源正确（batch2 §4 C3） ──
  check('⑩ ICON_BY_SOURCE 覆盖全部 6 个 source（一个不漏）', () => {
    const expected = ['session', 'artifact', 'plugin', 'automation', 'kb', 'generic']
    assert.equal(expected.length, 6)
    for (const s of expected) {
      assert.ok(s in ICON_BY_SOURCE, `缺 ${s} 的 icon`)
      assert.equal(typeof ICON_BY_SOURCE[s], 'string', `${s}.icon 不是字符串`)
      assert.ok(ICON_BY_SOURCE[s].trim().length > 0, `${s}.icon 是空串`)
    }
    assert.equal(Object.keys(ICON_BY_SOURCE).length, 6, `多配了未知 source: ${Object.keys(ICON_BY_SOURCE).join(',')}`)
  })

  check('⑩ 六个 icon 两两不同（不是同一个 emoji 凑数）', () => {
    const values = Object.values(ICON_BY_SOURCE)
    assert.equal(new Set(values).size, values.length, `icon 有重复: ${values.join(' ')}`)
  })

  check('⑩ 指定的六个 emoji 一字不差（session 💬 / artifact 📄 / plugin 🧩 / automation ⚙️ / kb 📚 / generic ✨）', () => {
    assert.equal(ICON_BY_SOURCE.session, '💬')
    assert.equal(ICON_BY_SOURCE.artifact, '📄')
    assert.equal(ICON_BY_SOURCE.plugin, '🧩')
    assert.equal(ICON_BY_SOURCE.automation, '⚙️')
    assert.equal(ICON_BY_SOURCE.kb, '📚')
    assert.equal(ICON_BY_SOURCE.generic, '✨')
  })

  check('⑩ iconForSource 未知/脏输入 ⇒ 退回 generic 的 icon（绝不返回空串）', () => {
    for (const junk of [undefined, null, '', 'nope', 42, {}, []]) {
      const got = iconForSource(junk)
      assert.equal(typeof got, 'string')
      assert.ok(got.length > 0, `iconForSource(${JSON.stringify(junk)}) 返回空串`)
      assert.equal(got, ICON_BY_SOURCE.generic)
    }
    assert.equal(iconForSource('kb'), ICON_BY_SOURCE.kb)
  })

  check('⑩ 富素材里**每一类**来源真的都有 icon 出现在结果中', () => {
    const cards = deriveIdeas(richSources(), { locale: 'zh' })
    for (const c of cards) {
      assert.equal(c.icon, ICON_BY_SOURCE[c.source], `${c.id} 的 icon 与 source 不匹配: ${c.icon} vs ${ICON_BY_SOURCE[c.source]}`)
    }
    const seen = new Set(cards.map((c) => c.source))
    assert.ok(seen.size >= 5, `富素材只覆盖了 ${[...seen].join(',')}`)
  })

  check('⑩ 空库 3 条通用起点用 generic 的 ✨', () => {
    const cards = deriveIdeas(emptyIdeaSources(), { locale: 'zh' })
    for (const c of cards) assert.equal(c.icon, ICON_BY_SOURCE.generic, `${c.id} icon=${c.icon}`)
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
