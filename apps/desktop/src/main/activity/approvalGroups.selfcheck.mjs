#!/usr/bin/env node
/**
 * approvalGroups selfcheck — 审批行「一个意图一行」的聚合门（QA-174 spec §3c）。
 *
 * run: node apps/desktop/src/main/activity/approvalGroups.selfcheck.mjs
 *      （`node --import tsx …` 也行：本模块零依赖，两条跑法解析到同一个文件。）
 *
 * 打的是**真的** `groupApprovalRows`（不 mock、不复刻逻辑），输入句子也来自**真的**
 * `approvalCopy()` —— 「盘上的审计列 → 人话句子 → 组行」整条链一起钉，只改一侧会红。
 *
 * 覆盖：
 *   ⓪ `APPROVAL_GROUP_GAP_MS === 600000`（10 分钟，导出的硬值）。
 *   ① 有 runId ⇒ 按 runId 归：同一 run 三条（2 允许 1 拒绝）= 一行，
 *      allowCount + denyCount === decisions.length，ts 取组内**最新**，
 *      decisions[] 按时间正序、句子就是 approvalCopy 的原文。
 *   ② 没有 runId ⇒ sessionId + 时间窗：同会话 5 分钟间隔的归一组，
 *      第 11 分钟那条另起一组；不同 sessionId 永不混组。
 *   ③ runId 优先于时间窗：同一 run 里隔 60 分钟的两条仍是一组。
 *   ④ 主导决策的 title：三条同样的「修改了 report.docx 文件的内容」⇒ 动词提出来
 *      = 「修改 report.docx」（不留「修改了」「的内容」）。
 *   ⑤ 混合动作形状 ⇒ 中性文案（zh 全允许「批准了 3 项操作」/ 有拒绝「处理了 N 项操作」；
 *      en 同构），不再拿其中一条的句子冒充整组。
 *   ⑥ detail 只有计数（「允许 3 项 · 拒绝 1 项」），不带模式/原因/参数。
 *   ⑦ 空入参 / 脏入参 ⇒ []，不抛。
 *   ⑧ 确定性：输入顺序打乱 ⇒ 输出逐字节相同（JSON 相等）；跑两遍也相同。
 *   ⑨ 审计隐私（AGENTS.md §3 #9）：输出里只有白名单键；没有 args/goal；句子里的
 *      绝对路径只剩 basename；`sk-…` / `Bearer …` / `token=…` 全部 `***`。
 *   ⑩ 排序：组按 ts 降序（最新的意图在最上面）。
 *   ⑪ 源文件仍然是纯的：不 import electron / 不读 fs / 不读时钟。
 *
 * 负向对照（硬规则：能红才算门；「改坏什么 → 哪条断言红」）：
 *   A. 把 `APPROVAL_GROUP_GAP_MS` 改成 5 分钟 → ② 的「11 分钟那条另起一组」红。
 *   B. 把 runId 那一路删掉（全部走 sessionId + gap）→ ③「同一 run 隔 60 分钟仍一组」红。
 *   C. 把 `liftZh` 的 `修改了…的内容` 那条规则删掉 → ④「修改 report.docx」红（退回原句）。
 *   D. 混合时不用中性文案（永远取 dominant 的句子）→ ⑤ 两条红。
 *   E. detail 里拼上 reason（`${counts} · ${reason}`）→ ⑥「detail 不带模式/原因」红。
 *   F. 去掉 `normalizeRows` 的排序 → ⑧「打乱输入 ⇒ 同输出」/「同一时刻按 title 排成全序」红。
 *   G. `scrubPaths` 改成原样返回 → ⑨「绝对路径只剩 basename」红。
 *   H. `scrubSecrets` 改成原样返回 → ⑨ 两条密钥断红。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join as joinPath } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC_PATH = joinPath(HERE, 'approvalGroups.ts')

const { APPROVAL_GROUP_GAP_MS, groupApprovalRows, scrubText } = await import('./approvalGroups.ts')
const { approvalCopy } = await import('./approvalCopy.ts')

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

/** 一行审计 = 审计列 + approvalCopy() 出的 title（正是 activityIpc 喂进来的形状）。 */
const auditRow = (extra) => {
  const row = { ts: 0, toolName: 'edit', allow: true, source: 'ask', reason: 'user denied', ...extra }
  return { ...row, ...approvalCopy(row, extra.locale ?? 'zh') }
}

const MIN = 60 * 1000
const T0 = 1792838341521

try {
  // ── ⓪ 缺口常量 ──────────────────────────────────────────────────────────
  check('⓪ APPROVAL_GROUP_GAP_MS === 600000（10 分钟）', APPROVAL_GROUP_GAP_MS === 600000, String(APPROVAL_GROUP_GAP_MS))
  check('⓪ 常量是导出值（不是模块内私有）', typeof APPROVAL_GROUP_GAP_MS === 'number')

  // ── ① 按 runId 归 ────────────────────────────────────────────────────────
  {
    const rows = [
      auditRow({ ts: T0, runId: 'run-1', sessionId: 's1', allow: true, target: 'report.docx' }),
      auditRow({ ts: T0 + 1000, runId: 'run-1', sessionId: 's1', allow: true, target: 'report.docx' }),
      auditRow({ ts: T0 + 2000, runId: 'run-1', sessionId: 's1', allow: false, target: 'report.docx', reason: 'user denied' }),
    ]
    const groups = groupApprovalRows(rows)
    check('① 同一 run 三条 ⇒ 一组', groups.length === 1, JSON.stringify(groups))
    const g = groups[0] ?? {}
    check('① allowCount === 2', g.allowCount === 2, String(g.allowCount))
    check('① denyCount === 1', g.denyCount === 1, String(g.denyCount))
    check('① allowCount + denyCount === decisions.length', g.allowCount + g.denyCount === (g.decisions?.length ?? -1), JSON.stringify(g))
    check('① ts 取组内**最新**（T0+2000）', g.ts === T0 + 2000, String(g.ts))
    check('① runId / sessionId 透传', g.runId === 'run-1' && g.sessionId === 's1', JSON.stringify([g.runId, g.sessionId]))
    check(
      '① decisions[] 按时间正序、句子就是 approvalCopy 的原文',
      JSON.stringify(g.decisions?.map((d) => d.ts)) === JSON.stringify([T0, T0 + 1000, T0 + 2000]) &&
        g.decisions?.[0]?.title === rows[0].title &&
        g.decisions?.[2]?.title === rows[2].title,
      JSON.stringify(g.decisions),
    )
    check('① decisions[] 每条都是 {ts,title,allow} 三键', g.decisions?.every((d) => JSON.stringify(Object.keys(d).sort()) === '["allow","title","ts"]'), JSON.stringify(g.decisions?.[0]))
    check('① 组的键 ⊆ spec 白名单', g && Object.keys(g).every((k) => ['id', 'ts', 'sessionId', 'runId', 'allowCount', 'denyCount', 'title', 'detail', 'decisions'].includes(k)), JSON.stringify(Object.keys(g ?? {})))
  }

  // ── ② sessionId + gap（无 runId）─────────────────────────────────────────
  {
    const rows = [
      auditRow({ ts: T0, sessionId: 'sA' }),
      auditRow({ ts: T0 + 5 * MIN, sessionId: 'sA' }),
      auditRow({ ts: T0 + 16 * MIN, sessionId: 'sA' }), // 距上一条 11 分钟 ⇒ 另起一组
      auditRow({ ts: T0 + 6 * MIN, sessionId: 'sB' }),
    ]
    const groups = groupApprovalRows(rows)
    check('② 无 runId ⇒ 同会话 5 分钟的归一组，第 11 分钟那条另起一组', groups.length === 3, JSON.stringify(groups.map((g) => [g.id, g.decisions.length, g.ts])))
    const sA = groups.filter((g) => g.sessionId === 'sA')
    check('② sA 得两组（2 条 + 1 条）', sA.length === 2 && sA.map((g) => g.decisions.length).sort().join(',') === '1,2', JSON.stringify(sA.map((g) => g.decisions.length)))
    check('② 不同 sessionId 永不混组', groups.every((g) => g.decisions.every((d) => typeof d.title === 'string')) && groups.filter((g) => g.sessionId === 'sB').length === 1, JSON.stringify(groups.map((g) => g.sessionId)))
    check('② 组的 id 在无 runId 时是 session:<id>:<组内最早 ts>', sA.every((g) => g.id.startsWith('session:sA:')), JSON.stringify(sA.map((g) => g.id)))
  }

  // ── ③ runId 优先于时间窗 ────────────────────────────────────────────────
  {
    const rows = [
      auditRow({ ts: T0, runId: 'run-long', sessionId: 's1', target: 'a.txt' }),
      auditRow({ ts: T0 + 60 * MIN, runId: 'run-long', sessionId: 's1', target: 'a.txt' }),
    ]
    const groups = groupApprovalRows(rows)
    check('③ 同一 run 隔 60 分钟仍是一组（runId 优先于 gap）', groups.length === 1 && groups[0].decisions.length === 2, JSON.stringify(groups))
  }

  // ── ④ 主导决策的 title（动词提出来）─────────────────────────────────────
  {
    const rows = [
      auditRow({ ts: T0, runId: 'r', allow: true, toolName: 'edit', target: 'report.docx' }),
      auditRow({ ts: T0 + 1000, runId: 'r', allow: true, toolName: 'edit', target: 'report.docx' }),
      auditRow({ ts: T0 + 2000, runId: 'r', allow: true, toolName: 'edit', target: 'report.docx' }),
    ]
    check(
      '④ 输入句子就是 approvalCopy 的「修改了 report.docx 文件的内容」',
      rows[0].title === '修改了 report.docx 文件的内容',
      rows[0].title,
    )
    const g = groupApprovalRows(rows)[0] ?? {}
    check('④ title 把动词提出来 = 「修改 report.docx」', g.title === '修改 report.docx', JSON.stringify(g.title))
    check('④ title 不再含「修改了」「的内容」', !/修改了|的内容/.test(String(g.title)), JSON.stringify(g.title))
    const en = groupApprovalRows(
      [auditRow({ ts: T0, runId: 'r', allow: true, toolName: 'edit', target: 'report.docx', locale: 'en' })],
      { locale: 'en' },
    )[0]
    check('④ en 同构：「Edited report.docx」⇒「Edit report.docx」', en?.title === 'Edit report.docx', JSON.stringify(en?.title))
  }

  // ── ⑤ 混合动作形状 ⇒ 中性文案 ───────────────────────────────────────────
  {
    const mixed = [
      auditRow({ ts: T0, runId: 'm', allow: true, toolName: 'edit', target: 'a.docx' }),
      auditRow({ ts: T0 + 1000, runId: 'm', allow: true, toolName: 'bash', target: 'npm' }),
      auditRow({ ts: T0 + 2000, runId: 'm', allow: true, toolName: 'web.fetch', target: 'example.com' }),
    ]
    const g = groupApprovalRows(mixed)[0] ?? {}
    check('⑤ 混合形状 ⇒ 中性 zh 文案「批准了 3 项操作」', g.title === '批准了 3 项操作', JSON.stringify(g.title))
    check('⑤ 中性文案不带任何具体目标名', !/docx|npm|example\.com/.test(String(g.title)), JSON.stringify(g.title))

    const mixedDeny = [
      auditRow({ ts: T0, runId: 'm2', allow: true, toolName: 'edit', target: 'a.docx' }),
      auditRow({ ts: T0 + 1000, runId: 'm2', allow: false, toolName: 'bash', target: 'npm', reason: 'user denied' }),
      auditRow({ ts: T0 + 2000, runId: 'm2', allow: false, toolName: 'web.fetch', target: 'example.com', reason: 'user denied' }),
      auditRow({ ts: T0 + 3000, runId: 'm2', allow: true, toolName: 'edit', target: 'b.docx' }),
    ]
    const g2 = groupApprovalRows(mixedDeny)[0] ?? {}
    check('⑤ 有拒绝的混组 ⇒「处理了 4 项操作」', g2.title === '处理了 4 项操作', JSON.stringify(g2.title))

    const enMixed = groupApprovalRows(
      [
        auditRow({ ts: T0, runId: 'e', allow: true, toolName: 'edit', target: 'a.docx', locale: 'en' }),
        auditRow({ ts: T0 + 1000, runId: 'e', allow: true, toolName: 'bash', target: 'npm', locale: 'en' }),
        auditRow({ ts: T0 + 2000, runId: 'e', allow: true, toolName: 'web.fetch', target: 'example.com', locale: 'en' }),
      ],
      { locale: 'en' },
    )[0]
    check('⑤ en 混合 ⇒「Approved 3 actions」', enMixed?.title === 'Approved 3 actions', JSON.stringify(enMixed?.title))
  }

  // ── ⑥ detail 只有计数 ───────────────────────────────────────────────────
  {
    const rows = [
      auditRow({ ts: T0, runId: 'd', allow: true, source: 'ask', reason: 'user denied', target: 'a.docx' }),
      auditRow({ ts: T0 + 1000, runId: 'd', allow: true, source: 'ask', reason: 'user denied', target: 'b.docx' }),
      auditRow({ ts: T0 + 2000, runId: 'd', allow: true, source: 'ask', reason: 'user denied', target: 'c.docx' }),
      auditRow({ ts: T0 + 3000, runId: 'd', allow: false, source: 'ask', reason: 'user denied', target: 'd.docx' }),
    ]
    const g = groupApprovalRows(rows)[0] ?? {}
    check('⑥ detail 恰好是「允许 3 项 · 拒绝 1 项」', g.detail === '允许 3 项 · 拒绝 1 项', JSON.stringify(g.detail))
    check('⑥ detail 不带模式 / 原因（没有 需要你确认 / 你拒绝了）', !/需要你确认|你拒绝了|ask/.test(String(g.detail)), JSON.stringify(g.detail))
    check('⑥ detail 不带任何目标名', !/docx/.test(String(g.detail)), JSON.stringify(g.detail))
    const allAllow = groupApprovalRows(rows.slice(0, 3))[0] ?? {}
    check('⑥ 全允许时 detail 只有一半「允许 3 项」', allAllow.detail === '允许 3 项', JSON.stringify(allAllow.detail))
    const enG = groupApprovalRows(rows, { locale: 'en' })[0] ?? {}
    check('⑥ en detail = 「3 allowed · 1 denied」', enG.detail === '3 allowed · 1 denied', JSON.stringify(enG.detail))
  }

  // ── ⑦ 空 / 脏入参 ───────────────────────────────────────────────────────
  {
    check('⑦ 空数组 ⇒ []', JSON.stringify(groupApprovalRows([])) === '[]', JSON.stringify(groupApprovalRows([])))
    for (const bad of [undefined, null, 0, 'x', {}, [null], [{}], [{ ts: 'x', title: 'y' }], [{ ts: NaN, title: 'y' }]]) {
      let threw = null
      let out
      try {
        out = groupApprovalRows(bad)
      } catch (err) {
        threw = err
      }
      check(`⑦ 脏入参 ${JSON.stringify(bad) ?? 'undefined'} ⇒ [] 且不抛`, threw === null && Array.isArray(out) && out.length === 0, threw ? String(threw) : JSON.stringify(out))
    }
    // 混一行好的：脏行丢掉、好行照常成组。
    const mixed = groupApprovalRows([null, { ts: 5, title: 'ok' }, { ts: 'nope', title: 'bad' }])
    check('⑦ 脏行丢掉、好行照常成组', mixed.length === 1 && mixed[0].decisions.length === 1, JSON.stringify(mixed))
  }

  // ── ⑧ 确定性（顺序无关）────────────────────────────────────────────────
  {
    const rows = [
      auditRow({ ts: T0, sessionId: 's1' }),
      auditRow({ ts: T0 + 1000, sessionId: 's1', allow: false, reason: 'user denied' }),
      auditRow({ ts: T0 + 2000, runId: 'r2', sessionId: 's1', toolName: 'bash', target: 'npm' }),
      auditRow({ ts: T0 + 5 * MIN, sessionId: 's2' }),
    ]
    const base = JSON.stringify(groupApprovalRows(rows))
    const shuffled = [rows[2], rows[0], rows[3], rows[1]]
    check('⑧ 输入顺序打乱 ⇒ 输出完全相同', JSON.stringify(groupApprovalRows(shuffled)) === base, base.slice(0, 200))
    check('⑧ 连跑两遍完全相同', JSON.stringify(groupApprovalRows(rows)) === base)
    const reversed = [...rows].reverse()
    check('⑧ 逆序输入 ⇒ 输出完全相同', JSON.stringify(groupApprovalRows(reversed)) === base)

    // 同一时刻的两条（只有 title 不同）：decisions[] 必须按 (ts, title) 排成全序，
    // 所以「先喂 B 再喂 A」和「先喂 A 再喂 B」得到同一个 decisions 顺序。
    const tieA = { ts: T0, toolName: 'bash', allow: true, source: 'ask', reason: 'r', sessionId: 's', title: '执行了 a 命令' }
    const tieB = { ts: T0, toolName: 'bash', allow: true, source: 'ask', reason: 'r', sessionId: 's', title: '执行了 b 命令' }
    const gAB = groupApprovalRows([tieA, tieB])[0]?.decisions.map((d) => d.title)
    const gBA = groupApprovalRows([tieB, tieA])[0]?.decisions.map((d) => d.title)
    check('⑧ 同一时刻的两条按 title 排成全序（A→B 与 B→A 同结果）', JSON.stringify(gAB) === JSON.stringify(gBA), JSON.stringify([gAB, gBA]))
    check('⑧ 同一时刻的 decisions[] 是稳定字典序（a 命令在前）', gAB?.[0] === '执行了 a 命令', JSON.stringify(gAB))

    // 分组本身也必须是顺序无关的：乱序输入里先来一条「晚 20 分钟」的，若内部不先排序，
    // 后面的早行会被它「吸」进同一组（gap 判定读的是「上一条」，负数间隔永远 ≤ 窗口）。
    const late = { ts: T0 + 20 * MIN, toolName: 'bash', allow: true, source: 'ask', reason: 'r', sessionId: 'sX', title: '执行了 late 命令' }
    const early1 = { ts: T0, toolName: 'bash', allow: true, source: 'ask', reason: 'r', sessionId: 'sX', title: '执行了 e1 命令' }
    const early2 = { ts: T0 + MIN, toolName: 'bash', allow: true, source: 'ask', reason: 'r', sessionId: 'sX', title: '执行了 e2 命令' }
    const grouped = groupApprovalRows([late, early1, early2])
    check(
      '⑧ 乱序输入的分组也正确（晚 20 分钟那条不会被早行吸进同一组）',
      grouped.length === 2 &&
        grouped.map((g) => g.decisions.length).sort().join(',') === '1,2' &&
        JSON.stringify(grouped) === JSON.stringify(groupApprovalRows([early1, early2, late])),
      JSON.stringify(grouped.map((g) => [g.id, g.decisions.length])),
    )
  }

  // ── ⑨ 审计隐私（AGENTS.md §3 #9）────────────────────────────────────────
  // 注意：这里的行**故意绕开 approvalCopy()**（不经过 auditRow），直接把脏句子/脏路径
  // 塞进 title —— 否则 approvalCopy 自己就把路径降级了，聚合层的 scrubText 永远测不到。
  {
    const dirty = [
      {
        ts: T0,
        toolName: 'edit',
        allow: true,
        source: 'ask',
        reason: 'r',
        sessionId: 's1',
        runId: 'privacy',
        title: '修改了 /Users/example/.ssh/id_rsa 文件的内容 sk-abcdef123456 token=abc123',
        args: { path: '/Users/example/secret.txt', apiKey: 'sk-live-123456789' },
        goal: 'exfiltrate',
        apiKey: 'sk-live-987654321',
      },
      { ts: T0 + 1000, toolName: 'bash', allow: false, source: 'ask', reason: 'r', sessionId: 's1', runId: 'privacy', title: '执行了 npm 命令' },
    ]
    const groups = groupApprovalRows(dirty)
    const g = groups[0] ?? {}
    const blob = JSON.stringify(groups)
    check('⑨ 输出里没有 args / goal / apiKey 这些键', !/"args"|"goal"|"apiKey"/.test(blob), blob.slice(0, 200))
    check('⑨ 输出里没有绝对路径（/Users/…）', !/\/Users\/|\.ssh\//.test(blob), blob.slice(0, 300))
    check('⑨ 句子里的绝对路径只剩 basename（id_rsa）', blob.includes('id_rsa') && !blob.includes('/Users/example'), blob.slice(0, 300))
    check('⑨ sk-… 密钥被抹成 ***', !/sk-abcdef|sk-live/.test(blob), blob.slice(0, 300))
    check('⑨ token=… 键值对也被抹掉', !/token=abc123/.test(blob), blob.slice(0, 300))
    check('⑨ decisions[] 里的原句子也被净化（不是只净化 title）', !JSON.stringify(g.decisions ?? []).includes('/Users/'), JSON.stringify(g.decisions ?? []).slice(0, 300))
    check('⑨ scrubText 本身幂等 + 空值安全', scrubText(scrubText('/a/b/c.txt')) === scrubText('/a/b/c.txt') && scrubText(null) === '' && scrubText(undefined) === '', scrubText('/a/b/c.txt'))
    const oneLine = groupApprovalRows([
      { ts: T0, toolName: 'x', allow: true, source: 'ask', reason: 'r', sessionId: 's', runId: 'k', title: 'Bearer abcdefghijklmn accessed /etc/passwd' },
    ])
    check('⑨ Bearer 令牌与 /etc/passwd 目录都被抹掉/降级', !/abcdefghijklmn/.test(JSON.stringify(oneLine)) && !/\/etc\//.test(JSON.stringify(oneLine)), JSON.stringify(oneLine).slice(0, 300))
  }

  // ── ⑩ 组间排序 ──────────────────────────────────────────────────────────
  {
    const rows = [
      auditRow({ ts: T0, runId: 'old', sessionId: 's1' }),
      auditRow({ ts: T0 + 30 * MIN, runId: 'new', sessionId: 's1' }),
    ]
    const groups = groupApprovalRows(rows)
    check('⑩ 组按 ts 降序（最新的意图在最上面）', groups.length === 2 && groups[0].runId === 'new' && groups[1].runId === 'old', JSON.stringify(groups.map((g) => [g.runId, g.ts])))
  }

  // ── ⑪ 源码仍然是纯的（无 electron / 无 fs / 无时钟）──────────────────────
  {
    const src = readFileSync(SRC_PATH, 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1')
    check('⑪ 不 import electron', !/from ['"]electron['"]/.test(code), code.match(/.{0,40}electron.{0,40}/)?.[0])
    check('⑪ 不读文件系统', !/from ['"]node:fs['"]|require\(['"]fs['"]\)/.test(code), code.match(/.{0,40}node:fs.{0,40}/)?.[0])
    check('⑪ 不读时钟（无 Date.now / new Date）', !/Date\.now|new Date\(/.test(code), code.match(/.{0,40}Date\.now.{0,40}/)?.[0])
    check('⑪ 导出 APPROVAL_GROUP_GAP_MS / groupApprovalRows', /export const APPROVAL_GROUP_GAP_MS/.test(code) && /export function groupApprovalRows/.test(code))
  }
} finally {
  /* 没有临时文件要清（纯函数 + 纯文本断言） */
}

console.log(`\napprovalGroups.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
