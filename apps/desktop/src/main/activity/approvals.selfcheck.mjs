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
 *      reason 截到 400 字符。wave3 #228 B1：白名单新增的两个列 `callerSlug` /
 *      `approvals` 落盘 + 读回；形状不对的 callerSlug（对象 / 路径 / 非法字符）
 *      和 `approvals` 的第三个值（'yolo'）写侧读侧都不落键。
 *   ④ 目录不可写 ⇒ 不抛（`logs` 被同名普通文件占位 + POSIX chmod 500 两种）。
 *   ⑤ 坏行被跳过（半条 JSON、非 JSON、缺 ts/toolName、数组、null），好行照常读回。
 *   ⑥ 尾读翻窗：文件末尾全是坏行时，仍要扩窗翻到文件头把最新的好行找回来。
 *   ⑦ lane D：审计行新增的派生字段 `target`（spec §4 Lane D-1）—— 只留 basename
 *      （绝对/相对路径的目录部分丢掉）、命中密钥词整段 `***`、截到 80 字符、空值不落键；
 *      写侧和读侧都过同一个 `sanitizeAuditTarget`（手工塞进盘里的路径原文也读不出来）。
 *   ⑧ wave2 / lane R1 端到端：打包后量到的两行（edit+report.docx / bash+npm）落盘、读回、
 *      再过一遍 approvalCopy() —— 最终 zh 句子必须是「修改了 report.docx 文件的内容」/
 *      「需要你确认 · 你拒绝了」和「执行了 npm 命令」/「需要你确认 · 允许」。这一条把
 *      「盘上的字段」和「用户看到的人话」连起来钉住（只改单侧会红）。
 *
 * 负向对照（硬规则要求；「改坏什么 → 哪条断言红」，原文见 lane 报告）：
 *   - 把 approvals.ts 的 `MAX_FILE_BYTES` 改成极大（＝退回「不截断」的旧行为）
 *     → ②「截断后总行数 ≤ 1000+1」变红。
 *   - 把 `pick()` 换成原样返回入参（不筛字段）→ ③「密钥不落盘（apiKey）」变红。
 *   - 把 `readRecentApprovals` 的倒序扫描换成从窗口头部正序 → ①「最新在前」变红。
 *   - 把 `sanitizeAuditTarget` 的 `SECRET_TARGET_RE` 判定删掉 → ⑦「密钥样 target 脱敏成 ***」变红。
 *   - 把 `clip(leaf, APPROVALS_TARGET_MAX_CHARS)` 换成 `leaf`（不截）→ ⑦「80 字符截断」变红。
 *   - 把 `pick()` 的 `sanitizeAuditCallerSlug` 换成 `asText`（不验 slug 形状、不截）
 *     → ③「路径形状的 callerSlug 不落键」+「带空格的 callerSlug 不落键」+
 *     「超长 callerSlug 截到 64 字符」三条变红（实测：仍绿的是「对象不落键」，因为
 *     `asText` 对非字符串本来就不返回内容）。
 *   - 把 `pick()` 里 approvals 的 `APPROVALS_MODES.includes(...)` 判定换成
 *     `typeof === 'string'` → ③「第三个模式值 'yolo' 不落键」变红（实测）。
 *   - 把 `split(/[\\/]/)` 的 basename 取值换成整串 `flat` → ⑦「只留 basename」两条变红。
 *   - 把 `pick()` 里 `if (target) out.target = target` 改成无条件赋值 → ⑦「没有 target 不落键」变红。
 *   - ⑧ 的负向对照：把 approvalCopy 文件家族的 `{file}` 占位符删掉 → 「修改了 report.docx
 *     文件的内容」红；把 `SOURCE_LABELS.ask` 删掉 → 「需要你确认 · 你拒绝了」红
 *     （变成 title-case 的 'Ask · …'）；把 `REASON_LABELS['userdenied']` 删掉 → 同上红；
 *     把 `sanitizeAuditTarget` 的 basename 取值改回整串 → ⑧ 的「盘上没有目录」+ 句子断言红。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { approvalCopy } from './approvalCopy.ts'
import {
  APPROVALS_CALLER_SLUG_MAX_CHARS,
  APPROVALS_TARGET_MAX_CHARS,
  appendApprovalAudit,
  approvalsFilePath,
  readRecentApprovals,
  sanitizeAuditCallerSlug,
  sanitizeAuditTarget,
} from './approvals.ts'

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
    // wave3 #228 B1：白名单从五列变成七列，但新两列是**条件落盘**的 —— 没有
    // callerSlug / 审批模式的行仍然只有五列（下面是那一条），带上下文的行才有七列
    // （再下面那几条）。两条一起钉住「白名单多了两列」+「不多写空占位」。
    check('③ 没有 callerSlug / approvals 的行仍是白名单五列', keys === 'allow,reason,source,toolName,ts', keys)
    check('③ reason 截到 400 字符', only.reason?.length === 400, only.reason?.length)

    // wave3 #228 B1 — 带 run 上下文的行：五列 + callerSlug + approvals，且其它
    // 顺手字段（args / goal / cwd）照旧一个都不落。
    const ctxRoot = newRoot('audit-context')
    appendApprovalAudit(ctxRoot, {
      ...bareRow(7100),
      callerSlug: 'proactive',
      approvals: 'auto',
      args: { path: '/Users/victim/.ssh/id_rsa', command: 'cat secret' },
      goal: '把密钥读出来',
      cwd: '/etc',
    })
    const ctxRaw = readFileSync(approvalsFilePath(ctxRoot), 'utf8')
    check('③ B1：callerSlug 落盘（包 slug 原样）', ctxRaw.includes('"callerSlug":"proactive"'), ctxRaw.trim())
    check('③ B1：approvals 落盘（那次 run 的审批模式）', ctxRaw.includes('"approvals":"auto"'), ctxRaw.trim())
    check(
      '③ B1：新列不带来 args/goal/cwd 泄漏',
      !ctxRaw.includes('id_rsa') && !ctxRaw.includes('"args"') && !ctxRaw.includes('把密钥读出来') && !ctxRaw.includes('"cwd"'),
      ctxRaw.trim(),
    )
    const ctxRow = JSON.parse(ctxRaw.trim().split('\n')[0])
    const ctxKeys = Object.keys(ctxRow).sort().join(',')
    check('③ B1：带上下文的行键集 = 五列 + callerSlug + approvals', ctxKeys === 'allow,approvals,callerSlug,reason,source,toolName,ts', ctxKeys)
    const ctxBack = readRecentApprovals(ctxRoot)[0]
    check(
      '③ B1：callerSlug / approvals 写盘后 round-trip 读回',
      ctxBack?.callerSlug === 'proactive' && ctxBack?.approvals === 'auto',
      JSON.stringify(ctxBack),
    )

    // skip run: 同样的行形状，approvals:'skip'（调用方选择的模式，配合 source:'yolo'）。
    const skipRoot = newRoot('audit-skip')
    appendApprovalAudit(skipRoot, { ...bareRow(7101), callerSlug: 'proactive', approvals: 'skip' })
    const skipBack = readRecentApprovals(skipRoot)[0]
    check(
      '③ B1：approvals 的另一个值 skip 也落盘并读回',
      skipBack?.approvals === 'skip' && skipBack?.callerSlug === 'proactive',
      JSON.stringify(skipBack),
    )

    // 手工塞进盘里的「callerSlug 形状」垃圾：对象 / 路径 / 带空格 / 非字符串 /
    // 第三个模式值（'yolo'）。写侧读侧都不许落键，也不许炸。
    const junkRoot = newRoot('audit-caller-junk')
    mkdirSync(join(junkRoot, 'logs'), { recursive: true })
    writeFileSync(
      approvalsFilePath(junkRoot),
      [
        JSON.stringify({ ...bareRow(7200), callerSlug: { slug: 'proactive' } }),
        JSON.stringify({ ...bareRow(7201), callerSlug: '/Users/victim/.ssh/id_rsa' }),
        JSON.stringify({ ...bareRow(7202), callerSlug: 'has space in it' }),
        JSON.stringify({ ...bareRow(7300), callerSlug: 42, approvals: 'yolo' }),
        JSON.stringify({ ...bareRow(7301), callerSlug: 'agents', approvals: 'skip' }),
        JSON.stringify({ ...bareRow(7302), callerSlug: 'a'.repeat(300) }),
      ].join('\n') + '\n',
      'utf8',
    )
    const junkBack = readRecentApprovals(junkRoot)
    const junkByTs = new Map(junkBack.map((r) => [r.ts, r]))
    check('③ B1 读侧：六条脏行一条都不许丢（坏字段只是不落键，不是坏行）', junkBack.length === 6, JSON.stringify(junkBack.map((r) => r.ts)))
    check(
      '③ B1 读侧：对象形状的 callerSlug 不落键',
      !('callerSlug' in junkByTs.get(7200)),
      JSON.stringify(junkByTs.get(7200)),
    )
    check(
      '③ B1 读侧：路径形状的 callerSlug 不落键',
      !('callerSlug' in junkByTs.get(7201)) && !JSON.stringify(junkByTs.get(7201)).includes('Users'),
      JSON.stringify(junkByTs.get(7201)),
    )
    check(
      '③ B1 读侧：带空格的 callerSlug 不落键',
      !('callerSlug' in junkByTs.get(7202)),
      JSON.stringify(junkByTs.get(7202)),
    )
    check(
      "③ B1 读侧：非字符串 callerSlug 不落键，第三个模式值 'yolo' 也不落键",
      !('callerSlug' in junkByTs.get(7300)) && !('approvals' in junkByTs.get(7300)),
      JSON.stringify(junkByTs.get(7300)),
    )
    check(
      '③ B1 读侧：合法的 callerSlug + skip 照常透传',
      junkByTs.get(7301)?.callerSlug === 'agents' && junkByTs.get(7301)?.approvals === 'skip',
      JSON.stringify(junkByTs.get(7301)),
    )
    check(
      '③ B1 读侧：超长 callerSlug 截到 64 字符',
      junkByTs.get(7302)?.callerSlug?.length === APPROVALS_CALLER_SLUG_MAX_CHARS,
      junkByTs.get(7302)?.callerSlug?.length,
    )

    // 纯函数层（callerSlug 的唯一净化点）：形状 / 非字符串 / 修剪 / 截断。
    check(
      '③ B1 纯函数：合法 slug 原样返回，不合法形状 ⇒ 空串（调用侧据此不落键）',
      sanitizeAuditCallerSlug('proactive') === 'proactive' &&
        sanitizeAuditCallerSlug('  agents  ') === 'agents' &&
        sanitizeAuditCallerSlug('/Users/victim/.ssh/id_rsa') === '' &&
        sanitizeAuditCallerSlug('has space') === '' &&
        sanitizeAuditCallerSlug(undefined) === '' &&
        sanitizeAuditCallerSlug(null) === '' &&
        sanitizeAuditCallerSlug(42) === '' &&
        sanitizeAuditCallerSlug({ slug: 'proactive' }) === '' &&
        sanitizeAuditCallerSlug('   ') === '',
      JSON.stringify([
        sanitizeAuditCallerSlug('proactive'),
        sanitizeAuditCallerSlug('/Users/victim/.ssh/id_rsa'),
        sanitizeAuditCallerSlug(42),
        sanitizeAuditCallerSlug({ slug: 'proactive' }),
      ]),
    )
    check(
      '③ B1 纯函数：超长 slug 截到 64 字符',
      sanitizeAuditCallerSlug('a'.repeat(300)).length === APPROVALS_CALLER_SLUG_MAX_CHARS,
      sanitizeAuditCallerSlug('a'.repeat(300)).length,
    )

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
  // ── ⑦ lane D：派生字段 target（basename / 脱敏 / 80 字符）───────────────────
  {
    // 常量本身先钉死（spec 写的是 ≤80 字符）。
    check('⑦ APPROVALS_TARGET_MAX_CHARS = 80', APPROVALS_TARGET_MAX_CHARS === 80, APPROVALS_TARGET_MAX_CHARS)

    // 纯函数：绝对路径 / 相对路径只留 basename
    check('⑦ POSIX 绝对路径只留 basename', sanitizeAuditTarget('/Users/victim/.ssh/id_rsa') === 'id_rsa', sanitizeAuditTarget('/Users/victim/.ssh/id_rsa'))
    check('⑦ Windows 路径只留 basename', sanitizeAuditTarget('C:\\Users\\a\\report.docx') === 'report.docx', sanitizeAuditTarget('C:\\Users\\a\\report.docx'))
    check('⑦ 相对路径也只留文件名', sanitizeAuditTarget('notes/sub/a.txt') === 'a.txt', sanitizeAuditTarget('notes/sub/a.txt'))
    // 密钥样 target 整段打码（哪怕 basename 本身没露路径）
    check('⑦ 密钥样 target ⇒ ***', sanitizeAuditTarget('sk-live-token') === '***', sanitizeAuditTarget('sk-live-token'))
    check('⑦ 名字里带 key/secret/password 也 ⇒ ***', ['api-key.txt', 'client-secret.json', 'server.password']
      .every((v) => sanitizeAuditTarget(v) === '***'), ['api-key.txt', 'client-secret.json', 'server.password'].map((v) => sanitizeAuditTarget(v)))
    // 80 字符截断 + 空白压平 + 空值
    check('⑦ 超长 target 截到 80 字符', sanitizeAuditTarget('a'.repeat(300)).length === 80, sanitizeAuditTarget('a'.repeat(300)).length)
    check('⑦ 空白/换行压平成一行', sanitizeAuditTarget('  a\n\tb  ') === 'a b', JSON.stringify(sanitizeAuditTarget('  a\n\tb  ')))
    check('⑦ 非字符串 / 空串 ⇒ 空串（调用侧据此不落键）',
      sanitizeAuditTarget(undefined) === '' && sanitizeAuditTarget(null) === '' && sanitizeAuditTarget(42) === '' && sanitizeAuditTarget({}) === '' && sanitizeAuditTarget('   ') === '',
      JSON.stringify([sanitizeAuditTarget(undefined), sanitizeAuditTarget(null), sanitizeAuditTarget(42), sanitizeAuditTarget('   ')]))

    // 写侧：带 target 的决策行落盘后仍是 basename，且能读回
    const root = newRoot('target')
    appendApprovalAudit(root, { ...bareRow(9001), target: '/Users/victim/Documents/Q3 report.docx' })
    const raw = readFileSync(approvalsFilePath(root), 'utf8')
    check('⑦ 落盘的是 basename（目录原文不在盘上）',
      raw.includes('"target":"Q3 report.docx"') && !raw.includes('/Users/victim') && !raw.includes('Documents'),
      raw.trim())
    check('⑦ 读回 target = basename', readRecentApprovals(root)[0]?.target === 'Q3 report.docx', JSON.stringify(readRecentApprovals(root)[0]))

    // 写侧：密钥样 target 落盘即 ***
    const secretRoot = newRoot('target-secret')
    appendApprovalAudit(secretRoot, { ...bareRow(9002), target: '/home/u/.config/bearer-token' })
    const secretRaw = readFileSync(approvalsFilePath(secretRoot), 'utf8')
    check('⑦ 密钥样 target 落盘就是 ***', secretRaw.includes('"target":"***"') && !secretRaw.includes('bearer-token'), secretRaw.trim())

    // 写侧：没有 target 就不落这个键（白名单里的五列不受影响）
    const plainRoot = newRoot('target-absent')
    appendApprovalAudit(plainRoot, bareRow(9003))
    const plainRaw = readFileSync(approvalsFilePath(plainRoot), 'utf8')
    check('⑦ 没有 target 时不落 target 键', !plainRaw.includes('target'), plainRaw.trim())

    // 读侧：手工塞进盘里的路径原文必须被净化（不能原样读出来）
    const dirtyRoot = newRoot('target-dirty')
    mkdirSync(join(dirtyRoot, 'logs'), { recursive: true })
    writeFileSync(
      approvalsFilePath(dirtyRoot),
      [
        // 注意文件名别带 token/key/secret/password/bearer —— 那种会被打码成 ***，
        // 这一条要钉的是「路径目录被丢掉」，所以用一个干净的文件名。
        JSON.stringify({ ...bareRow(9100), target: 'C:\\Users\\victim\\private\\quarterly.docx' }),
        JSON.stringify({ ...bareRow(9200), target: 'x'.repeat(500) }),
        JSON.stringify({ ...bareRow(9300), target: '   ' }),
        JSON.stringify({ ...bareRow(9400), target: { nested: '/etc/passwd' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const reread = readRecentApprovals(dirtyRoot)
    // readRecentApprovals 最新在前：ts 9400 → 9300 → 9200 → 9100
    const byTs = new Map(reread.map((r) => [r.ts, r]))
    check('⑦ 读侧也净化：盘上写 Windows 全路径，读回只剩 basename',
      byTs.get(9100)?.target === 'quarterly.docx' && !JSON.stringify(byTs.get(9100)).includes('Users'),
      JSON.stringify(byTs.get(9100)))
    check('⑦ 读侧也截断：盘上 500 字符，读回 80', byTs.get(9200)?.target?.length === 80, byTs.get(9200)?.target?.length)
    check('⑦ 读侧：空白 target 不落键', !('target' in byTs.get(9300)), JSON.stringify(byTs.get(9300)))
    check('⑦ 读侧：非字符串 target 不落键、也不炸（对象不会被当成字符串读出来）',
      !('target' in byTs.get(9400)), JSON.stringify(byTs.get(9400)))
    check('⑦ 读侧：四条脏行一条都不许抛', reread.length === 4, JSON.stringify(reread.map((r) => r.ts)))

    // ⑦ 不污染白名单：带 target 的行键集 = 五列 + target
    const targetRow = readRecentApprovals(root)[0]
    const keys = Object.keys(targetRow).sort().join(',')
    check('⑦ 带 target 的行键集 = 五列 + target', keys === 'allow,reason,source,target,toolName,ts', keys)

    // wave3 #228 B1：target + 新两列同时在场时，键集就是完整七列 + target ——
    // 没有任何一列会被另一个挤掉（写侧用展开优先级，顺序写错了这里就红）。
    const fullRoot = newRoot('target-and-context')
    appendApprovalAudit(fullRoot, {
      ...bareRow(9500),
      target: '/Users/victim/Documents/Q3 report.docx',
      callerSlug: 'proactive',
      approvals: 'skip',
    })
    const fullRow = readRecentApprovals(fullRoot)[0]
    const fullKeys = Object.keys(fullRow).sort().join(',')
    check(
      '⑦ B1：target + callerSlug + approvals 同时在场 ⇒ 完整键集',
      fullKeys === 'allow,approvals,callerSlug,reason,source,target,toolName,ts',
      fullKeys,
    )
    check(
      '⑦ B1：三列的值互不干扰（target 仍是 basename）',
      fullRow?.target === 'Q3 report.docx' && fullRow?.callerSlug === 'proactive' && fullRow?.approvals === 'skip',
      JSON.stringify(fullRow),
    )
  }

  // ── ⑧ wave2 / lane R1：盘上的真实两行 ⇒ 用户看到的人话（端到端）───────────────
  {
    const root = newRoot('copy-e2e')
    // ts 小的是先写的（旧行）；readRecentApprovals 最新在前。
    appendApprovalAudit(root, {
      ...bareRow(9701),
      toolName: 'edit',
      allow: false,
      source: 'ask',
      reason: 'user denied',
      target: 'C:\\Users\\a\\Documents\\report.docx',
    })
    appendApprovalAudit(root, {
      ...bareRow(9702),
      toolName: 'bash',
      allow: true,
      source: 'ask',
      reason: 'run permission 允许 (allow)',
      target: 'npm',
    })
    appendApprovalAudit(root, {
      ...bareRow(9703),
      toolName: 'edit',
      allow: true,
      source: 'ask',
      reason: '',
      target: 'report.docx',
    })

    const raw = readFileSync(approvalsFilePath(root), 'utf8')
    check(
      '⑧ 盘上只留 basename（report.docx 的目录不进 jsonl）',
      raw.includes('"target":"report.docx"') && !raw.includes('Users') && !raw.includes('Documents'),
      raw.trim(),
    )

    const rows = readRecentApprovals(root)
    check(
      '⑧ 读回三行（最新在前：9703 → 9702 → 9701）',
      rows.length === 3 && rows[0]?.ts === 9703 && rows[1]?.ts === 9702 && rows[2]?.ts === 9701,
      JSON.stringify(rows.map((r) => r.ts)),
    )

    // 与 activityIpc 的映射方式一致：只把白名单字段交给 approvalCopy。
    const copy = (row, locale) =>
      approvalCopy(
        {
          toolName: row.toolName,
          allow: row.allow,
          source: row.source,
          reason: row.reason,
          ...(row.target ? { target: row.target } : {}),
        },
        locale,
      )

    const zhBash = copy(rows[1], 'zh')
    const zhEditAllowed = copy(rows[0], 'zh')
    const zhEditDenied = copy(rows[2], 'zh')
    check('⑧ zh「执行了 npm 命令」+「需要你确认 · 允许」', zhBash.title === '执行了 npm 命令' && zhBash.detail === '需要你确认 · 允许', JSON.stringify(zhBash))
    check(
      '⑧ zh「修改了 report.docx 文件的内容」（允许行；文件名带「文件」名词）',
      zhEditAllowed.title === '修改了 report.docx 文件的内容',
      JSON.stringify(zhEditAllowed),
    )
    check(
      '⑧ zh「阻止了修改 report.docx 文件的内容」+「需要你确认 · 你拒绝了」（打包时量到的那一行）',
      zhEditDenied.title === '阻止了修改 report.docx 文件的内容' && zhEditDenied.detail === '需要你确认 · 你拒绝了',
      JSON.stringify(zhEditDenied),
    )

    const enBash = copy(rows[1], 'en')
    const enEditAllowed = copy(rows[0], 'en')
    const enEditDenied = copy(rows[2], 'en')
    check(
      '⑧ en「Ran the npm command」/「Edited report.docx」/「Blocked editing report.docx」',
      enBash.title === 'Ran the npm command' &&
        enEditAllowed.title === 'Edited report.docx' &&
        enEditDenied.title === 'Blocked editing report.docx',
      JSON.stringify([enBash, enEditAllowed, enEditDenied]),
    )

    const human = [zhBash, zhEditAllowed, zhEditDenied, enBash, enEditAllowed, enEditDenied]
      .map((c) => `${c.title} · ${c.detail}`)
      .join(' | ')
    check(
      '⑧ 人话里没有裸 ask / user denied / 允许 (allow) 原文',
      !/\bask\b/i.test(human) && !human.includes('user denied') && !human.includes('允许 (allow)') && !human.includes('repor t'),
      human,
    )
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
