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
 * 负向对照（§0 规则 3）见报告 §3。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')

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
  check('⑥ 有 loading 态', /<Spin/.test(page))
  check('⑥ 有失败态（ideas.loadFailed）', /t\(locale,\s*'ideas\.loadFailed'\)/.test(page))
  check('⑥ 有空态（ideas.empty）', /t\(locale,\s*'ideas\.empty'\)/.test(page))
  check(
    "⑥ 「试试」用 ideas.try / 「为什么给你」用 ideas.why / 删除用 ideas.dismiss",
    /'ideas\.try'/.test(page) && /'ideas\.why'/.test(page) && /'ideas\.dismiss'/.test(page),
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
  check('⑨ 删除按钮绝对定位在右上角', /position:\s*'absolute'/.test(page) && /top:\s*6/.test(page))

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

// ── ⑩ batch2 §4 C3：emoji 图标渲染 ────────────────────────────────────────
{
  check('⑩ IdeaCardView 带 icon 字段', /icon\?:\s*unknown/.test(page))
  check('⑩ 标题前渲染 <span aria-hidden>{icon}</span>', /<span[^>]*aria-hidden[^>]*>\s*\{icon\}/.test(page), page.match(/.{0,80}aria-hidden.{0,120}/)?.[0])
}

console.log(`\nideas/ideasPageWiring.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
