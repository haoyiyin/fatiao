#!/usr/bin/env node
/**
 * usage selfcheck — 「动态」页记录数据源（lane B2-b，spec → 门 2）。
 *
 * run: node --import tsx apps/desktop/src/main/activity/usage.selfcheck.mjs
 * （纯 node；本模块不 import electron，dataRoot 全用 os.tmpdir() 下的临时目录）
 *
 * lane D 定稿（spec §4 Lane D-5）：活动页的「记录」改成了**事件级**
 * （`activity/events.ts`，一个事件一行；事件抽取的完整覆盖在 `events.selfcheck.mjs`），
 * 本模块**只因为 lane 外消费者还在用**才保留 —— `main/ideas/sources.ts`
 * （`IdeaSourceDeps.buildUsageRows` → `rules.ts` 的「空闲会话 / 有产出会话」两条规则）
 * 按 `{ id, sessionId, sessionTitle, kind, ts, artifactCount }` 读它。所以下面的
 * ①..⑤ 断言**一条没删**（语义原样保留），另加 ⑥ 钉住「谁还在用、谁不再用」。
 *
 * 覆盖：
 *   ① 只读两路真 SoR：临时 dataRoot 里造 sessions/index.json + artifacts/index.json
 *      （走 store 自己的 setSessionsDataRoot / setArtifactDataRoot 接线，和主进程
 *      启动时一样），断言记录行 = 会话 + 产物计数。
 *   ② 按 ts 倒序（逐条比较，不只条数）；summary 非空；kind 正确
 *      （有产物 artifact / 无产物 chat）。
 *   ③ **automation 不进记录**：故意往 dataRoot 放一份 pluginJobs.json（真包形状），
 *      断言它一行都没出现在结果里（没有 jobId 字段、没有那种 tool/status 形状）。
 *   ④ 空 dataRoot ⇒ []，不抛；坏 index.json / 目录不存在同样不抛。
 *   ⑤ limit 生效，截的是最新的（不是最旧的）；limit 非正/NaN 退回默认。
 *   ⑥ lane D：活动页/IPC **不再**消费本模块（activityIpc.ts 走 buildEventRows，
 *      页面没有 UsageRow），而 lane 外的 ideas/sources.ts 仍在消费（保留的依据）。
 *
 * 负向对照（硬规则：新增自检必须带；「改坏什么 → 哪条断言红」）：
 *   A. 把 `rows.sort((a, b) => b.ts - a.ts || a.id.localeCompare(b.id))` 换成
 *      `a.ts - b.ts`（最旧在前）→ ②「最新在前（逐条）」变红。
 *   B. 把 `if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return []`
 *      删掉 → ④「空 dataRoot 不抛」变红（store 会抛 "dataRoot not initialized"）。
 *   C. 把 `kind: artifactCount > 0 ? 'artifact' : 'chat'` 固定成 `'chat'`
 *      → ②「有产物 ⇒ kind=artifact」变红。
 *   D. 把 artifactCount 的 Map 换成「会话总数」→ ①「产物计数 = 2」变红。
 *   E. 把 readAutomationRuns 也塞进结果 → ③「pluginJobs 里的一行都不出现」变红。
 *   F. 把 activityIpc.ts 里的 `buildEventRows` 换回 `buildUsageRows` → ⑥
 *      「activityIpc 不再 import buildUsageRows」变红（记录会退回会话级）。
 *   G. 把 ideas/sources.ts 的 `buildUsageRows` 依赖删掉 → ⑥「lane 外消费者还在」
 *      变红（那就该按 spec 删模块，可消费者确实在）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

// store.ts 里用的是无扩展名相对 import（`./paths`、`./sessionLayout`），
// 普通 node ESM 解析不了 → 用同一套 resolve hook（照 sessionTitle.selfcheck.mjs）。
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

const { buildUsageRows } = await import('./usage.ts')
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
  const root = mkdtempSync(join(tmpdir(), `fatiao-usage-${tag}-`))
  roots.push(root)
  return root
}

/**
 * 造一份 sessions/index.json（store 的 SoR 形状）。
 *
 * 每一条都要真的建出 <root>/sessions/<relativeDir> 目录：`setSessionsDataRoot`
 * 启动时会跑 reconcileIndex，把「索引里有、盘上没有」的条目当 ghost **删掉**
 * （这是 store 的既有行为，不是本 lane 的事）。不建目录的话自检只能看到空数组。
 */
function writeSessionIndex(root, items) {
  const dir = join(root, 'sessions')
  mkdirSync(dir, { recursive: true })
  for (const it of items) {
    mkdirSync(join(dir, ...String(it.relativeDir).split('/')), { recursive: true })
  }
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, items, deleted: [] }, null, 2), 'utf8')
}

/** 造一份 artifacts/index.json（artifact store 的 SoR 形状）。 */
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

try {
  // ── ① 会话 + 产物计数 ─────────────────────────────────────────────────────
  {
    const root = newRoot('basic')
    writeSessionIndex(root, [
      { sessionId: 'sess-old', relativeDir: '2026/old', createdDate: '2026', folderName: 'old', createdAt: 1000, title: '旧会话' },
      {
        sessionId: 'sess-new',
        relativeDir: '2026/new',
        createdDate: '2026',
        folderName: 'new',
        createdAt: 2000,
        title: '新会话',
        firstMessageAt: 3000,
      },
      { sessionId: 'sess-bare', relativeDir: '2026/bare', createdDate: '2026', folderName: 'bare', createdAt: 500 },
    ])
    writeArtifactIndex(root, [artifactMeta('a1', 'sess-new', 3100), artifactMeta('a2', 'sess-new', 3200)])

    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const rows = buildUsageRows(root)
    // `sess-bare` 既没标题也没 transcript ⇒ store 的 listIndexEntries 本来就不把它
    // 当历史（「从未发过消息的会话」规则），所以这里是 2 行；这一条断言正好把
    // 「记录的粒度 = store 认定的历史会话」钉住。
    check('① 两条有历史的会话各一行（产物不单独出行，无标题无 transcript 的不算历史）', rows.length === 2, JSON.stringify(rows))
    check('① 从未发过消息的会话不出现', !rows.some((r) => r.sessionId === 'sess-bare'), JSON.stringify(rows.map((r) => r.sessionId)))
    const byId = new Map(rows.map((r) => [r.sessionId, r]))
    check('① 有产物的会话 artifactCount = 2', byId.get('sess-new')?.artifactCount === 2, JSON.stringify(byId.get('sess-new')))
    check('① 无产物的会话 artifactCount = 0', byId.get('sess-old')?.artifactCount === 0, JSON.stringify(byId.get('sess-old')))
    check('① 标题原样透传', byId.get('sess-new')?.sessionTitle === '新会话', JSON.stringify(byId.get('sess-new')))
    check(
      '① ts = firstMessageAt ?? createdAt',
      byId.get('sess-new')?.ts === 3000 && byId.get('sess-old')?.ts === 1000,
      JSON.stringify([byId.get('sess-new')?.ts, byId.get('sess-old')?.ts]),
    )
    check('① id 非空且互不相同', rows.every((r) => typeof r.id === 'string' && r.id.length > 0) && new Set(rows.map((r) => r.id)).size === rows.length)
  }

  // ── ② 顺序 / summary / kind ───────────────────────────────────────────────
  {
    const root = newRoot('order')
    writeSessionIndex(root, [
      { sessionId: 's1', relativeDir: 'd1', createdDate: '2026', folderName: 'f1', createdAt: 500, title: '一' },
      { sessionId: 's2', relativeDir: 'd2', createdDate: '2026', folderName: 'f2', createdAt: 200, title: '二' },
      { sessionId: 's3', relativeDir: 'd3', createdDate: '2026', folderName: 'f3', createdAt: 900, title: '三' },
    ])
    writeArtifactIndex(root, [artifactMeta('x1', 's2', 250), artifactMeta('x2', 's2', 260), artifactMeta('x3', 's2', 270)])

    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const rows = buildUsageRows(root)
    check('② 最新在前（逐条：900 → 500 → 200）', rows.map((r) => r.ts).join(',') === '900,500,200', JSON.stringify(rows.map((r) => r.ts)))
    check('② summary 全部非空', rows.every((r) => typeof r.summary === 'string' && r.summary.trim().length > 0), JSON.stringify(rows.map((r) => r.summary)))
    check(
      '② 有产物 ⇒ kind=artifact + 「做了 3 份产物」',
      rows[2]?.kind === 'artifact' && rows[2]?.summary === '做了 3 份产物',
      JSON.stringify(rows[2]),
    )
    check(
      '② 无产物 ⇒ kind=chat + 「浏览过这个会话」',
      rows[0]?.kind === 'chat' && rows[0]?.summary === '浏览过这个会话' && rows[1]?.kind === 'chat',
      JSON.stringify([rows[0], rows[1]]),
    )
    check('② kind 只有 chat / artifact 两种取值', rows.every((r) => r.kind === 'chat' || r.kind === 'artifact'))
  }

  // ── ③ automation 不进记录 ─────────────────────────────────────────────────
  {
    const root = newRoot('automation')
    writeSessionIndex(root, [
      { sessionId: 'sess-a', relativeDir: 'a', createdDate: '2026', folderName: 'a', createdAt: 100, title: '有会话' },
    ])
    writeArtifactIndex(root, [])
    // 故意放一份真包形状的 pluginJobs.json：它必须对记录**完全不可见**。
    writeFileSync(
      join(root, 'pluginJobs.json'),
      JSON.stringify({
        version: 1,
        items: [
          { id: 'job-automation-should-not-appear', runs: [{ at: 9999, status: 'ok', tool: 'bash', sessionId: 'sess-a' }] },
        ],
      }),
      'utf8',
    )

    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const rows = buildUsageRows(root)
    const raw = JSON.stringify(rows)
    check('③ 记录里只有会话那一行（automation 一行都没进来）', rows.length === 1 && rows[0].sessionId === 'sess-a', raw)
    check('③ 结果里没有 jobId 字段', rows.every((r) => !('jobId' in r)), raw)
    check('③ 结果里没有 automation 的 job id 字符串', !raw.includes('job-automation-should-not-appear'), raw)
    check('③ 结果里没有 automation 的 status 字段', rows.every((r) => !('status' in r)), raw)
  }

  // ── ④ 空 dataRoot / 坏数据 ⇒ [] 不抛 ──────────────────────────────────────
  {
    for (const [name, probe] of [
      ['空串', ''],
      ['undefined', undefined],
      ['null', null],
      ['纯空格', '   '],
    ]) {
      let threw = null
      let rows
      try {
        rows = buildUsageRows(probe)
      } catch (err) {
        threw = err
      }
      check(`④ dataRoot=${name} ⇒ [] 且不抛`, threw === null && Array.isArray(rows) && rows.length === 0, threw ? String(threw) : JSON.stringify(rows))
    }

    // store 指向一个「目录都不存在」的 dataRoot：索引读不到 ⇒ 空行，不抛。
    const missing = join(newRoot('missing-parent'), 'nope', 'deeper')
    setSessionsDataRoot(missing)
    setArtifactDataRoot(missing)
    let threw = null
    let rows
    try {
      rows = buildUsageRows(missing)
    } catch (err) {
      threw = err
    }
    check('④ dataRoot 目录不存在 ⇒ [] 且不抛', threw === null && Array.isArray(rows) && rows.length === 0, threw ? String(threw) : JSON.stringify(rows))

    // 坏 index.json（半条 JSON）⇒ 两个 store 自己就会吞掉并回空索引。
    const broken = newRoot('broken')
    mkdirSync(join(broken, 'sessions'), { recursive: true })
    mkdirSync(join(broken, 'artifacts'), { recursive: true })
    writeFileSync(join(broken, 'sessions', 'index.json'), '{"version":1,"items":[', 'utf8')
    writeFileSync(join(broken, 'artifacts', 'index.json'), 'not json at all', 'utf8')
    setSessionsDataRoot(broken)
    setArtifactDataRoot(broken)
    let brokeThrew = null
    let brokeRows
    try {
      brokeRows = buildUsageRows(broken)
    } catch (err) {
      brokeThrew = err
    }
    check('④ 坏 index.json ⇒ [] 且不抛', brokeThrew === null && Array.isArray(brokeRows) && brokeRows.length === 0, brokeThrew ? String(brokeThrew) : JSON.stringify(brokeRows))
  }

  // ── ⑤ limit ──────────────────────────────────────────────────────────────
  {
    const root = newRoot('limit')
    const items = []
    for (let i = 1; i <= 6; i++) {
      items.push({ sessionId: `lim-${i}`, relativeDir: `l${i}`, createdDate: '2026', folderName: `f${i}`, createdAt: i * 100, title: `第 ${i} 个` })
    }
    writeSessionIndex(root, items)
    writeArtifactIndex(root, [])
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const two = buildUsageRows(root, 2)
    check('⑤ limit=2 只返回两条', two.length === 2, JSON.stringify(two.map((r) => r.sessionId)))
    check('⑤ 截的是最新的两条（600、500）', two.map((r) => r.ts).join(',') === '600,500', JSON.stringify(two.map((r) => r.ts)))
    const six = buildUsageRows(root, 100)
    check('⑤ 上限比总数大时全给', six.length === 6, six.length)
    for (const bad of [0, -1, Number.NaN, undefined]) {
      let threw = null
      let rows
      try {
        rows = buildUsageRows(root, bad)
      } catch (err) {
        threw = err
      }
      check(`⑤ limit=${String(bad)} 退回默认（不抛、全给）`, threw === null && rows.length === 6, threw ? String(threw) : JSON.stringify(rows?.length))
    }
  }

  // ── ⑥ lane D：谁还在用、谁不再用（保留本模块的依据）──────────────────────
  {
    const HERE = fileURLToPath(new URL('.', import.meta.url))
    const ipcSrc = readFileSync(join(HERE, '..', 'activityIpc.ts'), 'utf8')
    const ideasSrc = readFileSync(join(HERE, '..', 'ideas', 'sources.ts'), 'utf8')
    const pageSrc = readFileSync(join(HERE, '..', '..', 'renderer', 'src', 'activity', 'ActivityPage.tsx'), 'utf8')

    check('⑥ 活动页 IPC 不再 import buildUsageRows（记录改走事件）', !/buildUsageRows/.test(ipcSrc), ipcSrc.match(/.{0,60}buildUsageRows.{0,60}/)?.[0])
    check('⑥ 活动页 IPC 走 buildEventRows（事件级）', /buildEventRows/.test(ipcSrc), ipcSrc.match(/.{0,60}buildEventRows.{0,60}/)?.[0])
    check('⑥ 活动页 IPC 有独立的产物通道 buildArtifactRows', /buildArtifactRows/.test(ipcSrc), ipcSrc.match(/.{0,60}buildArtifactRows.{0,60}/)?.[0])
    check('⑥ 渲染页没有 UsageRow（记录行是 EventRow）', !/UsageRow/.test(pageSrc), pageSrc.match(/.{0,60}UsageRow.{0,60}/)?.[0])
    check(
      '⑥ lane 外消费者（ideas/sources.ts）仍在消费 buildUsageRows —— 保留本模块的依据',
      /from '\.\.\/activity\/usage'/.test(ideasSrc) && /buildUsageRows/.test(ideasSrc),
      ideasSrc.match(/.{0,60}activity\/usage.{0,60}/)?.[0],
    )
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

console.log(`\nusage.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
