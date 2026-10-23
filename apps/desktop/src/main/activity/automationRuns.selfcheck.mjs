#!/usr/bin/env node
/**
 * automationRuns selfcheck — 自动化记录读取（lane B1，spec §4 B1.2）。
 *
 * run: node --import tsx apps/desktop/src/main/activity/automationRuns.selfcheck.mjs
 *
 * 纯 node，不 import electron；dataRoot 用 os.tmpdir() 下的临时目录，只往
 * <dataRoot>/pluginJobs.json 造 fixture。
 *
 * 形状以真实写入方为准（apps/desktop/resources/plugins/automation/backend.js）：
 *   :189 pluginJobsFilePath() → join(ensureDataRoot(), 'pluginJobs.json')
 *   :215 loadPluginJobs()     → 顶层 `{version:1, items:[…]}`；缺文件 / 坏 JSON ⇒ []
 *   :232 savePluginJobs()     → writeFileSync(fp, JSON.stringify({version:1, items}))
 *   :297 / :313 每个 job 的 `runs: input.runs ?? []`；:54 capPluginRuns 每 job 只留
 *   最后 MAX_PLUGIN_RUNS_HISTORY=50 条
 *   :112-127 run 条目 = { at:number, status:'ok'|'fail'|'skipped'|'running',
 *                         tool?, message?, sessionId? }，并且包自己 `filter(x => x.at > 0)`
 * 现成 fixture 参考：resources/plugins/automation/jobOps.selfcheck.mjs:247。
 *
 * 覆盖（spec §4 的门 + 本 lane 补的）：
 *   ⓪ 路径约定 = <dataRoot>/pluginJobs.json；缺文件 ⇒ []（插件没装也不报错）；坏
 *      JSON / 顶层不是 {items:[…]} ⇒ []，一律不抛。
 *   ① 拍平：ts=run.at、jobId=item.id、status 原样；tool/sessionId/message 有则透传、
 *      无则**整个键不出现**（空串会被渲染层当成有值）；status 非字符串 ⇒ 'fail'；
 *      at 非正数 / run 不是对象 / item 缺 id / runs 不是数组 ⇒ 该行不进结果。
 *   ② 跨 job 合并后按 ts 降序（逐条比较，不只是条数）；ts 相同按 jobId 定序 ⇒
 *      输出与文件里 item 的顺序无关（确定性）。
 *   ③ 上限 200 条（截的是最新的 200 条，不是最旧的）；limit=0/负数/NaN 退回默认。
 *   ④ 真包形状原样喂进来（agent job + plugin job 各 50 条 runs）⇒ 100 行、不抛、
 *      每行都带可回跳的 sessionId。
 *
 * 负向对照（硬规则：新增自检必须带；「改坏什么 → 哪条断言红」）：
 *   A. 把 `rows.sort((a,b) => (b.ts - a.ts) || …)` 换成 `(a.ts - b.ts)`（最旧在前）
 *      → ②「逐条降序」+「第一条是最新那次」+④ 的顺序断言变红。
 *   B. 把 `return rows.length > want ? rows.slice(0, want) : rows` 改成 `return rows`
 *      （去掉上限）→ ③「读回正好 200 条」变红。
 *   C. 删掉 `if (!(at > 0)) return null` → ①「没有 at / at≤0 的行被跳过」变红。
 *   D. 把 status 的三元兜底换成 `String(r.status)` → ①「缺 status ⇒ 兜底 fail
 *      （不是 "undefined"）」变红。
 *   E. 把 tool 的透传条件从 `typeof r.tool === 'string' && r.tool` 去掉 `&& r.tool`
 *      （空串也留）→ ①「空串的 tool/sessionId/message ⇒ 键不出现」变红。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AUTOMATION_MAX_ROWS, pluginJobsFilePath, readAutomationRuns } from './automationRuns.ts'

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

const roots = []
const newRoot = (tag) => {
  const root = mkdtempSync(join(tmpdir(), `fatiao-autoRuns-${tag}-`))
  roots.push(root)
  return root
}

/** 写 <root>/pluginJobs.json（顶层原样序列化，方便塞坏数据）。 */
const writeRaw = (root, text) => {
  mkdirSync(root, { recursive: true })
  writeFileSync(pluginJobsFilePath(root), text, 'utf8')
  return root
}
const writeTop = (root, top) => writeRaw(root, JSON.stringify(top))

/** 一条 run（真实字段名：at / status / tool? / message? / sessionId?）。 */
const r = (at, status, extra = {}) => ({ at, status, ...extra })
/** 一个 job item（字段照 backend.js validatePluginJob 的输出）。 */
const item = (id, runs, extra = {}) => ({
  id,
  kind: 'agent',
  pluginSlug: 'automation',
  goal: `跑 ${id}`,
  skillSlug: null,
  modelOverride: null,
  permissionMode: { approvals: 'skip' },
  schedule: { kind: 'interval', intervalMs: 3600_000 },
  enabled: true,
  lastRunAt: runs.length > 0 ? runs[runs.length - 1].at : null,
  lastStatus: runs.length > 0 ? runs[runs.length - 1].status : null,
  runs,
  ...extra,
})

const tsOf = (rows) => rows.map((x) => x.ts)

try {
  // ── ⓪ 缺文件 / 坏 JSON / 顶层形状不对 ⇒ 空数组，且不抛 ────────────────────
  {
    const root = newRoot('missing')
    check('⓪ 路径约定 = <dataRoot>/pluginJobs.json', pluginJobsFilePath(root) === join(root, 'pluginJobs.json'), pluginJobsFilePath(root))
    let threw = null
    let items
    try {
      items = readAutomationRuns(root)
    } catch (err) {
      threw = err
    }
    check('⓪ 文件不存在时不抛', threw === null, threw && String(threw))
    check('⓪ 文件不存在时是空数组', Array.isArray(items) && items.length === 0, JSON.stringify(items))

    const halfJson = JSON.stringify({ version: 1, items: [{ id: 'a', runs: [{ at: 1, status: 'ok' }] }] }).slice(0, 30)
    const badBodies = [
      ['badjson', halfJson], // 半条 JSON
      ['text', 'not json at all'],
      ['empty', ''],
      ['arr-top', JSON.stringify([{ id: 'a', runs: [{ at: 1, status: 'ok' }] }])], // 顶层是数组：没有 items
      ['no-items', JSON.stringify({ version: 1 })],
      ['items-obj', JSON.stringify({ items: { a: 1 } })],
      ['null-top', 'null'],
    ]
    for (const [tag, body] of badBodies) {
      const rr = writeRaw(newRoot(tag), body)
      let t = null
      let got
      try {
        got = readAutomationRuns(rr)
      } catch (err) {
        t = err
      }
      check(`⓪ ${tag} ⇒ 空数组且不抛`, t === null && Array.isArray(got) && got.length === 0, t ? String(t) : JSON.stringify(got))
    }
  }

  // ── ① 拍平字段 + 缺字段的行为 ─────────────────────────────────────────────
  {
    const root = writeTop(newRoot('flatten'), {
      version: 1,
      items: [
        item('job-a', [
          r(1_000, 'ok', { sessionId: 's-a-1' }),
          r(2_000, 'fail', { sessionId: 's-a-2', message: '模型超时', tool: 'bash' }),
        ]),
        item('job-b', [r(3_000, 'skipped')], { kind: 'plugin', toolName: 'daily-brief' }),
        // 只有 lastRunAt/lastStatus、runs 为空 ⇒ 没有行：读取侧绝不替包编造历史
        item('job-c', [], { lastRunAt: 8_888, lastStatus: 'ok' }),
      ],
    })
    const rows = readAutomationRuns(root)
    check('① 两个 job 共 3 条 run ⇒ 3 行（runs 为空的 job 不造行）', rows.length === 3, JSON.stringify(tsOf(rows)))
    const fail = rows.find((x) => x.jobId === 'job-a' && x.status === 'fail')
    check('① ts=run.at / jobId=item.id / status 原样', fail?.ts === 2000 && fail?.jobId === 'job-a' && fail?.status === 'fail', JSON.stringify(fail))
    check('① sessionId/message/tool 有则透传', fail?.sessionId === 's-a-2' && fail?.message === '模型超时' && fail?.tool === 'bash', JSON.stringify(fail))
    const plain = rows.find((x) => x.jobId === 'job-a' && x.status === 'ok')
    check('① 没有的可选键整个不出现（不是空串）', plain && !('tool' in plain) && !('message' in plain) && plain.sessionId === 's-a-1', JSON.stringify(plain))
    const skipped = rows.find((x) => x.jobId === 'job-b')
    check('① plugin 型 job 的行也在（ts=at、status=skipped、没有 message 键）', skipped?.ts === 3000 && skipped.status === 'skipped' && !('message' in skipped), JSON.stringify(skipped))
    check('① 没有 runs 的 job（只有 lastRunAt）不合成兜底行', !rows.some((x) => x.jobId === 'job-c'), JSON.stringify(rows.map((x) => x.jobId)))
    check(
      '① 行形状合法：ts 有限 number、status 非空 string、jobId 非空 string',
      rows.every((x) => Number.isFinite(x.ts) && typeof x.status === 'string' && x.status.length > 0 && typeof x.jobId === 'string' && x.jobId.length > 0),
      JSON.stringify(rows[0]),
    )

    // 坏数据：整批喂进来只能丢行，不能抛
    const dirty = writeTop(newRoot('dirty'), {
      version: 1,
      items: [
        item('job-x', [
          null,
          'nope',
          42,
          [1, 2],
          { status: 'ok' }, // 没有 at
          { at: 0, status: 'ok' }, // at=0
          { at: -5, status: 'ok' }, // 负数
          { at: 'oops', status: 'ok' }, // 非数字
          { at: NaN, status: 'ok' }, // NaN
          { at: 5_000 }, // 没有 status
          { at: 6_000, status: 'weird-status', tool: '' }, // 未知但合法的字符串原样透传；空串 tool 要丢掉
          { at: 7_000, status: 'ok', sessionId: '', message: '' }, // 空串可选键同样不出现
        ]),
        item('', [r(9_000, 'ok')]), // item 没有 id ⇒ 整条丢
        { id: 'job-y', runs: 'not-an-array' }, // runs 不是数组 ⇒ 0 行
        { id: 'job-z' }, // 没有 runs ⇒ 0 行
        null,
        'nope',
      ],
    })
    let dThrew = null
    let dRows
    try {
      dRows = readAutomationRuns(dirty)
    } catch (err) {
      dThrew = err
    }
    check('① 一堆坏数据不抛', dThrew === null, dThrew && String(dThrew))
    check('① 只有三条合法行进得来（5000/6000/7000）', dRows?.length === 3, JSON.stringify(tsOf(dRows ?? [])))
    check('① 没有 at / at≤0 / at 非数字的行被跳过', tsOf(dRows ?? []).join(',') === '7000,6000,5000', JSON.stringify(tsOf(dRows ?? [])))
    check('① 缺 status ⇒ 兜底成 fail（不是 undefined）', dRows?.find((x) => x.ts === 5000)?.status === 'fail', JSON.stringify(dRows?.find((x) => x.ts === 5000)))
    check('① 未知但合法的 status 字符串原样透传（包是 SoR）', dRows?.find((x) => x.ts === 6000)?.status === 'weird-status', JSON.stringify(dRows?.find((x) => x.ts === 6000)))
    check(
      '① 空串的 tool/sessionId/message ⇒ 键不出现（渲染层靠键判断显「—」）',
      dRows !== undefined &&
        !('tool' in (dRows.find((x) => x.ts === 6000) ?? {})) &&
        !('sessionId' in (dRows.find((x) => x.ts === 7000) ?? {})) &&
        !('message' in (dRows.find((x) => x.ts === 7000) ?? {})),
      JSON.stringify(dRows),
    )
    check('① 缺 id 的 item / runs 不是数组的 item 都不进结果', dRows !== undefined && dRows.every((x) => x.jobId === 'job-x'), JSON.stringify(dRows?.map((x) => x.jobId)))
  }

  // ── ② 跨 job 降序（最新在前）──────────────────────────────────────────────
  {
    const root = writeTop(newRoot('order'), {
      version: 1,
      items: [
        item('job-old', [r(1_000, 'ok', { sessionId: 'so' })]),
        item('job-new', [r(9_000, 'ok', { sessionId: 'sn' })]),
        item('job-mid', [r(5_000, 'fail', { sessionId: 'sm', message: 'e' })]),
      ],
    })
    const rows = readAutomationRuns(root)
    check('② 三条都在', rows.length === 3, JSON.stringify(tsOf(rows)))
    check('② 跨 job 最新在前（9000 → 5000 → 1000）', tsOf(rows).join(',') === '9000,5000,1000', JSON.stringify(tsOf(rows)))
    check('② 逐条降序成立（前一条 ts ≥ 后一条）', rows.every((x, i) => i === 0 || rows[i - 1].ts >= x.ts), JSON.stringify(tsOf(rows)))
    check('② 第一条确实是 job-new 那次', rows[0]?.jobId === 'job-new' && rows[0]?.sessionId === 'sn', JSON.stringify(rows[0]))
    check('② 末条是最旧的 job-old', rows[2]?.jobId === 'job-old', JSON.stringify(rows[2]))

    // 同一 job 内 runs 乱序也要重排；ts 相同按 jobId 定序（与文件顺序无关）
    const j1 = item('j1', [r(5_000, 'ok', { sessionId: 'mid' }), r(8_000, 'ok', { sessionId: 'new' }), r(2_000, 'ok', { sessionId: 'old' })])
    const j2 = item('j2', [r(8_000, 'ok', { sessionId: 'tie-b' }), r(8_000, 'ok', { sessionId: 'tie-a' })])
    const s = readAutomationRuns(writeTop(newRoot('scrambled'), { version: 1, items: [j1, j2] }))
    check('② job 内部乱序也重排（8000,8000,8000,5000,2000）', tsOf(s).join(',') === '8000,8000,8000,5000,2000', JSON.stringify(tsOf(s)))
    check('② ts 相同 ⇒ 按 jobId 升序定死', s.slice(0, 3).map((x) => x.jobId).join(',') === 'j1,j2,j2', JSON.stringify(s.slice(0, 3).map((x) => [x.jobId, x.sessionId])))
    const flipped = readAutomationRuns(writeTop(newRoot('flipped'), { version: 1, items: [j2, j1] }))
    check('② item 顺序颠倒后结果完全一致（确定性）', JSON.stringify(flipped) === JSON.stringify(s), JSON.stringify(tsOf(flipped)))
  }

  // ── ③ 上限 200 ───────────────────────────────────────────────────────────
  {
    const many = []
    for (let i = 0; i < 250; i++) many.push(r(10_000 + i * 1_000, 'ok', { sessionId: `s${i}` }))
    const root = writeTop(newRoot('cap'), { version: 1, items: [item('job-big', many)] })
    const rows = readAutomationRuns(root)
    check('③ 造出 250 条 run', many.length === 250, many.length)
    check(`③ 读回正好 ${AUTOMATION_MAX_ROWS} 条（上限 200）`, rows.length === 200, rows.length)
    check('③ 常量确实是 200', AUTOMATION_MAX_ROWS === 200, AUTOMATION_MAX_ROWS)
    check('③ 截的是最新的 200 条：第一条 = 最后一次运行', rows[0]?.sessionId === 's249' && rows[0]?.ts === 259_000, JSON.stringify(rows[0]))
    check('③ 第 200 条是 s50（s0..s49 被截掉）', rows[199]?.sessionId === 's50', JSON.stringify(rows[199]))

    // 跨 job 一起超限时同样取全局最新
    const root2 = writeTop(newRoot('cap2'), {
      version: 1,
      items: [
        item('j1', Array.from({ length: 150 }, (_, i) => r(i * 1_000, 'ok', { sessionId: `a${i}` }))),
        item('j2', Array.from({ length: 150 }, (_, i) => r(i * 1_000 + 500, 'ok', { sessionId: `b${i}` }))),
      ],
    })
    const merged = readAutomationRuns(root2)
    check('③ 两个 job 各 150 条也只留 200 条', merged.length === 200, merged.length)
    check('③ 全局最新在前：第一条是 b149', merged[0]?.sessionId === 'b149', JSON.stringify(merged[0]))
    check('③ 合并后仍逐条降序', merged.every((x, i) => i === 0 || merged[i - 1].ts >= x.ts), JSON.stringify(tsOf(merged).slice(0, 4)))

    check('③ limit=5 ⇒ 5 条且是最新那 5 条', readAutomationRuns(root, 5).length === 5 && readAutomationRuns(root, 5)[0].sessionId === 's249', JSON.stringify(tsOf(readAutomationRuns(root, 5))))
    check(
      '③ limit=0 / 负数 / NaN ⇒ 退回默认 200，不是空数组',
      readAutomationRuns(root, 0).length === 200 && readAutomationRuns(root, -3).length === 200 && readAutomationRuns(root, NaN).length === 200,
      readAutomationRuns(root, 0).length,
    )
  }

  // ── ④ 真包形状原样喂进来 ─────────────────────────────────────────────────
  {
    // 两个 job 各留满包自己的 50 条历史（capPluginRuns 的上限）
    const mk = (n) =>
      Array.from({ length: 50 }, (_, i) =>
        r(1_700_000_000_000 + i * 60_000, i % 3 === 0 ? 'fail' : 'ok', {
          sessionId: `sess-${n}-${i}`,
          message: i % 3 === 0 ? `第 ${i} 次失败` : undefined,
        }),
      )
    const root = writeTop(newRoot('real'), {
      version: 1,
      items: [
        item('agent-1', mk('a'), { name: '每日摘要' }),
        {
          id: 'plugin-1',
          kind: 'plugin',
          pluginSlug: 'automation',
          toolName: 'daily-brief',
          args: { n: 1 },
          schedule: { kind: 'daily', dailyAt: '09:00' },
          enabled: true,
          lastRunAt: null,
          lastStatus: 'ok',
          runs: mk('p'),
        },
      ],
    })
    const rows = readAutomationRuns(root)
    check('④ 2 个 job × 50 条 run ⇒ 100 行', rows.length === 100, rows.length)
    check('④ 逐条降序', rows.every((x, i) => i === 0 || rows[i - 1].ts >= x.ts), JSON.stringify(tsOf(rows).slice(0, 3)))
    check('④ 每行都带着能回跳的 sessionId', rows.every((x) => typeof x.sessionId === 'string' && x.sessionId.startsWith('sess-')), JSON.stringify(rows[0]))
    check('④ undefined 的 message 不落键', rows.every((x) => !('message' in x) || typeof x.message === 'string'), JSON.stringify(rows[0]))
    check('④ 读两次结果一致（纯函数、不写盘）', JSON.stringify(readAutomationRuns(root)) === JSON.stringify(rows))
    check('④ 读取不会动 pluginJobs.json 本身（只读）', readFileSyncJson(pluginJobsFilePath(root)).items?.length === 2, JSON.stringify(readFileSyncJson(pluginJobsFilePath(root))).slice(0, 80))
  }
} finally {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败，但别把红变成没有 */
    }
  }
}

function readFileSyncJson(fp) {
  return JSON.parse(readFileSync(fp, 'utf8'))
}

console.log(`\nautomationRuns.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
