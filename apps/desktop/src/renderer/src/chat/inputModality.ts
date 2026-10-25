/**
 * 输入模态（QA-174 §1 / Lane `focus-ring`）— 键盘焦点环只在键盘导航之后出现。
 *
 * 缺陷（App.css:3596 那一块）：Chromium 152 / Electron 44 上，鼠标**真的点进**
 * `contenteditable` 也会让 `:focus-visible` 为 true，`el.focus()` 这种程序化聚焦
 * 同样为 true。也就是说 `:focus-visible` 本身分不开「鼠标点击 / 程序聚焦 / Tab」
 * 三种情况，于是普通鼠标用户、`requestComposerFocus()`、挂载、切会话都会看到
 * 聚焦环。唯一的判据是**用户上一次用的是哪种输入设备**。
 *
 * 做法：一个极小的模块，把「上一次输入模态」写到
 * `<html data-input-modality="keyboard|pointer">`，CSS 用
 * `:root[data-input-modality='keyboard']` 前缀把环限定在键盘导航之后。
 *
 * 刻意**不**用 React state：这是全局 DOM 属性，走 state 会给每次 Tab/点击都带一次
 * 全树重渲染（而它服务的只是一个 CSS 选择器）。也没有 listener 泄漏：install 是
 * 幂等的，只注册两个 capture 阶段监听器（`keydown` / `pointerdown`），全进程只一份。
 */

/** `<html>` 上的属性名（CSS 侧必须逐字一致）。 */
export const INPUT_MODALITY_ATTR = 'data-input-modality'

/** 上一次输入模态：键盘导航 or 指针手势。 */
export type InputModality = 'keyboard' | 'pointer'

/**
 * 会切换成 keyboard 的键：`Tab`（焦点遍历）与四个方向键（列表/行内导航）。
 * 只认**无** ctrl/meta/alt 的单键 —— `Ctrl+Tab`、`Alt+Left` 这类是平台/应用快捷键，
 * 不代表用户在用 Tab 遍历焦点。
 */
const KEYBOARD_NAV_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])

/** 模块内缓存，`null` = 还没有任何记录（等价于 pointer：开机没手势就不该有环）。 */
let modality: InputModality | null = null
/** install 幂等标志（一个进程只注册一份监听器）。 */
let installed = false

function htmlRoot(): Element | null {
  if (typeof document === 'undefined' || !document) return null
  return document.documentElement ?? null
}

/** 测试/宿主用：当前输入模态（未初始化 ⇒ 'pointer'）。 */
export function currentInputModality(): InputModality {
  return modality ?? 'pointer'
}

/**
 * 写入输入模态。值没变就直接返回 —— 不重复写 DOM 属性（Tab 连按、每次点击都会
 * 走到这里，重复 setAttribute 会白白触发样式重算）。
 */
export function setInputModality(next: InputModality): void {
  if (next !== 'keyboard' && next !== 'pointer') return
  if (modality === next) return
  modality = next
  const root = htmlRoot()
  if (!root) return
  if (typeof root.getAttribute === 'function' && root.getAttribute(INPUT_MODALITY_ATTR) === next) return
  root.setAttribute(INPUT_MODALITY_ATTR, next)
}

function onKeyDown(ev: KeyboardEvent): void {
  // 带修饰键的组合属于平台/应用快捷键，不算「键盘遍历焦点」。
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return
  if (!KEYBOARD_NAV_KEYS.has(ev.key)) return
  setInputModality('keyboard')
}

function onPointerDown(): void {
  setInputModality('pointer')
}

/**
 * 注册全局输入模态跟踪（幂等）。必须在 `createRoot(...)` 之前调用一次：
 * 挂载/切会话时的程序化 `focus()` 不该画出环，而那时模态已经是 'pointer'。
 */
export function installInputModalityTracking(): void {
  if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return
  if (installed) return
  installed = true
  // capture 阶段：composer 自己去 stopPropagation 也挡不住这件事。
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('pointerdown', onPointerDown, true)
  // 开机/刷新后没有任何手势 ⇒ 默认 pointer（不画环）。
  setInputModality('pointer')
}

/** 仅测试用：摘掉监听器并清空模块状态，让同一个进程里能跑多个隔离用例。 */
export function __resetInputModalityForTest(): void {
  if (installed && typeof document !== 'undefined' && document && typeof document.removeEventListener === 'function') {
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('pointerdown', onPointerDown, true)
  }
  installed = false
  modality = null
  const root = htmlRoot()
  if (root && typeof root.removeAttribute === 'function') {
    try {
      root.removeAttribute(INPUT_MODALITY_ATTR)
    } catch {
      /* 假 document（测试）没有 removeAttribute 也照样能重置模块状态 */
    }
  }
}
