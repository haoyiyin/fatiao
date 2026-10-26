#!/usr/bin/env node
/**
 * dismissed.selfcheck — 「删掉这条灵感」的持久化 + 过滤（batch2 §4 / C2）。
 *
 * run:
 *   node apps/desktop/src/main/ideas/dismissed.selfcheck.mjs
 *   node --import tsx apps/desktop/src/main/ideas/dismissed.selfcheck.mjs   （两种都吃）
 *
 * 打的是**真**实现：真 `dismissed.ts`（真 fs，临时目录）+ 真 `deriveIdeas` /
 * `rewriteIdeas`（`./rules.ts` / `./rewrite.ts`）。没有 mock。
 *
 * 覆盖（门 5）：
 *   ① `<dataRoot>/ideas/dismissed.json` 的路径就是这一个（写进别的文件名 ⇒ 重启后失效）。
 *   ② 往返：dismissIdea → 文件里真有这个 id → listDismissed 读回来一模一样。
 *   ③ **生成卡片那一步**就过滤：deriveIdeas 出的卡 → dismiss 其中一条 id →
 *      filterDismissed 之后该 id 不在结果里，**其它卡原样还在**（顺序不变）。
 *   ④ 去重：同一个 id 写两次 ⇒ 文件里只有一条。
 *   ⑤ 上限 500：写 505 条 ⇒ 只剩 500 条，且丢的是**最旧的**（最后 5 个 id 都在）。
 *   ⑥ 坏 JSON / 顶层形状不对 / ids 不是数组 / 缺文件 / 空 dataRoot ⇒ listDismissed
 *      返回 `[]` 且**绝不抛**（灵感页死循环崩在这里就是白屏）。
 *   ⑦ 非 string / 空串元素被丢掉；重复元素被压掉。
 *   ⑧ 空 dataRoot / 空 id ⇒ dismissIdea 是 no-op（不建目录、不抛）。
 *   ⑨ icon：模板侧（deriveIdeas）每张卡带非空**种子** icon（= ICON_BY_SOURCE[source]）；
 *      **改写侧反过来了**（#177）：completeSimple 是 null / 回非 JSON ⇒ `rewriteIdeas`
 *      返回 `[]`（**不**退回模板卡）；成功路径的 icon 是**模型自选**的 emoji。
 *
 * 负向对照（§0 规则 3）：
 *   - 把 `createIdeasCardsService` 里的 `filterDismissed(items, …)` 换成 `items`
 *     → ipc.selfcheck 的新断言红（那里打的是真 service）；本文件 ③ 直接打
 *     filterDismissed，所以它测的是「过滤函数本身对」。
 *   - 把 `capped` 那行的 `slice(next.length - MAX…)` 改成 `slice(0, MAX…)`
 *     → ⑤ 的「保留最新的」断言红。
 *   - **#177**：把 `rewriteIdeas` 的 fail 路径改回 `return raw.map(toIdeaCard)`
 *     → ⑨ 的「null ⇒ []」「非 JSON ⇒ []」两条红。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

const { dismissIdea, listDismissed, filterDismissed, dismissedFilePath, MAX_DISMISSED_IDS } = await import('./dismissed.ts')
const { deriveIdeas, ICON_BY_SOURCE } = await import('./rules.ts')
const { rewriteIdeas, toIdeaCard } = await import('./rewrite.ts')

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 300)}`}`)
  }
}

/** 临时 dataRoot（自检卫生：前缀 fatiao-，结束删掉）。 */
const root = mkdtempSync(join(tmpdir(), 'fatiao-ideasDismissed-'))
const readFileJson = (fp) => JSON.parse(readFileSync(fp, 'utf8'))

try {
  // ── ① 路径 ────────────────────────────────────────────────────────────
  {
    const fp = dismissedFilePath(root)
    check('① 路径 = <dataRoot>/ideas/dismissed.json', fp === join(root, 'ideas', 'dismissed.json'), fp)
  }

  // ── ② 往返 ────────────────────────────────────────────────────────────
  {
    dismissIdea(root, 'session.resume:s1')
    const fp = dismissedFilePath(root)
    check('② 写完之后文件真的存在', existsSync(fp), fp)
    const raw = readFileJson(fp)
    check('② 文件形状是 { ids: string[] }', Array.isArray(raw?.ids) && raw.ids.every((x) => typeof x === 'string'), JSON.stringify(raw))
    check('② 文件里真有这个 id', raw.ids.includes('session.resume:s1'), JSON.stringify(raw.ids))
    check('② listDismissed 读回来一模一样', JSON.stringify(listDismissed(root)) === JSON.stringify(['session.resume:s1']), JSON.stringify(listDismissed(root)))
  }

  // ── ③ 生成卡片 → 该 id 不在结果里 ─────────────────────────────────────
  {
    const sources = {
      sessions: [{ id: 's1', title: '季度复盘', updatedAt: 2000, artifactCount: 0 }],
      artifacts: [],
      plugins: [],
      skills: [],
      runs: [],
      approvals: [],
      knowledgeBases: [],
    }
    const raw = deriveIdeas(sources, { locale: 'zh' })
    // #177：这里只测 `filterDismissed` 本身，不需要过模型 —— 直接用规则产出的卡做
    // 夹具（以前用的是 `rewriteIdeas(raw, null)`，但 #177 起那条路径返回 `[]`）。
    const cards = raw
    check('③ 过滤前：卡片里确实有 session.resume:s1', cards.some((c) => c.id === 'session.resume:s1'), JSON.stringify(cards.map((c) => c.id)))

    dismissIdea(root, 'session.resume:s1')
    const visible = filterDismissed(cards, listDismissed(root))
    check('③ 过滤后：该 id 不在结果里', !visible.some((c) => c.id === 'session.resume:s1'), JSON.stringify(visible.map((c) => c.id)))
    check('③ 过滤后：其它卡原样还在（条数 = 原数 - 1）', visible.length === cards.length - 1, `${visible.length} vs ${cards.length}`)
    check(
      '③ 过滤后顺序不变（剩下的是原序列的子序列）',
      JSON.stringify(visible.map((c) => c.id)) === JSON.stringify(cards.map((c) => c.id).filter((id) => id !== 'session.resume:s1')),
      JSON.stringify(visible.map((c) => c.id)),
    )

    // 空 dismissed ⇒ 原样返回（不白屏）
    const untouched = filterDismissed(cards, [])
    check('③ dismissed 为空 ⇒ 原样返回全部', untouched.length === cards.length)
    // 全是 id 都不匹配 ⇒ 原样返回
    check('③ dismissed 里没有的 id 不影响结果', filterDismissed(cards, ['nope:nope']).length === cards.length)
    // 全部被删 ⇒ 空数组（渲染端显空态，不是崩）
    check('③ 全部被删 ⇒ 空数组', filterDismissed(cards, cards.map((c) => c.id)).length === 0)
    // 脏输入不抛
    check('③ cards 是 null ⇒ 空数组（不抛）', Array.isArray(filterDismissed(null, ['a'])) && filterDismissed(null, ['a']).length === 0)
    check('③ dismissed 是 undefined ⇒ 原样返回（不抛）', filterDismissed(cards, undefined).length === cards.length)
  }

  // ── ④ 去重 ────────────────────────────────────────────────────────────
  {
    const dir2 = join(root, 'dedupe')
    dismissIdea(dir2, 'a')
    dismissIdea(dir2, 'b')
    dismissIdea(dir2, 'a')
    const ids = listDismissed(dir2)
    check('④ 同一 id 写两次 ⇒ 文件里只有一条', ids.filter((x) => x === 'a').length === 1, JSON.stringify(ids))
    check('④ 重复写的那个挪到最后（最近的排在尾部）', ids[ids.length - 1] === 'a', JSON.stringify(ids))
    check('④ 另一个 id 没被弄丢', ids.includes('b'), JSON.stringify(ids))
    check('④ 文件里也没有重复', readFileJson(dismissedFilePath(dir2)).ids.length === 2, JSON.stringify(readFileJson(dismissedFilePath(dir2))))
  }

  // ── ⑤ 上限 500（丢最旧的） ────────────────────────────────────────────
  {
    const dir3 = join(root, 'cap')
    const n = MAX_DISMISSED_IDS + 5
    for (let i = 0; i < n; i++) dismissIdea(dir3, `id-${i}`)
    const ids = listDismissed(dir3)
    check(`⑤ 上限 ${MAX_DISMISSED_IDS}：写 ${n} 条后只剩 ${MAX_DISMISSED_IDS} 条`, ids.length === MAX_DISMISSED_IDS, `len=${ids.length}`)
    check('⑤ 保留的是**最新的**那批（最后 5 个都在）', Array.from({ length: 5 }, (_, k) => `id-${n - 1 - k}`).every((x) => ids.includes(x)), JSON.stringify(ids.slice(-8)))
    check('⑤ 丢的是最旧的（id-0 不在）', !ids.includes('id-0'), JSON.stringify(ids.slice(0, 5)))
  }

  // ── ⑥ 坏数据一律不抛 ──────────────────────────────────────────────────
  {
    const cases = [
      ['文件不存在', null],
      ['空文件', ''],
      ['坏 JSON', '{not json'],
      ['顶层是数组', '["a"]'],
      ['顶层是 null', 'null'],
      ['ids 不是数组', '{"ids":"a"}'],
      ['ids 缺失', '{}'],
      ['元素不是 string', '{"ids":[1,null,{"a":1},"ok"]}'],
    ]
    for (const [name, content] of cases) {
      const dir = mkdtempSync(join(tmpdir(), 'fatiao-ideasDismissed-bad-'))
      try {
        if (content !== null) {
          const fp = dismissedFilePath(dir)
          const { mkdirSync } = await import('node:fs')
          mkdirSync(dirname(fp), { recursive: true })
          writeFileSync(fp, content, 'utf8')
        }
        let out
        let threw = null
        try {
          out = listDismissed(dir)
        } catch (err) {
          threw = err
        }
        check(`⑥ ${name} ⇒ 不抛`, threw === null, threw && String(threw))
        check(`⑥ ${name} ⇒ 返回 string[]`, Array.isArray(out) && out.every((x) => typeof x === 'string'), JSON.stringify(out))
        if (name === '元素不是 string') {
          check('⑥ 非 string 元素被丢掉，string 保留', JSON.stringify(out) === '["ok"]', JSON.stringify(out))
        } else {
          check(`⑥ ${name} ⇒ []`, Array.isArray(out) && out.length === 0, JSON.stringify(out))
        }
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
      }
    }

    check('⑥ 空 dataRoot ⇒ []（不抛）', JSON.stringify(listDismissed('')) === '[]')
    check('⑥ dataRoot 是 null ⇒ []（不抛）', JSON.stringify(listDismissed(null)) === '[]')
  }

  // ── ⑦ 重复元素在文件里手工出现时也要压掉 ───────────────────────────────
  {
    const dir = mkdtempSync(join(tmpdir(), 'fatiao-ideasDismissed-dup-'))
    try {
      const fp = dismissedFilePath(dir)
      const { mkdirSync } = await import('node:fs')
      mkdirSync(dirname(fp), { recursive: true })
      writeFileSync(fp, JSON.stringify({ ids: ['a', 'a', 'b', 'a'] }), 'utf8')
      check('⑦ 手改过的重复 ids ⇒ 读出来去重且保序', JSON.stringify(listDismissed(dir)) === '["a","b"]', JSON.stringify(listDismissed(dir)))
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }

  // ── ⑧ 空参数是 no-op ──────────────────────────────────────────────────
  {
    const dir4 = join(root, 'noop')
    let threw = null
    try {
      dismissIdea(dir4, '')
      dismissIdea('', 'x')
    } catch (err) {
      threw = err
    }
    check('⑧ 空 id / 空 dataRoot ⇒ 不抛', threw === null, threw && String(threw))
    check('⑧ 空参数 ⇒ 一个目录都没建（真正的 no-op）', !existsSync(dir4), dir4)
  }

  // ── ⑨ icon：模板侧有种子；rewrite 失败则**一张卡都不出**（#177 反转） ────
  //
  // QA-1026 时期这里钉的是「rewrite 传 null ⇒ 返回 ICON_BY_SOURCE 模板卡」。
  // #177 把它反过来：没模型 / 失败 ⇒ `rewriteIdeas` 返回 `[]`（fail-closed），
  // 模板卡只是改写底稿，不能画到屏幕上。模板侧（`deriveIdeas`）仍然每张带种子 icon。
  {
    const sources = {
      sessions: [{ id: 's1', title: '季度复盘', updatedAt: 2000, artifactCount: 0 }],
      artifacts: [{ id: 'a1', sessionId: 's1', title: '报告', format: 'doc', status: 'draft', updatedAt: 3000 }],
      plugins: [{ slug: 'p1', name: 'P1', enabled: true, toolsCount: 3 }],
      skills: [{ slug: 'k1', name: 'K1', enabled: true }],
      runs: [{ jobId: 'j1', ts: 4000, status: 'fail', tool: 'bash' }],
      approvals: [{ ts: 5000, toolName: 'bash', allow: false, source: 'user' }],
      knowledgeBases: [{ id: 'kb1', name: 'KB1', fileCount: 2 }],
    }
    const raw = deriveIdeas(sources, { locale: 'zh' })

    // ── 模板侧：种子 icon 仍然每张都有 ──
    check('⑨ deriveIdeas 的模板卡每张都有非空种子 icon', raw.length > 0 && raw.every((c) => typeof c.icon === 'string' && c.icon.trim().length > 0), JSON.stringify(raw.map((c) => [c.id, c.icon])))
    check(
      '⑨ 模板卡的种子 icon = ICON_BY_SOURCE[source]（只对 deriveIdeas 成立）',
      raw.every((c) => c.icon === ICON_BY_SOURCE[c.source]),
      JSON.stringify(raw.map((c) => [c.source, c.icon])),
    )

    // ── 改写侧（#177 反转）：completeSimple 是 null ⇒ **[]**，不是模板卡 ──
    const cards = await rewriteIdeas(raw, null, { locale: 'zh' })
    check('⑨ rewrite 的 completeSimple 是 null ⇒ 返回 []（#177 fail-closed，不退回模板卡）', Array.isArray(cards) && cards.length === 0, JSON.stringify(cards?.length))
    check('⑨ 上面那个 [] 里一张 ICON_BY_SOURCE 模板卡都没有', !cards.some((c) => c.icon === ICON_BY_SOURCE[c.source]), JSON.stringify(cards.map((c) => [c.source, c.icon])))

    // ── 成功路径（假 completeSimple）：icon 来自**模型**，不是本地映射 ──
    const rewritten = await rewriteIdeas(raw, async (_sys, msgs) => {
      const input = JSON.parse(String(msgs?.[0]?.content ?? '[]'))
      return {
        text: JSON.stringify(
          input.map((it) => ({ index: it.index, icon: '🎃', title: `${it.title}·改`, why: `${it.why}·改`, prompt: `${it.prompt}·改` })),
        ),
      }
    })
    check('⑨ 成功路径的卡都带非空 icon', rewritten.length === raw.length && rewritten.every((c) => typeof c.icon === 'string' && c.icon.trim().length > 0), JSON.stringify(rewritten.map((c) => c.icon)))
    check('⑨ 成功路径的 icon 是模型给的那个（不是 ICON_BY_SOURCE 本地映射）', rewritten.every((c) => c.icon === '🎃'), JSON.stringify(rewritten.map((c) => [c.source, c.icon])))
    check('⑨ 模型确实改了文字（对照组，证明上一条不是"没改写"）', rewritten.every((c) => c.title.endsWith('·改')))

    // ── 模型回了非 JSON ⇒ 同样 [] ──
    const badJson = await rewriteIdeas(raw, async () => ({ text: '看起来不错' }), { locale: 'zh' })
    check('⑨ 模型回非 JSON ⇒ 也是 []（不把模板卡画出来）', Array.isArray(badJson) && badJson.length === 0, JSON.stringify(badJson?.length))

    // 坏 RawIdea（icon 缺失）⇒ toIdeaCard 兜底成非空（渲染端永远拿不到空串）
    const bad = toIdeaCard({ id: 'x:1', title: 't', why: 'w', evidence: [{ kind: 'session', id: 's', label: 'l' }], prompt: 'p', source: 'session', templateId: 'x', priority: 0, sortTs: 0 })
    check('⑨ icon 缺失的坏输入 ⇒ toIdeaCard 兜底成非空图标', typeof bad.icon === 'string' && bad.icon.length > 0, bad.icon)
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}

console.log(`\nideas/dismissed.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
