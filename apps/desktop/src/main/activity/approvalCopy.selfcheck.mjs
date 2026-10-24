#!/usr/bin/env node
/**
 * approvalCopy selfcheck — 审批记录改人话（lane B2-b，spec → 门 1）。
 *
 * run: node --import tsx apps/desktop/src/main/activity/approvalCopy.selfcheck.mjs
 * （纯 node；本模块没有 IO、没有 electron、没有时钟）
 *
 * 五个样本（spec 点名的五个）：
 *   S1 `plugin_agent-phone_numbers` + allow + yolo  → 「允许了 agent-phone · numbers」
 *   S2 `bash` + deny + auto                        → 「拒绝了 执行命令」+ 自动模式
 *   S3 未知 source（`rules`）                       → 原样透出，不猜
 *   S4 空 reason（真实行的 `run permission 跳过 (skip)` 同理）→ detail 只留模式
 *   S5 未知工具（`web.fetch` / 裸脏字符串）           → 有确定的人话/兜底，不抛
 *
 * 门（spec 门 1）：
 *   ① title 非空 ② title 不含 `plugin_` ③ title 不含裸 `_`
 *   ④ 未知输入不抛（非字符串、空对象、超大字符串、Symbol 风格脏值）
 *   ⑤ detail 一定是「模式」或「模式 · 原因」，risk 只在命中危险规则时出现
 *
 * 负向对照（硬规则：新增自检必须带；「改坏什么 → 哪条断言红」）：
 *   A. 把 `prettyTool` 的 `plugin_` 分支删掉 → S1 的「不含 plugin_」「pack · tool」
 *      两条断言变红。
 *   B. 把 `.replace(/_/g, ' ')` 删掉 → 门 ③「title 不含裸 `_`」变红。
 *   C. 把 `NOISE_REASONS` 判断删掉 → S4「纯噪声原因只显示模式」变红。
 *   D. 把 `SOURCE_LABELS.yolo` 删掉 → S1「跳过模式」变红。
 *   E. 把 `riskOf` 里的 DANGER_DELETE 判断删掉 → 「rm -rf ⇒ 有 risk」变红。
 */
import { approvalCopy, prettyTool } from './approvalCopy.ts'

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

/** 真实数据里出现的那一行（B4 的原样样本）。 */
const REAL_ROW = {
  toolName: 'plugin_agent-phone_numbers',
  allow: true,
  source: 'yolo',
  reason: 'run permission 跳过 (skip)',
}

const SAMPLES = [
  {
    name: 'S1 plugin 工具 + 允许 + yolo',
    row: REAL_ROW,
    expect: { title: '允许了 agent-phone · numbers', detail: '跳过模式' },
  },
  {
    name: 'S2 bash 拒绝 + auto',
    row: { toolName: 'bash', allow: false, source: 'auto', reason: 'rm -rf /tmp/x' },
    expect: { title: '拒绝了 执行命令', detail: '自动模式 · 这个操作会删除文件', risk: '这个操作会删除文件' },
  },
  {
    name: 'S3 未知 source',
    row: { toolName: 'write', allow: true, source: 'rules', reason: 'matched allowlist' },
    expect: { title: '允许了 文件读写', detail: 'rules · matched allowlist' },
  },
  {
    name: 'S4 空 reason',
    row: { toolName: 'mouse.click', allow: false, source: 'user', reason: '' },
    expect: { title: '拒绝了 鼠标点击', detail: '你手动确认' },
  },
  {
    name: 'S5 未知工具',
    row: { toolName: 'web.fetch_url', allow: true, source: 'auto', reason: 'allowed by policy' },
    expect: { title: '允许了 联网', detail: '自动模式 · allowed by policy' },
  },
]

// ── 五个样本（zh + en 各跑一遍）─────────────────────────────────────────────
for (const s of SAMPLES) {
  const zh = approvalCopy(s.row, 'zh')
  const en = approvalCopy(s.row, 'en')
  check(`${s.name}（zh）title`, zh.title === s.expect.title, `实际=${JSON.stringify(zh.title)}`)
  check(`${s.name}（zh）detail`, zh.detail === s.expect.detail, `实际=${JSON.stringify(zh.detail)}`)
  check(`${s.name}（zh）risk`, zh.risk === s.expect.risk, `实际=${JSON.stringify(zh.risk)}`)
  check(`${s.name}（en）title 非空且不含 plugin_`, en.title.length > 0 && !en.title.includes('plugin_'), JSON.stringify(en))
  check(`${s.name}（zh）title 非空且不含 plugin_`, zh.title.length > 0 && !zh.title.includes('plugin_'), JSON.stringify(zh))
  check(`${s.name}（zh）title 不含裸 \`_\``, !zh.title.includes('_'), JSON.stringify(zh.title))
}

// ── 门 ②③：所有样本的 title 都不含 plugin_ / 裸 _ ────────────────────────────
for (const s of SAMPLES) {
  for (const loc of ['zh', 'en']) {
    const c = approvalCopy(s.row, loc)
    check(`门② ${s.name}/${loc} 不含 plugin_`, !c.title.includes('plugin_'), c.title)
    check(`门③ ${s.name}/${loc} 不含裸 _`, !c.title.includes('_'), c.title)
    check(`门① ${s.name}/${loc} title 非空`, c.title.trim().length > 0, c.title)
    check(`门① ${s.name}/${loc} detail 非空`, c.detail.trim().length > 0, c.detail)
  }
}

// ── prettyTool 的表 / 前缀 / 兜底 ────────────────────────────────────────────
{
  check('prettyTool plugin_agent-phone_numbers = agent-phone · numbers', prettyTool('plugin_agent-phone_numbers', 'zh') === 'agent-phone · numbers', prettyTool('plugin_agent-phone_numbers', 'zh'))
  check('prettyTool 表：bash = 执行命令', prettyTool('bash', 'zh') === '执行命令' && prettyTool('bash', 'en') === 'Run a command')
  check('prettyTool 表：mouse.click = 鼠标点击', prettyTool('mouse.click', 'zh') === '鼠标点击')
  check('prettyTool 前缀：mouse.move = 鼠标操作', prettyTool('mouse.move', 'zh') === '鼠标操作')
  check('prettyTool 表：read/write/edit = 文件读写', ['read', 'write', 'edit'].every((t) => prettyTool(t, 'zh') === '文件读写'))
  check('prettyTool 前缀：web.search = 联网', prettyTool('web.search', 'zh') === '联网')
  check('prettyTool 未知：去掉 plugin_ 前缀、_ 换空格', prettyTool('plugin_weird_thing_here', 'zh').includes(' ') || prettyTool('plugin_weird_thing_here', 'zh').includes('weird'), prettyTool('plugin_weird_thing_here', 'zh'))
  check('prettyTool 未知裸名：a_b_c → a b c', prettyTool('a_b_c', 'zh') === 'a b c', prettyTool('a_b_c', 'zh'))
  check('prettyTool 空串 ⇒ 兜底非空', prettyTool('', 'zh').length > 0 && prettyTool('', 'en').length > 0)
}

// ── 原因翻人话 ──────────────────────────────────────────────────────────────
{
  const del = approvalCopy({ toolName: 'bash', allow: false, source: 'auto', reason: 'rm -rf /' }, 'zh')
  check('reason 含 rm -rf ⇒ 删除风险 + risk', del.detail.includes('这个操作会删除文件') && del.risk === '这个操作会删除文件', JSON.stringify(del))
  const secret = approvalCopy({ toolName: 'read', allow: true, source: 'user', reason: 'reads secret key file' }, 'zh')
  check('reason 含 secret ⇒ 涉及凭据', secret.detail.includes('涉及凭据') && secret.risk === '涉及凭据', JSON.stringify(secret))
  const noise = approvalCopy(REAL_ROW, 'zh')
  check('纯噪声原因（run permission 跳过 (skip)）只显示模式', noise.detail === '跳过模式' && noise.risk === undefined, JSON.stringify(noise))
  const plain = approvalCopy({ toolName: 'bash', allow: true, source: 'user', reason: 'allowed by rule 3' }, 'zh')
  check('普通原因原样接在模式后（模式 · 原因）', plain.detail === '你手动确认 · allowed by rule 3', JSON.stringify(plain))
}

// ── 门④：未知 / 脏输入不抛 ──────────────────────────────────────────────────
{
  const dirty = [
    {},
    { toolName: '', allow: true, source: '', reason: '' },
    { toolName: undefined, allow: false, source: undefined, reason: undefined },
    { toolName: 42, allow: 'yes', source: {}, reason: [] },
    { toolName: 'x'.repeat(5000), allow: true, source: 'unknown-mode', reason: 'y'.repeat(5000) },
    { toolName: 'plugin_', allow: true, source: 'yolo', reason: '' },
    { toolName: 'plugin_onlyonepart', allow: true, source: 'yolo', reason: '' },
    { toolName: 'plugin__empty_pack', allow: false, source: 'yolo', reason: '' },
    { toolName: 'mouse.', allow: false, source: 'yolo', reason: '' },
    { toolName: '__', allow: true, source: 'yolo', reason: '' },
    null,
    undefined,
  ]
  for (const row of dirty) {
    let threw = null
    let out
    try {
      out = approvalCopy(row, 'zh')
    } catch (err) {
      threw = err
    }
    const label = row === null ? 'null' : row === undefined ? 'undefined' : JSON.stringify(row)?.slice(0, 60)
    // detail 是「模式 · 原因」：两者都没有时就是空串（**不编一个模式** —— 未知的
    // source 原样透出，空 source 就什么都不显示）。title 则永远非空。
    check(
      `门④ 脏输入不抛且有非空 title / detail 是字符串 — ${label}`,
      threw === null && out && typeof out.title === 'string' && out.title.trim().length > 0 && typeof out.detail === 'string',
      threw ? String(threw) : JSON.stringify(out),
    )
    check(
      `门②③ 脏输入的 title 不含 plugin_ / 裸 _ — ${label}`,
      threw === null && out && !out.title.includes('plugin_') && !out.title.includes('_'),
      threw ? String(threw) : JSON.stringify(out?.title),
    )
  }
}

// ── 未知 locale / 未知 source 不抛 ──────────────────────────────────────────
{
  const emptySource = approvalCopy({ toolName: 'bash', allow: true, source: '', reason: '' }, 'zh')
  check('空 source + 空 reason ⇒ detail 是空串（不编一个模式）', emptySource.detail === '', JSON.stringify(emptySource))

  let threw = null
  let out
  try {
    out = approvalCopy(REAL_ROW, 'ja')
  } catch (err) {
    threw = err
  }
  check('未知 locale 不抛（按 zh 出）', threw === null && out?.title === '允许了 agent-phone · numbers', threw ? String(threw) : JSON.stringify(out))

  const unknownMode = approvalCopy({ toolName: 'bash', allow: true, source: 'mode-xyz', reason: 'why' }, 'zh')
  check('未知 source 原样出现在 detail 里（不猜）', unknownMode.detail === 'mode-xyz · why', JSON.stringify(unknownMode))
}

// ── 返回值只带三个字段（structured clone 友好）─────────────────────────────
{
  const out = approvalCopy(REAL_ROW, 'zh')
  const keys = Object.keys(out).sort().join(',')
  check('返回字段只有 detail/title（无 risk 时）', keys === 'detail,title', keys)
  check('返回能过 JSON 往返', JSON.stringify(JSON.parse(JSON.stringify(out))) === JSON.stringify(out))
}

console.log(`\napprovalCopy.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
