#!/usr/bin/env node
/**
 * approvalTarget selfcheck — 审批记录里那条**派生**的 `target`（lane D，spec §4 Lane D-1）。
 *
 * run: node --import tsx apps/desktop/src/main/activity/approvalTarget.selfcheck.mjs
 *
 * 为什么摆在 activity/ 而不是 agent/：本 lane 只许改 `agent/toolApproval.ts` 里
 * `auditApprovalDecision` 的 target 派生那一小段，新自检文件落在 `activity/**`。
 * `deriveApprovalTarget` 是那段派生的**本体**，所以这里直接打它；最后一段再打
 * 真的 `decideToolCall`，确认它确实被接到了审计行上。
 *
 * 覆盖：
 *   ① 文件类（read / write / edit）⇒ 路径的 basename：POSIX 绝对路径、Windows
 *      路径、相对多级路径都只留最后一段。
 *   ② shell 类（bash / powershell / run_command）⇒ 命令的**首个 token**，不是整行。
 *   ③ 联网类（web.fetch / web.search）⇒ host：完整 URL（带 query）、裸 host
 *      （`example.com/x`）、带端口的 URL 都成；解析不出来的退到工具名。
 *   ④ 脱敏：命中 token / key / secret / password / bearer ⇒ 整段 `***`。
 *   ⑤ 上限：≤ 80 字符；空白压平；拿不到参数 ⇒ 工具名；脏参数（非对象 / 抛异常的
 *      getter / 符号）一律退到工具名，**永不抛**。
 *   ⑥ 真接线：`decideToolCall` 落盘的那一行带 `target`，且是派生值（目录不在盘上），
 *      键集仍是白名单 + `target`，`args` 本体不落盘。
 *
 * 负向对照（硬要求；「改坏什么 → 哪条断言红」——逐条实测，原文见 lane 报告）：
 *   A. 把 `cleanTarget` 的 `parts[parts.length - 1]` 换成整串 `flat`
 *      → ① 三条红（POSIX / Windows / 相对路径都露出目录）。
 *   B. 把 `TARGET_SECRET_RE.test(leaf)` 那行删掉 → ④ 两条红。
 *   C. 把 `APPROVAL_TARGET_MAX_CHARS` 改成 200 → ⑤「80 字符截断」红。
 *   D. 把 shell 分支的 `cmd.trim().split(/\s+/)[0]` 换成 `cmd`（整条命令）
 *      → ② 两条红。
 *   E. 把 web 分支的 `new URL(rawUrl).hostname` 换成 `rawUrl` → ③ 两条红。
 *   F. 把 `auditApprovalDecision` 里 `...(target ? { target } : {})` 删掉
 *      → ⑥ 三条红（审计行没有 target）。
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// toolApproval.ts 里是无扩展名的相对 import，普通 node 解析不了。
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

const ta = await import('../agent/toolApproval.ts')
const { approvalsFilePath, readRecentApprovals } = await import('./approvals.ts')
const derive = ta.deriveApprovalTarget

// ── ① 文件类 ⇒ basename ────────────────────────────────────────────────────
check(
  '① read + POSIX 绝对路径 ⇒ 只留 basename',
  derive('read', { path: '/Users/victim/.ssh/id_rsa' }) === 'id_rsa',
  derive('read', { path: '/Users/victim/.ssh/id_rsa' }),
)
check(
  '① edit + Windows 路径 ⇒ 只留 basename',
  derive('edit', { path: 'C:\\Users\\a\\Documents\\report.docx' }) === 'report.docx',
  derive('edit', { path: 'C:\\Users\\a\\Documents\\report.docx' }),
)
check(
  '① write + 多级相对路径 ⇒ 只留 basename',
  derive('write', { path: 'notes/2026/q3/draft.md' }) === 'draft.md',
  derive('write', { path: 'notes/2026/q3/draft.md' }),
)
check(
  '① 参数键的几种写法都认（file_path / filePath / filename）',
  derive('write', { file_path: '/a/b/c.txt' }) === 'c.txt' &&
    derive('write', { filePath: '/a/b/d.txt' }) === 'd.txt' &&
    derive('write', { filename: '/a/b/e.txt' }) === 'e.txt',
  JSON.stringify([derive('write', { file_path: '/a/b/c.txt' }), derive('write', { filePath: '/a/b/d.txt' }), derive('write', { filename: '/a/b/e.txt' })]),
)
check(
  '① 只有文件名（不带目录）原样给',
  derive('read', { path: 'a.txt' }) === 'a.txt',
  derive('read', { path: 'a.txt' }),
)

// ── ② shell 类 ⇒ 命令首个 token ────────────────────────────────────────────
check(
  '② bash ⇒ 命令首个 token（npm）',
  derive('bash', { command: 'npm install -g something' }) === 'npm',
  derive('bash', { command: 'npm install -g something' }),
)
check(
  '② 前导空白不干扰首个 token',
  derive('bash', { command: '   git   status  ' }) === 'git',
  JSON.stringify(derive('bash', { command: '   git   status  ' })),
)
check(
  '② 别的 shell 工具名也走这条路（powershell / run_command / cmd）',
  derive('powershell', { command: 'Get-ChildItem C:\\' }) === 'Get-ChildItem' &&
    derive('run_command', { cmd: 'ls -la' }) === 'ls' &&
    derive('cmd', { command: 'dir /s' }) === 'dir',
  JSON.stringify([derive('powershell', { command: 'Get-ChildItem C:\\' }), derive('run_command', { cmd: 'ls -la' }), derive('cmd', { command: 'dir /s' })]),
)
check(
  '② shell 但没给命令 ⇒ 退回工具名（不是空串）',
  derive('bash', {}) === 'bash' && derive('bash', { command: '   ' }) === 'bash',
  JSON.stringify([derive('bash', {}), derive('bash', { command: '   ' })]),
)
check(
  '② 整条命令不进 target（不带后面的参数）',
  !derive('bash', { command: 'rm -rf /tmp/whatever --force' }).includes('-rf'),
  derive('bash', { command: 'rm -rf /tmp/whatever --force' }),
)

// ── ③ 联网类 ⇒ host ────────────────────────────────────────────────────────
check(
  '③ web.fetch + 完整 URL（带 query）⇒ host',
  derive('web.fetch', { url: 'https://example.com/a?token=1' }) === 'example.com',
  derive('web.fetch', { url: 'https://example.com/a?token=1' }),
)
check(
  '③ 裸 host（没有协议）⇒ host（不是整串）',
  derive('web.fetch', { url: 'example.com/x' }) === 'example.com',
  derive('web.fetch', { url: 'example.com/x' }),
)
check(
  '③ 带端口 / 全大写 / 子域名都只留 host',
  derive('web.search', { url: 'HTTP://Docs.Example.COM:8080/path' }) === 'docs.example.com',
  derive('web.search', { url: 'HTTP://Docs.Example.COM:8080/path' }),
)
check(
  '③ 解析不出 host ⇒ 退回工具名（不是空串、不是整串 URL）',
  derive('web.fetch', { url: 'not a url at all' }) === 'web.fetch',
  derive('web.fetch', { url: 'not a url at all' }),
)

// ── ④ 密钥样 target ⇒ *** ─────────────────────────────────────────────────
check(
  '④ 文件名里带 token ⇒ ***',
  derive('read', { path: '/home/u/.config/sk-live-token' }) === '***',
  derive('read', { path: '/home/u/.config/sk-live-token' }),
)
check(
  '④ key / secret / password / bearer 都算',
  ['/a/api-key.txt', '/a/client-secret.json', '/a/server.password', '/a/bearer.txt'].every((p) => derive('read', { path: p }) === '***'),
  JSON.stringify(['/a/api-key.txt', '/a/client-secret.json', '/a/server.password', '/a/bearer.txt'].map((p) => derive('read', { path: p }))),
)
// 命中判定是「**子串**包含」而不是分词：`keyboard.png` 里有 `key` 也会打码。
// 这是**故意**取的保守方向 —— 多打一次码只是少显示一个文件名，漏打一次就是
// 把密钥名印在审批记录里。把这条钉住，免得以后有人「优化」成正则单词边界。
check(
  '④ 子串命中就打码（keyboard.png 里的 key 也算）—— 保守方向的既有行为',
  derive('read', { path: '/a/keyboard.png' }) === '***',
  derive('read', { path: '/a/keyboard.png' }),
)
check(
  '④ 干净的文件名不打码（README.md / report.docx）',
  derive('read', { path: '/a/README.md' }) === 'README.md' && derive('edit', { path: 'report.docx' }) === 'report.docx',
  JSON.stringify([derive('read', { path: '/a/README.md' }), derive('edit', { path: 'report.docx' })]),
)

// ── ⑤ 上限 / 压平 / 脏参数 ────────────────────────────────────────────────
check('⑤ 派生上限就是 80 字符', ta.APPROVAL_TARGET_MAX_CHARS === 80, ta.APPROVAL_TARGET_MAX_CHARS)
check(
  '⑤ 超长文件名截到 80',
  derive('read', { path: '/a/' + 'x'.repeat(300) + '.txt' }).length === 80,
  derive('read', { path: '/a/' + 'x'.repeat(300) + '.txt' }).length,
)
check(
  '⑤ 空白/换行压平成一行',
  derive('read', { path: '  a\n\t b.txt  ' }) === 'a b.txt',
  JSON.stringify(derive('read', { path: '  a\n\t b.txt  ' })),
)
check(
  '⑤ 没有参数 ⇒ 工具名',
  derive('read', undefined) === 'read' && derive('read', null) === 'read' && derive('read', 'nope') === 'read',
  JSON.stringify([derive('read', undefined), derive('read', null), derive('read', 'nope')]),
)
check('⑤ 空工具名 ⇒ 空串（调用侧据此不落键）', derive('', { path: '/' }) === '', JSON.stringify(derive('', { path: '/' })))
{
  const throwingArgs = {
    get path() {
      throw new Error('boom')
    },
  }
  let threw = null
  let got
  try {
    got = derive('read', throwingArgs)
  } catch (err) {
    threw = err
  }
  check('⑤ 参数 getter 抛异常 ⇒ 不抛，退到工具名', threw === null && got === 'read', threw ? String(threw) : String(got))

  const dirty = [
    ['Symbol 参数', Symbol('x')],
    ['函数参数', () => {}],
    ['数组参数', [1, 2, 3]],
    ['path 是数字', { path: 42 }],
    ['path 是对象', { path: { a: 1 } }],
    ['path 是空串', { path: '   ' }],
  ]
  const outcomes = dirty.map(([, args]) => {
    try {
      return { ok: true, v: derive('read', args) }
    } catch (err) {
      return { ok: false, v: String(err) }
    }
  })
  check(
    '⑤ 六种脏参数都不抛，且退回工具名',
    outcomes.every((o) => o.ok && o.v === 'read'),
    JSON.stringify(outcomes),
  )
}

// ── ⑥ 真接线：审计行带派生 target ─────────────────────────────────────────
const roots = []
const newRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-approvalTarget-'))
  roots.push(root)
  return root
}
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
const SECRET = 'sk-should-never-hit-disk-9f3c'

try {
  const root = newRoot()
  process.env['FATIAO_DATA_ROOT'] = root
  delete process.env['FATIAO_UI_LOCALE']
  process.env['FATIAO_APPROVAL_RULES'] = '1'

  const allowed = await ta.decideToolCall({
    sessionId: 's-target',
    runId: 'r-target',
    toolName: 'read',
    args: { path: 'notes/deep/a.txt', token: SECRET },
  })
  check('⑥ 这一轮是 allow（否则下面断言没意义）', allowed.allow === true, JSON.stringify(allowed))

  const file = approvalsFilePath(root)
  check('⑥ 审计行确实落盘了', await waitForFile(file, 1), '等 1s 还没落盘')
  const raw = readFileSync(file, 'utf8')
  const row = JSON.parse(raw.trim().split('\n')[0])

  check('⑥ 落盘的 target 是派生值 a.txt', row.target === 'a.txt', JSON.stringify(row))
  check('⑥ 目录原文不在盘上（notes/deep 不出现）', !raw.includes('notes/deep') && !raw.includes('deep/'), raw.trim())
  check('⑥ 调用侧塞的密钥不落盘', !raw.includes(SECRET), raw.trim())
  check('⑥ args 本体不落盘', !raw.includes('"args"'), raw.trim())
  check(
    '⑥ 键集 = 审计白名单 + target（target 是 lane D 新增的唯一一列）',
    Object.keys(row).sort().join(',') === 'allow,reason,runId,sessionId,source,target,toolName,ts',
    Object.keys(row).sort().join(','),
  )
  check('⑥ 读侧回读也拿到同一个 target', readRecentApprovals(root)[0]?.target === 'a.txt', JSON.stringify(readRecentApprovals(root)[0]))

  // 第二条：shell 的 target 是首个 token（不是整条命令）
  const root2 = newRoot()
  process.env['FATIAO_DATA_ROOT'] = root2
  const denied = await ta.decideToolCall({
    sessionId: 's-target2',
    runId: 'r-target2',
    toolName: 'bash',
    args: { command: 'Remove-Item -Recurse -Force C:\\ Windows' },
  })
  check('⑥ 这一轮是 deny（危险形状）', denied.allow === false, JSON.stringify(denied))
  const file2 = approvalsFilePath(root2)
  check('⑥ deny 也留行', await waitForFile(file2, 1), '等 1s 还没落盘')
  const raw2 = readFileSync(file2, 'utf8')
  const row2 = JSON.parse(raw2.trim().split('\n')[0])
  check('⑥ deny 行的 target 是命令首个 token', row2.target === 'Remove-Item', JSON.stringify(row2))
  check('⑥ 整条命令（后面的参数）不落盘', !raw2.includes('-Recurse') && !raw2.includes('-Force'), raw2.trim())
} finally {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败 */
    }
  }
}

console.log(`\napprovalTarget.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
