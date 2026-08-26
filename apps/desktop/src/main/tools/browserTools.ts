import { z } from 'zod'
import { dirname, extname, join, relative, resolve, sep } from 'path'
import { mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import { assertSafeUrl, assertResolvedIp } from './urlGuard'
import { resolveSessionCwd } from '../session/store'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { browserViewHost } from '../browser/browserViewHost'
import { completeNavigateUrl } from '../browser/completeNavigateUrl'

// ── URL guard ──
// Agent tools are HTTPS-only: assertSafeUrl already rejects everything except
// https (incl. file:// and http://), and assertResolvedIp closes DNS-rebinding.
// Local file opening stays a renderer UI concern, never an agent tool.

type GuardResult =
  | { ok: true; url: URL }
  | { ok: false; message: string; fatiaoCode?: string }

async function guardUrl(raw: string): Promise<GuardResult> {
  const completed = completeNavigateUrl(raw)
  if (!completed.ok) return { ok: false, message: completed.message }
  const safe = assertSafeUrl(completed.url)
  if (!safe.ok) return safe
  const dnsOk = await assertResolvedIp(safe.url.hostname)
  if (!dnsOk.ok) return dnsOk
  return { ok: true, url: safe.url }
}

// ── View attach / reveal ──
// Reuse the last-focused tab. Create one (Bing) only when the pool is empty.
// Always reveal: collapse only hides (detaches) the view; later click/read must reopen preview.

function ensureBrowser(): { tabId: string; created: boolean } {
  const existing = browserViewHost.getActiveTabId()
  if (existing) {
    browserViewHost.reveal(existing)
    return { tabId: existing, created: false }
  }
  const created = browserViewHost.createTab()
  if (!created.ok) throw new Error(created.message)
  browserViewHost.reveal(created.tabId)
  return { tabId: created.tabId, created: true }
}

// ── Debugger lifecycle ──
// Electron's debugger.attach throws when already attached, so each cdp tool
// attaches → runs → detaches, keeping sequential calls idempotent.

async function withDebugger<T>(fn: () => Promise<T>): Promise<T> {
  return browserViewHost.withDebuggerLock(async () => {
    const dbg = browserViewHost.ensureDebugger()
    if (!dbg.ok) throw new Error(dbg.message)
    try {
      return await fn()
    } finally {
      browserViewHost.detachDebugger()
    }
  })
}

// ── Session cwd (screenshot default) ──

function jailPath(cwd: string, userPath: string): string {
  if (userPath.split(/[\\/]/).some((seg) => /^\.{1,2}[ .]+$/.test(seg))) {
    throw new Error(`Path escapes session cwd: ${userPath}`)
  }
  const abs = resolve(cwd, userPath)
  const normCwd = resolve(cwd)
  if (abs !== normCwd && !abs.startsWith(normCwd + sep)) {
    throw new Error(`Path escapes session cwd: ${userPath}`)
  }
  return abs
}

function sessionCwd(): string {
  const sid = getCurrentAgentSessionId()
  const dataRoot = process.env['FATIAO_DATA_ROOT'] ?? ''
  if (sid && dataRoot) {
    try {
      return resolveSessionCwd(sid, dataRoot)
    } catch {
      // invalid session id → fall through
    }
  }
  const fallback = dataRoot ? join(dataRoot, 'workspace') : tmpdir()
  mkdirSync(fallback, { recursive: true })
  return fallback
}

// ── Schemas ──

const OpenSchema = z.object({
  url: z.string().min(1),
})

const ReadSchema = z.object({
  maxChars: z.number().int().min(1).max(200000).optional(),
})

const ScreenshotSchema = z.object({
  filePath: z.string().optional(),
})

const ClickSchema = z.object({
  selector: z.string().min(1),
})

const TypeSchema = z.object({
  text: z.string(),
  selector: z.string().optional(),
})

// ── Tool defs ──

async function open(args: unknown): Promise<Observation> {
  const { url } = args as { url: string }
  const { tabId } = ensureBrowser()
  const guarded = await guardUrl(url)
  if (!guarded.ok) return guarded
  const res = browserViewHost.navigateTab(tabId, guarded.url.href)
  if (!res.ok) throw new Error(res.message)
  browserViewHost.reveal(tabId)
  return { ok: true, value: browserViewHost.getState(tabId) }
}

async function read(args: unknown): Promise<Observation> {
  const { maxChars } = args as { maxChars?: number }
  ensureBrowser()
  const raw = await withDebugger(() => browserViewHost.cdpEval('document.body.innerText'))
  const text = typeof raw === 'string' ? raw : ''
  const limit = maxChars ?? 50000
  return { ok: true, value: { text: text.slice(0, limit) } }
}

async function screenshot(args: unknown): Promise<Observation> {
  const { filePath } = args as { filePath?: string }
  ensureBrowser()
  const cwd = sessionCwd()
  const abs = filePath
    ? jailPath(cwd, filePath)
    : join(cwd, `browser-screenshot-${Date.now()}-${randomUUID()}.png`)
  const png = extname(abs).toLowerCase() === '.png' ? abs : `${abs}.png`
  mkdirSync(dirname(png), { recursive: true })
  await withDebugger(() => browserViewHost.cdpScreenshot(png))
  return { ok: true, value: { path: png, relative: relative(cwd, png) } }
}

async function click(args: unknown): Promise<Observation> {
  const { selector } = args as { selector: string }
  ensureBrowser()
  await withDebugger(() => browserViewHost.cdpClick(selector))
  return { ok: true, value: browserViewHost.getState() }
}

async function typeText(args: unknown): Promise<Observation> {
  const { text, selector } = args as { text: string; selector?: string }
  ensureBrowser()
  await withDebugger(async () => {
    if (selector) {
      await browserViewHost.cdpEval(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && typeof el.focus === 'function') el.focus(); return !!el; })()`
      )
    }
    await browserViewHost.cdpType(text)
  })
  return { ok: true, value: browserViewHost.getState() }
}

export const BROWSER_TOOLS: ToolDef[] = [
  {
    name: 'browser.open',
    description:
      'Open a URL in the embedded browser. HTTPS only (SSRF-guarded). 当需要打开/导航到一个网页时使用（原 browser.navigate 已合并入此）/ Use when you need to open or navigate to a web page in the embedded browser.',
    schema: OpenSchema,
    fn: open,
  },
  {
    name: 'browser.read',
    description: 'Read the visible text content of the current browser page. 当需要读取当前已打开页面的文字内容时使用 / Use when you need to read the text content of the currently open browser page.',
    schema: ReadSchema,
    fn: read,
  },
  {
    name: 'browser.screenshot',
    description: 'Capture a screenshot of the current browser page to a PNG file. 当需要查看当前页面的视觉呈现时使用 / Use when you need to see what the current browser page looks like.',
    schema: ScreenshotSchema,
    fn: screenshot,
  },
  {
    name: 'browser.getState',
    description: 'Get the current browser state (attached, url, title, loading, canGoBack, canGoForward). 当需要确认当前浏览器/页面状态时使用 / Use when you need to check the current browser or page state.',
    schema: z.object({}),
    fn: (): Observation => ({ ok: true, value: browserViewHost.getState() }),
  },
  {
    name: 'browser.back',
    description: 'Go back in the browser history. 当需要返回上一个页面时使用 / Use when you need to go back to the previous page.',
    schema: z.object({}),
    fn: (): Observation => {
      ensureBrowser()
      browserViewHost.goBack()
      return { ok: true, value: browserViewHost.getState() }
    },
  },
  {
    name: 'browser.forward',
    description: 'Go forward in the browser history. 当需要前进到下一个页面时使用 / Use when you need to go forward to the next page.',
    schema: z.object({}),
    fn: (): Observation => {
      ensureBrowser()
      browserViewHost.goForward()
      return { ok: true, value: browserViewHost.getState() }
    },
  },
  {
    name: 'browser.reload',
    description: 'Reload the current browser page. 当需要刷新当前页面时使用 / Use when you need to reload/refresh the current page.',
    schema: z.object({}),
    fn: (): Observation => {
      ensureBrowser()
      browserViewHost.reload()
      return { ok: true, value: browserViewHost.getState() }
    },
  },
  {
    name: 'browser.click',
    description: 'Click an element in the browser page by CSS selector. 当需要在页面上点击某个元素（如按钮、链接）时使用 / Use when you need to click an element (e.g. button, link) on the page.',
    schema: ClickSchema,
    fn: click,
  },
  {
    name: 'browser.type',
    description: 'Type text into the browser page, optionally focusing a CSS selector first. 当需要在页面上输入文字（如搜索框、表单）时使用 / Use when you need to type text into the page (e.g. search box, form).',
    schema: TypeSchema,
    fn: typeText,
  },
]

export const BROWSER_TOOL_NAMES = BROWSER_TOOLS.map((t) => t.name)

export function registerBrowserTools(): void {
  for (const def of BROWSER_TOOLS) {
    register(def)
  }
}
