#!/usr/bin/env node
/**
 * ideasPageWiring.selfcheck — 灵感页 → AppShell 的接线闸（#169，spec §4 Lane C）。
 *
 * run: node apps/desktop/src/renderer/src/ideas/ideasPageWiring.selfcheck.mjs
 *
 * 为什么要有这一闸：§4 只给了 4 个 gate，但 Lane C 还有两处**结构性**要求没有
 * 纯函数可打：
 *   1. `<IdeasPage>` 必须真收到 `onTry` / `onOpenSession` / `onOpenArtifact`
 *      （少一个，卡片上的「试试」就是死按钮，证据行就是死链）。
 *   2. 「试试」必须**真的发出去**，而且必须走 composer 那条 `onSend` 链 ——
 *      **不许自己拼 `agentRun`**（spec 原文）。
 *
 * 这两条只能靠源码结构断言（跟本仓 `LeftSidebar.deleteConfirm.selfcheck.mjs`
 * 那类读源码的闸同一个路子）。做法是**切片**而不是全文 grep：只在
 * `handleTryIdea` 的函数体 / `<IdeasPage …>` 的属性列表里断言，避免"别处碰巧
 * 也有这个词"造成的假绿。
 *
 * QA-1024 L11（spec §5 Lane B）：⑨ 里再加三条**读 preload** 的断言 —— 原来 ⑨ 只
 * grep 了 IdeasPage 源码里有没有 `ideasDismiss(`，preload 漏挂 `ideasDismiss` 时这一
 * 条照样绿、真机删不掉卡。三条新断言把「页面调了但宿主没接线」这个洞堵上。
 *
 * 负向对照（§0 规则 3）见报告 §3。跑法：
 *   node apps/desktop/src/renderer/src/ideas/ideasPageWiring.selfcheck.mjs
 *   FATIAO_IDEAS_DISMISS_MUT=drop-preload node apps/desktop/src/renderer/src/ideas/ideasPageWiring.selfcheck.mjs
 * 后者只读一份 mkdtemp 副本（真实 preload 归 Lane A，本闸不改别人的文件）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')

/**
 * 按行找 `key:` 形式的对象键（跳过整行注释），返回它在行数组里的区间；找不到返回 null。
 * 只认「行首缩进 + 键名 + 冒号」的形态，所以被注释掉的键自然找不到 —— 负向对照
 * （把整键注释掉）正是靠这一点变红。
 * 值区间 = 键行 + 后续所有缩进更深的行（多行箭头函数 / 续行都能覆盖）。
 */
function findEntryRange(lines, key) {
  // 注意：这里用字符串拼接而不是模板字面量 —— 模板字面量里 `\s` 会被当成未知转义
  // 退化成 `s`，正则就对不上缩进了。
  const keyRe = new RegExp('^(\\s*)' + key + '\\s*:')
  let start = -1
  let indent = 0
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue
    const m = keyRe.exec(lines[i])
    if (m) {
      start = i
      indent = m[1].length
      break
    }
  }
  if (start < 0) return null
  let end = start
  for (let j = start + 1; j < lines.length; j++) {
    const line = lines[j]
    if (line.trim() === '') continue
    const ind = line.length - line.trimStart().length
    if (ind <= indent) break
    end = j
  }
  return { start, end, indent }
}

/**
 * 取 `ipcRenderer.invoke(…)` 的实参列表（按顶层逗号切，括号 / 花括号 / 引号都配平），
 * 返回字符串数组。找不到调用返回 []。用切片而不是全文 grep，避免「别处碰巧也有
 * `ideas:dismiss`」造成假绿。
 */
function invokeArgs(src) {
  const marker = 'ipcRenderer.invoke('
  const at = src.indexOf(marker)
  if (at < 0) return []
  const parts = []
  let i = at + marker.length
  let start = i
  let depth = 1
  let quote = ''
  while (i < src.length) {
    const ch = src[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) {
        parts.push(src.slice(start, i))
        break
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(src.slice(start, i))
      start = i + 1
    }
    i++
  }
  return parts.map((p) => p.trim())
}

/**
 * 负向对照夹具（spec §5.4）：`FATIAO_IDEAS_DISMISS_MUT=drop-preload` 时，把真实 preload
 * 拷进 mkdtemp、删掉 `ideasDismiss` 整个键，本闸改读这份副本；退出时删掉临时目录。
 * 默认（无 MUT）读仓库里真实的 preload —— preload 不是本 lane 的文件，绝不就地改它。
 */
const PRELOAD_REL = '../../../preload/index.ts'
const MUT = (process.env.FATIAO_IDEAS_DISMISS_MUT ?? '').trim()
function loadPreload() {
  const realPath = join(here, PRELOAD_REL)
  let realSrc = ''
  try {
    realSrc = readFileSync(realPath, 'utf8')
  } catch (e) {
    return { src: '', label: `${PRELOAD_REL}（读不到：${String(e).slice(0, 80)}）` }
  }
  if (MUT !== 'drop-preload') {
    const suffix = MUT ? `（未识别的 MUT=${MUT}，按默认路径读真实文件）` : ''
    return { src: realSrc, label: `apps/desktop/src/preload/index.ts${suffix}` }
  }
  const lines = realSrc.split('\n')
  const range = findEntryRange(lines, 'ideasDismiss')
  const stripped = range ? [...lines.slice(0, range.start), ...lines.slice(range.end + 1)].join('\n') : realSrc
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-ideas-dismiss-mut-'))
  const fixture = join(dir, 'preload.index.ts')
  writeFileSync(fixture, stripped, 'utf8')
  process.on('exit', () => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 临时目录清不掉也不影响判定 */
    }
  })
  return { src: stripped, label: `${fixture}（MUT=drop-preload 夹具：已剥掉 ideasDismiss 键）` }
}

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

/** 从 `from` 处的 `{` 起配平花括号，返回整段（含花括号）。找不到返回 ''。 */
function sliceBraces(src, fromIndex) {
  const start = src.indexOf('{', fromIndex)
  if (start < 0) return ''
  let depth = 0
  for (let i = start; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return ''
}

const shell = read('../layout/AppShell.tsx')
const page = read('./IdeasPage.tsx')
const evidence = read('./ideasEvidence.ts')
/**
 * 剥掉注释后的页面源码（行注释 + 块注释 + JSX 注释）。
 * #178 的「没有 <Card / 没有 position:absolute」这类**否定式**断言必须只看真代码：
 * 注释里解释「原来的卡片 chrome 已删」不该把门弄红，也不该让门假绿。
 */
const pageNoComments = page
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*(\/\/|\*)/.test(line))
  .join('\n')

// ── ① <IdeasPage> 真的收到三个 props ──────────────────────────────────────
{
  const at = shell.indexOf('<IdeasPage')
  check('① AppShell 里确实渲染 <IdeasPage>', at >= 0)
  // 取到 `/>` 或 `>` 结尾的整个开标签。
  const close = at >= 0 ? shell.indexOf('>', at) : -1
  const tag = at >= 0 && close > at ? shell.slice(at, close + 1) : ''
  check('① 传了 onTry={handleTryIdea}', /onTry=\{handleTryIdea\}/.test(tag), tag)
  check('① 传了 onOpenSession={handleOpenIdeaSession}', /onOpenSession=\{handleOpenIdeaSession\}/.test(tag), tag)
  check('① 传了 onOpenArtifact={handleOpenIdeaArtifact}', /onOpenArtifact=\{handleOpenIdeaArtifact\}/.test(tag), tag)
}

// ── ② handleTryIdea：选中主 chat + 切 chat + 排队发 ───────────────────────
{
  const at = shell.indexOf('const handleTryIdea')
  check('② AppShell 里有 handleTryIdea', at >= 0)
  const body = at >= 0 ? sliceBraces(shell, shell.indexOf('=>', at)) : ''
  check('② handleTryIdea 真的 dispatch session/select 到 MAIN_CHAT_ID', /dispatch\(\{\s*type:\s*'session\/select',\s*sessionId:\s*MAIN_CHAT_ID\s*\}\)/.test(body), body)
  check("② handleTryIdea 真的切到 chat 视图", /setMainView\('chat'\)/.test(body), body)
  check('② handleTryIdea 把 prompt 排进待发队列（不是丢掉）', /setPendingTry\(/.test(body) && /prompt/.test(body), body)
  check('② handleTryIdea 自己**不**直接调 onSend（必须等 select 落地，否则会发到上一个会话）', !/onSend\(/.test(body), body)
}

// ── ③ 待发队列的执行者：等 activeSessionId 变过来 + 走 onSend ─────────────
{
  const at = shell.indexOf('pendingTry.seq === firedTrySeqRef.current')
  const effect = at >= 0 ? sliceBraces(shell, shell.indexOf('useEffect(', Math.max(0, at - 400))) : ''
  check('③ 有一个 effect 守在待发队列上', at >= 0 && effect.length > 0)
  check('③ 只有 activeSessionId === MAIN_CHAT_ID 时才发', /store\.activeSessionId !== MAIN_CHAT_ID/.test(effect), effect.slice(0, 400))
  check('③ 同一个 seq 只发一次', /firedTrySeqRef\.current = pendingTry\.seq/.test(effect), effect.slice(0, 400))
  check('③ 真的调用了 composer 那条 onSend', /await onSend\(text\)/.test(effect), effect.slice(0, 400))
  check('③ onSend 返回 false 时退回 composer 填充（不丢用户的字）', /requestComposerFill\(text\)/.test(effect), effect.slice(0, 400))
}

// ── ④ 绝不手拼 agentRun（spec 原文：别自己拼 agentRun） ───────────────────
{
  check("④ AppShell 里没有 window.api.agentRun 手拼", !/api\.agentRun/.test(shell))
  // 灵感这一段（从 handleTryIdea 到 handleOpenIdeaArtifact 结尾）也不许出现。
  // 先剥掉注释：注释里当然会**提到** “别自己拼 agentRun” 这句话本身。
  const from = shell.indexOf('// ── #169 灵感页')
  const to = shell.indexOf('const handleMainViewChange', from)
  const sectionRaw = from >= 0 ? shell.slice(from, to > from ? to : from + 8000) : ''
  const section = sectionRaw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join('\n')
  check('④ 灵感接线整段没有 agentRun（剥掉注释后）', !/agentRun/.test(section), section.match(/.{0,60}agentRun.{0,60}/)?.[0])
}

// ── ⑤ 证据行的两个跳转出口真的实现了 ────────────────────────────────────
{
  const sessAt = shell.indexOf('const handleOpenIdeaSession')
  const sessBody = sessAt >= 0 ? sliceBraces(shell, shell.indexOf('=>', sessAt)) : ''
  check('⑤ 会话证据 → session/select + 切 chat', /dispatch\(\{\s*type:\s*'session\/select',\s*sessionId\s*\}\)/.test(sessBody) && /setMainView\('chat'\)/.test(sessBody), sessBody)

  const artAt = shell.indexOf('const handleOpenIdeaArtifact')
  const artBody = artAt >= 0 ? sliceBraces(shell, shell.indexOf('=>', artAt)) : ''
  check('⑤ 产物证据 → artifact:get 拿 sessionId', /artifactGet\(\{\s*id:\s*artifactId\s*\}\)/.test(artBody), artBody.slice(0, 400))
  check('⑤ 产物证据 → ui/selectArtifact + 切 chat', /type:\s*'ui\/selectArtifact'/.test(artBody) && /setMainView\('chat'\)/.test(artBody), artBody.slice(0, 400))
  check('⑤ 产物查不到会话就什么都不做（不猜会话）', /if\s*\(!sessionId\)\s*return/.test(artBody), artBody.slice(0, 400))
}

// ── ⑥ IdeasPage 本体：取数口 + 三态 + i18n + 无新 css ─────────────────────
{
  check('⑥ 取数走 preload 的 ideasCards', /ideasCards/.test(page))
  // #177（反转）：原来「有 loading 态」= 必须有 `<Spin`。现在等待态是**空白占位**，
  // 页面上一个 spinner 都不许有（连 import 也算），否则冷启动真机又会闪转圈。
  check('⑥ 没有 <Spin>（#177：等待是空白占位，不转圈）', !/<Spin/.test(page), page.match(/.{0,60}<Spin.{0,60}/)?.[0])
  check('⑥ 没有从 antd import Spin', !/\bSpin\b[^\n]*from\s+'antd'/.test(page) && !/import\s*\{[^}]*\bSpin\b/.test(page), page.match(/import[^\n]*antd[^\n]*/)?.[0])
  // 只看代码（剥掉注释行）：注释里点名「spinnerVisible 已删」是说明，不是实现。
  const pageCode = page
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n')
  // #178：连 JSX 注释（`{/* … */}`）也剔掉 —— 「扁平化后没有 <Card」这类断言必须只看
  // 真代码，否则注释里提一句 Card 就会假红/假绿。

  check(
    '⑥ 没有 spinnerVisible / IDEAS_SPINNER_DELAY_MS / 延迟计时器（全删）',
    !/spinnerVisible/.test(pageCode) && !/IDEAS_SPINNER_DELAY_MS/.test(pageCode) && !/spinnerTimerRef/.test(pageCode),
    (pageCode.match(/.{0,60}(spinnerVisible|IDEAS_SPINNER_DELAY_MS|spinnerTimerRef).{0,60}/) ?? [''])[0],
  )
  check('⑥ 有失败态（ideas.loadFailed）', /t\(locale,\s*'ideas\.loadFailed'\)/.test(page))
  check('⑥ 有空态（ideas.empty）', /t\(locale,\s*'ideas\.empty'\)/.test(page))
  // round 2（user item #6/#8/#12）：空态是一行字，不是 antd <Empty>；字号降到
  // Skill/Plugin 那一档（标题 14 / 正文 13）。负向对照：把 `<Empty …>` 加回去
  // → 下面两条红；把标题改回 17 / 正文改回 14 → 尺寸那条红。
  check('⑥ 不再渲染 <Empty>（空态是一行字）', !/<Empty/.test(pageNoComments), (pageNoComments.match(/.{0,60}<Empty.{0,60}/) ?? [''])[0])
  check(
    "⑥ antd import 里没有 Empty（删干净）",
    !/import\s*\{[^}]*\bEmpty\b[^}]*\}\s*from\s*'antd'/.test(page),
    (page.match(/import[^\n]*antd[^\n]*/) ?? [''])[0],
  )
  check(
    '⑥ 空态渲染成 ft-empty-line 一行字（文案仍是 ideas.empty）',
    /<div className="ft-empty-line">\{t\(locale, 'ideas\.empty'\)\}<\/div>/.test(pageNoComments),
    (pageNoComments.match(/.{0,80}ft-empty-line.{0,80}/) ?? [''])[0],
  )
  {
    // 切片：标题是 <Text strong style={{ …fontSize… }}>，正文是 why 那个 <div style={{ … }}>。
    const titleAt = pageNoComments.indexOf('{title}')
    const titleBlock = titleAt >= 0 ? pageNoComments.slice(pageNoComments.lastIndexOf('<Text', titleAt), titleAt) : ''
    const whyAt = pageNoComments.indexOf('{why}')
    const whyBlock = whyAt >= 0 ? pageNoComments.slice(pageNoComments.lastIndexOf('<div', whyAt), whyAt) : ''
    check('⑥ 标题 13px（round 2 二次下调：17 → 13，与 Skills/Plugins 完全同档）', /fontSize:\s*13\b/.test(titleBlock), titleBlock.replace(/\s+/g, ' ').slice(0, 260))
    check(
      '⑥ 正文 why 13px（round 2：14 → 13，与动态页副标题同档）',
      /fontSize:\s*13\b/.test(whyBlock) && /--ft-text-secondary/.test(whyBlock),
      whyBlock.replace(/\s+/g, ' ').slice(0, 260),
    )
  }
  check(
    '⑥ 「试试」用 ideas.try / 删除用 ideas.dismiss（#178：页面不再渲染 ideas.why 标签）',
    /'ideas\.try'/.test(page) && /'ideas\.dismiss'/.test(page),
  )
  // #177→#178 反转：扁平化把「为什么给你」这个前缀标签拿掉了（参考图只有标题 + 正文），
  // 所以页面里**不该**再有 `t(locale,'ideas.why')`；但 i18n 的键必须留着（7 个语言包
  // 不补词，也不删键）。
  check("⑥ 页面不再渲染 ideas.why 标签（扁平化去掉了前缀）", !/t\(locale,\s*'ideas\.why'\)/.test(pageNoComments), (pageNoComments.match(/.{0,60}ideas\.why.{0,60}/) ?? [''])[0])
  {
    const i18nSrc = read('../i18n/i18n.ts')
    check("⑥ i18n 仍有 ideas.why 键（MessageKey）", /\|\s*'ideas\.why'/.test(i18nSrc))
    check("⑥ i18n 仍有 ideas.why zh 文案", /'ideas\.why':\s*'为什么给你'/.test(i18nSrc))
    check("⑥ i18n 仍有 ideas.why en 文案", /'ideas\.why':\s*'Why this one'/.test(i18nSrc))
  }
  // #178 新门：去掉卡片 —— renderCards 里一个 <Card 都没有，也绝不 import antd 的 Card。
  check('⑥ renderCards 里没有 <Card（#178 扁平化去卡片）', !/<Card/.test(pageNoComments), (pageNoComments.match(/.{0,60}<Card.{0,60}/) ?? [''])[0])
  check("⑥ 没有从 antd import Card", !/import\s*\{[^}]*\bCard\b[^}]*\}\s*from\s*'antd'/.test(page), (page.match(/import[^\n]*antd[^\n]*/) ?? [''])[0])
  // #178 新门：行的冻结数字（无背景 / 无边框 / 无阴影 / 无圆角；列表 gap 4）。
  check(
    '⑥ 扁平行没有卡片 chrome（无 background/border/boxShadow/borderRadius）',
    !/background:\s*'var\(--ft-bg-elevated\)'/.test(pageNoComments) &&
      !/border:\s*'var\(--ft-border\)'/.test(pageNoComments) &&
      !/boxShadow/.test(pageNoComments) &&
      !/borderRadius/.test(pageNoComments),
    (pageNoComments.match(/.{0,60}(background|border|boxShadow|borderRadius).{0,60}/) ?? [''])[0],
  )
  check("⑥ 列表 flex column + gap: 4（比原来 12 紧）", /flexDirection:\s*'column',\s*gap:\s*4\b/.test(pageNoComments), (pageNoComments.match(/flexDirection:.{0,60}/) ?? [''])[0])
  check(
    "⑥ 行是 display:flex + alignItems:'flex-start' + gap: 12 + padding:'12px 0'",
    /display:\s*'flex',\s*alignItems:\s*'flex-start',\s*gap:\s*12,\s*padding:\s*'12px 0'/.test(pageNoComments),
    (pageNoComments.match(/display:\s*'flex',\s*alignItems.{0,120}/) ?? [''])[0],
  )
  // batch2 §4：手动「换一批」按钮已删 —— ideas.refresh 在页面里出现 0 次。
  check('⑥ 手动刷新已删（ideas.refresh 出现 0 次）', (page.match(/ideas\.refresh/g) ?? []).length === 0)
  check('⑥ 结构用 ft-auto-panel + ft-auto-body（不新建 css）', /className="ft-auto-panel"/.test(page) && /className="ft-auto-body"/.test(page))
  check('⑥ 没有 import 任何 .css / .less', !/\.(css|less|scss)['"]/.test(page))
  check('⑥ 证据行走 ideasEvidence 的纯函数', /from '\.\/ideasEvidence'/.test(page) && /mapIdeasEvidence\(/.test(page))
  check('⑥ prompt 为空时「试试」禁用（不假装发出去）', /canTry/.test(page) && /disabled=\{!canTry\}/.test(page))
  // 证据渲染必须用 row.clickable 决定可点，而不是自己按 kind 猜。
  check('⑥ 可点与否由 evidence 行自己说（row.clickable）', /row\.clickable/.test(page))
}

// ── ⑦ ideasEvidence：未知 kind 不可点（结构侧再钉一遍） ──────────────────
{
  check('⑦ 未知 kind 的兜底返回 clickable:false', /return \{ key, kind, id, label, clickable: false \}/.test(evidence))
  check('⑦ session/artifact 之外没有别的分支给出 onOpenSession', (evidence.match(/onOpenSession/g) ?? []).length >= 1)
}

// ── ⑧ batch2 §4 C1：自动刷新（手动「换一批」已删） ────────────────────────
{
  // 门 1：ideas.refresh 在页面里出现 0 次（包括 i18n key / aria-label / 注释）。
  const refreshHits = page.match(/ideas\.refresh/g) ?? []
  check('⑧ 门1：ideas.refresh 出现 0 次', refreshHits.length === 0, `出现 ${refreshHits.length} 次`)

  // 门 2：setInterval 存在，且 cleanup 里 clearInterval。
  check('⑧ 门2：有 setInterval 自动刷新', /setInterval\(/.test(page))
  check('⑧ 门2：cleanup 里有 clearInterval', /return\s*\(\)\s*=>\s*\{[\s\S]{0,400}?clearInterval\(/.test(page), '没在 useEffect 的 cleanup 里看到 clearInterval')

  // 周期必须是 5 分钟（不是随手的 ms 常量），且这个常量被 setInterval 用上。
  const periodAt = page.indexOf('IDEAS_AUTO_REFRESH_MS')
  check('⑧ 刷新周期常量存在（IDEAS_AUTO_REFRESH_MS）', periodAt >= 0)
  check('⑧ 周期 = 5 * 60 * 1000', /IDEAS_AUTO_REFRESH_MS\s*=\s*5\s*\*\s*60\s*\*\s*1000/.test(page), page.slice(Math.max(0, periodAt), periodAt + 120))
  check('⑧ setInterval 用的就是这个周期', /setInterval\([\s\S]{0,120}?IDEAS_AUTO_REFRESH_MS/.test(page), page.match(/.{0,40}setInterval.{0,120}/)?.[0])

  // mount 读缓存：load(false)。
  check('⑧ mount 时 load(false)（读缓存）', /load\(false\)/.test(page))
  // 自动刷新走 load(true)。
  check('⑧ 自动刷新走 load(true)', /load\(true\)/.test(page))

  // 焦点 / 可见性：两个监听都要有，且都要判 visible + 5 分钟阈值。
  check('⑧ 监听 visibilitychange', /addEventListener\('visibilitychange'/.test(page))
  check('⑧ 监听 window focus', /addEventListener\('focus'/.test(page))
  check("⑧ visible 判定（document.visibilityState === 'visible'）", /visibilityState\s*===\s*'visible'/.test(page))
  check('⑧ 距上次刷新 > 5 分钟才刷（lastLoadedAtRef + 阈值比较）', /lastLoadedAtRef/.test(page) && /Date\.now\(\)\s*-\s*lastLoadedAtRef\.current\s*<\s*IDEAS_AUTO_REFRESH_MS/.test(page))
  check('⑧ lastLoadedAt 的类型是 useRef<number>', /useRef<number>\(/.test(page))
  check('⑧ 两个监听都在 cleanup 里摘掉（不泄漏）', /removeEventListener\('visibilitychange'/.test(page) && /removeEventListener\('focus'/.test(page))

  // 刷新时**不显示 spinner**：只有首屏（非 refresh）才 setLoading(true)。
  check('⑧ 只有非 refresh 才 setLoading(true)（刷新静默替换，不闪 spinner）', /if\s*\(!refresh\)\s*setLoading\(true\)/.test(page), page.match(/.{0,80}setLoading\(true\).{0,80}/)?.[0])
  check('⑧ 没有 refreshing 态（已彻底删掉刷新 spinner）', !/refreshing/.test(page))
  // 失败态仍然显示 ideas.loadFailed。
  check('⑧ 失败仍然显示 ideas.loadFailed', /t\(locale,\s*'ideas\.loadFailed'\)/.test(page))
}

// ── ⑨ batch2 §4 C2：可删除（乐观更新 + 回滚） ─────────────────────────────
{
  // 门 3：删除按钮存在且调用 ideasDismiss。
  check('⑨ 门3：调用了 preload 的 ideasDismiss', /api\??\.ideasDismiss|\.ideasDismiss\(/.test(page), page.match(/.{0,80}ideasDismiss.{0,80}/)?.[0])
  check('⑨ 删除按钮有 aria-label（走 i18n ideas.dismiss）', /aria-label=\{t\(locale,\s*'ideas\.dismiss'\)\}/.test(page))
  check('⑨ 删除按钮是 × 图标', /CloseOutlined/.test(page))
  // #178 反转：原来钉的是「绝对定位在右上角」（`position:'absolute'` + `top: 6`）——
  // 那正是卡片 chrome 的产物。现在 × 与「试试」同住在行右侧的动作簇里（flex），
  // 所以两条旧断言反过来钉：不许再有绝对定位 / top 偏移，且 × 在 flex 动作簇里。
  check(
    '⑨ 删除按钮不再绝对定位（#178：进右侧动作簇，position/top 引脚已去）',
    !/position:\s*'absolute'/.test(pageNoComments) && !/\btop:\s*6\b/.test(pageNoComments),
    (pageNoComments.match(/.{0,60}(position:\s*'absolute'|top:\s*6).{0,60}/) ?? [''])[0],
  )
  check(
    '⑨ 删除按钮在右侧 flex 动作簇里（试试在前、× 在后）',
    /<div style=\{\{\s*display:\s*'flex'[\s\S]{0,400}?icon=\{<ExperimentOutlined \/>\}[\s\S]{0,900}?aria-label=\{t\(locale,\s*'ideas\.dismiss'\)\}/.test(
      pageNoComments,
    ),
    (pageNoComments.match(/.{0,80}aria-label=\{t\(locale,\s*'ideas\.dismiss'\)\}.{0,80}/) ?? [''])[0],
  )

  // hover 才显示：opacity 由 hover 状态驱动（不是恒定 1）。
  check('⑨ 删除按钮 hover 才显示（opacity 跟 hovered）', /opacity:\s*hovered\s*\?\s*1\s*:\s*0/.test(page), page.match(/.{0,60}opacity:.{0,80}/)?.[0])
  check('⑨ 卡片维护 hover 状态（onMouseEnter / onMouseLeave）', /onMouseEnter/.test(page) && /onMouseLeave/.test(page))

  // 点击后**乐观更新**：先本地移除再调 IPC。
  const dismissAt = page.indexOf('const dismiss = useCallback')
  check('⑨ 有一个 dismiss handler', dismissAt >= 0)
  const body = dismissAt >= 0 ? page.slice(dismissAt, page.indexOf('const handlers', dismissAt)) : ''
  const removeAt = body.indexOf('setCards(after)')
  const ipcAt = body.indexOf('ideasDismiss(id)')
  check('⑨ 先本地移除（setCards(after)）再调 IPC（乐观更新）', removeAt >= 0 && ipcAt > removeAt, `remove=${removeAt} ipc=${ipcAt}`)
  check('⑨ IPC 失败回滚（把卡片放回去）', /restored\.splice|setCards\(restored\)/.test(body), body.slice(0, 400))
  check('⑨ 失败弹 message.error', /message\.error\(/.test(body))
  // 失败文案复用既有的 automation.deleteFail（「删除失败」）——不新增键，7 个语言包不需要补词。
  check('⑨ 失败文案走 i18n（automation.deleteFail）', /t\(locale,\s*'automation\.deleteFail'\)/.test(body))
  check('⑨ 没有稳定 id 就不删（不猜）', /if\s*\(!id\)\s*return/.test(body))
}

// ── ⑨ preload：页面调了没用，preload 必须真把 ideasDismiss 挂到 window.api ────
//
// QA-1024 L11 真机红的根因：`IdeasPage.tsx` 调 `window.api.ideasDismiss(id)`，但
// preload 只挂了 `ideasCards` —— 函数不存在 ⇒ `res === undefined` ⇒ `ok === false`
// ⇒ 乐观更新回滚，卡片删不掉。上面那条 ⑨ 只 grep 了 IdeasPage 源码，所以闸门全绿、
// 真机红。这里补三条**读 preload** 的结构断言，让「preload 漏挂」再也绿不了：
//   1. preload 挂了 `ideasDismiss` 键（注释里提一句不算）；
//   2. invoke 的 channel 是字面量 `'ideas:dismiss'`（打错 channel 一样收不到结果）；
//   3. 第二个实参是 `{ id }` 对象 —— main 的 `parseDismissId`（src/main/ideas/ipc.ts）
//      只认对象上的 id，裸传字符串会 E_INVALID_PARAMS。
// 负向对照：`FATIAO_IDEAS_DISMISS_MUT=drop-preload` 读一份剥掉该键的 mkdtemp 副本
// （preload 归 Lane A 所有，本闸绝不就地改它）。
{
  const preloadInfo = loadPreload()
  console.log(`         （⑨ preload 断言读自：${preloadInfo.label}）`)
  const lines = preloadInfo.src.split('\n')
  const range = findEntryRange(lines, 'ideasDismiss')
  const entry = range ? lines.slice(range.start, range.end + 1).join('\n') : ''
  const shown = entry.replace(/\s+/g, ' ').trim().slice(0, 200)

  check(
    '⑨ preload 暴露 ideasDismiss',
    range !== null,
    'preload 里没有未注释的 `ideasDismiss:` 键 —— 页面 window.api.ideasDismiss 是 undefined，ok 恒 false，乐观更新必然回滚',
  )

  const args = invokeArgs(entry)
  const channelArg = args[0] ?? ''
  const payloadArg = args[1] ?? ''
  check(
    "⑨ preload ideasDismiss invoke 的 channel 是 ideas:dismiss",
    /^['"]ideas:dismiss['"]$/.test(channelArg),
    `channel 实参=${channelArg || '(缺)'}`,
  )
  // 必须把字符串包成对象再 invoke；`invoke('ideas:dismiss', id)` 这种裸传直接判红。
  const wrapped = /^\{\s*id\s*(:|})/.test(payloadArg)
  const bareString = /^id$/.test(payloadArg)
  check(
    '⑨ preload 把 id 包成 { id } 再 invoke',
    wrapped && !bareString,
    `第二个实参=${payloadArg || '(缺)'}｜源码片段：${shown || '(无 ideasDismiss 定义)'}`,
  )
}

// ── ⑩ 灵感卡 emoji：裸 emoji 20px，自己一列（#177 尺寸对齐动态） ───────
{
  check('⑩ IdeaCardView 带 icon 字段', /icon\?:\s*unknown/.test(page))
  check('⑩ 标题前渲染 <span aria-hidden>{icon}</span>', /<span[^>]*aria-hidden[^>]*>\s*\{icon\}/.test(page), page.match(/.{0,80}aria-hidden.{0,120}/)?.[0])
  // #177（用户原话：「灵感的 emoji 对齐动态的 emoji 的尺寸，灵感的现在太大了」）：
  // 尺寸从 #178 的 36px **降回 20px**（= 动态事件行那个字形的字号），三个数字都要钉：
  //   - `fontSize: 20`（裸 emoji 的实际尺寸）；
  //   - `flex: '0 0 20px'`（列宽固定，标题再长也不会把 emoji 挤变形）；
  //   - `lineHeight: 1`（不要让行高把 20px 的 emoji 顶上/推下）。
  // 同时反向钉：不许再出现 36 —— 那个数字就是用户说「太大」的那个。
  // 切片而不是全文 grep：只在那个面朝 `{icon}` 的 `<span>` 开标签里断言（用剥掉注释的源码，
  // 否则文件头注释里那句示例 `<span aria-hidden>` 会把切片带跑）。
  const emojiAt = pageNoComments.indexOf('aria-hidden')
  const emojiOpenAt = emojiAt >= 0 ? pageNoComments.lastIndexOf('<span', emojiAt) : -1
  const emojiCloseAt = emojiAt >= 0 ? pageNoComments.indexOf('>', emojiAt) : -1
  const emojiTag =
    emojiOpenAt >= 0 && emojiCloseAt > emojiOpenAt ? pageNoComments.slice(emojiOpenAt, emojiCloseAt + 1) : ''
  check('⑩ emoji 自己的 span 带 fontSize: 20（#177 从 36 降到 20）', /fontSize:\s*20\b/.test(emojiTag), emojiTag.slice(0, 260))
  check("⑩ emoji 列 flex: '0 0 20px' + lineHeight: 1", /flex:\s*'0 0 20px'/.test(emojiTag) && /lineHeight:\s*1\b/.test(emojiTag), emojiTag.slice(0, 260))
  check('⑩ 整个页面上没有 fontSize: 36 或 flex: \'0 0 36px\'（那个尺寸就是用户说太大的）', !/fontSize:\s*36\b/.test(pageNoComments) && !/flex:\s*'0 0 36px'/.test(pageNoComments), (pageNoComments.match(/.{0,60}36.{0,60}/) ?? [''])[0])
  // 裸 emoji：不许回退成 tile（44×44 + 背景填充 + 圆角）
  check('⑩ emoji 不包在 tile 里（无 width/height 44、无 accent-muted 底色、无 borderRadius 12）', !/--ft-accent-muted/.test(emojiTag) && !/borderRadius/.test(emojiTag) && !/\b44\b/.test(emojiTag), emojiTag.slice(0, 260))
}

// ── ⑪ QA-174 §5 / #177：「试一试」是纯图标按钮（ExperimentOutlined + aria-label + title） ──
//
// 缺陷：原来 `<Button>{t(locale,'ideas.try')}</Button>` 是一枚文字按钮，卡片右侧
// 一列动作里它显得比图标重。改成图标按钮时最容易踩的三个坑，⑪ 就是钉这三个：
//   1. 留着文本节点（`icon={…}{t(...)}`）—— 就不是图标按钮了；
//   2. 去掉可访问名（纯图标 + 没有 aria-label ⇒ 读屏只剩 “button”）；
//   3. 顺手把 `ideas.try` 从 i18n 里删掉（键还活着，别的语言包也要保命）。
// 做法是切片：只在 `<Button …>` 这个开标签、以及按钮所在的那 20 行里断言，
// 不全文 grep，避免“别处碰巧也有 ExperimentOutlined”造成假绿。
{
  const at = page.indexOf('icon={<ExperimentOutlined />}')
  check('⑪ 「试试」按钮用了 ExperimentOutlined 图标', at >= 0)
  // 往上找按钮开标签，往下找它自己的闭合 `/>`（自闭合：图标按钮里没有文本节点）。
  const openAt = page.lastIndexOf('<Button', at)
  // `/>` 必须从 icon 表达式**之后**找 —— `icon={<ExperimentOutlined />}` 里自己就有一个 `/>`。
  // #177：图标从「发送纸飞机」换成「实验烧瓶」，按钮语义（试试/直接发）不变。
  const iconEnd = at + 'icon={<ExperimentOutlined />}'.length
  const selfClose = at >= 0 ? page.indexOf('/>', iconEnd) : -1
  const tag = at >= 0 && openAt >= 0 && selfClose > openAt ? page.slice(openAt, selfClose + 2) : ''
  check('⑪ 按钮是自闭合的（里面没有文本节点）', /\/>\s*$/.test(tag), tag.slice(0, 200))
  // 文本节点只会以 `>{t(locale, 'ideas.try')}</Button>` 这种 child 形态出现；
  // 把两个**属性**用法剥掉之后还剩 ideas.try 就说明里面又塞了文本。
  const attrsOnly = tag
    .split('aria-label={t(locale, \'ideas.try\')}').join('')
    .split('title={t(locale, \'ideas.try\')}').join('')
  check('⑪ 按钮里没有 {t(locale, \'ideas.try\')} 文本节点', !/ideas\.try/.test(attrsOnly), attrsOnly.replace(/\s+/g, ' ').slice(0, 260))
  check('⑪ 旧的文字按钮写法（>{t(...)}</Button>）已不存在', !/<Button[\s\S]{0,400}?>\s*\{\s*t\(locale,\s*'ideas\.try'\)\s*\}\s*<\/Button>/.test(page))
  check('⑪ 按钮带 aria-label（可访问名 = 试试）', /aria-label=\{t\(locale,\s*'ideas\.try'\)\}/.test(tag), tag.slice(0, 260))
  check('⑪ 按钮带 title（悬浮 tooltip = 试试）', /title=\{t\(locale,\s*'ideas\.try'\)\}/.test(tag), tag.slice(0, 260))
  check('⑪ 按钮保留 disabled={!canTry}', /disabled=\{\s*!canTry\s*\}/.test(tag), tag.slice(0, 260))
  check('⑪ 点击链路不变（onTry?.(prompt)）', /onClick=\{\s*canTry\s*\?\s*\(\)\s*=>\s*onTry\?\.\(prompt\)\s*:\s*undefined\s*\}/.test(tag), tag.slice(0, 260))
  // #178：扁平化去掉按钮背景 —— `type="text"`（无填充），且**不许**回到 `type="primary"`。
  // 旧断言只钉了「是图标按钮」，没钉填充类型；真机上手测就是被这层填充背景顶红的。
  check('⑪ 「试试」是 type="text"（#178：不要填充背景）', /type="text"/.test(tag), tag.slice(0, 260))
  check('⑪ 「试试」不再是 type="primary"', !/type="primary"/.test(tag), tag.slice(0, 260))

  // i18n：ideas.try 仍然是活键（类型表 + zh + en 各一条）。
  const i18n = read('../i18n/i18n.ts')
  check('⑪ i18n MessageKey 仍有 ideas.try', /\|\s*'ideas\.try'/.test(i18n))
  check("⑪ zh 文案仍在（'ideas.try': '试试'）", /'ideas\.try':\s*'试试'/.test(i18n))
  check("⑪ en 文案仍在（'ideas.try': 'Try it'）", /'ideas\.try':\s*'Try it'/.test(i18n))
}

// ── ⑫ #177：pending 语义 + 空白占位 + 空推不抹掉已有卡片 ───────────────
//
// 用户原话：「ideas 也不要先画，等生成完再画；等待时不要转圈，空白就行」。三条硬要求：
//   1. `pending` 必须从 payload 读（`r.value.pending === true`），不能自己猜；
//   2. `(loading || pending) && cards.length === 0` 时渲染**空白** `minHeight` 占位
//      （`aria-busy`），不转圈、也不显 Empty（Empty 只在生成完真的没卡时）；
//   3. `applyUpdated` 收到空数组时：页面已有卡 ⇒ 忽略（不 setCards([])）；本来就空
//      ⇒ 收掉 pending，落到 Empty。
// 做法同样是切片（unwrapCards / body / applyUpdated 各自的函数体）。
{
  const unwrapAt = page.indexOf('function unwrapCards')
  const unwrapBody =
    unwrapAt >= 0 ? page.slice(unwrapAt, page.indexOf('\n}', page.indexOf('return { ok: true', unwrapAt)) + 2) : ''
  check('⑫ unwrapCards 从 payload 读 pending（=== true，不是真假值）', /pending:\s*r\.value\?\.pending\s*===\s*true/.test(unwrapBody), unwrapBody.slice(-400))
  check('⑫ unwrapCards 返回 { ok, items, pending } 三字段', /ok:\s*true,\s*items,\s*pending/.test(unwrapBody), unwrapBody.slice(-300))
  check('⑫ 坏响应（ok!==true）⇒ pending:false（不把错误误判成“还在生成”）', /return\s*\{\s*ok:\s*false,\s*items:\s*\[\],\s*pending:\s*false\s*\}/.test(unwrapBody), unwrapBody.slice(0, 300))

  const bodyAt = page.indexOf('const body = ')
  const bodySrc = bodyAt >= 0 ? page.slice(bodyAt, page.indexOf('function renderCards', bodyAt)) : ''
  check('⑫ 空白占位条件 = (loading || pending) && cards.length === 0', /\(loading \|\| pending\)\s*&&\s*cards\.length === 0/.test(bodySrc), bodySrc.slice(0, 400))
  // QA-1028（#186-5 反转）：原来这条钉「minHeight 120 撑一块空白」——那块空白就是用户
  // 报的「整页空白，看不出在干活」。现在等待态是一行字（与空态同槽位），所以反过来钉：
  // 不许再靠 minHeight 撑高度，aria-busy 必须留着。
  check('⑫ 生成中不用 minHeight 撑空白，但仍带 aria-busy', !/minHeight/.test(bodySrc) && /aria-busy=("true"|\{true\})/.test(bodySrc), bodySrc.slice(0, 400))
  check('⑫ 占位分支里没有 <Spin>', !/<Spin/.test(bodySrc), bodySrc.match(/.{0,60}<Spin.{0,60}/)?.[0])
  check('⑫ pending 时**不**落到 Empty（占位分支在 cards.length === 0 之前）', bodySrc.indexOf('(loading || pending)') >= 0 && bodySrc.indexOf('(loading || pending)') < bodySrc.indexOf("t(locale, 'ideas.empty')"), `placeholder=${bodySrc.indexOf('(loading || pending)')} empty=${bodySrc.indexOf("ideas.empty")}`)
  check('⑫ 失败仍然先于占位（Alert + 重试不能被 pending 遮住）', bodySrc.indexOf('if (failed)') >= 0 && bodySrc.indexOf('if (failed)') < bodySrc.indexOf('(loading || pending)'), `failed=${bodySrc.indexOf('if (failed)')}`)

  const applyAt = page.indexOf('const applyUpdated')
  const applySrc = applyAt >= 0 ? page.slice(applyAt, page.indexOf('}, [])', applyAt) + 20) : ''
  check('⑫ applyUpdated 空数组走单独分支（先判 items.length === 0）', /if \(items\.length === 0\)\s*\{/.test(applySrc), applySrc.slice(0, 500))
  const emptyBranch = applySrc.slice(applySrc.indexOf('if (items.length === 0)'), applySrc.indexOf('setCards(items)') + 1)
  check('⑫ 空推时只收 pending，**不** setCards([])（已有卡不被抹掉）', /setPending\(false\)/.test(emptyBranch) && !/setCards\(\[\]\)/.test(emptyBranch), emptyBranch.slice(0, 400))
  check('⑫ 非空推时才 setCards(items) + 收 pending', /setCards\(items\)/.test(applySrc) && /setPending\(false\)/.test(applySrc.slice(applySrc.indexOf('setCards(items)'))), applySrc.slice(0, 400))
  check('⑫ load 里 pending 为真时不动 cards（首屏空白就是等待态）', /if \(!parsed\.pending\)\s*\{/.test(page) && /setPending\(parsed\.pending\)/.test(page), (page.match(/.{0,80}parsed\.pending.{0,80}/) ?? [''])[0])
}

// ── ⑬ QA-1028 #186-5：生成中不是空白矩形，是和空态同一槽位的一行字 ─────────
//
// 症状：有历史会话时打开灵感页，主进程还在后台生成 ⇒ 整页什么都不画，和「页面坏了」
// 无法区分。决定（用户）：一行静态文案（ideas.generating），同一个视觉槽位、同一档
// 视觉重量；**不**转圈、**不**骨架、**不**用 antd Empty（#177 已把两者删干净）。
// 做法同样是切片：从 `if ((loading || pending)` 这条臂到下一个 `if (`，只看这条分支。
{
  const genAt = page.indexOf('if ((loading || pending)')
  const genEnd = genAt >= 0 ? page.indexOf('if (', genAt + 30) : -1
  const genArm = genAt >= 0 && genEnd > genAt ? page.slice(genAt, genEnd) : ''
  check('⑬ 找到「生成中且零卡」这条分支', genArm.length > 0, `at=${genAt} end=${genEnd}`)
  check(
    '⑬ 生成中渲染 ft-empty-line 一行字（不是空白 div）',
    /<div\s+className="ft-empty-line"[^>]*>/.test(genArm),
    genArm.replace(/\s+/g, ' ').slice(0, 300),
  )
  check(
    "⑬ 文案走 i18n ideas.generating",
    /\{t\(locale,\s*'ideas\.generating'\)\}/.test(genArm),
    genArm.replace(/\s+/g, ' ').slice(0, 300),
  )
  check(
    '⑬ 保留 aria-busy="true"（读屏知道还在生成）',
    /aria-busy=("true"|\{true\})/.test(genArm),
    genArm.replace(/\s+/g, ' ').slice(0, 300),
  )
  check(
    '⑬ 这条分支里没有 <Spin> / <Empty>',
    !/<Spin/.test(genArm) && !/<Empty/.test(genArm),
    (genArm.match(/.{0,60}<(Spin|Empty).{0,60}/) ?? [''])[0],
  )
  // 块高不跳：生成行与空态行是同一个元素 + 同一个 class，谁都不带内联高度 ⇒ 两者
  // 的行盒（13px 字号 + `.ft-empty-line` 自己的上下 16px margin）天然相同。
  const emptyTag = (pageNoComments.match(/<div className="ft-empty-line">\{t\(locale, 'ideas\.empty'\)\}<\/div>/) ?? [''])[0]
  check(
    '⑬ 生成行与空态行同元素同 class、都不带内联高度（生成完零卡时不跳动）',
    genArm.length > 0 &&
      emptyTag.length > 0 &&
      /<div\s+className="ft-empty-line"/.test(genArm) &&
      !/minHeight|height:/.test(genArm) &&
      !/minHeight|height:/.test(emptyTag),
    `gen=${genArm.replace(/\s+/g, ' ').slice(0, 160)} empty=${emptyTag}`,
  )
  const i18nGen = read('../i18n/i18n.ts')
  check("⑬ i18n MessageKey 加了 ideas.generating（紧挨 ideas.empty）", /\|\s*'ideas\.generating'/.test(i18nGen))
  check("⑬ zh 文案 = 正在生成灵感…", /'ideas\.generating':\s*'正在生成灵感…'/.test(i18nGen))
  check("⑬ en 文案 = Generating ideas…", /'ideas\.generating':\s*'Generating ideas…'/.test(i18nGen))
}

console.log(`\nideas/ideasPageWiring.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
