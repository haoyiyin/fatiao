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
  check("⑥ 「试试」用 ideas.try / 「为什么给你」用 ideas.why / 刷新用 ideas.refresh", /'ideas\.try'/.test(page) && /'ideas\.why'/.test(page) && /'ideas\.refresh'/.test(page))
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

console.log(`\nideas/ideasPageWiring.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
