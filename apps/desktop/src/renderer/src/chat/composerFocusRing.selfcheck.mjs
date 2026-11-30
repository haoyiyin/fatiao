#!/usr/bin/env node
/**
 * composerFocusRing.selfcheck — QA-174 §1（composer 不能给程序化聚焦画环）。
 *
 * run: node apps/desktop/src/renderer/src/chat/composerFocusRing.selfcheck.mjs
 *
 * 为什么要有这一闸：缺陷是「`:focus-visible` 分不开鼠标点击 / 程序化 focus() / Tab」
 * （Chromium 152 / Electron 44 实测三者都为 true），修法是把那一块 `:focus-visible`
 * 挂到 `<html data-input-modality='keyboard'>` 上。全部逻辑都在两个地方：
 *   1. `chat/inputModality.ts` —— 真实模块，用假 document 跑（**真函数**，不是
 *      grep：模块里的行为改坏了这里就红）；
 *   2. `App.css` 里的选择器前缀（源码断言 + 计数）。
 *
 * 这里刻意**不**用 jsdom / electron：假 document 只要 `documentElement` +
 * `addEventListener` 就够，事件是普通对象（模块只读 `key` / `ctrlKey` / `metaKey` /
 * `altKey`）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mod = await import('./inputModality.ts')

const {
  INPUT_MODALITY_ATTR,
  currentInputModality,
  installInputModalityTracking,
  __resetInputModalityForTest,
} = mod

const src = readFileSync(join(here, 'inputModality.ts'), 'utf8')
const mainSrc = readFileSync(join(here, '..', 'main.tsx'), 'utf8')
const cssSrc = readFileSync(join(here, '..', 'App.css'), 'utf8')

let passed = 0
let failed = 0
const check = (name, fnOrCond, detail) => {
  let ok = fnOrCond
  let extra = detail
  try {
    if (typeof fnOrCond === 'function') ok = fnOrCond()
  } catch (e) {
    ok = false
    extra = e && e.message ? e.message : String(e)
  }
  if (ok) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${extra === undefined ? '' : ` — ${String(extra).slice(0, 300)}`}`)
  }
}

/** 假 document：documentElement + 捕获型监听器表 + setAttribute 计数。 */
function makeFakeDocument() {
  const attrs = new Map()
  let setCalls = 0
  const root = {
    setAttribute(k, v) {
      setCalls += 1
      attrs.set(k, v)
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null
    },
    removeAttribute(k) {
      attrs.delete(k)
    },
  }
  const listeners = new Map()
  const addCalls = []
  const doc = {
    documentElement: root,
    addEventListener(type, fn, capture) {
      addCalls.push({ type, capture })
      listeners.set(type, { fn, capture })
    },
    removeEventListener(type) {
      listeners.delete(type)
    },
  }
  return {
    doc,
    attrs,
    listeners,
    addCalls,
    get setCalls() {
      return setCalls
    },
  }
}

/** 在假 document 上跑一段（模块读全局 document），结束后恢复并清空模块状态。 */
function withDoc(fn) {
  const env = makeFakeDocument()
  const prev = globalThis.document
  globalThis.document = env.doc
  __resetInputModalityForTest()
  try {
    return fn(env)
  } finally {
    __resetInputModalityForTest() // 假 document 还装着的时候摘监听器
    globalThis.document = prev
  }
}

const keydown = (env, props) => env.listeners.get('keydown').fn(props)
const pointerdown = (env) => env.listeners.get('pointerdown').fn({ type: 'pointerdown' })
const attr = (env) => env.attrs.get(INPUT_MODALITY_ATTR)

// ── ① 模块导出 + 属性名 ──────────────────────────────────────────────────
check("① INPUT_MODALITY_ATTR = 'data-input-modality'", INPUT_MODALITY_ATTR === 'data-input-modality', INPUT_MODALITY_ATTR)
check('① 导出 installInputModalityTracking（函数）', typeof installInputModalityTracking === 'function')
check('① 导出 currentInputModality（函数）', typeof currentInputModality === 'function')
check('① 导出 __resetInputModalityForTest（函数）', typeof __resetInputModalityForTest === 'function')
check("① 源码里属性名就是字面量 'data-input-modality'", /INPUT_MODALITY_ATTR\s*=\s*'data-input-modality'/.test(src))
check('① 模块不 import React / 不持有 state（纯 DOM 属性）', !/from 'react'/.test(src) && !/useState|useEffect/.test(src))

// ── ② 安装：默认 pointer、幂等、capture 阶段 ─────────────────────────────
check('② install 后 <html> 上的模态是 pointer（开机没手势不画环）', () =>
  withDoc((env) => {
    installInputModalityTracking()
    return attr(env) === 'pointer' && currentInputModality() === 'pointer'
  }),
)
check('② 安装前 currentInputModality() 默认 pointer', () =>
  withDoc(() => currentInputModality() === 'pointer'),
)
check('② keydown / pointerdown 都注册了（且是 capture 阶段）', () =>
  withDoc((env) => {
    installInputModalityTracking()
    const kd = env.addCalls.find((c) => c.type === 'keydown')
    const pd = env.addCalls.find((c) => c.type === 'pointerdown')
    return Boolean(kd && pd && kd.capture === true && pd.capture === true)
  }),
)
check('② install 是幂等的（调两次只注册一份监听器）', () =>
  withDoc((env) => {
    installInputModalityTracking()
    installInputModalityTracking()
    installInputModalityTracking()
    return env.addCalls.length === 2
  }),
)

// ── ③ 键盘：Tab / 方向键（无修饰键）⇒ keyboard ────────────────────────────
check('③ Tab keydown（无修饰键）⇒ keyboard', () =>
  withDoc((env) => {
    installInputModalityTracking()
    keydown(env, { key: 'Tab' })
    return attr(env) === 'keyboard' && currentInputModality() === 'keyboard'
  }),
)
for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) {
  check(`③ ${key}（无修饰键）⇒ keyboard`, () =>
    withDoc((env) => {
      installInputModalityTracking()
      keydown(env, { key })
      return attr(env) === 'keyboard'
    }),
  )
}

// ── ④ 带修饰键的 Tab 不改模态 ────────────────────────────────────────────
for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
  check(`④ Tab + ${modifier} ⇒ 保持 pointer（不算键盘遍历焦点）`, () =>
    withDoc((env) => {
      installInputModalityTracking()
      keydown(env, { key: 'Tab', [modifier]: true })
      return attr(env) === 'pointer' && currentInputModality() === 'pointer'
    }),
  )
}
check('④ 普通字符键（a）不改模态', () =>
  withDoc((env) => {
    installInputModalityTracking()
    keydown(env, { key: 'a' })
    return attr(env) === 'pointer'
  }),
)
check('④ 已经是 keyboard 时，Tab+ctrl 不会把它改回去（unchanged）', () =>
  withDoc((env) => {
    installInputModalityTracking()
    keydown(env, { key: 'Tab' })
    const before = attr(env)
    keydown(env, { key: 'Tab', ctrlKey: true })
    return before === 'keyboard' && attr(env) === 'keyboard'
  }),
)

// ── ⑤ 指针 ⇒ pointer ────────────────────────────────────────────────────
check('⑤ pointerdown ⇒ pointer（先把模态推到 keyboard）', () =>
  withDoc((env) => {
    installInputModalityTracking()
    keydown(env, { key: 'Tab' })
    const mid = attr(env)
    pointerdown(env)
    return mid === 'keyboard' && attr(env) === 'pointer' && currentInputModality() === 'pointer'
  }),
)
check('⑤ 值没变时不重写 DOM 属性（install 时的 pointer 之后，第一次 pointerdown 不再 setAttribute）', () =>
  withDoc((env) => {
    installInputModalityTracking()
    const afterInstall = env.setCalls // install 写了 1 次
    pointerdown(env)
    pointerdown(env)
    return afterInstall === 1 && env.setCalls === afterInstall
  }),
)
check('⑤ keyboard 只写一次（连按两次 Tab 只 setAttribute 一次）', () =>
  withDoc((env) => {
    installInputModalityTracking()
    keydown(env, { key: 'Tab' })
    const once = env.setCalls
    keydown(env, { key: 'ArrowDown' })
    return once === 2 && env.setCalls === once
  }),
)

// ── ⑥ __reset 干净（同进程多个用例互不污染） ─────────────────────────────
check('⑥ __resetInputModalityForTest 摘监听器 + 清属性 + 复位模块状态', () =>
  withDoc((env) => {
    installInputModalityTracking()
    keydown(env, { key: 'Tab' })
    __resetInputModalityForTest()
    return env.listeners.size === 0 && attr(env) === undefined && currentInputModality() === 'pointer'
  }),
)

// ── ⑦ main.tsx：在 createRoot 之前调用恰好一次 ───────────────────────────
{
  const calls = mainSrc.match(/installInputModalityTracking\s*\(\s*\)/g) ?? []
  check('⑦ main.tsx 调用了 installInputModalityTracking()', calls.length > 0, `调用 ${calls.length} 次`)
  check('⑦ 恰好调用一次（重装/重复调用会双份监听）', calls.length === 1, `调用 ${calls.length} 次`)
  const importAt = mainSrc.indexOf("from './chat/inputModality'")
  const callAt = mainSrc.indexOf('installInputModalityTracking()')
  const rootAt = mainSrc.indexOf('createRoot(')
  check('⑦ 从 ./chat/inputModality 引入', importAt >= 0)
  check('⑦ 调用点在 import 之后', callAt > importAt, `import=${importAt} call=${callAt}`)
  check('⑦ 调用点在 createRoot(...) 之前', callAt >= 0 && rootAt >= 0 && callAt < rootAt, `call=${callAt} createRoot=${rootAt}`)
}

// ── ⑧ App.css 结构解析（去注释 → 规则列表；注释里当然会**提到**选择器本身） ──
/**
 * 极简 CSS 规则扫描器：只干两件事 —— 跳过注释、把 `选择器 { 声明 }` 切出来。
 * 不用正则 `([^{}]*)\{` 是因为 at-rule（@keyframes / @media）会把花括号套起来，
 * 那样子规则会被当成「选择器」拼进去，selector 文本就脏了（也就漏掉真回归）。
 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '')
}

function parseCssRules(text) {
  const cssText = stripComments(text)
  const out = []
  let start = 0
  for (let i = 0; i < cssText.length; i++) {
    const ch = cssText[i]
    if (ch === '{') {
      const selector = cssText.slice(start, i).trim()
      let depth = 1
      let j = i + 1
      while (j < cssText.length && depth > 0) {
        if (cssText[j] === '{') depth++
        else if (cssText[j] === '}') depth--
        j++
      }
      const body = cssText.slice(i + 1, j - 1)
      // at-rule 只是容器：继续往里扫（@media 里的规则也算），但选择器本身不产出规则。
      if (!selector.startsWith('@')) {
        out.push({ selector, body, index: out.length, atRule: null })
      }
      i = j - 1
      start = i + 1
    } else if (ch === '}') {
      start = i + 1
    }
  }
  return out
}

const allRules = parseCssRules(cssSrc)
/** 选择器按逗号拆开，逐个规整空白（来源顺序 = 文件里的顺序）。 */
const flatSelectors = []
for (const rule of allRules) {
  for (const sel of rule.selector.split(',')) {
    const norm = sel.trim().replace(/\s+/g, ' ')
    if (norm) flatSelectors.push({ sel: norm, body: rule.body, index: rule.index })
  }
}

// ── ⑨ 静态断言：composer / contenteditable 的 :focus-visible 必须挂模态 ──
/**
 * 「能打到 composer 文本输入区 / 环目标」的判定 —— 只有这些必须挂模态：
 *   · `[contenteditable]`（任意属性形态）：Chromium 152 上指针点击 contenteditable
 *     也会让 `:focus-visible` 为真，这是整个缺陷的根；
 *   · `.ft-composer-card :focus-visible` 这种卡片级通配（卡片里一切都会命中）；
 *   · 四个 composer 环目标本身：chip-input、input（textarea 面）、send、upload-corner。
 *
 * **故意不含** `.ft-composer-attachment-clickable` / `.ft-attachment-card-clickable` /
 * `.ft-artifact-card` / `.ft-tool-row-head` / `.ft-reason-row-head`：它们是 role=button
 * 的可点卡片/真按钮，指针点击不会让 `:focus-visible` 变真，环本来就是给键盘用户的。
 */
const COMPOSER_SELECTOR_RE =
  /\[contenteditable|\.ft-composer-card\s+:focus-visible|\.ft-composer-(chip-input|send|upload-corner|mention)(?![\w-])|\.ft-composer-input(?![\w-])/
const MODALITY_GUARD_RE = /data-input-modality=['"]keyboard['"]/

const focusVisibleSelectors = flatSelectors.filter((r) => r.sel.includes(':focus-visible'))

/** 一条选择器：命中 composer 却**没有** keyboard 模态前缀 ⇒ 回归。 */
const unguardedComposer = focusVisibleSelectors.filter(
  (r) => COMPOSER_SELECTOR_RE.test(r.sel) && !MODALITY_GUARD_RE.test(r.sel),
)

check(
  '⑨ 静态：没有任何「composer/contenteditable + :focus-visible」规则逃过 data-input-modality 限定',
  unguardedComposer.length === 0,
  unguardedComposer.length === 0
    ? undefined
    : `${unguardedComposer.length} 条未加模态前缀：${unguardedComposer.map((r) => r.sel).join(' ‖ ')}`,
)

// 反向的自我校验：闸本身不能是「永远绿」的摆设 —— 拿一段已知坏样本喂给它必须变红。
{
  const probe = [
    '.ft-composer-card .ft-composer-chip-input:focus-visible {',
    '  outline: 2px solid var(--ft-focus);',
    '}',
  ].join('\n')
  const probeRules = parseCssRules(probe)
  const probeHits = probeRules
    .flatMap((r) => r.selector.split(',').map((s) => s.trim()))
    .filter((s) => s.includes(':focus-visible'))
    .filter((s) => COMPOSER_SELECTOR_RE.test(s) && !MODALITY_GUARD_RE.test(s))
  check('⑨ 闸自身有效：裸的 .ft-composer-chip-input:focus-visible 样本会被判红', probeHits.length === 1, probeHits.join(' ‖ '))

  const guardedProbe = parseCssRules(
    ":root[data-input-modality='keyboard'] .ft-composer-card .ft-composer-chip-input:focus-visible { outline: 2px solid red }",
  )
  const guardedHits = guardedProbe
    .flatMap((r) => r.selector.split(',').map((s) => s.trim()))
    .filter((s) => s.includes(':focus-visible'))
    .filter((s) => COMPOSER_SELECTOR_RE.test(s) && !MODALITY_GUARD_RE.test(s))
  check('⑨ 闸自身有效：带模态前缀的样本会被放过（不误报）', guardedHits.length === 0, guardedHits.join(' ‖ '))
}

// ── ⑩ 结构断言：环只有一块，四个 composer 目标全在里面且都带前缀 ─────────
{
  /** composer 环规则 = 命中 composer 且带 :focus-visible 的所有选择器。 */
  const composerRingSelectors = focusVisibleSelectors.filter((r) => COMPOSER_SELECTOR_RE.test(r.sel))
  const ringSelText = composerRingSelectors.map((r) => r.sel).join(' ‖ ')

  check(
    "⑩ composer 环规则全部带 :root[data-input-modality='keyboard']（一块，无第二条）",
    composerRingSelectors.length > 0 && composerRingSelectors.every((r) => MODALITY_GUARD_RE.test(r.sel)),
    ringSelText || '(没有 composer 环规则)',
  )

  // 四个 composer 目标：chip-input / textarea input / send / upload-corner。
  const targets = {
    'chip-input (contenteditable)': /\.ft-composer-chip-input\b/,
    'input (textarea 面)': /\.ft-composer-input\b/,
    'send 按钮': /\.ft-composer-send\b/,
    'upload corner 按钮': /\.ft-composer-upload-corner\b/,
  }
  for (const [name, re] of Object.entries(targets)) {
    const hit = composerRingSelectors.filter((r) => re.test(r.sel))
    check(
      `⑩ 四个目标都有环：${name}`,
      hit.length > 0 && hit.every((r) => MODALITY_GUARD_RE.test(r.sel)),
      hit.length === 0 ? '(没有对应选择器)' : hit.map((r) => r.sel).join(' ‖ '),
    )
  }

  // contenteditable 通配环（标签级）也必须带前缀。
  const ceRules = focusVisibleSelectors.filter((r) => /\[contenteditable/.test(r.sel))
  check(
    '⑩ [contenteditable]:focus-visible 也带模态前缀',
    ceRules.length > 0 && ceRules.every((r) => MODALITY_GUARD_RE.test(r.sel)),
    ceRules.map((r) => r.sel).join(' ‖ ') || '(没有 contenteditable 环)',
  )

  // 环仍然画 2px + offset 2px，chip-input 的圆角还在（环贴着圆角才不方）。
  const ringBody = composerRingSelectors.map((r) => r.body).join('\n')
  check(
    '⑩ 环仍是 outline: 2px solid var(--ft-focus) + outline-offset: 2px',
    /outline:\s*2px solid var\(--ft-focus\)/.test(ringBody) && /outline-offset:\s*2px/.test(ringBody),
    ringBody.slice(0, 200),
  )
  check(
    '⑩ 环保留 border-radius: var(--ft-radius-sm)（chip-input / send 需要的圆角）',
    /border-radius:\s*var\(--ft-radius-sm\)/.test(ringBody),
    ringBody.slice(0, 200),
  )
}

// ── ⑪ 行为断言：在最小选择器级联上跑「指针 / 程序化 / 键盘」三种输入 ─────
/**
 * 为什么不只做源码断言：真缺陷是「两条规则同时命中」，只看文本很容易漏。
 * 这里用一个够用的级联模拟——对每种输入模态，算出 `.ft-composer-chip-input`
 * 这个元素最终的 `outline`：
 *   1. 只有 `:focus-visible` 为真才会命中 `:focus-visible` 规则；
 *   2. `:root[data-input-modality='keyboard']` 只有在模态是 keyboard 时才匹配；
 *   3. 命中规则按 (specificity, 来源顺序) 决胜，后者胜 => outline 覆盖前者。
 * `outline: none` 视作「不画环」。
 */
function splitTopLevel(sel, sep) {
  // `[a='x, y']` 里的逗号不能当分组逗号 —— 先按引号/方括号做浅层切分。
  const parts = []
  let buf = ''
  let depth = 0
  let quote = null
  for (const ch of sel) {
    if (quote) {
      buf += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      buf += ch
      continue
    }
    if (ch === '[') depth++
    if (ch === ']') depth--
    if (ch === sep && depth === 0) {
      parts.push(buf)
      buf = ''
      continue
    }
    buf += ch
  }
  parts.push(buf)
  return parts.map((s) => s.trim()).filter(Boolean)
}

/** 计算一条复合选择器的 specificity（a=id, b=class/attr/pseudo-class, c=type/pseudo-element）。 */
function specificity(sel) {
  let a = 0
  let b = 0
  let c = 0
  // 去掉 :not()/:is() 里的内容会低估；这里只处理本文件用到的形态，遇到就按内容递归。
  const s = sel.replace(/:not\(([^)]*)\)/g, ' $1 ')
  const tokens = s.match(/:{1,2}[a-zA-Z-]+(\([^)]*\))?|\[[^\]]*\]|#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|[a-zA-Z][a-zA-Z0-9-]*/g) ?? []
  for (const t of tokens) {
    if (t.startsWith('#')) a++
    else if (t.startsWith('.')) b++
    else if (t.startsWith('[')) b++
    else if (t.startsWith('::')) c++
    else if (t.startsWith(':')) b++
    else c++
  }
  return a * 10000 + b * 100 + c
}

/**
 * 这条选择器在当前元素 + 上下文下是否命中？
 * 只支持本文件里 composer 环用到的写法，够用且**宁严勿松**：认不出来就返回 false，
 * 让代码断言那边兜住（行为断言不负责发现新语法）。
 */
function matchesComposerChip(sel, ctx) {
  const { modality, focusVisible, focus } = ctx
  // 复合选择器用空格切段：末段是元素自身，前面的都是祖先（本文件里只出现
  // `:root[...]` 和 `.ft-composer-card` 两种祖先）。
  const parts = splitTopLevel(sel, ' ')
  if (parts.length === 0) return false

  /** 每段都要过：模态属性（任何一段上出现都算限定）、伪类、以及该段要求的角色。 */
  const matchPart = (compound, role) => {
    // data-input-modality 可以挂在祖先（:root[...]）也可以挂在自身，都要严格比对。
    for (const mm of compound.matchAll(/\[data-input-modality=['"]?([a-z]+)['"]?\]/g)) {
      if (mm[1] !== modality) return false
    }
    if (/:focus-visible/.test(compound) && !focusVisible) return false
    // `:focus` 但**不是** `:focus-visible` / `:focus-within` —— 只认精确的 :focus。
    if (/(?<![-:]):focus(?![-\w])/.test(compound) && !focus) return false
    if (/\[contenteditable/.test(compound)) return role === 'self' // chip-input 自身就是 contenteditable
    if (/\.ft-composer-chip-input(?![\w-])/.test(compound)) return role === 'self'
    if (/\.ft-composer-input(?![\w-])/.test(compound)) return role === 'self'
    if (/\.ft-composer-card(?![\w-])/.test(compound)) return role === 'card'
    if (/^:root(?![\w-])/.test(compound)) return role === 'root'
    if (compound === '*' || compound === '') return true
    return false
  }

  if (!matchPart(parts[parts.length - 1], 'self')) return false
  for (const anc of parts.slice(0, -1)) {
    const role = /^:root(?![\w-])/.test(anc) ? 'root' : /\.ft-composer-card(?![\w-])/.test(anc) ? 'card' : 'unknown'
    if (role === 'unknown') return false // 认不出来就判不命中（宁严勿松）
    if (!matchPart(anc, role)) return false
  }
  return true
}

/** 算出 chip-input 在当前上下文下的最终 outline（按 specificity + 来源顺序）。 */
function resolveChipOutline(ctx) {
  const decls = []
  for (const rule of allRules) {
    const decl = /(?:^|[;{\s])outline\s*:\s*([^;}]+)/.exec(rule.body)
    if (!decl) continue
    for (const sel of splitTopLevel(rule.selector, ',')) {
      if (!matchesComposerChip(sel, ctx)) continue
      decls.push({ sel, value: decl[1].trim(), spec: specificity(sel), order: rule.index })
    }
  }
  if (decls.length === 0) return { value: null, by: [] }
  decls.sort((x, y) => x.spec - y.spec || x.order - y.order)
  const winner = decls[decls.length - 1]
  return { value: winner.value, by: decls.map((d) => `${d.sel} (spec ${d.spec}, #${d.order}) => ${d.value}`) }
}

const ringPainted = (r) => Boolean(r.value) && !/^none\b/.test(r.value) && !/^0(px)?\b/.test(r.value)

// 指针点击：模态 pointer，焦点在，Chromium 152 上 :focus-visible **也**为真（这就是 bug 的来源）。
const pointerCtx = { modality: 'pointer', focus: true, focusVisible: true }
const programmaticCtx = { modality: 'pointer', focus: true, focusVisible: true } // 程序化 el.focus() 同指针
const keyboardCtx = { modality: 'keyboard', focus: true, focusVisible: true }

{
  const pointer = resolveChipOutline(pointerCtx)
  check(
    '⑪ 行为：指针点击（modality=pointer, 且 :focus-visible=true）⇒ 不画环',
    !ringPainted(pointer),
    `最终 outline = ${JSON.stringify(pointer.value)}；命中链：${pointer.by.join(' | ') || '(无)'}`,
  )

  const programmatic = resolveChipOutline(programmaticCtx)
  check(
    '⑪ 行为：程序化 el.focus()（mount / session 切换）⇒ 不画环',
    !ringPainted(programmatic),
    `最终 outline = ${JSON.stringify(programmatic.value)}；命中链：${programmatic.by.join(' | ') || '(无)'}`,
  )

  const keyboard = resolveChipOutline(keyboardCtx)
  check(
    '⑪ 行为：键盘导航（modality=keyboard）⇒ 画 2px 环',
    ringPainted(keyboard) && /2px solid/.test(keyboard.value ?? ''),
    `最终 outline = ${JSON.stringify(keyboard.value)}；命中链：${keyboard.by.join(' | ') || '(无)'}`,
  )

  // 级联模拟器自身的健全性：去聚焦时任何模态都不该有环。
  const blurred = resolveChipOutline({ modality: 'keyboard', focus: false, focusVisible: false })
  check('⑪ 模拟器健全性：未聚焦时键盘模态也不画环', !ringPainted(blurred), `最终 outline = ${JSON.stringify(blurred.value)}`)
}

// ── ⑫ outline:none 复位块：还在、且**未**被 modality 限定（鼠标必须安静） ──
{
  // 不能拿第 1 个选择器名去 `indexOf`：`:root[...] .ft-composer-card:focus-within,`
  // 里同样含这个子串（前缀被 invisible 掉，会漏红）。所以要求三条选择器从行首
  // 开始逐字相邻 —— 前置的 `\n` 是关键。
  const css = stripComments(cssSrc)
  const resetHead = '\n.ft-composer-card:focus-within,\n.ft-composer-card :focus,\n[contenteditable]:focus {'
  const resetAt = css.indexOf(resetHead)
  const resetDetail = (() => {
    const at = css.indexOf('.ft-composer-card:focus-within')
    return at < 0 ? '(找不到 .ft-composer-card:focus-within)' : css.slice(at, css.indexOf('{', at) + 1)
  })()
  check('⑫ outline:none 复位块还在且三条选择器未加任何前缀', resetAt >= 0, resetDetail)
  const resetBlock = resetAt >= 0 ? css.slice(resetAt, css.indexOf('}', resetAt) + 1) : ''
  check('⑫ 复位块 body 仍是 outline: none', /outline:\s*none/.test(resetBlock), resetBlock)
  check('⑫ 复位块里没有 data-input-modality', !/data-input-modality/.test(resetBlock), resetBlock)
}

// ── ⑬ 非 composer 的按钮级焦点环：一条都不许动（更不许被模态限定） ──────
{
  for (const sel of [
    '.ft-session-item .ft-session-delete:focus-visible',
    '.ft-artifact-card:focus-visible',
    '.ft-attachment-card-clickable:focus-visible',
    '.ft-composer-attachment-clickable:focus-visible',
    '.ft-tool-row-head:focus-visible',
    '.ft-reason-row-head:focus-visible',
  ]) {
    const hit = focusVisibleSelectors.filter((r) => r.sel === sel)
    check(`⑬ 真按钮的焦点环原样保留：${sel}`, hit.length === 1, `命中 ${hit.length} 条`)
  }
  const others = focusVisibleSelectors.filter((r) => !COMPOSER_SELECTOR_RE.test(r.sel))
  check(
    '⑬ 非 composer 的环一条都没被模态限定（只有 composer 那块被包）',
    others.every((r) => !MODALITY_GUARD_RE.test(r.sel)),
    others.filter((r) => MODALITY_GUARD_RE.test(r.sel)).map((r) => r.sel).join(' ‖ '),
  )
}

console.log(`\nchat/composerFocusRing.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
