#!/usr/bin/env node
/**
 * events selfcheck — 「记录」栏的事件级数据源（lane D，spec §4 Lane D-3)。
 *
 * run: node --import tsx apps/desktop/src/main/activity/events.selfcheck.mjs
 * （纯 node；本模块不 import electron，dataRoot 全用 os.tmpdir() 下的临时目录）
 *
 * 覆盖（spec §4 Lane D-3 + Lane D-10）：
 *   ① 15 分钟规则：同一会话的相邻用户消息 ≤15min ⇒ 同一事件；>15min ⇒ 拆成两个事件。
 *      边界（正好 15min）算**同一个**（spec：「≤15 分钟」）。
 *   ② 主题规则：间隔很小但话题完全不同 ⇒ 拆成两个事件（关键词无交集）。
 *   ③ 提取/聚类的纯函数层（extractKeywords / extractTopic / extractVerbs /
 *      groupUserMessages）是纯的、确定性的、脏输入不抛。
 *   ④ 行形状逐字段：{ id, ts, sessionId, title, summary, subtitle, messageCount, artifactCount,
 *      emoji, copyReady, kind:'event' }；summary 是成品句子（zh）+ en 也成句；
 *      messageCount = 组内消息数。
 *      #177 addendum：模板行的 `copyReady` 必须是**布尔 false**（渲染端不画它）。
 *      #177 addendum 2：模板行的 `emoji` 恒为 `''`（本地不猜 emoji，LLM 才给）。
 *   ⑤ 产物按事件窗口归属（第一段的产物算第一段，不串到第二段）。
 *   ⑥ 排序最新在前（逐条，不只条数）+ limit 生效 / 截的是最新的。
 *   ⑦ 墓碑会话（isSessionDeleted）整条跳过；坏 transcript 行跳过、不抛；空 dataRoot
 *      ⇒ []；dataRoot 目录不存在 ⇒ []。
 *   ⑧ 只读：跑完索引文件字节不变（没有顺手 write 回去）。
 *   ⑨ 主题不能是谓语碎片（brief R3，packaged 实测）：真句
 *      「帮我改一下 report.docx 的封面，然后跑 npm install 装依赖」不能出「装依赖」；
 *      文件名优先（report.docx）/ n-gram 投票保留（季度汇报）/ 名词后缀保住（幻灯片、演示文稿）/ 全部
 *      候选都不成立时 extractTopic 返回 '' 让调用侧退回会话标题。
 *
 * 负向对照（硬规则：新增自检必须带；「改坏什么 → 哪条断言红」）：
 *   A. 把 `EVENT_GAP_MS` 改成 `Number.POSITIVE_INFINITY` → ①「>15min 拆成两个事件」红。
 *   B. 把 `close` 判断里的 `sharesTopic(...)` 删掉（只看时间）→ ②「话题不同 ⇒ 拆」红。
 *   C. 把 `groups` 的 `endTs` 从 `msg.ts` 换成 `startTs` → ④「ts = 组内最后一条」红。
 *   D. 把 `rows.sort((a, b) => b.ts - a.ts ...)` 换成 `a.ts - b.ts` → ⑥「最新在前」红。
 *   E. 把 `if (deleted(session.sessionId)) continue` 删掉 → ⑦「墓碑会话不出现」红。
 *   F. 把产物窗口归属的 `a.updatedAt >= g.startTs && a.updatedAt < windowEnd`
 *      换成「整个会话的产物数」→ ⑤「第二段 artifactCount=0」红。
 *   G. 把 `try { … } catch { return [] }` 的外层 catch 拆掉（并让 readSessions 抛）
 *      → ⑦「坏数据不抛」红。
 *   H. 去掉 `extractTopic` 里的文件名优先（`extractFileTopic` 那段直接返回 '' / 不走）
 *      → ⑨「case1 …含 report.docx」「case1 title 就是文件名」「CJK 与文件名之间有空格」三条红
 *      （实测退回到 n-gram 投票的「封面」，句子变成「让 Fatiao 改封面」）。
 *   I. 去掉 `isVerbFragment` 那条 continue → ⑨「summary 不含装依赖」「无文件名的兄弟句」
 *      「extractTopic 不把装依赖当主题」三条红（句子又变回「让 Fatiao 处理装依赖」）。
 *   J. 把 `NOUN_SUFFIXES` 清空 → ⑨「名词后缀救回『装订报表』」红（变「订报表」）。
 *      实测：幻灯片/演示文稿/季度汇报本来就碰不到动词字规则，所以它们那三条不会红——
 *      后缀表真正在守的是「动词字开头 + 后缀是名词」这一类。
 *   K. （纵深防御，需同时拆三层）把 n-gram 候选长度下限从 2 放到 1、去掉动词字规则、
 *      并把 `return best.length >= 2 ? best : ''` 换成 `return best`
 *      → ⑨「抽不到主题 ⇒ title/summary 退回会话标题」「只返回空串或 ≥2 字」红。
 *      只拆最后一层不会红（前两层已经拦住）——这是故意的冗余。
 *   L. 删掉 `eventSentence` 里的 `sep` → ⑨「CJK 与文件名之间有空格」红（变成「改report.docx」）。
 *   M. 把 `extractFileTopic` 的扫描正则换回「一次到位的文件名正则」
 *      （`[A-Za-z0-9._-]*\\.` 那些）→ ⑨「长串不灾难性回溯」红（实测 20 万个 x 要 36 秒）。
 *
 * #177 本 lane 的改动（spec「Lane A — event LLM copy」）：
 *   - 行形状多了 `subtitle`（模板恒为 `''`）；④ 逐字段钉住它。
 *   - 模板句**去掉了计数/括号**（`让 Fatiao 改幻灯片`，不再有「（2 次请求，产出 2 份产物）」）；
 *     ③/④ 的正则与硬值随之改写，并**新增**「模板句里没有计数」的负向断言。
 *   - 新增 `collectEventFacts`（改写路径专用：原始消息只在主进程），⑩ 钉住它的形状、
 *     顺序与公开行的一致性 + 「公开行里没有 messages」。
 *
 * 本 lane 的负向对照（parent 会重放）：
 *   N. 把旧模板改回来（`return \`让 Fatiao ${action}${sep}${topic}（${n} 次请求${tail}）\``）
 *      → ③「模板句不带计数/括号」+ ④「summary 是成品句子（无计数）」红。
 *   O. 把 `collectEventFacts` 的 `messages` 改成 `[]`（不送原文）→ ⑩「facts 带原文」红。
 *   P. 把 `subtitle: ''` 从行里删掉 → ④「字段齐全」红（`typeof r.subtitle === 'string'`）。
 *   Q. 把模板行的 `copyReady: false` 去掉（或改成 `true` / 字符串 `'false'`）
 *      → ④「模板行 copyReady === false」红（旧行为 = 模板句立刻上屏）。
 *   R. （#177 addendum 2）把模板行的 `emoji: ''` 去掉 / 写成 `'✨'`
 *      → ④「模板行 emoji 恒为空串」红（本地不许替模型挑 emoji）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (
      fromSource &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  buildEventRows,
  buildEventPage,
  collectEventFacts,
  groupUserMessages,
  extractKeywords,
  extractTopic,
  extractFileTopic,
  looksLikeFileName,
  extractVerbs,
  eventSentence,
  EVENT_GAP_MS,
  EVENTS_DEFAULT_LIMIT,
} = await import('./events.ts')
const { setSessionsDataRoot } = await import('../session/store.ts')
const { setArtifactDataRoot } = await import('../artifact/store.ts')

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

const roots = []
const newRoot = (tag) => {
  const root = mkdtempSync(join(tmpdir(), `fatiao-events-${tag}-`))
  roots.push(root)
  return root
}

/** 造一份 sessions/index.json（真形状）+ 每条 relativeDir 的真目录。 */
function writeSessionIndex(root, items, deleted = []) {
  const dir = join(root, 'sessions')
  mkdirSync(dir, { recursive: true })
  for (const it of items) mkdirSync(join(dir, ...String(it.relativeDir).split('/')), { recursive: true })
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, items, deleted }, null, 2), 'utf8')
  return join(dir, 'index.json')
}

/** 真 transcript 形状（pi v3 jsonl）：session 行 + 每条用户消息一行。 */
function writeTranscript(root, relativeDir, sessionId, msgs) {
  const dir = join(root, 'sessions', ...String(relativeDir).split('/'), 'transcripts')
  mkdirSync(dir, { recursive: true })
  const lines = [{ type: 'session', version: 3, id: sessionId, timestamp: new Date(msgs[0]?.ts ?? 0).toISOString(), cwd: root }]
  for (const [i, m] of msgs.entries()) {
    lines.push({
      type: 'message',
      id: `u${i}`,
      timestamp: new Date(m.ts).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: m.text }] },
    })
    if (m.assistant !== false) {
      lines.push({ type: 'message', id: `a${i}`, timestamp: new Date(m.ts + 1).toISOString(), message: { role: 'assistant', content: [] } })
    }
  }
  writeFileSync(join(dir, `2026-01-01T00-00-00Z_${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
}

function writeArtifactIndex(root, items) {
  const dir = join(root, 'artifacts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, items }, null, 2), 'utf8')
}

const artifactMeta = (id, sessionId, updatedAt) => ({
  id,
  sessionId,
  format: 'document',
  title: `产物 ${id}`,
  status: 'final',
  updatedAt,
  sizeHint: 10,
})

const T0 = 1_700_000_000_000
const MIN = 60_000
const HOUR = 60 * MIN

try {
  // ── ① 15 分钟规则（含边界）────────────────────────────────────────────────
  {
    const root = newRoot('gap')
    writeSessionIndex(root, [
      { sessionId: 's-gap', relativeDir: 'g', createdDate: '2026', folderName: 'g', createdAt: T0, title: '幻灯片', firstMessageAt: T0 },
    ])
    writeTranscript(root, 'g', 's-gap', [
      { ts: T0, text: '做一套 3 页的幻灯片' },
      { ts: T0 + 2 * MIN, text: '把幻灯片的标题改短一点' }, // ≤15min + 同主题 ⇒ 同一事件
      { ts: T0 + 40 * MIN, text: '再做一套幻灯片的封面' }, // 距上一条 38min ⇒ >15min，拆
    ])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)
    const rows = buildEventRows(root, 100)
    check('① 事件间隔 ≤15min + 同主题 ⇒ 聚成一个事件（两段而不是三段）', rows.length === 2, JSON.stringify(rows.map((r) => [r.ts, r.messageCount])))
    check('① 第一段 messageCount = 2', rows.some((r) => r.messageCount === 2), JSON.stringify(rows.map((r) => r.messageCount)))
    check('① 第二段 messageCount = 1', rows.some((r) => r.messageCount === 1), JSON.stringify(rows.map((r) => r.messageCount)))

    // 边界：正好 15min ⇒ 同一个事件（spec「≤15 分钟」）
    const edgeRoot = newRoot('edge')
    writeSessionIndex(edgeRoot, [
      { sessionId: 's-edge', relativeDir: 'e', createdDate: '2026', folderName: 'e', createdAt: T0, title: '幻灯片', firstMessageAt: T0 },
    ])
    writeTranscript(edgeRoot, 'e', 's-edge', [
      { ts: T0, text: '做一套 3 页的幻灯片' },
      { ts: T0 + EVENT_GAP_MS, text: '把幻灯片的标题改短一点' },
    ])
    setSessionsDataRoot(edgeRoot)
    setArtifactDataRoot(edgeRoot)
    const edgeRows = buildEventRows(edgeRoot, 100)
    check('① 正好 15 分钟 ⇒ 同一个事件（边界是闭区间）', edgeRows.length === 1 && edgeRows[0].messageCount === 2, JSON.stringify(edgeRows.map((r) => r.messageCount)))
    check('① EVENT_GAP_MS = 15 分钟', EVENT_GAP_MS === 15 * 60 * 1000, EVENT_GAP_MS)
  }

  // ── ② 主题规则（时间近但话题不同 ⇒ 拆）────────────────────────────────────
  {
    const root = newRoot('topic')
    writeSessionIndex(root, [
      { sessionId: 's-topic', relativeDir: 't', createdDate: '2026', folderName: 't', createdAt: T0, title: '杂事', firstMessageAt: T0 },
    ])
    writeTranscript(root, 't', 's-topic', [
      { ts: T0, text: '做一套 3 页的幻灯片' },
      { ts: T0 + MIN, text: '帮我订一张去上海的机票' }, // 1 分钟，但话题完全不同
    ])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)
    const rows = buildEventRows(root, 100)
    check('② 时间很近但话题不同 ⇒ 拆成两个事件（关键词无交集）', rows.length === 2, JSON.stringify(rows.map((r) => r.summary)))

    // 同一句话重复（关键词完全重合）⇒ 聚成同一个事件
    const sameRoot = newRoot('same')
    writeSessionIndex(sameRoot, [
      { sessionId: 's-same', relativeDir: 's', createdDate: '2026', folderName: 's', createdAt: T0, title: '幻灯片', firstMessageAt: T0 },
    ])
    writeTranscript(sameRoot, 's', 's-same', [
      { ts: T0, text: '做一套 3 页的幻灯片' },
      { ts: T0 + MIN, text: '再给这套幻灯片加一页' },
    ])
    setSessionsDataRoot(sameRoot)
    setArtifactDataRoot(sameRoot)
    check('② 共享主题词（幻灯片）⇒ 聚成一个事件', buildEventRows(sameRoot, 100).length === 1, JSON.stringify(buildEventRows(sameRoot, 100).map((r) => r.summary)))
  }

  // ── ③ 纯函数层（提取 / 聚类 / 成句）───────────────────────────────────────
  {
    const kw = extractKeywords('做一套 3 页的幻灯片，讲发条桌面 AI agent 是什么')
    check('③ extractKeywords 抽到幻灯片/AI 这类实词', kw.includes('幻灯片') && kw.includes('ai'), JSON.stringify(kw))
    check('③ extractKeywords 不把纯停用字当关键词', !kw.includes('一套') && !kw.includes('是什么') && !kw.includes('的'), JSON.stringify(kw.slice(0, 20)))
    check('③ extractKeywords 确定性（同输入两次同输出）', JSON.stringify(extractKeywords('做幻灯片')) === JSON.stringify(extractKeywords('做幻灯片')))
    for (const dirty of ['', null, undefined, 42, {}, [], '　', 'x'.repeat(10000)]) {
      let threw = null
      let out
      try {
        out = extractKeywords(dirty)
      } catch (err) {
        threw = err
      }
      check(`③ extractKeywords 脏输入不抛 — ${JSON.stringify(dirty)?.slice(0, 12)}`, threw === null && Array.isArray(out), threw ? String(threw) : JSON.stringify(out))
    }

    check('③ extractTopic 抽出主导名词（幻灯片）', extractTopic(['做一套 3 页的幻灯片', '把幻灯片的第 2 页改一下']) === '幻灯片', extractTopic(['做一套 3 页的幻灯片', '把幻灯片的第 2 页改一下']))
    check('③ extractTopic 空输入 ⇒ 空串', extractTopic([]) === '')
    check('③ extractVerbs 抽到「生成 + 修改」', (() => {
      const v = extractVerbs(['生成一份幻灯片', '再修改幻灯片的配色']).map((x) => x.word)
      return v.includes('生成') && v.includes('修改')
    })(), JSON.stringify(extractVerbs(['生成一份幻灯片', '再修改幻灯片的配色'])))
    check('③ extractVerbs 最多三个动词', extractVerbs(['生成 修改 导出 整理 翻译']).length <= 3, JSON.stringify(extractVerbs(['生成 修改 导出 整理 翻译'])))

    const groups = groupUserMessages([
      { ts: T0, text: '做一套幻灯片' },
      { ts: T0 + MIN, text: '改一下幻灯片' },
      { ts: T0 + 60 * MIN, text: '改一下幻灯片' },
    ])
    check('③ groupUserMessages 按时间 + 主题分段（2 段）', groups.length === 2, JSON.stringify(groups.map((g) => g.texts.length)))
    check('③ groupUserMessages 的 endTs = 组内最后一条', groups[0].endTs === T0 + MIN, JSON.stringify(groups[0]))
    check('③ groupUserMessages 脏输入不抛（空数组 / 空文本 / 非数字 ts）', groupUserMessages([
      { ts: Number.NaN, text: 'x' },
      { ts: T0, text: '   ' },
      null,
      undefined,
      { ts: T0, text: '做幻灯片' },
    ]).length === 1, JSON.stringify(groupUserMessages([{ ts: Number.NaN, text: 'x' }, null, { ts: T0, text: '做幻灯片' }])))

    const g = groups[0]
    // #177：模板句=第一行，无计数、无括号（计数只在字段里）。
    check(
      '③ eventSentence zh 模板句：让 Fatiao 改幻灯片（无计数/无括号）',
      eventSentence(g, '幻灯片', 2, 3, 'zh') === '让 Fatiao 改幻灯片',
      eventSentence(g, '幻灯片', 2, 3, 'zh'),
    )
    check(
      '③ eventSentence zh 模板句里没有「次请求」/「产出」/括号（计数只在字段里）',
      (() => {
        const s = eventSentence(g, '幻灯片', 2, 3, 'zh')
        return !/[（(]/.test(s) && !s.includes('次请求') && !s.includes('产出')
      })(),
      eventSentence(g, '幻灯片', 2, 3, 'zh'),
    )
    check(
      '③ eventSentence en 模板句：Asked Fatiao to revise the deck（无计数/无括号）',
      eventSentence(g, 'the deck', 2, 3, 'en') === 'Asked Fatiao to revise the deck',
      eventSentence(g, 'the deck', 2, 3, 'en'),
    )
    check(
      '③ eventSentence en 里没有 request 计数 / 括号',
      (() => {
        const s = eventSentence(g, 'the deck', 2, 3, 'en')
        return !/[()]/.test(s) && !/request/i.test(s) && !/deliverable/i.test(s)
      })(),
      eventSentence(g, 'the deck', 2, 3, 'en'),
    )
    check(
      '③ eventSentence 的计数入参不影响模板文字（2 vs 99 同一句）',
      eventSentence(g, '幻灯片', 2, 0, 'zh') === eventSentence(g, '幻灯片', 99, 7, 'zh'),
      JSON.stringify([eventSentence(g, '幻灯片', 2, 0, 'zh'), eventSentence(g, '幻灯片', 99, 7, 'zh')]),
    )
  }

  // ── ④ 行形状 + 成品句子（zh / en）─────────────────────────────────────────
  {
    const root = newRoot('shape')
    writeSessionIndex(root, [
      { sessionId: 's-shape', relativeDir: 'h', createdDate: '2026', folderName: 'h', createdAt: T0, title: '做演示文稿', firstMessageAt: T0 },
    ])
    writeTranscript(root, 'h', 's-shape', [
      { ts: T0, text: '生成一份演示文稿' },
      { ts: T0 + MIN, text: '把演示文稿修改一下' },
    ])
    writeArtifactIndex(root, [artifactMeta('a1', 's-shape', T0 + MIN + 1000), artifactMeta('a2', 's-shape', T0 + MIN + 2000)])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const rows = buildEventRows(root, 100)
    check('④ 一个事件一行', rows.length === 1, JSON.stringify(rows))
    const r = rows[0] ?? {}
    check(
      '④ 字段齐全且类型正确（id/ts/sessionId/title/summary/subtitle/messageCount/artifactCount/emoji/copyReady/kind）',
      typeof r.id === 'string' &&
        r.id.length > 0 &&
        typeof r.ts === 'number' &&
        r.sessionId === 's-shape' &&
        typeof r.title === 'string' &&
        typeof r.summary === 'string' &&
        typeof r.subtitle === 'string' &&
        typeof r.emoji === 'string' &&
        r.messageCount === 2 &&
        r.artifactCount === 2 &&
        r.kind === 'event',
      JSON.stringify(r),
    )
    check(
      '④ 模板行 copyReady === false（布尔，不是字符串；渲染端不画它）',
      r.copyReady === false,
      JSON.stringify(r.copyReady),
    )
    // #177 addendum 2：模板行没有 emoji（本地不猜；LLM 给的那一枚在缓存命中/改写成功时才出现）。
    check('④ 模板行 emoji 恒为空串（本地不替模型挑 emoji）', r.emoji === '', JSON.stringify(r.emoji))
    check('④ ts = 组内最后一条用户消息时刻', r.ts === T0 + MIN, JSON.stringify(r.ts))
    check('④ title 是主导主题（演示文稿），不是会话题目原文', r.title === '演示文稿', JSON.stringify(r.title))
    check(
      '④ summary 是模板句（让 Fatiao 生成并修改演示文稿；无计数/无括号）',
      r.summary === '让 Fatiao 生成并修改演示文稿',
      r.summary,
    )
    check('④ 模板行的 subtitle 恒为空串（第二行只有 LLM 会填）', r.subtitle === '', JSON.stringify(r.subtitle))
    check(
      '④ 模板句里没有任何计数（「次请求」/「产出 N 份产物」/括号）',
      typeof r.summary === 'string' &&
        !/[（(]/.test(r.summary) &&
        !r.summary.includes('次请求') &&
        !r.summary.includes('份产物'),
      JSON.stringify(r.summary),
    )
    check('④ 行里没有会话列（没有 sessionTitle 键）', !('sessionTitle' in r), JSON.stringify(Object.keys(r)))
    check('④ 行里没有原始消息文本（privacy：只有成品句子）', !JSON.stringify(r).includes('生成一份演示文稿'), JSON.stringify(r))
    check('④ 没有产物时 artifactCount=0 且句子不带「产出」', (() => {
      const r2 = newRoot('noart')
      writeSessionIndex(r2, [{ sessionId: 's0', relativeDir: 'z', createdDate: '2026', folderName: 'z', createdAt: T0, title: '演示文稿', firstMessageAt: T0 }])
      writeTranscript(r2, 'z', 's0', [{ ts: T0, text: '生成一份演示文稿' }])
      writeArtifactIndex(r2, [])
      setSessionsDataRoot(r2)
      setArtifactDataRoot(r2)
      const x = buildEventRows(r2, 100)[0]
      return x && x.artifactCount === 0 && !x.summary.includes('产出')
    })(), JSON.stringify(buildEventRows(root, 100)))

    // 同一个会话的两段事件不能撞 id（页面拿 id 当 List rowKey）：
    // 一段会话里两个话题 ⇒ 两条事件，id 的尾段是各自的起始时刻。
    const rid = newRoot('iduniq')
    writeSessionIndex(rid, [{ sessionId: 's-id', relativeDir: 'i', createdDate: '2026', folderName: 'i', createdAt: T0, title: '两件事', firstMessageAt: T0 }])
    writeTranscript(rid, 'i', 's-id', [
      { ts: T0, text: '生成一份演示文稿' },
      { ts: T0 + 2 * HOUR, text: '把季度预算表算一下' },
    ])
    writeArtifactIndex(rid, [])
    setSessionsDataRoot(rid)
    setArtifactDataRoot(rid)
    const twoEvents = buildEventRows(rid, 100)
    check('④ 同一会话两个话题 ⇒ 两条事件', twoEvents.length === 2, JSON.stringify(twoEvents))
    check(
      '④ 两条事件的 id 互不相同，且都带各自起始时刻',
      new Set(twoEvents.map((x) => x.id)).size === twoEvents.length &&
        twoEvents.every((x) => x.id.startsWith('event:s-id:') && /^event:s-id:\d+$/.test(x.id)),
      JSON.stringify(twoEvents.map((x) => x.id)),
    )
    check('④ 两条事件 id 的尾段就是各自的组起始时刻（不是会话 id 一份到底）',
      twoEvents.map((x) => x.id).sort().join(',') === [`event:s-id:${T0}`, `event:s-id:${T0 + 2 * HOUR}`].sort().join(','),
      JSON.stringify(twoEvents.map((x) => x.id)))

    const en = buildEventRows(root, 100, 'en')
    check(
      '④ en 侧 summary 是英文模板句（Asked Fatiao to …；无计数/无括号）',
      /^Asked Fatiao to \S/.test(en[0]?.summary ?? '') && !/[()]/.test(en[0]?.summary ?? ''),
      en[0]?.summary,
    )
    check('④ en 侧 subtitle 也是空串', en[0]?.subtitle === '', JSON.stringify(en[0]?.subtitle))
    check('④ EVENTS_DEFAULT_LIMIT = 100', EVENTS_DEFAULT_LIMIT === 100, EVENTS_DEFAULT_LIMIT)
  }

  // ── ⑤ 产物按事件窗口归属 ─────────────────────────────────────────────────
  {
    const root = newRoot('window')
    writeSessionIndex(root, [
      { sessionId: 's-win', relativeDir: 'w', createdDate: '2026', folderName: 'w', createdAt: T0, title: '幻灯片', firstMessageAt: T0 },
    ])
    writeTranscript(root, 'w', 's-win', [
      { ts: T0, text: '做一套幻灯片' },
      { ts: T0 + 60 * MIN, text: '做一套完全不同的幻灯片（第二次，隔了一小时）' },
    ])
    // 第一段的产物落在第二段开始之前；第二段没有产物。
    writeArtifactIndex(root, [
      artifactMeta('w1', 's-win', T0 + MIN),
      artifactMeta('w2', 's-win', T0 + 2 * MIN),
    ])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)
    const rows = buildEventRows(root, 100)
    check('⑤ 两段事件', rows.length === 2, JSON.stringify(rows.map((r) => [r.ts, r.artifactCount])))
    const late = rows[0] // 最新在前 = 第二段
    const early = rows[1]
    check('⑤ 第一段窗口内 2 份产物', early?.artifactCount === 2, JSON.stringify(early))
    check('⑤ 第二段窗口内 0 份产物（不把上一段的产物串过来）', late?.artifactCount === 0, JSON.stringify(late))
  }

  // ── ⑥ 排序 / limit ───────────────────────────────────────────────────────
  {
    const root = newRoot('order')
    const items = []
    for (let i = 1; i <= 5; i++) {
      items.push({ sessionId: `o${i}`, relativeDir: `o${i}`, createdDate: '2026', folderName: `o${i}`, createdAt: i * 1000, title: `第 ${i} 个`, firstMessageAt: i * 1000 })
    }
    writeSessionIndex(root, items)
    for (let i = 1; i <= 5; i++) writeTranscript(root, `o${i}`, `o${i}`, [{ ts: i * 1000, text: `做第 ${i} 个幻灯片` }])
    writeArtifactIndex(root, [])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)
    const rows = buildEventRows(root, 100)
    check('⑥ 最新在前（逐条：5000 → 1000）', rows.map((r) => r.ts).join(',') === '5000,4000,3000,2000,1000', JSON.stringify(rows.map((r) => r.ts)))
    const two = buildEventRows(root, 2)
    check('⑥ limit=2 只返回两条', two.length === 2, JSON.stringify(two.map((r) => r.ts)))
    check('⑥ 截的是最新两条（5000、4000）', two.map((r) => r.ts).join(',') === '5000,4000', JSON.stringify(two.map((r) => r.ts)))
    for (const bad of [0, -1, Number.NaN, undefined]) {
      let threw = null
      let out
      try {
        out = buildEventRows(root, bad)
      } catch (err) {
        threw = err
      }
      check(`⑥ limit=${String(bad)} 退回默认（不抛、全给）`, threw === null && out.length === 5, threw ? String(threw) : JSON.stringify(out?.length))
    }
  }

  // ── ⑦ 墓碑会话 / 坏数据 / 空 dataRoot ─────────────────────────────────────
  {
    const root = newRoot('deleted')
    const idxPath = writeSessionIndex(
      root,
      [
        { sessionId: 's-live', relativeDir: 'live', createdDate: '2026', folderName: 'live', createdAt: T0, title: '活的', firstMessageAt: T0 },
        { sessionId: 's-dead', relativeDir: 'dead', createdDate: '2026', folderName: 'dead', createdAt: T0 + 1000, title: '删掉的', firstMessageAt: T0 + 1000 },
      ],
      ['s-dead'],
    )
    writeTranscript(root, 'live', 's-live', [{ ts: T0, text: '做一套幻灯片' }])
    writeTranscript(root, 'dead', 's-dead', [{ ts: T0 + 1000, text: '做一套幻灯片（已删会话）' }])
    writeArtifactIndex(root, [])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const before = readFileSync(idxPath)
    const rows = buildEventRows(root, 100)
    check('⑦ 墓碑会话（isSessionDeleted）整条跳过', rows.length === 1 && rows.every((r) => r.sessionId === 's-live'), JSON.stringify(rows.map((r) => r.sessionId)))
    check('⑦ 只读：跑完 sessions/index.json 字节没变', Buffer.compare(before, readFileSync(idxPath)) === 0, 'index.json 被改写了')

    // 坏 transcript：半条 JSON / 非对象 / 缺 timestamp / 非用户消息 / 空文本
    const broken = newRoot('broken')
    writeSessionIndex(broken, [
      { sessionId: 's-b', relativeDir: 'b', createdDate: '2026', folderName: 'b', createdAt: T0, title: '坏的', firstMessageAt: T0 },
    ])
    const bDir = join(broken, 'sessions', 'b', 'transcripts')
    mkdirSync(bDir, { recursive: true })
    writeFileSync(
      join(bDir, 'x.jsonl'),
      [
        '{"type":"message","message":{"role":"user"',
        'not json',
        '[1,2,3]',
        'null',
        JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, timestamp: new Date(T0).toISOString() }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '   ' }] }, timestamp: new Date(T0).toISOString() }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '做一套幻灯片' }] } }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '做一套幻灯片' }] }, timestamp: new Date(T0).toISOString() }),
      ].join('\n') + '\n',
      'utf8',
    )
    setSessionsDataRoot(broken)
    setArtifactDataRoot(broken)
    let threw = null
    let badRows
    try {
      badRows = buildEventRows(broken, 100)
    } catch (err) {
      threw = err
    }
    check('⑦ 坏 transcript 行全部跳过、不抛（只剩那条好行）', threw === null && Array.isArray(badRows) && badRows.length === 1 && badRows[0].messageCount === 1, threw ? String(threw) : JSON.stringify(badRows))

    for (const [name, probe] of [
      ['空串', ''],
      ['undefined', undefined],
      ['null', null],
      ['纯空格', '   '],
    ]) {
      let t2 = null
      let out
      try {
        out = buildEventRows(probe)
      } catch (err) {
        t2 = err
      }
      check(`⑦ dataRoot=${name} ⇒ [] 且不抛`, t2 === null && Array.isArray(out) && out.length === 0, t2 ? String(t2) : JSON.stringify(out))
    }

    const missing = join(newRoot('missing'), 'nope', 'deeper')
    setSessionsDataRoot(missing)
    setArtifactDataRoot(missing)
    let t3 = null
    let miss
    try {
      miss = buildEventRows(missing, 100)
    } catch (err) {
      t3 = err
    }
    check('⑦ dataRoot 目录不存在 ⇒ [] 且不抛', t3 === null && Array.isArray(miss) && miss.length === 0, t3 ? String(t3) : JSON.stringify(miss))

    const brokenIdx = newRoot('brokenidx')
    mkdirSync(join(brokenIdx, 'sessions'), { recursive: true })
    mkdirSync(join(brokenIdx, 'artifacts'), { recursive: true })
    writeFileSync(join(brokenIdx, 'sessions', 'index.json'), '{"version":1,"items":[', 'utf8')
    writeFileSync(join(brokenIdx, 'artifacts', 'index.json'), 'not json', 'utf8')
    setSessionsDataRoot(brokenIdx)
    setArtifactDataRoot(brokenIdx)
    let t4 = null
    let brokeRows
    try {
      brokeRows = buildEventRows(brokenIdx, 100)
    } catch (err) {
      t4 = err
    }
    check('⑦ 坏 index.json ⇒ [] 且不抛', t4 === null && Array.isArray(brokeRows) && brokeRows.length === 0, t4 ? String(t4) : JSON.stringify(brokeRows))
  }
  // ── ⑨ 主题不能是谓语碎片（brief R3；(a) 文件名优先 / (b) 动词字规则 / (c) <2 字 ⇒ 空串）──
  {
    /** brief 里的两条**真实**用户消息（packaged 实测的原句，逐字不差）。 */
    const CASE1 = '帮我改一下 report.docx 的封面，然后跑 npm install 装依赖'
    const CASE2 = '再做一份季度汇报的演示文稿'

    // (a)+(b) 端到端：真 transcript ⇒ 真 summary（断言打在成品句子上，不打内部函数）
    const root = newRoot('topicfix')
    writeSessionIndex(root, [
      // 会话标题刻意与主题无关：一旦 extractTopic 失效，退回的就是这个标题，断言立刻抓到。
      { sessionId: 's-fix1', relativeDir: 'f1', createdDate: '2026', folderName: 'f1', createdAt: T0, title: '临时会话一', firstMessageAt: T0 },
      { sessionId: 's-fix2', relativeDir: 'f2', createdDate: '2026', folderName: 'f2', createdAt: T0 + HOUR, title: '临时会话二', firstMessageAt: T0 + HOUR },
      // 没有文件名的兄弟句：走 n-gram 投票 + 动词字规则那条路（验证 (b) 单独也能拉住）。
      { sessionId: 's-fix3', relativeDir: 'f3', createdDate: '2026', folderName: 'f3', createdAt: T0 + 2 * HOUR, title: '临时会话三', firstMessageAt: T0 + 2 * HOUR },
    ])
    writeTranscript(root, 'f1', 's-fix1', [{ ts: T0, text: CASE1 }])
    writeTranscript(root, 'f2', 's-fix2', [{ ts: T0 + HOUR, text: CASE2 }])
    writeTranscript(root, 'f3', 's-fix3', [{ ts: T0 + 2 * HOUR, text: '帮我跑 npm install 装依赖' }])
    writeArtifactIndex(root, [])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)
    const rows = buildEventRows(root, 100)
    const bySession = (id) => rows.find((r) => r.sessionId === id) ?? {}
    const row1 = bySession('s-fix1')
    const row2 = bySession('s-fix2')

    check(
      '⑨ case1 真句：summary 以「让 Fatiao 」开头且含 report.docx（文件名是最具体的「那个东西」）',
      typeof row1.summary === 'string' && row1.summary.startsWith('让 Fatiao ') && row1.summary.includes('report.docx'),
      JSON.stringify(row1),
    )
    check('⑨ case1 title 就是文件名 report.docx（不是会话标题）', row1.title === 'report.docx', JSON.stringify(row1.title))
    check(
      '⑨ case1 CJK 与文件名之间有空格（「改 report.docx」而不是「改report.docx」）',
      typeof row1.summary === 'string' && /[\u4e00-\u9fff] report\.docx/.test(row1.summary),
      JSON.stringify(row1.summary),
    )
    check(
      '⑨ case2 真句：summary 以「让 Fatiao 」开头且含季度汇报（n-gram 投票仍然有效）',
      typeof row2.summary === 'string' && row2.summary.startsWith('让 Fatiao ') && row2.summary.includes('季度汇报'),
      JSON.stringify(row2),
    )
    check(
      '⑨ 所有 summary 都不含谓语碎片「装依赖」',
      rows.every((r) => typeof r.summary === 'string' && !r.summary.includes('装依赖')),
      JSON.stringify(rows.map((r) => r.summary)),
    )
    // 没有文件名的兄弟句：「装依赖」同样不能当主题（纯 n-gram 那条路也要拉住）。
    const row3 = bySession('s-fix3')
    check(
      '⑨ 无文件名的兄弟句「帮我跑 npm install 装依赖」⇒ summary 含依赖但不含装依赖',
      typeof row3.summary === 'string' && row3.summary.startsWith('让 Fatiao ') && row3.summary.includes('依赖') && !row3.summary.includes('装依赖'),
      JSON.stringify(row3),
    )

    // (b) 动词字规则：谓语碎片丢掉，名词靠后缀/词表保住
    check('⑨ extractTopic 不把「装依赖」当主题（动词字开头 + 无名词后缀）', extractTopic(['装依赖']) !== '装依赖', extractTopic(['装依赖']))
    check('⑨ extractTopic 丢「改一下」这类纯谓语（返回空串，不返回「改一下」）', extractTopic(['改一下']) === '', extractTopic(['改一下']))
    for (const noun of ['幻灯片', '演示文稿', '季度汇报']) {
      check(`⑨ 动词字规则不误杀合法名词主题「${noun}」`, extractTopic([noun]) === noun, extractTopic([noun]))
    }
    check(
      '⑨ 名词后缀救回动词字开头的名词短语（「装订报表」不被当成谓语碎片）',
      extractTopic(['装订报表']) === '装订报表',
      extractTopic(['装订报表']),
    )
    check(
      '⑨ 既有断言 ③「幻灯片」的语料仍然抽到幻灯片（不被动词字规则改掉）',
      extractTopic(['做一套 3 页的幻灯片', '把幻灯片的第 2 页改一下']) === '幻灯片',
      extractTopic(['做一套 3 页的幻灯片', '把幻灯片的第 2 页改一下']),
    )

    // (c) 赢家 < 2 字或空 ⇒ ''（调用侧退回会话标题）
    check(
      '⑨ extractTopic 只返回空串或 ≥2 字的主题（永不返回 1 字碎片）',
      ['改', '改一下', '装', '装依赖', '做幻灯片', '幻灯片'].every((t) => {
        const out = extractTopic([t])
        return out === '' || out.length >= 2
      }),
      JSON.stringify(['改', '改一下', '装', '装依赖', '做幻灯片', '幻灯片'].map((t) => [t, extractTopic([t])])),
    )
    const fallbackRoot = newRoot('fallback')
    writeSessionIndex(fallbackRoot, [
      { sessionId: 's-fb', relativeDir: 'fb', createdDate: '2026', folderName: 'fb', createdAt: T0, title: '季度预算表', firstMessageAt: T0 },
    ])
    writeTranscript(fallbackRoot, 'fb', 's-fb', [{ ts: T0, text: '改一下' }])
    writeArtifactIndex(fallbackRoot, [])
    setSessionsDataRoot(fallbackRoot)
    setArtifactDataRoot(fallbackRoot)
    const fb = buildEventRows(fallbackRoot, 100)[0] ?? {}
    check('⑨ 抽不到主题 ⇒ title 退回会话标题（季度预算表）', fb.title === '季度预算表', JSON.stringify(fb.title))
    check('⑨ 抽不到主题 ⇒ summary 也用会话标题成句', typeof fb.summary === 'string' && fb.summary.includes('季度预算表'), JSON.stringify(fb.summary))

    // (a) 文件名识别的纯函数层：正例 / 反例 / 脏输入
    check('⑨ looksLikeFileName 认文件名（report.docx / Q3.xlsx）', looksLikeFileName('report.docx') && looksLikeFileName('Q3.xlsx'), JSON.stringify(['report.docx', 'Q3.xlsx'].map(looksLikeFileName)))
    check(
      '⑨ looksLikeFileName 不认裸命令 / 缩写 / 单字（npm / e.g / x）',
      !looksLikeFileName('npm') && !looksLikeFileName('e.g') && !looksLikeFileName('x') && !looksLikeFileName(''),
      JSON.stringify(['npm', 'e.g', 'x', ''].map(looksLikeFileName)),
    )
    check('⑨ extractFileTopic 优先文件名的同时保留原大小写（Q3.xlsx）', extractFileTopic(['改一下 Q3.xlsx 的公式', 'Q3.xlsx 再加一列']) === 'Q3.xlsx', extractFileTopic(['改一下 Q3.xlsx 的公式', 'Q3.xlsx 再加一列']))
    check('⑨ extractFileTopic 没有文件名 ⇒ 空串（不是瞎给一个 token）', extractFileTopic(['做一套幻灯片']) === '', extractFileTopic(['做一套幻灯片']))
    // 性能回归：文件名正则不能灾难性回溯（活动页是主进程同步路径，卡死 = 白屏）。
    const perfStart = Date.now()
    const perfOut = extractTopic(['x'.repeat(200000)])
    const perfMs = Date.now() - perfStart
    check('⑨ 长串无句点的文本不灾难性回溯（20 万个 x < 2000ms）', perfOut === '' && perfMs < 2000, `${perfMs}ms → ${JSON.stringify(perfOut)}`)
    const dotStart = Date.now()
    extractTopic(['a.'.repeat(5000)])
    const dotMs = Date.now() - dotStart
    check('⑨ 长串点号 token 也不回溯（a. × 5000 < 2000ms）', dotMs < 2000, `${dotMs}ms`)
    for (const dirty of ['', null, undefined, 42, {}, [], ['', null, 42], 'x'.repeat(10000)]) {
      let threw = null
      let out
      try {
        out = extractTopic(dirty)
      } catch (err) {
        threw = err
      }
      check(`⑨ extractTopic 脏输入不抛且返回字符串 — ${JSON.stringify(dirty)?.slice(0, 12)}`, threw === null && typeof out === 'string', threw ? String(threw) : JSON.stringify(out))
    }
  }

  // ── ⑩ #177：collectEventFacts / buildEventPage（改写路径的事实，不上公开行）────
  {
    const root = newRoot('facts')
    writeSessionIndex(root, [
      { sessionId: 's-fact', relativeDir: 'fa', createdDate: '2026', folderName: 'fa', createdAt: T0, title: '幻灯片', firstMessageAt: T0 },
    ])
    writeTranscript(root, 'fa', 's-fact', [
      { ts: T0, text: '做一套 3 页的幻灯片' },
      { ts: T0 + MIN, text: '把幻灯片的第 2 页改一下' },
    ])
    writeArtifactIndex(root, [artifactMeta('f1', 's-fact', T0 + 2 * MIN)])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const rows = buildEventRows(root, 100)
    const facts = collectEventFacts(root, 100)
    check('⑩ collectEventFacts 与 buildEventRows 条数一致（同一批事件）', facts.length === rows.length && facts.length === 1, JSON.stringify(facts.map((f) => f.id)))
    const f = facts[0] ?? {}
    check(
      '⑩ fact 的字段齐全（id/topic/artifactCount/messageCount/messages）',
      typeof f.id === 'string' &&
        f.id.length > 0 &&
        typeof f.topic === 'string' &&
        f.topic.length > 0 &&
        f.artifactCount === 1 &&
        f.messageCount === 2 &&
        Array.isArray(f.messages) &&
        f.messages.length === 2,
      JSON.stringify(f),
    )
    check('⑩ fact.id 就是行上的 id（缓存/推送靠它对行）', f.id === rows[0]?.id, JSON.stringify([f.id, rows[0]?.id]))
    check('⑩ fact.messages 带的是原始用户文本（改写素材，只在主进程）', f.messages?.[0] === '做一套 3 页的幻灯片' && f.messages?.[1] === '把幻灯片的第 2 页改一下', JSON.stringify(f.messages))
    check('⑩ 公开行里**没有** messages（privacy：原文不上 IPC 行）', rows.every((r) => !('messages' in r)) && !JSON.stringify(rows).includes('做一套 3 页的幻灯片'), JSON.stringify(Object.keys(rows[0] ?? {})))

    const page = buildEventPage(root, 100)
    check(
      '⑩ buildEventPage 一次扫描同时给行与事实（两者逐项对齐）',
      page.rows.length === rows.length &&
        page.facts.length === facts.length &&
        page.rows.every((r, i) => r.id === page.facts[i]?.id && r.summary === rows[i]?.summary),
      JSON.stringify({ rows: page.rows.length, facts: page.facts.length }),
    )
    for (const bad of ['', null, undefined, '   ']) {
      let threw = null
      let got
      try {
        got = collectEventFacts(bad, 100)
      } catch (err) {
        threw = err
      }
      check(`⑩ collectEventFacts(dataRoot=${JSON.stringify(bad)}) ⇒ [] 且不抛`, threw === null && Array.isArray(got) && got.length === 0, threw ? String(threw) : JSON.stringify(got))
    }
    const missingRoot = join(newRoot('facts-missing'), 'nope')
    setSessionsDataRoot(missingRoot)
    setArtifactDataRoot(missingRoot)
    let threw2 = null
    let got2
    try {
      got2 = collectEventFacts(missingRoot, 100)
    } catch (err) {
      threw2 = err
    }
    check('⑩ dataRoot 目录不存在 ⇒ [] 且不抛', threw2 === null && Array.isArray(got2) && got2.length === 0, threw2 ? String(threw2) : JSON.stringify(got2))
  }
} finally {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败 */
    }
  }
}

console.log(`\nevents.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
