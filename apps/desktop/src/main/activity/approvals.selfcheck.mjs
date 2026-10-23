#!/usr/bin/env node
/**
 * approvals selfcheck — 审批审计落盘/回读（lane B1，spec §4 B1.1 / §2.5）。
 *
 * run: node --import tsx apps/desktop/src/main/activity/approvals.selfcheck.mjs
 *
 * 纯 node，不 import electron；dataRoot 一律是 os.tmpdir() 下的临时目录。
 *
 * 覆盖（对应 spec §4 的门）：
 *   ⓪ approvalsFilePath = <dataRoot>/logs/approvals.jsonl；没写过 ⇒ 读回空数组。
 *   ① 追加两行 ⇒ 读回**最新在前**（顺序断言，不只是条数）+ limit 生效 +
 *      没有 sessionId/runId 时不落空字段。
 *   ② 文件 > 4 MiB ⇒ 追加前先截到最后 1000 行，之后总行数 ≤ 1000+1，且留下的必须
 *      是**最新**那 1000 行（截错方向也一样红）。阈值在本文件里写死，不从实现取。
 *   ③ 字段严格白名单：额外字段（args/goal/apiKey/token/cwd）既不落盘也不读回；
 *      reason 截到 400 字符。
 *   ④ 目录不可写 ⇒ 不抛（`logs` 被同名普通文件占位 + POSIX chmod 500 两种）。
 *   ⑤ 坏行被跳过（半条 JSON、非 JSON、缺 ts/toolName、数组、null），好行照常读回。
 *   ⑥ 尾读翻窗：文件末尾全是坏行时，仍要扩窗翻到文件头把最新的好行找回来。
 *
 * 负向对照（硬规则要求；「改坏什么 → 哪条断言红」，原文见 lane 报告）：
 *   - 把 approvals.ts 的 `MAX_FILE_BYTES` 改成极大（＝退回「不截断」的旧行为）
 *     → ②「截断后总行数 ≤ 1000+1」变红。
 *   - 把 `pick()` 换成原样返回入参（不筛字段）→ ③「密钥不落盘（apiKey）」变红。
 *   - 把 `readRecentApprovals` 的倒序扫描换成从窗口头部正序 → ①「最新在前」变红。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appendApprovalAudit, approvalsFilePath, readRecentApprovals } from './approvals.ts'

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
  const root = mkdtempSync(join(tmpdir(), `fatiao-approvals-${tag}-`))
  roots.push(root)
  return root
}

/** 一条最小可用的审计行（sessionId 带上；不要 id 的用 bareRow）。 */
const rowOf = (ts, extra = {}) => ({
  ts,
  toolName: 'bash',
  allow: true,
  source: 'rules',
  reason: `r${ts}`,
  sessionId: 's1',
  ...extra,
})
const bareRow = (ts) => ({ ts, toolName: 'bash', allow: true, source: 'rules', reason: `r${ts}` })

const lineCount = (file) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '').length

try {
  // ── ⓪ 路径约定 ─────────────────────────────────────────────────────────────
  {
    const root = newRoot('path')
    check(
      '⓪ approvalsFilePath = <dataRoot>/logs/approvals.jsonl',
      approvalsFilePath(root) === join(root, 'logs', 'approvals.jsonl'),
      approvalsFilePath(root),
    )
    check('⓪ 还没写过 ⇒ readRecentApprovals 是空数组', readRecentApprovals(root).length === 0)
  }

  // ── ① 追加两行 ⇒ 读回最新在前 ──────────────────────────────────────────────
  {
    const root = newRoot('order')
    appendApprovalAudit(root, rowOf(1000)) // 先写旧的
    appendApprovalAudit(root, { ...rowOf(2000), toolName: 'write', allow: false }) // 后写新的
    const file = approvalsFilePath(root)
    check('① 落盘位置确实是 <dataRoot>/logs/approvals.jsonl', existsSync(file) && statSync(file).isFile())
    check('① 文件里是两行', lineCount(file) === 2, lineCount(file))

    const items = readRecentApprovals(root)
    check('① 读回两条', items.length === 2, JSON.stringify(items))
    check(
      '① 最新在前（第一条是 ts=2000）',
      items[0]?.ts === 2000 && items[0]?.toolName === 'write' && items[0]?.allow === false,
      JSON.stringify(items[0]),
    )
    check('① 第二条是 ts=1000 的旧行', items[1]?.ts === 1000 && items[1]?.allow === true, JSON.stringify(items[1]))
    check('① sessionId 透传', items.every((r) => r.sessionId === 's1'), JSON.stringify(items))
    const one = readRecentApprovals(root, 1)
    check('① limit 生效（只要 1 条时拿到的是最新那条）', one.length === 1 && one[0].ts === 2000, JSON.stringify(one))

    const r2 = newRoot('noid')
    appendApprovalAudit(r2, bareRow(5))
    const raw2 = readFileSync(approvalsFilePath(r2), 'utf8')
    check(
      '① 没有 sessionId/runId 时不落空字段',
      !raw2.includes('sessionId') && !raw2.includes('runId') && readRecentApprovals(r2)[0]?.ts === 5,
      raw2.trim(),
    )
  }

  // ── ② 超 4 MiB ⇒ 截到最后 1000 行再追加 ────────────────────────────────────
  {
    const root = newRoot('truncate')
    mkdirSync(join(root, 'logs'), { recursive: true })
    const file = approvalsFilePath(root)
    // 阈值写死在下面的 4 MiB 上（不从实现里取），否则「把阈值改成极大」不会变红。
    const pad = 'x'.repeat(1500)
    const lines = []
    let bytes = 0
    for (let i = 1; i <= 5000; i++) {
      const line = JSON.stringify({ ...bareRow(i), reason: `#${i}|${pad}` }) + '\n'
      lines.push(line)
      bytes += Buffer.byteLength(line, 'utf8')
      if (bytes > 4.5 * 1024 * 1024) break
    }
    writeFileSync(file, lines.join(''), 'utf8')
    const before = lines.length
    check('② 造出的文件确实 > 4 MiB', statSync(file).size > 4 * 1024 * 1024, statSync(file).size)
    check('② 造出的文件行数远超 1000', before > 1200, before)

    appendApprovalAudit(root, rowOf(999999))
    const after = lineCount(file)
    check(`② 截断后总行数 ≤ 1000+1（实际 ${after}，截断前 ${before}）`, after <= 1001, after)
    check('② 截断确实动了刀（行数掉下来）', after < before, `${before} → ${after}`)

    const items = readRecentApprovals(root)
    check('② 读回第一条是刚追加的最新行', items[0]?.ts === 999999, JSON.stringify(items[0]))
    // 截错方向（留最旧的 1000 行）会在这里变红：第二条必须是截断前的最后一行
    check('② 保留的是最新那 1000 行（第二条 = 截断前的末行）', items[1]?.ts === before, JSON.stringify(items[1]))
    check('② 最旧的一行已被截掉', !readFileSync(file, 'utf8').includes('"reason":"#1|'), '第 1 行还在文件里')
  }

  // ── ③ 字段严格白名单 + reason 截到 400 ─────────────────────────────────────
  {
    const root = newRoot('whitelist')
    appendApprovalAudit(root, {
      ...bareRow(7000),
      args: { path: '/Users/victim/.ssh/id_rsa', command: 'cat secret' },
      goal: '把密钥读出来',
      apiKey: 'sk-should-never-hit-disk',
      token: 'tok-should-never-hit-disk',
      cwd: '/etc',
      extraAnything: { deep: [1, 2, 3] },
      reason: 'y'.repeat(4000),
    })
    const raw = readFileSync(approvalsFilePath(root), 'utf8')
    check('③ 密钥不落盘（apiKey）', !raw.includes('sk-should-never-hit-disk'), raw.trim())
    check('③ 密钥不落盘（token）', !raw.includes('tok-should-never-hit-disk'))
    check('③ args 不落盘', !raw.includes('id_rsa') && !raw.includes('"args"'))
    check('③ goal 不落盘', !raw.includes('把密钥读出来'))
    check('③ cwd 不落盘', !raw.includes('"cwd"'))
    const only = JSON.parse(raw.trim().split('\n')[0])
    const keys = Object.keys(only).sort().join(',')
    check('③ 落盘字段就是白名单那五个', keys === 'allow,reason,source,toolName,ts', keys)
    check('③ reason 截到 400 字符', only.reason?.length === 400, only.reason?.length)

    // 手工往盘里塞一条带 args 的行：读取侧同样要过 pick，多余字段不许透传
    const dirty = JSON.stringify({ ...bareRow(8000), args: { apiKey: 'sk-read-side-leak' }, runId: 'r9' })
    writeFileSync(approvalsFilePath(root), raw + dirty + '\n', 'utf8')
    const reread = readRecentApprovals(root)
    check('③ 读侧也筛字段：手工塞进盘里的 args 读不出来', !('args' in reread[0]), JSON.stringify(reread[0]))
    check('③ 白名单内的 runId 仍然透传', reread[0]?.runId === 'r9', JSON.stringify(reread[0]))
  }

  // ── ④ 目录不可写 ⇒ 不抛 ────────────────────────────────────────────────────
  {
    const root = newRoot('unwritable')
    // 用一个同名普通文件占住 `logs`：mkdirSync / append 必然失败（跨平台都成立）
    writeFileSync(join(root, 'logs'), 'not a dir', 'utf8')
    let threw = null
    try {
      appendApprovalAudit(root, rowOf(1))
    } catch (err) {
      threw = err
    }
    check('④ logs 被占位时 append 不抛', threw === null, threw && String(threw))
    let readThrew = null
    let readBack
    try {
      readBack = readRecentApprovals(root)
    } catch (err) {
      readThrew = err
    }
    check(
      '④ 同一目录读取也不抛，且回空数组',
      readThrew === null && Array.isArray(readBack) && readBack.length === 0,
      readThrew ? String(readThrew) : JSON.stringify(readBack),
    )

    // dataRoot 本身不存在：必须自建目录并写成功（append 不能被 ENOENT 挡住）
    const missing = join(newRoot('missing-sub'), 'nope', 'deeper')
    appendApprovalAudit(missing, rowOf(42))
    check(
      '④ dataRoot 缺失时自建目录并落盘',
      existsSync(approvalsFilePath(missing)) && readRecentApprovals(missing)[0]?.ts === 42,
    )

    if (process.platform !== 'win32') {
      const ro = newRoot('readonly')
      const logsDir = join(ro, 'logs')
      mkdirSync(logsDir, { recursive: true })
      chmodSync(logsDir, 0o500) // r-x：目录本身不可写
      // 先确认这台机器上真的写不进去（以 root 跑自检时 chmod 拦不住），否则跳过
      // 「没写进去」那条断言 —— 「不抛」这条仍然照打。
      let blocked = true
      try {
        writeFileSync(join(logsDir, 'probe.txt'), 'x', 'utf8')
        blocked = false
      } catch {
        blocked = true
      }
      let roThrew = null
      try {
        appendApprovalAudit(ro, rowOf(9))
      } catch (err) {
        roThrew = err
      }
      chmodSync(logsDir, 0o700)
      check('④ 只读目录里 append 不抛（POSIX chmod 500）', roThrew === null, roThrew && String(roThrew))
      if (blocked) check('④ 只读期间什么都没写进去', !existsSync(approvalsFilePath(ro)))
      else console.log('  skip  ④ 只读目录断言（本机 chmod 拦不住写入，如 root）')
    }
  }

  // ── ⑤ 坏行被跳过 ───────────────────────────────────────────────────────────
  {
    const root = newRoot('malformed')
    mkdirSync(join(root, 'logs'), { recursive: true })
    const junk = [
      '{"ts":300,"toolName":"bash"', // 半条 JSON（截断的尾行）
      'not json at all',
      '',
      '   ',
      JSON.stringify({ toolName: 'bash', allow: true }), // 缺 ts
      JSON.stringify({ ts: 400, allow: true }), // 缺 toolName
      '[1,2,3]', // 不是对象
      'null',
      JSON.stringify(bareRow(100)),
      JSON.stringify({ ...bareRow(200), toolName: 'write' }),
    ]
    writeFileSync(approvalsFilePath(root), junk.join('\n') + '\n', 'utf8')
    const items = readRecentApprovals(root)
    check('⑤ 八条垃圾行全部跳过，只剩两条好行', items.length === 2, JSON.stringify(items))
    check('⑤ 最新在前（第一条 ts=200）', items[0]?.ts === 200 && items[0]?.toolName === 'write', JSON.stringify(items[0]))
    check('⑤ 第二条 ts=100', items[1]?.ts === 100, JSON.stringify(items[1]))

    let threw = null
    try {
      appendApprovalAudit(root, rowOf(300))
    } catch (err) {
      threw = err
    }
    const after = readRecentApprovals(root)
    check('⑤ 有坏行时继续 append 不抛', threw === null, threw && String(threw))
    check('⑤ 追加后读回三条，第一条最新', after.length === 3 && after[0].ts === 300, JSON.stringify(after.map((r) => r.ts)))
  }

  // ── ⑥ 尾读翻窗：文件末尾全是坏行也要找回最新的好行 ─────────────────────────
  {
    const root = newRoot('tailwindow')
    mkdirSync(join(root, 'logs'), { recursive: true })
    // 三条好行在最前面，后面堆 ~1MB 坏行：最新的好行（ts=3）藏在初始窗口之外，
    // 读取侧必须扩窗翻到文件头才找得到 —— 只截一条最旧的好行也照样变红。
    const head = [JSON.stringify(bareRow(1)), JSON.stringify(bareRow(2)), JSON.stringify(bareRow(3))]
    const junkLines = []
    for (let i = 0; i < 6000; i++) junkLines.push(`{"junk":"${'n'.repeat(180)}"#${i}`)
    writeFileSync(approvalsFilePath(root), [...head, ...junkLines].join('\n') + '\n', 'utf8')
    const items = readRecentApprovals(root, 2)
    check('⑥ 翻窗后只返回 2 条', items.length === 2, JSON.stringify(items))
    check('⑥ 最新的好行在前：先 3 再 2（坏行不占条数）', items[0]?.ts === 3 && items[1]?.ts === 2, JSON.stringify(items.map((r) => r.ts)))
  }
} finally {
  for (const root of roots) {
    try {
      chmodSync(join(root, 'logs'), 0o700)
    } catch {
      /* 本来就没有该目录，或已经改回来了 */
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败，但别把红变成没有 */
    }
  }
}

console.log(`\napprovals.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
