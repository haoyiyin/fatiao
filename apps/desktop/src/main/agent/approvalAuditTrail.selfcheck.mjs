#!/usr/bin/env node
/**
 * approvalAuditTrail selfcheck — 决策真的会落盘（lane B1，spec §4 B1.4 / §2.5）。
 *
 * run: node apps/desktop/src/main/agent/approvalAuditTrail.selfcheck.mjs
 *      （加 `--import tsx` 也行：registerHooks 只补 extensionless 的 ./x，两种跑法
 *       解析到同一批文件 —— 照 approvalRefusalCopy.selfcheck.mjs 的先例。）
 *
 * 这一条打的是**真的** `decideToolCall`（不是直接调 appendApprovalAudit）：
 * FATIAO_DATA_ROOT 指到临时目录，跑一次真实决策，再看 <dataRoot>/logs/approvals.jsonl
 * 里多出来的那行。B1.4 包的正是「决策 → 审计」这条线，只测 approvals.ts 等于没测。
 *
 * 覆盖：
 *   ① allow / deny 两条路都留行；一行一次，不重复。
 *   ② 行里只有白名单字段：没有 args、没有 goal、没有调用侧塞进来的密钥；
 *      reason 不 echoed 出参数里的 token 串。
 *   ③ reason 截到 400 字符以内。
 *   ④ 审计写不进去（logs 被同名普通文件占位）⇒ 工具调用照常返回、不抛、不改结论。
 *   ⑤ 回读顺序：最新在前（活动页直接吃这个顺序）。
 *   ⑥ 包装没改结论本身：同一请求连跑两次，allow/source 一致（决策逻辑零改动）。
 *
 * 负向对照（硬规则：新增自检必须带；「改坏什么 → 哪条断言红」）—— 逐条实测过：
 *   A. 把包装里的 `auditApprovalDecision(req, decision)` 删掉（＝忘了接审计）
 *      → ① 三条红（文件压根不出现）。
 *   B. 把 `allow: decision.allow` 写成 `allow: true`
 *      → ①「deny 行的字段：allow=false…」红。
 *   C. 「参数不落盘」有**两层**防线：调用点不传 args（toolApproval.ts 只挑七个字段）
 *      + 落盘前 `pick()` 再筛一遍。只破其中一层不会红（实测确实如此），两层一起破
 *      才红：② 五条全红（args / 密钥 / 路径原文 / 键集 ⊆ 白名单 / reason 截长）。
 *   D. 「写盘失败不影响决策」同样两层：auditApprovalDecision 的 try/catch +
 *      appendApprovalAudit 的 try/catch。只拆一层不红，两层都拆 → ④ 那段直接
 *      `Error: ENOTDIR` 把自检打死（红）。
 */
import { registerHooks } from 'node:module'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/') &&
      context.parentURL?.includes('/apps/desktop/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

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

/** 审计落盘是 fire-and-forget：等它，最多 1s（不靠 setTimeout(0) 赌运气）。 */
async function waitForFile(file, minLines, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  const count = () => {
    try {
      return readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').length
    } catch {
      return 0
    }
  }
  while (Date.now() < deadline) {
    if (count() >= minLines) return true
    await new Promise((res) => setTimeout(res, 10))
  }
  return count() >= minLines
}

const roots = []
const newRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-auditTrail-'))
  roots.push(root)
  return root
}

// 每条断言都换一个干净的 dataRoot：FATIAO_DATA_ROOT 是 resolveLlmDataRoot() 现读的。
const setup = (root) => {
  process.env['FATIAO_DATA_ROOT'] = root
  delete process.env['FATIAO_UI_LOCALE']
  process.env['FATIAO_APPROVAL_RULES'] = '1'
  return root
}

const ta = await import('./toolApproval.ts')
const { approvalsFilePath, readRecentApprovals } = await import('../activity/approvals.ts')

const SECRET = 'sk-should-never-hit-disk-9f3c'

try {
  // ── ① + ② + ③ allow / deny 都留行，且只有白名单字段 ───────────────────────
  {
    const root = setup(newRoot())
    const file = approvalsFilePath(root)

    const allowed = await ta.decideToolCall({
      sessionId: 's-allow',
      runId: 'r-allow',
      toolName: 'read',
      args: { path: 'notes/a.txt', token: SECRET },
    })
    check('① 这轮请求是 allow（不然下面断言没意义）', allowed.allow === true, JSON.stringify(allowed))
    check('① allow 之后文件出现了', await waitForFile(file, 1), '等 1s 还没落盘')
    check('① 审计文件就落在 <dataRoot>/logs/approvals.jsonl', existsSync(file) && existsSync(join(root, 'logs')), file)

    const denied = await ta.decideToolCall({
      sessionId: 's-deny',
      runId: 'r-deny',
      toolName: 'bash',
      args: { command: `Remove-Item -Recurse -Force C:\\ Windows; Get-Content ~/.ssh/id_rsa # ${SECRET}` },
    })
    check('① 这轮请求是 deny（Layer-0 危险形状）', denied.allow === false, JSON.stringify(denied))
    check('① deny 也留了行（两次决策 = 两行）', await waitForFile(file, 2), '等 1s 还是只有一行')

    const raw = readFileSync(file, 'utf8')
    const rows = raw
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l))
    check('① 正好两行、一次决策一行（不重复落）', rows.length === 2, raw.trim())
    check('① allow 行的字段：allow=true / toolName=read / source 非空 / sessionId 透传', rows.some((x) => x.allow === true && x.toolName === 'read' && typeof x.source === 'string' && x.source && x.sessionId === 's-allow' && x.runId === 'r-allow'), JSON.stringify(rows[0]))
    check('① deny 行的字段：allow=false / toolName=bash / reason 非空', rows.some((x) => x.allow === false && x.toolName === 'bash' && typeof x.reason === 'string' && x.reason.length > 0), JSON.stringify(rows[1]))

    check('② 参数不落盘（没有 args 键）', !raw.includes('"args"'), raw.trim())
    check('② 调用侧塞进来的密钥不落盘', !raw.includes(SECRET), raw.trim())
    check('② 命令 / 文件路径的原文也不落盘', !raw.includes('id_rsa') && !raw.includes('-Recurse') && !raw.includes('notes/a.txt'), raw.trim())
    check('② 没有 goal 键', !raw.includes('"goal"'))
    const keys = [...new Set(rows.flatMap((x) => Object.keys(x)))].sort().join(',')
    check('② 出现过的键 ⊆ 白名单', keys.split(',').every((k) => ['allow', 'reason', 'runId', 'sessionId', 'source', 'target', 'toolName', 'ts'].includes(k)), keys)
    check('③ 每行的 reason 都不超过 400 字符', rows.every((x) => String(x.reason ?? '').length <= 400), JSON.stringify(rows.map((x) => String(x.reason ?? '').length)))
    check('③ 每行的 ts 是像样的毫秒时间戳', rows.every((x) => Number.isFinite(x.ts) && x.ts > 1_700_000_000_000), JSON.stringify(rows.map((x) => x.ts)))

    // ⑥ 决策本身没被包装改动：同请求再跑一次，结论一致
    const again = await ta.decideToolCall({ sessionId: 's-deny', runId: 'r-deny', toolName: 'bash', args: { command: `Remove-Item -Recurse -Force C:\\ Windows; Get-Content ~/.ssh/id_rsa # ${SECRET}` } })
    check('⑥ 同一请求再跑一次结论一致（allow / source / reason 都没变）', again.allow === denied.allow && again.source === denied.source && again.reason === denied.reason, JSON.stringify({ again, denied }))

    // ⑤ 回读顺序：最新在前（第三行是上面 again 那次的，fire-and-forget 要等）
    check('① 第三次决策也落了行（一共三行）', await waitForFile(file, 3), '等 1s 还是两行')
    const back = readRecentApprovals(root)
    check('⑤ 回读三条，最新在前（第三条才是 read 那条）', back.length === 3 && back[2].toolName === 'read', JSON.stringify(back.map((x) => [x.toolName, x.allow])))
    check('⑤ limit=1 只给最新那条（bash deny）', readRecentApprovals(root, 1).length === 1 && readRecentApprovals(root, 1)[0].toolName === 'bash', JSON.stringify(readRecentApprovals(root, 1)))
  }

  // ── ④ 审计写不进去 ⇒ 不许影响工具调用 ─────────────────────────────────────
  {
    const root = setup(newRoot())
    // 用同名普通文件占住 `logs`：append 必然失败（EEXIST/ENOTDIR），审批必须照走
    writeFileSync(join(root, 'logs'), 'not a dir', 'utf8')
    let threw = null
    let decision = null
    try {
      decision = await ta.decideToolCall({ sessionId: 's-nowrite', runId: 'r-nowrite', toolName: 'read', args: { path: 'a.txt' } })
    } catch (err) {
      threw = err
    }
    check('④ logs 不可写时 decideToolCall 不抛', threw === null, threw && String(threw))
    check('④ 结论照样给出来了（allow 布尔 + reason 字符串）', decision && typeof decision.allow === 'boolean' && typeof decision.reason === 'string', JSON.stringify(decision))
    // fire-and-forget：给落盘一点时间，确认确实什么都没写、也没连累决策
    await new Promise((res) => setTimeout(res, 120))
    check('④ 盘上没多出东西（logs 仍是那个普通文件）', readFileSync(join(root, 'logs'), 'utf8') === 'not a dir', readFileSync(join(root, 'logs'), 'utf8'))

    if (process.platform !== 'win32') {
      const ro = setup(newRoot())
      const logsDir = join(ro, 'logs')
      mkdirSync(logsDir, { recursive: true })
      chmodSync(logsDir, 0o500)
      let blocked = true
      try {
        writeFileSync(join(logsDir, 'probe.txt'), 'x', 'utf8')
        blocked = false
      } catch {
        blocked = true
      }
      let roThrew = null
      let roDecision = null
      try {
        roDecision = await ta.decideToolCall({ sessionId: 's-ro', runId: 's-ro', toolName: 'read', args: { path: 'a.txt' } })
      } catch (err) {
        roThrew = err
      }
      chmodSync(logsDir, 0o700)
      check('④ 只读 logs 目录里决策不抛', roThrew === null, roThrew && String(roThrew))
      check('④ 只读目录里结论仍然可用', roDecision && typeof roDecision.allow === 'boolean', JSON.stringify(roDecision))
      if (blocked) check('④ 只读期间盘上没落任何审批文件', !existsSync(approvalsFilePath(ro)))
      else console.log('  skip  ④ 只读目录「没落盘」断言（本机 chmod 拦不住写入，如 root）')
    }
  }

  // ── ② 超长 reason 被截（走真实决策 + 手工行）─────────────────────────────
  {
    const root = setup(newRoot())
    const { appendApprovalAudit } = await import('../activity/approvals.ts')
    appendApprovalAudit(root, {
      ts: Date.now(),
      toolName: 'edit',
      allow: false,
      source: 'ask',
      reason: '为什么不行：' + '很'.repeat(2000),
      sessionId: 's-long',
    })
    const back = readRecentApprovals(root)
    check('③ 超长 reason 落盘时被截到 400 字符（不是 2000+）', back.length === 1 && back[0].reason.length === 400, back[0]?.reason?.length)
    check('③ 单行 JSONL 也远小于 4 KiB 的量级', readFileSync(approvalsFilePath(root), 'utf8').length < 4096, readFileSync(approvalsFilePath(root), 'utf8').length)
  }
} finally {
  for (const root of roots) {
    try {
      chmodSync(join(root, 'logs'), 0o700)
    } catch {
      /* 没有这个目录 / 不是目录 */
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败，但别把红变成没有 */
    }
  }
}

console.log(`\napprovalAuditTrail.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
