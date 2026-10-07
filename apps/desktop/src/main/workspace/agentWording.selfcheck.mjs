#!/usr/bin/env node
/**
 * workspace/agentWording.selfcheck.mjs — gate for the inspector-chip "agent →
 * fatiao" rewrite (see `agentWording.ts`).
 *
 * Run: node --import tsx apps/desktop/src/main/workspace/agentWording.selfcheck.mjs
 *
 * Three-pronged:
 *   A) PURE: the mapping table answers with the branded string for every real
 *      editor string (all four locales) and with `null` for everything else —
 *      `pi-coding-agent`, `AGENTS.md`, npm names, code snippets, the hidden
 *      `Agent connected` badge, bare `agent`.
 *   B) REWRITER vs a mini-DOM: the chip is renamed in place (status dot kept),
 *      the tooltip is renamed, and every content surface (code sample, slide
 *      canvas, contenteditable, plain text) is left byte-identical. Idempotent.
 *   C) WIRING: `locale.ts` emits the rewriter + the table into the injected
 *      script, and buffers the tooltip portal like the other rewrites.
 *
 * Two negative controls, both with REAL mutations restored:
 *   ① strip the content guard → the code-sample fixture WOULD be rewritten;
 *   ② empty the mapping table  → old strings stop mapping (rewrite can't fire).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const {
  AGENT_WORDING_TABLE,
  AGENT_BADGE_BUTTON_SELECTOR,
  AGENT_TOOLTIP_SELECTOR,
  AGENT_WORDING_CONTENT_EXCLUDE_SELECTOR,
  normalizeAgentWordingText,
  agentWordingReplacementFor,
  hintWordingReplacementFor,
  HINT_WORDING_TABLE,
  buildAgentWordingRewriterSource,
} = await import('./agentWording.ts')

let failed = 0
function check(label, cond) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── A) pure mapping: every old string maps, everything else does not ─────────
{
  check('table has 20 entries (4 locales × {watch, watch-tip, not-watch, not-watch-tip, comment-placeholder})', AGENT_WORDING_TABLE.length === 20)
  const locales = new Set(AGENT_WORDING_TABLE.map((p) => p.old))
  check('table keys are unique', locales.size === AGENT_WORDING_TABLE.length)

  for (const pair of AGENT_WORDING_TABLE) {
    check(`maps "${pair.old}" → "${pair.next}"`, agentWordingReplacementFor(pair.old) === pair.next)
    check(`replacement changes the text for "${pair.old.slice(0, 24)}…"`, pair.old !== pair.next)
  }

  // Brand hygiene: the replacement must not carry the role name it replaces.
  const roleTokens = ['agent', 'Agent', 'エージェント', '代理']
  for (const pair of AGENT_WORDING_TABLE) {
    check(`"${pair.next.slice(0, 28)}…" carries no agent role token`, roleTokens.every((tok) => !pair.next.includes(tok)))
  }
  check('en brand is Fatiao', agentWordingReplacementFor('Agent is watching') === 'Fatiao is watching')
  check('zh-CN brand is 发条', agentWordingReplacementFor('Agent 正在关注') === '发条正在关注')
  check('ja brand is the Latin Fatiao', agentWordingReplacementFor('エージェント監視中') === 'Fatiao 監視中')

  // Normalization tolerates a newline-wrapped render.
  check('normalizes whitespace before lookup', agentWordingReplacementFor('  Agent\n  is   watching ') === 'Fatiao is watching')
  check('normalize collapses runs', normalizeAgentWordingText('  a\n\tb ') === 'a b')

  // THE "don't touch" guard — these must never map.
  const protectedStrings = [
    'pi-coding-agent',
    'AGENTS.md',
    '@earendil-works/pi-coding-agent',
    'npm install @open-slide/core',
    'const agent = 1;',
    // the top-toolbar badge is a DIFFERENT feature (hidden by locale.ts), not ours
    'Agent connected',
    'Agent disconnected',
    'agent',
    'Agent',
    'AGENT',
    '',
    '   ',
  ]
  for (const s of protectedStrings) {
    check(`protected string untouched: ${JSON.stringify(s)}`, agentWordingReplacementFor(s) === null)
  }
}

// ── mini-DOM: compound-selector subset, enough for the rewriter ──────────────
function matchCompound(el, part) {
  if (!el || el.nodeType !== 1) return false
  let rest = String(part).trim()
  if (!rest) return false
  const tag = rest.match(/^(\*|[a-zA-Z][\w-]*)/)
  if (tag) {
    rest = rest.slice(tag[0].length)
    if (tag[1] !== '*' && el.tagName !== tag[1].toUpperCase()) return false
  }
  while (rest.length) {
    let m
    if ((m = rest.match(/^\.([\w-]+)/))) {
      if (!el.classes.includes(m[1])) return false
      rest = rest.slice(m[0].length)
    } else if ((m = rest.match(/^\[\s*([\w-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\s*\]/))) {
      const name = m[1]
      const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4]
      if (!el.hasAttribute(name)) return false
      if (val !== undefined && el.getAttribute(name) !== val) return false
      rest = rest.slice(m[0].length)
    } else return false
  }
  return true
}
function matchesSelector(el, sel) {
  return String(sel)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((part) => matchCompound(el, part))
}

function makeEl(tag, opts = {}) {
  const attrs = new Map()
  for (const [k, v] of Object.entries(opts.attrs || {})) attrs.set(k, v === true ? '' : String(v))
  const el = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    classes: opts.classes || [],
    style: {},
    parentNode: opts.parent || null,
    _children: [],
    get children() {
      return el._children.filter((c) => c.nodeType === 1)
    },
    get childNodes() {
      return el._children
    },
    get firstChild() {
      return el._children[0] || null
    },
    get textContent() {
      return el._children.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('')
    },
    set textContent(v) {
      el._children = [{ nodeType: 3, nodeValue: String(v), nextSibling: null }]
    },
    appendChild(c) {
      c.parentNode = el
      el._children.push(c)
      return c
    },
    appendText(t) {
      el._children.push({ nodeType: 3, nodeValue: String(t), nextSibling: null })
      return el
    },
    setAttribute(k, v) {
      attrs.set(String(k), String(v))
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null
    },
    hasAttribute(k) {
      return attrs.has(k)
    },
    matches(sel) {
      return matchesSelector(el, sel)
    },
    closest(sel) {
      let n = el
      while (n) {
        if (n.nodeType === 1 && n.matches(sel)) return n
        n = n.parentNode
      }
      return null
    },
    querySelectorAll(sel) {
      const out = []
      const walk = (n) => {
        for (const c of n._children) {
          if (c.nodeType !== 1) continue
          if (c.matches(sel)) out.push(c)
          walk(c)
        }
      }
      walk(el)
      return out
    },
  }
  if (opts.text != null) el.appendText(opts.text)
  for (const c of opts.children || []) el.appendChild(c)
  return el
}

/** A real chip: button[type=button] + aria-hidden dot + label text. */
function makeChip(text) {
  const btn = makeEl('button', { attrs: { type: 'button' } })
  btn.appendChild(makeEl('span', { attrs: { 'aria-hidden': true, class: 'size-1.5' } }))
  btn.appendText(text)
  return btn
}
function makeTooltip(text) {
  return makeEl('div', { attrs: { 'data-slot': 'tooltip-content' }, text })
}

const EN_LABEL = 'Agent is watching'
const EN_LABEL_NEXT = 'Fatiao is watching'
const EN_TIP = 'The selected element is synced to your agent in real time.'
const EN_TIP_NEXT = 'The selected element is synced to Fatiao in real time.'
const ZH_LABEL = 'Agent 正在关注'
const ZH_LABEL_NEXT = '发条正在关注'
const ZH_TIP = '选取的元素会即时同步给 agent。'
const ZH_TIP_NEXT = '选取的元素会即时同步给发条。'

/** Fresh fixture graph; returns every node the assertions poke at. */
function buildFixture() {
  const body = makeEl('div')

  const badge = makeChip(EN_LABEL)
  const badgeNoDot = makeEl('button', { attrs: { type: 'button' }, text: EN_LABEL })
  const badgeWrongTag = makeEl('div', { text: EN_LABEL })
  const tooltip = makeTooltip(EN_TIP)

  // Content surfaces that must never be touched.
  const codeButton = makeChip(EN_LABEL)
  const pre = makeEl('pre', { children: [codeButton] })
  const codeTip = makeTooltip(EN_TIP)
  const code = makeEl('code', { children: [codeTip] })
  const canvasButton = makeChip(ZH_LABEL)
  const canvas = makeEl('div', { attrs: { 'data-osd-canvas': true }, children: [canvasButton] })
  const editableButton = makeChip(ZH_LABEL)
  const editable = makeEl('div', { attrs: { contenteditable: 'true' }, children: [editableButton] })
  const slideLocButton = makeChip(ZH_LABEL)
  const slideLoc = makeEl('div', { attrs: { 'data-slide-loc': true }, children: [slideLocButton] })
  const contentText = makeEl('span', { text: EN_LABEL })
  const codeText = makeEl('span', { text: 'pi-coding-agent' })

  for (const n of [badge, badgeNoDot, badgeWrongTag, tooltip, pre, code, canvas, editable, slideLoc, contentText, codeText]) {
    body.appendChild(n)
  }
  return {
    body,
    badge,
    badgeNoDot,
    badgeWrongTag,
    tooltip,
    codeButton,
    codeTip,
    canvasButton,
    editableButton,
    slideLocButton,
    contentText,
    codeText,
  }
}

function evalRewriter(source) {
  // eslint-disable-next-line no-new-func
  return new Function(`${source}; return rewriteFatiaoAgentWording;`)()
}

// ── B) rewriter vs the fixture ──────────────────────────────────────────────
{
  const rewrite = evalRewriter(buildAgentWordingRewriterSource())
  const f = buildFixture()
  const changed = rewrite(f.body, AGENT_WORDING_TABLE)
  check('renames the visible chip and its tooltip (2 hits)', changed === 2)
  check('chip label renamed', f.badge.textContent === EN_LABEL_NEXT)
  check('chip status dot preserved', f.badge.children.length === 1 && f.badge.children[0].getAttribute('aria-hidden') !== null)
  check('tooltip renamed', f.tooltip.textContent === EN_TIP_NEXT)
  check('chip without a status dot is NOT a match (structural gate)', f.badgeNoDot.textContent === EN_LABEL)
  check('non-button text is NOT a match (tag gate)', f.badgeWrongTag.textContent === EN_LABEL)
  check('code sample button untouched', f.codeButton.textContent === EN_LABEL)
  check('code sample tooltip untouched', f.codeTip.textContent === EN_TIP)
  check('slide canvas chip untouched', f.canvasButton.textContent === ZH_LABEL)
  check('contenteditable chip untouched', f.editableButton.textContent === ZH_LABEL)
  check('data-slide-loc chip untouched', f.slideLocButton.textContent === ZH_LABEL)
  check('plain content text untouched', f.contentText.textContent === EN_LABEL)
  check('npm/code text untouched', f.codeText.textContent === 'pi-coding-agent')

  // Idempotence: nothing maps a second time.
  const again = rewrite(f.body, AGENT_WORDING_TABLE)
  check('second run is a no-op', again === 0 && f.badge.textContent === EN_LABEL_NEXT)

  // zh-CN chip (the real macOS render) — clean graph, so the hit count is exact.
  const fzBody = makeEl('div')
  const badgeZh = makeChip(ZH_LABEL)
  const tipZh = makeTooltip(ZH_TIP)
  fzBody.appendChild(badgeZh)
  fzBody.appendChild(tipZh)
  const chZh = rewrite(fzBody, AGENT_WORDING_TABLE)
  check('zh-CN chip renamed', badgeZh.textContent === ZH_LABEL_NEXT)
  check('zh-CN tooltip renamed', tipZh.textContent === ZH_TIP_NEXT)
  check('zh-CN run renames chip + tooltip only', chZh === 2)

  // Comment textarea placeholder (fourth pass) — not a chip, not a hint line.
  const phBody = makeEl('div')
  const ta = makeEl('textarea', { attrs: { placeholder: 'Describe a change for the agent…' } })
  const taCode = makeEl('textarea', { attrs: { placeholder: 'Describe a change for the agent…' } })
  const prePh = makeEl('pre', { children: [taCode] })
  phBody.appendChild(ta)
  phBody.appendChild(prePh)
  const phHits = rewrite(phBody, AGENT_WORDING_TABLE)
  check('comment placeholder rewritten', ta.getAttribute('placeholder') === 'Describe a change for Fatiao…')
  check('comment placeholder inside pre untouched', taCode.getAttribute('placeholder') === 'Describe a change for the agent…')
  check('comment placeholder pass hits once', phHits === 1)

  // Empty table ⇒ the rewriter must do nothing at all.
  const f0 = buildFixture()
  check('empty table is inert (rewrite cannot fire)', rewrite(f0.body, []) === 0 && f0.badge.textContent === EN_LABEL)
}

// ── ① negative control: strip the content guard → protected text IS rewritten ─
{
  const guarded = buildAgentWordingRewriterSource()
  const unguarded = guarded.replace(/if \((btn|tip)\.closest && \1\.closest\(CONTENT\)\) continue;/g, '')
  check('guard strip changed the source (mutation is real)', unguarded !== guarded)
  check(
    'guard lines are present in the shipped source',
    guarded.includes('btn.closest && btn.closest(CONTENT)') &&
      guarded.includes('tip.closest && tip.closest(CONTENT)'),
  )

  const rewriteGuarded = evalRewriter(guarded)
  const rewriteUnguarded = evalRewriter(unguarded)

  const g = buildFixture()
  rewriteGuarded(g.body, AGENT_WORDING_TABLE)
  const u = buildFixture()
  rewriteUnguarded(u.body, AGENT_WORDING_TABLE)

  check('negative①: with the guard, the code-sample chip is untouched', g.codeButton.textContent === EN_LABEL)
  check('negative①: WITH THE GUARD STRIPPED the code sample WOULD be rewritten', u.codeButton.textContent === EN_LABEL_NEXT)
  check('negative①: with the guard, the canvas chip is untouched', g.canvasButton.textContent === ZH_LABEL)
  check('negative①: WITHOUT THE GUARD the canvas chip WOULD be rewritten', u.canvasButton.textContent === ZH_LABEL_NEXT)
}

// ── ② negative control: empty the mapping table → nothing maps (red) ─────────
{
  const removed = AGENT_WORDING_TABLE.splice(0, AGENT_WORDING_TABLE.length)
  try {
    check('negative②: with an empty table, a real editor string no longer maps', agentWordingReplacementFor(EN_LABEL) === null)
    check('negative②: with an empty table, the zh chip no longer maps', agentWordingReplacementFor(ZH_LABEL) === null)
    const rewrite = evalRewriter(buildAgentWordingRewriterSource())
    const f = buildFixture()
    check('negative②: with an empty table the chip stays unbranded', rewrite(f.body, AGENT_WORDING_TABLE) === 0 && f.badge.textContent === EN_LABEL)
  } finally {
    AGENT_WORDING_TABLE.push(...removed)
  }
  check('negative② restored: the mapping table works again', agentWordingReplacementFor(EN_LABEL) === EN_LABEL_NEXT)
}

// ── C) wiring: locale.ts emits the rewriter + table; ipc.ts installs it ──────
{
  const locale = readFileSync(join(here, 'locale.ts'), 'utf8')
  check('locale.ts imports the agent-wording module', locale.includes("from './agentWording'"))
  check('locale.ts sources the rewriter', locale.includes('buildAgentWordingRewriterSource()'))
  check('locale.ts serializes the mapping table', locale.includes('JSON.stringify(AGENT_WORDING_TABLE)'))
  check('locale.ts calls the rewriter inside scan()', locale.includes('rewriteFatiaoAgentWording(root, AGENT_WORDING, HINT_WORDING)'))
  check('locale.ts keeps the call fail-soft', /try \{ rewriteFatiaoAgentWording\(root, AGENT_WORDING, HINT_WORDING\); \} catch \(e\) \{\}/.test(locale))
  check('locale.ts serializes the hint table', locale.includes('JSON.stringify(HINT_WORDING_TABLE)'))

  const { buildWorkspaceLocaleScript } = await import('./locale.ts')
  const script = buildWorkspaceLocaleScript('zh-CN', 'dark')
  check('injected script carries the rewriter', script.includes('function rewriteFatiaoAgentWording('))
  check('injected script carries the real table', script.includes(JSON.stringify(ZH_LABEL)) && script.includes(JSON.stringify(ZH_LABEL_NEXT)))
  check('injected script observes characterData (re-assert after in-place edits)', script.includes('characterData: true'))

  check('badge selector is the pinned button markup', AGENT_BADGE_BUTTON_SELECTOR === 'button[type="button"]')
  check('tooltip selector is the pinned Radix slot', AGENT_TOOLTIP_SELECTOR === '[data-slot="tooltip-content"]')
  check(
    'content guard excludes code + canvas + contenteditable',
    ['pre', 'code', 'data-osd-canvas', 'contenteditable'].every((s) => AGENT_WORDING_CONTENT_EXCLUDE_SELECTOR.includes(s)),
  )
}

// ── D) hint family: "run /cmd in your agent" → plain language ───────────────
{
  check('hint table has 16 entries (4 hint families × 4 locales)', HINT_WORDING_TABLE.length === 16)

  // The rendered lines (prefix + code chip + suffix), verbatim from the pinned pack.
  const rendered = [
    ['Run /apply-comments in your agent to apply these.', 'apply-comments'],
    ['在你的代理中运行 /apply-comments 以应用这些更改。', 'apply-comments'],
    ['在你的代理中執行 /apply-comments 以套用這些變更。', 'apply-comments'],
    ['エージェントで /apply-comments を実行して適用してください。', 'apply-comments'],
    ['Run /create-slide in your agent to scaffold one.', 'create'],
    ['在 agent 中执行 /create-slide 开始创建。', 'create'],
    ['在 agent 中執行 /create-slide 開始建立。', 'create'],
    ['エージェントで /create-slide を実行してスライドを作成しましょう。', 'create'],
  ]
  const COMMENT_NEXT = '在当前会话中发送“应用这些评论”让这些更改生效。'
  const SLIDE_NEXT_ZH = '在当前会话中发送“新建幻灯片”开始创建。'
  const SLIDE_NEXT_ZH_TW = '在当前会话中发送“新建幻灯片”開始建立。'
  const COMMENT_NEXT_EN = 'Send “应用这些评论” in the current session to apply these changes.'
  const SLIDE_NEXT_EN = 'Send “新建幻灯片” in the current session to create one.'
  const expected = [
    COMMENT_NEXT_EN,
    COMMENT_NEXT,
    COMMENT_NEXT,
    COMMENT_NEXT_EN,
    SLIDE_NEXT_EN,
    SLIDE_NEXT_ZH,
    SLIDE_NEXT_ZH_TW,
    SLIDE_NEXT_EN,
  ]
  rendered.forEach(([line], i) => {
    check(`hint maps: ${line.slice(0, 30)}…`, hintWordingReplacementFor(line) === expected[i])
    check(`hint replacement drops the slash command: ${line.slice(0, 22)}…`, !String(expected[i]).includes('/'))
  })
  // The user's exact wording must survive verbatim.
  check('comments hint is the user’s exact sentence', HINT_WORDING_TABLE[1].next === COMMENT_NEXT)

  // D3: themes empty-state family (noThemes / noDemo) — slash command, no "agent" in en.
  const THEME_NEXT_EN = 'Ask Fatiao in the current session to create a theme.'
  const THEME_NEXT_ZH = '在当前会话里说“新建主题”来创建一个。'
  const DEMO_NEXT_EN = 'Ask Fatiao in the current session to generate a preview slide for this theme.'
  const DEMO_NEXT_ZH = '在当前会话里说“生成预览”来给这个主题做一张预览幻灯片。'
  const themeRendered = [
    ['Run /create-theme to author one — a markdown file under themes/ plus a sibling demo slide.', THEME_NEXT_EN],
    ['运行 /create-theme 来创建一个 — 一个位于 themes/ 的 markdown 文件，加上同名的 demo slide。', THEME_NEXT_ZH],
    ['執行 /create-theme 來建立一個 — 一個位於 themes/ 的 markdown 檔案，加上同名的 demo slide。', THEME_NEXT_ZH],
    ['/create-theme を実行して作成 — themes/ に markdown ファイルと同名の demo スライドを置きます。', THEME_NEXT_EN],
    ['Re-run /create-theme for this theme to generate a preview slide.', DEMO_NEXT_EN],
    ['对此主题重新运行 /create-theme 即可生成预览用的 slide。', DEMO_NEXT_ZH],
    ['對此主題重新執行 /create-theme 即可產生預覽用的 slide。', DEMO_NEXT_ZH],
    ['このテーマで /create-theme を再実行するとプレビュー用スライドが生成されます。', DEMO_NEXT_EN],
  ]
  for (const [line, next] of themeRendered) {
    check(`D3 hint maps: ${line.slice(0, 28)}…`, hintWordingReplacementFor(line) === next)
    check(`D3 replacement drops slash command: ${line.slice(0, 20)}…`, !String(next).includes('/'))
    check(`D3 replacement has no agent role: ${line.slice(0, 16)}…`, !/agent|代理|エージェント/i.test(String(next)))
  }
  check('D3: en noThemes is the plan example', HINT_WORDING_TABLE[8].next === THEME_NEXT_EN)
  check('D3: zh-CN noThemes is the plan example', HINT_WORDING_TABLE[9].next === THEME_NEXT_ZH)

  // "Don't touch" guard for this family too.
  const protectedHints = [
    'Run /apply-comments',                       // the command alone
    '/apply-comments',
    '在你的代理中运行 /apply-comments',            // prefix + command, no suffix
    'See docs: run /apply-comments in your agent to apply these. Then restart.', // longer paragraph
    'Agent is watching',                        // the OTHER family
    'pi-coding-agent',
    '',
  ]
  for (const s of protectedHints) {
    check(`hint protected: ${JSON.stringify(s)}`, hintWordingReplacementFor(s) === null)
  }

  // mini-DOM: the real render shape — a container with text + a code chip.
  const rewrite = evalRewriter(buildAgentWordingRewriterSource())
  const body = makeEl('div')
  const lineZh = makeEl('p', { children: [makeEl('code', { text: '/apply-comments' })] })
  lineZh._children = [
    { nodeType: 3, nodeValue: '在你的代理中运行 ', nextSibling: null },
    makeEl('code', { text: '/apply-comments' }),
    { nodeType: 3, nodeValue: ' 以应用这些更改。', nextSibling: null },
  ]
  const preBlock = makeEl('pre', { children: [makeEl('p', { children: [makeEl('code', { text: '/apply-comments' })] })] })
  preBlock.children[0]._children = [
    { nodeType: 3, nodeValue: '在你的代理中运行 ', nextSibling: null },
    makeEl('code', { text: '/apply-comments' }),
    { nodeType: 3, nodeValue: ' 以应用这些更改。', nextSibling: null },
  ]
  const withButton = makeEl('div', { children: [makeEl('button', { attrs: { type: 'button' }, text: 'x' })] })
  withButton._children.push({ nodeType: 3, nodeValue: '在你的代理中运行 ', nextSibling: null })
  withButton.appendChild(makeEl('code', { text: '/apply-comments' }))
  withButton.appendChild({ nodeType: 3, nodeValue: ' 以应用这些更改。', nextSibling: null })
  for (const n of [lineZh, preBlock, withButton]) body.appendChild(n)

  const hits = rewrite(body, AGENT_WORDING_TABLE, HINT_WORDING_TABLE)
  check('hint line rewritten (exactly one hit)', hits === 1)
  check('hint line is the natural-language sentence', lineZh.textContent === COMMENT_NEXT)
  check('hint line no longer carries the slash command', !lineZh.textContent.includes('/apply-comments'))
  check('hint inside a code block untouched', preBlock.children[0].textContent.includes('/apply-comments'))
  check('hint container holding a button untouched (interactive gate)', withButton.textContent.includes('/apply-comments'))
  check('second run is a no-op for the hint too', rewrite(body, AGENT_WORDING_TABLE, HINT_WORDING_TABLE) === 0)
}

// ── ③ negative control: empty hint table → the hint stays (red) ─────────────
{
  const table = HINT_WORDING_TABLE
  const removed = table.splice(0, table.length)
  try {
    check('negative③: with an empty hint table nothing maps', hintWordingReplacementFor('Run /apply-comments in your agent to apply these.') === null)
    const rewrite = evalRewriter(buildAgentWordingRewriterSource())
    const body = makeEl('div')
    const p = makeEl('p', { children: [makeEl('code', { text: '/apply-comments' })] })
    p._children = [
      { nodeType: 3, nodeValue: '在你的代理中运行 ', nextSibling: null },
      makeEl('code', { text: '/apply-comments' }),
      { nodeType: 3, nodeValue: ' 以应用这些更改。', nextSibling: null },
    ]
    body.appendChild(p)
    check('negative③: with an empty hint table the line is left as-is', rewrite(body, AGENT_WORDING_TABLE, table) === 0 && p.textContent.includes('/apply-comments'))
  } finally {
    table.push(...removed)
  }
  check('negative③ restored: the hint maps again', hintWordingReplacementFor('Run /apply-comments in your agent to apply these.') === 'Send “应用这些评论” in the current session to apply these changes.')
}

// ── ④ negative control: strip the interactive-child guard → a button container
// WOULD lose its button (proof the gate is load-bearing) ─────────────────────
{
  const guarded = buildAgentWordingRewriterSource()
  const unguarded = guarded.replace('if (el2.querySelectorAll(HINT_INT).length) continue;', '')
  check('negative④: guard strip changed the source (mutation is real)', unguarded !== guarded)
  const makeFixture = () => {
    const body = makeEl('div')
    // Icon-only button: contributes no text, so the line still matches the
    // (prefix, suffix) pair — exactly the case the interactive gate protects.
    const box = makeEl('div', { children: [makeEl('button', { attrs: { type: 'button', 'aria-label': 'Copy' } })] })
    box._children.push({ nodeType: 3, nodeValue: '在你的代理中运行 ', nextSibling: null })
    box.appendChild(makeEl('code', { text: '/apply-comments' }))
    box.appendChild({ nodeType: 3, nodeValue: ' 以应用这些更改。', nextSibling: null })
    body.appendChild(box)
    return { body, box }
  }
  const g = makeFixture()
  evalRewriter(guarded)(g.body, AGENT_WORDING_TABLE, HINT_WORDING_TABLE)
  check('negative④: with the guard, the button container is untouched', g.box.querySelectorAll('button').length === 1)
  const u = makeFixture()
  evalRewriter(unguarded)(u.body, AGENT_WORDING_TABLE, HINT_WORDING_TABLE)
  check('negative④: WITHOUT the guard the button WOULD be destroyed', u.box.querySelectorAll('button').length === 0)
}

console.log(`\nagentWording.selfcheck: ${failed === 0 ? 'ALL PASSED' : failed + ' FAILED'}`)
if (failed) process.exit(1)
