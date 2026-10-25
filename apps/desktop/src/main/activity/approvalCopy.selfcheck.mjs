#!/usr/bin/env node
/**
 * approvalCopy selfcheck — 审批记录改人话（lane B2-b，spec → 门 1）。
 *
 * run: node --import tsx apps/desktop/src/main/activity/approvalCopy.selfcheck.mjs
 * （纯 node；本模块没有 IO、没有 electron、没有时钟）
 *
 * lane D（spec §4 Lane D-2）把 title 从「允许了 X」改成了**一句自然语句**：
 *   edit + target=report.docx  → 「修改了report.docx的内容」
 *   bash + target=npm          → 「执行了npm命令」
 *   web.fetch + target=host    → 「允许联网访问example.com」
 * 拒绝的那一行改成「阻止了…」（说清实际发生了什么）。
 *
 * wave2 / lane R1（打包后量出来的排版病）在上面这条基础上改成：
 *   (a) 中英文之间必须有空格（一处 helper `cjkLatinSpaced()`，作用在最终句子上）：
 *       edit + report.docx → 「修改了 report.docx 文件的内容」
 *       bash + npm         → 「执行了 npm 命令」
 *   (b) 只有**文件名样**目标才带「文件」名词；`npm`（命令）、`example.com`（web 家族
 *       的 host）都不带。en 不加名词（'Edited report.docx' / 'Ran the npm command'）。
 *   (c) `source: 'ask'` ⇒ 「需要你确认」/ 'Needs your OK'；其余未知 source 至少首字母大写。
 *   (d) reason 'user denied' ⇒ 「你拒绝了」/'you denied it'；
 *       'run permission 允许 (allow)' 与无空格变体 ⇒ 「允许」/'allowed'；
 *       'run permission 跳过 (skip)' / '(skip)' 仍是纯噪声 ⇒ 空串；不认识的仍原样透出。
 *
 * 五个样本（spec 点名的五个 + lane D 的三句规范句）：
 *   S1 `plugin_agent-phone_numbers` + allow + yolo  → 「允许了 agent-phone · numbers」（兜底句式）
 *   S2 `bash` + deny + auto                        → 「阻止了执行 bash 命令」+ 自动模式
 *   S3 未知 source（`rules`）                       → 原样透出，不猜
 *   S4 空 reason（真实行的 `run permission 跳过 (skip)` 同理）→ detail 只留模式
 *   S5 未知工具（`web.fetch` / 裸脏字符串）           → 有确定的人话/兜底，不抛
 *   S6 lane D 规范句（wave2 之后带文件名名词）：修改了 report.docx 文件的内容 /
 *      执行了 npm 命令 / 允许联网访问 example.com
 *
 * 门（spec 门 1）：
 *   ① title 非空 ② title 不含 `plugin_` ③ title 不含裸 `_`
 *   ④ 未知输入不抛（非字符串、空对象、超大字符串、Symbol 风格脏值）
 *   ⑤ detail 一定是「模式」或「模式 · 原因」，risk 只在命中危险规则时出现
 *   ⑥ lane D：target 参与句子；缺 target 有兜底；绝对路径只留 basename；密钥段 `***`
 *
 * 负向对照（硬规则：新增自检必须带；「改坏什么 → 哪条断言红」）：
 *   A. 把 `prettyTool` 的 `plugin_` 分支删掉 → S1 的「不含 plugin_」「pack · tool」
 *      两条断言变红。
 *   B. 把 `.replace(/_/g, ' ')` 删掉 → 门 ③「title 不含裸 `_`」变红。
 *   C. 把 `NOISE_REASONS` 判断删掉 → S4「纯噪声原因只显示模式」变红。
 *   D. 把 `SOURCE_LABELS.yolo` 删掉 → S1「跳过模式」变红。
 *   E. 把 `riskOf` 里的 DANGER_DELETE 判断删掉 → 「rm -rf ⇒ 有 risk」变红。
 *   F. 把 `SENTENCE_TEMPLATES` 里的 `edit` 那条删掉 → 门⑥「修改了report.docx的内容」红
 *      （退回兜底句式「允许了 文件读写」）。
 *   G. 把 `prettyTarget` 里的 basename 那两行删掉 → 门⑥「绝对路径只留 basename」红。
 *   H. 把 `SENTENCE_TEMPLATES.bash` 的 `{target}` 换成固定的「命令」→ 门⑥
 *      「执行了npm命令」红（变成「执行了命令命令」/「执行了命令」）。
 *   I. (wave2 a) 把 `cjkLatinSpaced()` 从最终句子上摘掉（或在模板里手写空格但不调它）
 *      → 「(a) 中英文之间必须有空格」三条变红（「修改了report.docx 文件的内容」等）。
 *   J. (wave2 b) 把 file 家族的 `{file}` 占位符删掉 → 「(b) report.docx 带文件名词」变红；
 *      把 `looksLikeHost()` 的 TLD 判定删掉（变成「有扩展名就算文件」）→
 *      「(b) example.com 不带文件名词」变红。
 *   K. (wave2 c) 把 `SOURCE_LABELS.ask` 删掉 → 「(c) ask ⇒ 需要你确认 / Needs your OK」变红
 *      （退回 title-case 的 'Ask'）；把 `titleCaseSource()` 换成原样返回 →
 *      「(c) 未知 source 至少首字母大写」变红。
 *   L. (wave2 d) 把 `REASON_LABELS['userdenied']` 删掉 → 「(d) user denied 翻人话」变红；
 *      把 `REASON_LABELS` 的 key 换成不规范化（不去空白）→ 「(d) 无空格变体」变红。
 *   M. (wave2 d) 把 `NOISE_REASON_KEYS` 的规范化比对换回原来的精确 Set →
 *      「(d) run permission 跳过 (skip) 仍是噪声」在大小写/空白变体上变红。
 */
import { approvalCopy, cjkLatinSpaced, looksLikeFileName, prettyReason, prettyTool } from './approvalCopy.ts'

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
    expect: { title: '阻止了执行 bash 命令', detail: '自动模式 · 这个操作会删除文件', risk: '这个操作会删除文件' },
  },
  {
    name: 'S3 未知 source',
    row: { toolName: 'write', allow: true, source: 'rules', reason: 'matched allowlist' },
    expect: { title: '修改了某个文件的内容', detail: 'rules · matched allowlist' },
  },
  {
    name: 'S4 空 reason',
    row: { toolName: 'mouse.click', allow: false, source: 'user', reason: '' },
    expect: { title: '阻止了点击某个文件', detail: '你手动确认' },
  },
  {
    name: 'S5 未知工具',
    row: { toolName: 'web.fetch_url', allow: true, source: 'auto', reason: 'allowed by policy' },
    expect: { title: '允许联网访问某个网址', detail: '自动模式 · allowed by policy' },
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
  // wave2 (c)：未知 source 不再原样摊一个裸小写英文词，但仍然是「不猜」——
  // 只做首字母大写，不做任何翻译（rename：原断言名说的是「原样出现」，新行为更严）。
  check('未知 source 只做首字母大写、不翻译（mode-xyz ⇒ Mode-xyz，原因原样）', unknownMode.detail === 'Mode-xyz · why', JSON.stringify(unknownMode))
}

// ── 返回值只带三个字段（structured clone 友好）─────────────────────────────
{
  const out = approvalCopy(REAL_ROW, 'zh')
  const keys = Object.keys(out).sort().join(',')
  check('返回字段只有 detail/title（无 risk 时）', keys === 'detail,title', keys)
  check('返回能过 JSON 往返', JSON.stringify(JSON.parse(JSON.stringify(out))) === JSON.stringify(out))
}

// ── 门⑥ lane D：target 参与句子 / 兜底 / basename / 密钥脱敏 ─────────────────
{
  const sentence = (row, loc = 'zh') => approvalCopy(row, loc).title

  // spec 点名的三句规范句
  check(
    '门⑥ 修改了 report.docx 文件的内容（wave2：文件名带「文件」名词 + 中英文空格）',
    sentence({ toolName: 'edit', allow: true, source: 'yolo', reason: 'run permission 跳过 (skip)', target: 'report.docx' }) === '修改了 report.docx 文件的内容',
    sentence({ toolName: 'edit', allow: true, source: 'yolo', reason: '', target: 'report.docx' }),
  )
  check(
    '门⑥ 执行了 npm 命令（wave2：中英文之间有空格）',
    sentence({ toolName: 'bash', allow: true, source: 'auto', reason: '', target: 'npm' }) === '执行了 npm 命令',
    sentence({ toolName: 'bash', allow: true, source: 'auto', reason: '', target: 'npm' }),
  )
  check(
    '门⑥ 允许联网访问 example.com（web 家族不带「文件」名词）',
    sentence({ toolName: 'web.fetch', allow: true, source: 'user', reason: '', target: 'example.com' }) === '允许联网访问 example.com',
    sentence({ toolName: 'web.fetch', allow: true, source: 'user', reason: '', target: 'example.com' }),
  )

  // en 侧也是句子（不是「Allowed File access」）
  check(
    '门⑥ en 侧同样成句（Edited report.docx / Ran the npm command / Accessed example.com over the network）',
    sentence({ toolName: 'edit', allow: true, source: 'yolo', reason: '', target: 'report.docx' }, 'en') === 'Edited report.docx' &&
      sentence({ toolName: 'bash', allow: true, source: 'auto', reason: '', target: 'npm' }, 'en') === 'Ran the npm command' &&
      sentence({ toolName: 'web.fetch', allow: true, source: 'user', reason: '', target: 'example.com' }, 'en') === 'Accessed example.com over the network',
    JSON.stringify([
      sentence({ toolName: 'edit', allow: true, source: 'yolo', reason: '', target: 'report.docx' }, 'en'),
      sentence({ toolName: 'bash', allow: true, source: 'auto', reason: '', target: 'npm' }, 'en'),
      sentence({ toolName: 'web.fetch', allow: true, source: 'user', reason: '', target: 'example.com' }, 'en'),
    ]),
  )

  // 缺 target：按工具族兜底（shell 说命令名、联网说网址、文件说文件），不能出病句
  check(
    '门⑥ 缺 target 的兜底按工具族分（bash=某个文件命令 ✗ / 文件类=某个文件 ✓）',
    sentence({ toolName: 'write', allow: true, source: 'user', reason: '' }) === '修改了某个文件的内容' &&
      sentence({ toolName: 'bash', allow: true, source: 'user', reason: '' }) === '执行了 bash 命令' &&
      sentence({ toolName: 'web.search', allow: true, source: 'user', reason: '' }) === '允许联网访问某个网址',
    JSON.stringify([
      sentence({ toolName: 'write', allow: true, source: 'user', reason: '' }),
      sentence({ toolName: 'bash', allow: true, source: 'user', reason: '' }),
      sentence({ toolName: 'web.search', allow: true, source: 'user', reason: '' }),
    ]),
  )

  // 绝对路径绝不进句子：哪怕盘上的行里塞了绝对路径，显示侧也只留 basename
  const abs = sentence({ toolName: 'read', allow: true, source: 'user', reason: '', target: '/Users/victim/.ssh/id_rsa' })
  check('门⑥ 绝对路径只留 basename（不显示目录）', abs === '读取了 id_rsa' && !abs.includes('/'), abs)
  check(
    '门⑥ Windows 绝对路径也只留 basename',
    sentence({ toolName: 'edit', allow: true, source: 'user', reason: '', target: 'C:\\Users\\a\\report.docx' }) === '修改了 report.docx 文件的内容',
    sentence({ toolName: 'edit', allow: true, source: 'user', reason: '', target: 'C:\\Users\\a\\report.docx' }),
  )

  // 密钥段 ⇒ ***
  check(
    '门⑥ target 命中密钥词 ⇒ ***',
    sentence({ toolName: 'write', allow: true, source: 'user', reason: '', target: 'sk-live-token-1234' }) === '修改了***的内容',
    sentence({ toolName: 'write', allow: true, source: 'user', reason: '', target: 'sk-live-token-1234' }),
  )
  check(
    '门⑥ 句子里不会出现 target 原文的密钥串',
    !sentence({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'password.txt' }).includes('password.txt'),
    sentence({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'password.txt' }),
  )

  // 脏 target：空白必须被压平成一行（句子里不许出现换行/连续空格），
  // 否则一行审批里塞个换行就能把界面的行高撑开。
  const dirty = sentence({ toolName: 'read', allow: true, source: 'user', reason: '', target: '  Q3\n\t report.docx  ' })
  check(
    '门⑥ target 的空白/换行被压平（句子里不出现换行或连续空格）',
    dirty === '读取了 Q3 report.docx 文件' && !/[\r\n]/.test(dirty) && !/\s\s/.test(dirty),
    JSON.stringify(dirty),
  )
  // 纯空白 / 非字符串 target ⇒ 退回工具族兜底，不能读出一个空句子
  check(
    '门⑥ target 是空白串 ⇒ 退回兜底（句子不空、不出现「了」结尾）',
    sentence({ toolName: 'read', allow: true, source: 'user', reason: '', target: '   ' }) === '读取了某个文件' &&
      sentence({ toolName: 'read', allow: true, source: 'user', reason: '', target: 42 }) === '读取了某个文件',
    JSON.stringify([
      sentence({ toolName: 'read', allow: true, source: 'user', reason: '', target: '   ' }),
      sentence({ toolName: 'read', allow: true, source: 'user', reason: '', target: 42 }),
    ]),
  )

  // 拒绝那一行说「拦下了」，不说「做了」
  const denied = sentence({ toolName: 'write', allow: false, source: 'auto', reason: 'rm -rf /', target: 'report.docx' })
  check('门⑥ 拒绝行读成「阻止了…」（不是「修改了…」）', denied.startsWith('阻止了') && !denied.startsWith('修改了'), denied)

  // 脏 target 不抛
  for (const t of [42, {}, [], '   ', null, undefined, 'x'.repeat(500)]) {
    let threw = null
    let out
    try {
      out = approvalCopy({ toolName: 'edit', allow: true, source: 'user', reason: '', target: t }, 'zh')
    } catch (err) {
      threw = err
    }
    check(
      `门⑥ 脏 target 不抛且有非空 title — ${JSON.stringify(t)?.slice(0, 20)}`,
      threw === null && out && out.title.trim().length > 0 && out.title.length <= 120,
      threw ? String(threw) : JSON.stringify(out),
    )
  }

  // target 不影响 detail / risk 的两段结构
  const withTarget = approvalCopy({ toolName: 'bash', allow: true, source: 'auto', reason: '', target: 'npm' }, 'zh')
  check('门⑥ target 不改变 detail 的「模式」语义', withTarget.detail === '自动模式' && withTarget.risk === undefined, JSON.stringify(withTarget))
}

// ── wave2 (a)：中英文之间的空格，只由 `cjkLatinSpaced()` 在最终句子上补一次 ──────
// 负向对照：把 cjkLatinSpaced() 从 approvalCopy() 的最终句子上摘掉（或把 helper 换成
// 恒等函数）→ 下面「补空格」「没有 了r 贴字」两条，以及上面门⑥的三条规范句一起红。
{
  check('(a) cjkLatinSpaced：中文贴英文 ⇒ 两边各补一个空格', cjkLatinSpaced('修改了report.docx') === '修改了 report.docx', JSON.stringify(cjkLatinSpaced('修改了report.docx')))
  check('(a) cjkLatinSpaced：英文贴中文 ⇒ 补空格', cjkLatinSpaced('npm命令') === 'npm 命令', JSON.stringify(cjkLatinSpaced('npm命令')))
  check('(a) cjkLatinSpaced 幂等（已补过的不再补第二个）', cjkLatinSpaced(cjkLatinSpaced('修改了report.docx的内容')) === '修改了 report.docx 的内容', JSON.stringify(cjkLatinSpaced(cjkLatinSpaced('修改了report.docx的内容'))))
  check('(a) cjkLatinSpaced 不碰全角括号（（npm）保持原样）', cjkLatinSpaced('操作了鼠标（npm）') === '操作了鼠标（npm）', JSON.stringify(cjkLatinSpaced('操作了鼠标（npm）')))
  check(
    '(a) cjkLatinSpaced 脏输入（非字符串 / null / 空串）⇒ 空串、不抛',
    (() => {
      try {
        return cjkLatinSpaced(null) === '' && cjkLatinSpaced(undefined) === '' && cjkLatinSpaced(42) === '' && cjkLatinSpaced({}) === '' && cjkLatinSpaced('') === ''
      } catch {
        return false
      }
    })(),
  )

  // 句子级：不出现「了report」这种贴字（CJK 后面紧跟拉丁/数字）
  const cases = [
    { toolName: 'edit', allow: true, source: 'ask', reason: '', target: 'report.docx' },
    { toolName: 'bash', allow: true, source: 'ask', reason: '', target: 'npm' },
    { toolName: 'read', allow: false, source: 'auto', reason: '', target: 'Q3.xlsx' },
    { toolName: 'web.fetch', allow: true, source: 'user', reason: '', target: 'example.com' },
    { toolName: 'bash', allow: true, source: 'user', reason: '', target: '' },
  ]
  for (const row of cases) {
    const zh = approvalCopy(row, 'zh').title
    check(
      `(a) 句子「${zh}」里没有 CJK 紧贴拉丁/数字`,
      !/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff][A-Za-z0-9]/.test(zh) && !/[A-Za-z0-9][\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(zh),
      JSON.stringify(zh),
    )
  }
  // 用户点名的贴字「了report」
  check('(a) 「修改了report」这种贴字不再出现（必须有空格）', !approvalCopy({ toolName: 'edit', allow: true, source: 'ask', reason: '', target: 'report.docx' }, 'zh').title.includes('了report'), approvalCopy({ toolName: 'edit', allow: true, source: 'ask', reason: '', target: 'report.docx' }, 'zh').title)
}

// ── wave2 (b)：文件名名词「文件」只在 file 家族 + 真文件名目标上出现 ───────────
// 负向对照：把 file 家族模板里的 `{file}` 删掉 → 「带名词」三条红；
//          把 looksLikeHost() 的 TLD 判定删掉（有扩展名就算文件）→ 「example.com
//          不带名词」红；把 `{file}` 塞进 bash 模板 → 「npm 不带名词」红。
{
  const title = (row, loc = 'zh') => approvalCopy(row, loc).title
  const noun = '文件'

  check('(b) read + report.docx ⇒ 带「文件」名词', title({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'report.docx' }) === '读取了 report.docx 文件', title({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'report.docx' }))
  check('(b) write + report.docx ⇒ 带「文件」名词', title({ toolName: 'write', allow: true, source: 'user', reason: '', target: 'report.docx' }) === '修改了 report.docx 文件的内容', title({ toolName: 'write', allow: true, source: 'user', reason: '', target: 'report.docx' }))
  check('(b) edit 被拒 + report.docx ⇒ 带「文件」名词', title({ toolName: 'edit', allow: false, source: 'auto', reason: '', target: 'report.docx' }) === '阻止了修改 report.docx 文件的内容', title({ toolName: 'edit', allow: false, source: 'auto', reason: '', target: 'report.docx' }))

  check('(b) bash + npm 不带「文件」名词（命令不是文件）', !title({ toolName: 'bash', allow: true, source: 'auto', reason: '', target: 'npm' }).includes(noun), title({ toolName: 'bash', allow: true, source: 'auto', reason: '', target: 'npm' }))
  check('(b) web + example.com 不带「文件」名词（host 不是文件）', !title({ toolName: 'web.fetch', allow: true, source: 'user', reason: '', target: 'example.com' }).includes(noun), title({ toolName: 'web.fetch', allow: true, source: 'user', reason: '', target: 'example.com' }))
  check('(b) file 家族 + 非文件名目标（npm / 目录名 / host）也不带名词', !title({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'npm' }).includes(noun) && !title({ toolName: 'write', allow: true, source: 'user', reason: '', target: 'Documents' }).includes(noun), JSON.stringify([title({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'npm' }), title({ toolName: 'write', allow: true, source: 'user', reason: '', target: 'Documents' })]))
  // 句子级 in/out：同一个 file 家族模板，report.docx 带名词、host 样目标不带
  // （负向对照：把 looksLikeHost() 的 TLD 判定删掉 → 这里 'example.com' 长出「文件」红）
  check(
    '(b) 同一 file 家族模板：report.docx 带名词 / example.com 不带（host 不属于文件）',
    title({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'report.docx' }) === '读取了 report.docx 文件' &&
      title({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'example.com' }) === '读取了 example.com',
    JSON.stringify([
      title({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'report.docx' }),
      title({ toolName: 'read', allow: true, source: 'user', reason: '', target: 'example.com' }),
    ]),
  )
  check('(b) 脱敏后的 *** 不长出「文件」名词（宁可短，不印错）', title({ toolName: 'write', allow: true, source: 'user', reason: '', target: 'sk-live-token-1234' }) === '修改了***的内容', title({ toolName: 'write', allow: true, source: 'user', reason: '', target: 'sk-live-token-1234' }))
  check('(b) en 侧不加 file 名词（英文动词已说明，且验收口径是 Edited report.docx）', title({ toolName: 'edit', allow: false, source: 'ask', reason: '', target: 'report.docx' }, 'en') === 'Blocked editing report.docx' && title({ toolName: 'edit', allow: true, source: 'ask', reason: '', target: 'report.docx' }, 'en') === 'Edited report.docx' && title({ toolName: 'bash', allow: true, source: 'ask', reason: '', target: 'npm' }, 'en') === 'Ran the npm command', JSON.stringify([title({ toolName: 'edit', allow: false, source: 'ask', reason: '', target: 'report.docx' }, 'en'), title({ toolName: 'edit', allow: true, source: 'ask', reason: '', target: 'report.docx' }, 'en'), title({ toolName: 'bash', allow: true, source: 'ask', reason: '', target: 'npm' }, 'en')]))

  // 探测器本身（纯函数）
  check(
    '(b) looksLikeFileName：文件名样 ⇒ true',
    ['report.docx', 'Q3.xlsx', 'a.tar.gz', 'Q3 报告.xlsx', 'notes.md'].every((v) => looksLikeFileName(v) === true),
    JSON.stringify(['report.docx', 'Q3.xlsx', 'a.tar.gz', 'Q3 报告.xlsx', 'notes.md'].map((v) => [v, looksLikeFileName(v)])),
  )
  check(
    '(b) looksLikeFileName：host / 命令 / 脱敏占位 ⇒ false',
    ['example.com', 'npm', '***', '某个文件', 'Documents', '', '   '].every((v) => looksLikeFileName(v) === false) && looksLikeFileName(null) === false && looksLikeFileName(42) === false,
    JSON.stringify(['example.com', 'npm', '***', '某个文件', 'Documents', ''].map((v) => [v, looksLikeFileName(v)])),
  )
}

// ── wave2 (c)：`source: 'ask'` 翻人话，未知 source 至少首字母大写 ────────────────
// 负向对照：删掉 SOURCE_LABELS.ask → 「ask ⇒ 需要你确认 / Needs your OK」「detail 里
//           没有裸 ask」两条红（退回 'Ask'）；把 titleCaseSource 换成原样返回 →
//           「未知 source 首字母大写」红。
{
  const askRow = { toolName: 'edit', allow: false, source: 'ask', reason: 'user denied', target: 'report.docx' }
  check('(c) ask（zh）⇒ 需要你确认 · 你拒绝了', approvalCopy(askRow, 'zh').detail === '需要你确认 · 你拒绝了', JSON.stringify(approvalCopy(askRow, 'zh')))
  check('(c) ask（en）⇒ Needs your OK · you denied it', approvalCopy(askRow, 'en').detail === 'Needs your OK · you denied it', JSON.stringify(approvalCopy(askRow, 'en')))
  const askNoReason = approvalCopy({ toolName: 'bash', allow: true, source: 'ask', reason: '' }, 'zh')
  check('(c) ask 无原因时 detail 就是「需要你确认」', askNoReason.detail === '需要你确认', JSON.stringify(askNoReason))
  check(
    '(c) 整行不再把 source 原样当英文词印出来（没有裸 "ask"）',
    !/\bask\b/i.test(askNoReason.detail) && !/\bask\b/i.test(approvalCopy(askRow, 'zh').title),
    JSON.stringify([askNoReason.detail, approvalCopy(askRow, 'zh').title]),
  )
  check(
    '(c) 未知 source 首字母大写（不印裸小写英文词）',
    approvalCopy({ toolName: 'bash', allow: true, source: 'patrol', reason: '' }, 'zh').detail === 'Patrol' &&
      approvalCopy({ toolName: 'bash', allow: true, source: 'MODE-XYZ', reason: '' }, 'zh').detail === 'MODE-XYZ' &&
      approvalCopy({ toolName: 'bash', allow: true, source: 'rules', reason: '' }, 'zh').detail === 'rules',
    JSON.stringify([
      approvalCopy({ toolName: 'bash', allow: true, source: 'patrol', reason: '' }, 'zh').detail,
      approvalCopy({ toolName: 'bash', allow: true, source: 'MODE-XYZ', reason: '' }, 'zh').detail,
      approvalCopy({ toolName: 'bash', allow: true, source: 'rules', reason: '' }, 'zh').detail,
    ]),
  )
  // 每个内置 / 未知 source 都不许把裸 ask 印出来
  for (const src of ['yolo', 'auto', 'user', 'ask', 'rules', 'patrol', '', 'unknown-mode']) {
    const d = approvalCopy({ toolName: 'bash', allow: true, source: src, reason: '' }, 'zh').detail
    check(`(c) source=${JSON.stringify(src)} 的 detail 不是裸 "ask"`, d !== 'ask', JSON.stringify(d))
  }
}

// ── wave2 (d)：已知审计原因翻人话 / 噪声仍归零 / 未知原样透出 ──────────────────
// 负向对照：删掉 REASON_LABELS 的 'userdenied' → 「user denied」两条红；把 key 改成
//           不做规范化（保留空格）→ 「无空格变体」红；把 NOISE_REASON_KEYS 换回精确
//           字符串 Set → 「跳过 (skip) 大小写变体仍是噪声」红；把未知原因也猜一遍 →
//           「未知原因原样透出」红。
{
  const at = (reason, loc = 'zh') => approvalCopy({ toolName: 'bash', allow: true, source: 'ask', reason, target: 'npm' }, loc).detail

  check('(d) user denied（zh）⇒ 你拒绝了', at('user denied') === '需要你确认 · 你拒绝了', JSON.stringify(at('user denied')))
  check('(d) user denied（en）⇒ you denied it', at('user denied', 'en') === 'Needs your OK · you denied it', JSON.stringify(at('user denied', 'en')))
  check('(d) run permission 允许 (allow)（zh）⇒ 允许', at('run permission 允许 (allow)') === '需要你确认 · 允许', JSON.stringify(at('run permission 允许 (allow)')))
  check('(d) run permission 允许 (allow)（en）⇒ allowed', at('run permission 允许 (allow)', 'en') === 'Needs your OK · allowed', JSON.stringify(at('run permission 允许 (allow)', 'en')))
  check('(d) 无空格变体 run permission 允许(allow) 同样 ⇒ 允许', at('run permission 允许(allow)') === '需要你确认 · 允许', JSON.stringify(at('run permission 允许(allow)')))
  check(
    '(d) 噪声 run permission 跳过 (skip) / 跳过(skip) 仍归零（只留模式）',
    at('run permission 跳过 (skip)') === '需要你确认' && at('run permission 跳过(skip)') === '需要你确认' && at('  Run Permission 跳过(SKIP)  ') === '需要你确认',
    JSON.stringify([at('run permission 跳过 (skip)'), at('run permission 跳过(skip)'), at('  Run Permission 跳过(SKIP)  ')]),
  )
  check(
    '(d) 未知原因仍然原样透出（不猜）',
    at('allowed by rule 3') === '需要你确认 · allowed by rule 3' &&
      prettyReason('some brand new reason', 'zh') === 'some brand new reason' &&
      prettyReason('user denied', 'zh') === '你拒绝了' &&
      prettyReason('user denied', 'en') === 'you denied it',
    JSON.stringify([at('allowed by rule 3'), prettyReason('some brand new reason', 'zh')]),
  )
  check('(d) 危险原因仍优先给风险句（不被新的翻译表抢走）', at('rm -rf /') === '需要你确认 · 这个操作会删除文件', JSON.stringify(at('rm -rf /')))
  check('(d) prettyReason 脏输入不抛（null / 42 / {} ⇒ 空串或原样）', (() => {
    try {
      return prettyReason(null, 'zh') === '' && prettyReason(undefined, 'zh') === '' && prettyReason(42, 'zh') === '' && prettyReason({}, 'zh') === ''
    } catch {
      return false
    }
  })())
}

console.log(`\napprovalCopy.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
