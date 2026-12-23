import { z } from 'zod'
import { dirname, extname, join, relative, resolve, sep } from 'path'
import { mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import type { Observation, ToolDef } from './types'
import { assertSafeUrl, assertResolvedIp } from './urlGuard'
import { resolveSessionCwd, getSessionEntry } from '../session/store'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { browserViewHost } from '../browser/browserViewHost'
import { botIdFromMainChatId } from '../session/paths'
import { sessionBotIdOf } from '../session/store'
import { completeNavigateUrl } from '../browser/completeNavigateUrl'
import { WEBMCP_TOOLS } from './browserWebmcp'
import { matchDomainUrl } from '../bots/credentials/domainMatch'
import { redactSecrets } from '../bots/credentials/redact'
import { resolveBotCredentialForUse } from '../bots/credentials/store'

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



/**
 * Resolve the current running bot ID from the active session.
 * Falls back to 'default' when outside a session or in selfchecks.
 */
function getCurrentBotId(): string {
  try {
    const sid = getCurrentAgentSessionId()
    if (sid) {
      const mainBotId = botIdFromMainChatId(sid)
      if (mainBotId) return mainBotId
      // Child session of custom bot: look up via session store
      const entry = getSessionEntry(sid)
      const botId = sessionBotIdOf(entry)
      if (botId && botId !== 'default') return botId
    }
  } catch {
    // Outside a session or selfcheck - fall through to default
  }
  return 'default'
}

// ── View attach / reveal ──
// Reuse the last-focused tab. Create one (Bing) only when the pool is empty.
// Always reveal: collapse only hides (detaches) the view; later click/read must reopen preview.

function ensureBrowser(): { tabId: string; created: boolean } {
  const botId = getCurrentBotId()
  const existing = browserViewHost.getActiveTabIdForBot(botId)
  if (existing) {
    // Focus the bot's tab BEFORE ensuring visibility so subsequent CDP ops target THIS bot
    browserViewHost.focusTab(existing)
    browserViewHost.ensureTabVisible(existing)
    browserViewHost.reveal(existing)
    return { tabId: existing, created: false }
  }
  const created = browserViewHost.createTab(undefined, { botId })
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

// browser.dom — bounded DOM snapshot. Default/hard caps are enforced host-side
// (the injected collector only sees the final number).
const DOM_NODES_DEFAULT = 120
const DOM_NODES_HARD_MAX = 400
const DOM_NAME_MAX = 80

const DomSchema = z.object({
  maxNodes: z.number().int().min(1).max(DOM_NODES_HARD_MAX).optional(),
  root: z.string().min(1).optional(),
  includeHidden: z.boolean().optional(),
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

// browser.close — no extra properties; `tabId` is optional (defaults to the active tab).
const CloseSchema = z.object({
  tabId: z.string().min(1).optional(),
})

const FillCredentialSchema = z.object({
  credentialId: z.string().min(1),
  usernameSelector: z.string().min(1).optional(),
  passwordSelector: z.string().min(1).optional(),
  usernameRef: z.string().min(1).optional(),
  passwordRef: z.string().min(1).optional(),
  submit: z.boolean().optional(),
}).strict()

export interface BrowserFillCredentialDeps {
  dataRoot?: string
  botId?: string
  getCurrentBotId?: () => string
  ensureBrowser?: () => unknown
  getState?: () => { url?: string | null }
  withDebugger?: <T>(fn: () => Promise<T>) => Promise<T>
  cdpEval?: (expression: string) => Promise<unknown>
  cdpSend?: (method: string, params?: Record<string, unknown>) => Promise<unknown>
}

function refToSelector(selector: string | undefined, ref: string | undefined): string | null {
  if (selector) return selector
  if (!ref) return null
  const trimmed = ref.trim()
  if (!trimmed) return null
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return `[data-fatiao-dom="${trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`
  }
  return trimmed
}

export function buildFillCredentialScript(args: {
  username: string
  password: string
  usernameSelector?: string
  passwordSelector?: string
  submit?: boolean
}): string {
  return `(() => {
    const USERNAME = ${JSON.stringify(args.username)};
    const PASSWORD = ${JSON.stringify(args.password)};
    const USER_SELECTOR = ${JSON.stringify(args.usernameSelector ?? null)};
    const PASS_SELECTOR = ${JSON.stringify(args.passwordSelector ?? null)};
    const SUBMIT = ${args.submit === true ? 'true' : 'false'};
    const U_DEFAULT = 'input[autocomplete="username"], input[type="email"], input[name*="user" i], input[name*="email" i], input[name*="login" i], input[type="text"]';
    const P_DEFAULT = 'input[type="password"]';
    const find = (selector, fallback) => {
      if (selector) {
        try { const el = document.querySelector(selector); if (el) return el; } catch (e) {}
      }
      try { return document.querySelector(fallback); } catch (e) { return null; }
    };
    const setNativeValue = (el, value) => {
      if (!el) return false;
      try {
        const tag = el.tagName ? el.tagName.toLowerCase() : '';
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        el.focus();
        if (desc && typeof desc.set === 'function') desc.set.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      } catch (e) { return false; }
    };
    const userEl = find(USER_SELECTOR, U_DEFAULT);
    const passEl = find(PASS_SELECTOR, P_DEFAULT);
    const filledUsername = setNativeValue(userEl, USERNAME);
    const filledPassword = setNativeValue(passEl, PASSWORD);
    let submitted = false;
    if (SUBMIT && (passEl || userEl)) {
      try {
        const form = (passEl && passEl.form) || (userEl && userEl.form) || null;
        let button = null;
        if (form) {
          button = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
        }
        if (button && typeof button.click === 'function') {
          button.click();
          submitted = true;
        } else if (form && typeof form.requestSubmit === 'function') {
          form.requestSubmit();
          submitted = true;
        } else if (form && typeof form.submit === 'function') {
          form.submit();
          submitted = true;
        }
      } catch (e) { submitted = false; }
    }
    return { filledUsername, filledPassword, submitted };
  })()`
}

export async function executeBrowserFillCredential(
  args: unknown,
  deps: BrowserFillCredentialDeps = {},
): Promise<Observation> {
  const parsed = FillCredentialSchema.safeParse(args)
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
  }
  const input = parsed.data
  let secret: string | undefined
  const fail = (message: string): Observation => ({
    ok: false,
    message: redactSecrets(message, secret ? [secret] : []),
  })
  try {
    const root = deps.dataRoot ?? process.env['FATIAO_DATA_ROOT'] ?? ''
    if (!root) return fail('FATIAO_DATA_ROOT is not set')
    const botId = deps.botId ?? (deps.getCurrentBotId ? deps.getCurrentBotId() : getCurrentBotId())
    const resolved = resolveBotCredentialForUse(root, botId, input.credentialId)
    if (!resolved.ok) return fail(resolved.error)
    if (resolved.credential.meta.kind !== 'login' || !('password' in resolved.credential)) {
      return fail('browser.fillCredential requires a login credential')
    }
    const meta = resolved.credential.meta
    const password = resolved.credential.password
    secret = password
    const ensure = deps.ensureBrowser ?? ensureBrowser
    ensure()
    const state = deps.getState ? deps.getState() : browserViewHost.getState()
    const currentUrl = state?.url
    if (typeof currentUrl !== 'string' || !currentUrl.trim()) {
      return fail('browser.fillCredential: no active page URL')
    }
    const matched = matchDomainUrl(currentUrl, meta.domains)
    if (!matched.ok) return fail(`browser.fillCredential domain blocked: ${matched.reason}`)

    const usernameSelector = refToSelector(input.usernameSelector, input.usernameRef)
    const passwordSelector = refToSelector(input.passwordSelector, input.passwordRef)
    const script = buildFillCredentialScript({
      username: meta.username,
      password,
      usernameSelector: usernameSelector ?? undefined,
      passwordSelector: passwordSelector ?? undefined,
      submit: input.submit === true,
    })
    const run = deps.withDebugger
      ? deps.withDebugger
      : <T>(fn: () => Promise<T>): Promise<T> => withDebugger(fn)
    const evalFn = deps.cdpEval ?? ((expression: string) => browserViewHost.cdpEval(expression))
    const sendFn =
      deps.cdpSend ??
      ((method: string, params?: Record<string, unknown>) => browserViewHost.cdpSend(method, params))
    const result = await run(async () => {
      const raw = await evalFn(script)
      if (!raw || typeof raw !== 'object') {
        return { filledUsername: false, filledPassword: false, submitted: false, missing: true }
      }
      const value = raw as {
        filledUsername?: unknown
        filledPassword?: unknown
        submitted?: unknown
      }
      const filledUsername = value.filledUsername === true
      const filledPassword = value.filledPassword === true
      let submitted = value.submitted === true
      if (!filledUsername && !filledPassword) {
        return { filledUsername, filledPassword, submitted, missing: true }
      }
      if (input.submit === true && !submitted) {
        await sendFn('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
        })
        await sendFn('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        })
        submitted = true
      }
      return { filledUsername, filledPassword, submitted, missing: false }
    })
    if (result.missing) {
      return fail('browser.fillCredential: login input fields not found on the page')
    }
    return {
      ok: true,
      value: {
        credentialId: meta.id,
        label: meta.label,
        domain: matched.hostname,
        filledUsername: result.filledUsername,
        filledPassword: result.filledPassword,
        submitted: result.submitted,
      },
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
}


// ── Tool defs ──

async function open(args: unknown): Promise<Observation> {
  const { url } = args as { url: string }
  const { tabId } = ensureBrowser()
  const guarded = await guardUrl(url)
  if (!guarded.ok) return guarded
  const res = await browserViewHost.navigateTab(tabId, guarded.url.href)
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

// Shared, injected into both the snapshot and the pre-action verification so the
// two agree on how an element is identified.
const DOM_HELPERS_JS = `
  var truncate = function (v, max) {
    var t = (v === null || v === undefined ? '' : String(v)).replace(/\\s+/g, ' ').trim()
    return t.length > max ? t.slice(0, max) + '\u2026' : t
  }
  var roleOf = function (el) {
    var explicit = el.getAttribute('role')
    if (explicit) return explicit
    var tag = el.tagName.toLowerCase()
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic'
    if (tag === 'button') return 'button'
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'summary') return 'disclosure'
    if (tag === 'canvas') return 'canvas'
    if (tag === 'input') {
      var type = (el.getAttribute('type') || 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button'
      if (type === 'range') return 'slider'
      if (type === 'number') return 'spinbutton'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    return tag
  }
  var nameOf = function (el) {
    var aria = el.getAttribute('aria-label')
    if (aria) return aria
    var by = el.getAttribute('aria-labelledby')
    if (by) {
      var parts = by.split(/\\s+/)
      var joined = ''
      for (var i = 0; i < parts.length; i++) {
        var ref = document.getElementById(parts[i])
        if (ref && ref.textContent) joined += ' ' + ref.textContent
      }
      joined = joined.trim()
      if (joined) return joined
    }
    if (el.id) {
      try {
        var esc = (window.CSS && CSS.escape) ? CSS.escape(el.id) : el.id
        var labelled = document.querySelector('label[for="' + esc + '"]')
        if (labelled && labelled.textContent && labelled.textContent.trim()) return labelled.textContent
      } catch (e) {}
    }
    var wrap = el.closest ? el.closest('label') : null
    if (wrap && wrap.textContent && wrap.textContent.trim()) return wrap.textContent
    var ph = el.getAttribute('placeholder')
    if (ph) return ph
    var alt = el.getAttribute('alt')
    if (alt) return alt
    var title = el.getAttribute('title')
    if (title) return title
    var val = el.getAttribute('value')
    if (val && (el.tagName === 'INPUT' || el.tagName === 'BUTTON')) return val
    if (el.textContent && el.textContent.trim()) return el.textContent
    return ''
  }
  var isVisible = function (el) {
    if (el.hidden) return false
    var style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
    if (style.opacity !== '' && parseFloat(style.opacity) === 0) return false
    var rect = el.getBoundingClientRect()
    if (rect.width <= 0 && rect.height <= 0) return false
    return true
  }
  var valueOf = function (el) {
    if (el.isContentEditable) return el.innerText || el.textContent || ''
    var tag = el.tagName.toLowerCase()
    if (tag === 'select') {
      if (el.multiple) {
        var picked = []
        for (var i = 0; i < el.options.length; i++) if (el.options[i].selected) picked.push(el.options[i].value)
        return picked.join(', ')
      }
      return el.value
    }
    if (tag === 'input' || tag === 'textarea') {
      var type = (el.getAttribute('type') || 'text').toLowerCase()
      if (type === 'password') return el.value ? '\u2022\u2022\u2022\u2022\u2022\u2022' : ''
      return el.value
    }
    return ''
  }
  var stateOf = function (el, role) {
    var state = {}
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') state.disabled = true
    if (role === 'checkbox' || role === 'radio') state.checked = !!el.checked
    var expanded = el.getAttribute('aria-expanded')
    if (expanded !== null) state.expanded = expanded === 'true'
    var selected = el.getAttribute('aria-selected')
    if (selected !== null) state.selected = selected === 'true'
    else if (el.tagName === 'OPTION') state.selected = !!el.selected
    if (el.required || el.getAttribute('aria-required') === 'true') state.required = true
    return state
  }
  // Content-derived identity: role + accessible name + a bounded child-index path.
  // Repeated snapshots of an unchanged page produce the same ref, and a ref stops
  // matching as soon as the element moves or is renamed — which the pre-action
  // check below uses to refuse instead of clicking whatever now sits at that spot.
  var refOf = function (el) {
    var parts = []
    var node = el
    var guard = 0
    while (node && node !== document.body && node.parentElement && guard < 8) {
      var parent = node.parentElement
      var i = 0
      var c = parent.firstElementChild
      while (c && c !== node) { i++; c = c.nextElementSibling }
      parts.push(i)
      node = parent
      guard++
    }
    var sig = roleOf(el) + '|' + truncate(nameOf(el), 60) + '|' + parts.join('.')
    var h = 5381
    for (var k = 0; k < sig.length; k++) h = ((h << 5) + h + sig.charCodeAt(k)) >>> 0
    return h.toString(36)
  }
`

// refs are only meaningful for the snapshot they came from; the click/type path
// re-checks role + name before acting on one (see assertRefUnchanged).
const lastDomRefs = new Map<string, Map<string, { role: string; name: string }>>()

/** Fail closed when a browser.dom ref no longer identifies the element it was minted for. */
async function assertRefUnchanged(tabId: string, selector: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const m = /^\[data-fatiao-dom="([^"]+)"\]$/.exec(selector.trim())
  if (!m) return { ok: true }
  const ref = m[1]
  const known = lastDomRefs.get(tabId)?.get(ref)
  if (!known) return { ok: true }
  const res = (await browserViewHost.cdpEval(`(() => {
    ${DOM_HELPERS_JS}
    var el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return { missing: true }
    return { role: roleOf(el), name: truncate(nameOf(el), ${DOM_NAME_MAX}) }
  })()`)) as { missing?: boolean; role?: string; name?: string } | null
  if (!res || res.missing) {
    return { ok: false, message: 'browser.dom ref ' + ref + ' no longer exists on the page — re-run browser.dom before acting' }
  }
  if (res.role !== known.role || (res.name || '') !== known.name) {
    return {
      ok: false,
      message:
        'the page changed since browser.dom: ref ' + ref + ' was "' + known.role + ' ' + known.name +
        '" and is now "' + res.role + ' ' + res.name + '" — re-run browser.dom instead of clicking a stale ref',
    }
  }
  return { ok: true }
}

export function buildDomSnapshotScript(opts: { maxNodes: number; root?: string | null; includeHidden?: boolean }): string {
  const ROOT = opts.root ?? null
  const MAX = opts.maxNodes
  const INCLUDE_HIDDEN = opts.includeHidden === true
  return `(() => {
      var ROOT = ${JSON.stringify(ROOT)}
      var MAX = ${MAX}
      var INCLUDE_HIDDEN = ${INCLUDE_HIDDEN}
      var NAME_MAX = ${DOM_NAME_MAX}
      ${DOM_HELPERS_JS}

      // Only our own attributes are cleared, and only when they are stale (the ref
      // no longer matches the element's current identity). Page-authored attributes
      // are never touched.
      try {
        var ours = document.querySelectorAll('[data-fatiao-dom]')
        for (var s = 0; s < ours.length; s++) {
          var el0 = ours[s]
          if (el0.getAttribute('data-fatiao-dom') !== refOf(el0)) el0.removeAttribute('data-fatiao-dom')
        }
      } catch (e) {}

      var scope = null
      if (ROOT) {
        try { scope = document.querySelector(ROOT) } catch (e) { scope = null }
        if (!scope) return { root: ROOT, count: 0, truncated: false, nodes: [], untrusted: true, note: 'root-not-found' }
      } else {
        scope = document.body || document.documentElement
      }

      var SELECTOR = 'a[href],button,input,select,textarea,summary,canvas,[role],[contenteditable=""],[contenteditable="true"],[tabindex],[aria-label],[aria-labelledby],[onclick]'
      var list = null
      try { list = scope.querySelectorAll(SELECTOR) } catch (e) { list = [] }

      var nodes = []
      var truncated = false
      var canvases = 0
      // Shadow hosts are counted with a bounded DFS instead of relying on the
      // candidate list: a host element (e.g. a bare <div>) is often not a candidate
      // itself, yet its subtree is exactly what the snapshot cannot see.
      var shadowHosts = 0
      try {
        var budget = 2000
        var stack = [document.body || document.documentElement]
        while (stack.length && budget > 0) {
          var node = stack.pop()
          budget--
          if (node.shadowRoot) shadowHosts++
          var kids = node.children
          for (var c = 0; c < kids.length; c++) { stack.push(kids[c]); budget-- }
          if (budget <= 0) break
        }
      } catch (e) {}
      // Iterate the live NodeList directly: the cap stops the scan, so a page with
      // hundreds of thousands of matches does not get materialised first.
      for (var idx = 0; idx < list.length; idx++) {
        if (nodes.length >= MAX) { truncated = true; break }
        var el = list[idx]
        if (!INCLUDE_HIDDEN && !isVisible(el)) continue
        var role = roleOf(el)
        if (role === 'canvas') canvases++
        var ref = refOf(el)
        try { el.setAttribute('data-fatiao-dom', ref) } catch (e) {}
        nodes.push({
          index: nodes.length,
          ref: ref,
          role: role,
          name: truncate(nameOf(el), NAME_MAX),
          value: truncate(valueOf(el), NAME_MAX),
          state: stateOf(el, role),
          selector: '[data-fatiao-dom="' + ref + '"]'
        })
      }

      var iframes = 0
      try { iframes = document.querySelectorAll('iframe').length } catch (e) {}
      var notes = []
      if (shadowHosts > 0) notes.push(shadowHosts + ' element(s) host a shadow root; their contents are not listed')
      if (iframes > 0) notes.push(iframes + ' iframe(s) present; their contents are not listed')
      if (canvases > 0) notes.push(canvases + ' canvas element(s): pixels inside them cannot be addressed by selector')

      return {
        url: location.href,
        origin: location.origin,
        root: ROOT,
        scope: 'top-document light DOM',
        count: nodes.length,
        truncated: truncated,
        nodes: nodes,
        untrusted: true,
        ...(notes.length ? { note: notes.join('; '), shadowHosts: shadowHosts, iframes: iframes, canvases: canvases } : {})
      }
    })()`
}

async function dom(args: unknown): Promise<Observation> {
  const { maxNodes, root, includeHidden } = args as {
    maxNodes?: number
    root?: string
    includeHidden?: boolean
  }
  const cap = Math.min(maxNodes ?? DOM_NODES_DEFAULT, DOM_NODES_HARD_MAX)
  const { tabId } = ensureBrowser()
  const script = buildDomSnapshotScript({ maxNodes: cap, root: root ?? null, includeHidden })
  const raw = await withDebugger(() => browserViewHost.cdpEval(script))
  if (!raw || typeof raw !== 'object') {
    return { ok: false, message: 'browser.dom: page returned no snapshot' }
  }
  const snap = raw as { nodes?: Array<{ ref?: string; role?: string; name?: string }> }
  const byRef = new Map<string, { role: string; name: string }>()
  for (const n of snap.nodes ?? []) {
    if (n.ref) byRef.set(n.ref, { role: String(n.role ?? ''), name: String(n.name ?? '') })
  }
  lastDomRefs.set(tabId, byRef)
  return { ok: true, value: raw }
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

// QA9 R1 fail-loud: after a reload the page can be stuck hidden (visibilityState
// 'hidden') while Input dispatch silently no-ops. Probe visibility inside the
// same CDP lock; on 'hidden', retry the heal once (re-assert attach + bounds)
// and re-probe. Still hidden → fail LOUD with a stable fatiaoCode instead of
// returning ok:true for a click/type the page never receives. 'unknown' (eval
// failed) passes through — never deny on a probe miss.
async function ensurePageVisible(): Promise<{ ok: true } | { ok: false; message: string; fatiaoCode: string }> {
  const first = await browserViewHost.pageVisibility()
  if (first !== 'hidden') return { ok: true }
  browserViewHost.reassertTabVisibility(browserViewHost.getActiveTabId() ?? '')
  const second = await browserViewHost.pageVisibility()
  if (second !== 'hidden') return { ok: true }
  return {
    ok: false,
    message: 'Browser page is not visible (hidden after reload?) — re-open the page and retry',
    fatiaoCode: 'E_BROWSER_PAGE_NOT_VISIBLE',
  }
}

async function click(args: unknown): Promise<Observation> {
  const { selector } = args as { selector: string }
  const { tabId } = ensureBrowser()
  // Ref-check + action share ONE withDebugger critical section: assertRefUnchanged
  // issues cdpEval, so calling it outside the lock hits a detached debugger
  // ("Debugger not attached").
  const gated = await withDebugger(async () => {
    const vis = await ensurePageVisible()
    if (!vis.ok) return vis
    const fresh = await assertRefUnchanged(tabId, selector)
    if (!fresh.ok) return fresh
    await browserViewHost.cdpClick(selector)
    return { ok: true as const }
  })
  if (!gated.ok) {
    const g = gated as { message: string; fatiaoCode?: string }
    return g.fatiaoCode
      ? { ok: false, message: g.message, fatiaoCode: g.fatiaoCode }
      : { ok: false, message: g.message }
  }
  return { ok: true, value: browserViewHost.getState() }
}

async function typeText(args: unknown): Promise<Observation> {
  const { text, selector } = args as { text: string; selector?: string }
  const { tabId } = ensureBrowser()
  // Same single-lock rule as click: ref-check, focus eval, and typing all run
  // inside one withDebugger section ending in detach.
  const gated = await withDebugger(async () => {
    const vis = await ensurePageVisible()
    if (!vis.ok) return vis
    if (selector) {
      const fresh = await assertRefUnchanged(tabId, selector)
      if (!fresh.ok) return fresh
      await browserViewHost.cdpEval(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && typeof el.focus === 'function') el.focus(); return !!el; })()`
      )
    }
    await browserViewHost.cdpType(text)
    return { ok: true as const }
  })
  if (!gated.ok) {
    const g = gated as { message: string; fatiaoCode?: string }
    return g.fatiaoCode
      ? { ok: false, message: g.message, fatiaoCode: g.fatiaoCode }
      : { ok: false, message: g.message }
  }
  return { ok: true, value: browserViewHost.getState() }
}

// ── Tab close ──
// Closes a tab THIS agent opened in the embedded browser. Strictly a pool
// operation: it never touches the ensureBrowser helper, so closing can never
// CREATE a tab, and the only close path it uses is browserViewHost.destroyTab,
// which reaches just the pool's own WebContentsViews — the app's BrowserWindow
// is not in that map, so it cannot be closed by construction.
//
// Idempotence is the pool's property, not ours: destroyTab(unknown) is a no-op
// success (browserTabPool.ts). "Already gone" is therefore reported as a
// success with closed:false — never an error, which is what the issue asks for.
// lastDomRefs entries for the closed tab are dropped here so the ref map cannot
// leak for the process lifetime.
async function closeTab(args: unknown): Promise<Observation> {
  const { tabId } = (args ?? {}) as { tabId?: string }
  const target = tabId ?? browserViewHost.getActiveTabId()
  if (!target) return { ok: true, value: { closed: false, reason: 'no-tab' } }
  // Existence check + destroyTab below run synchronously in one tick, so a
  // concurrent close cannot slip between them.
  if (!browserViewHost.getTabIds().includes(target)) {
    // Unknown / already closed: drop any stale ref snapshot, report no-op success.
    lastDomRefs.delete(target)
    return { ok: true, value: { closed: false, reason: 'unknown-tab', tabId: target } }
  }
  browserViewHost.destroyTab(target)
  lastDomRefs.delete(target)
  return {
    ok: true,
    value: { closed: true, tabId: target, remaining: browserViewHost.getTabIds().length },
  }
}

// exported for the E2E that exercises this script against a real page
export { DOM_HELPERS_JS }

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
    name: 'browser.dom',
    description:
      "Snapshot the current page's interactive and labelled elements as a compact indexed table (role, accessible name, value, state + a ref usable by browser.click/browser.type). Refs are content-derived and verified before acting: if the page changed since the snapshot, click/type refuse and tell you to re-run browser.dom. Scope is the top document's light DOM only — content inside shadow roots and iframes is not listed, and pixels inside a canvas cannot be addressed by selector (the reply says how many of each were skipped). 当需要在不猜 CSS 选择器的情况下找出页面可点击/可输入元素时使用 / Use when you need a compact indexed list of clickable/typeable elements instead of guessing CSS.",
    schema: DomSchema,
    fn: dom,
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
    name: 'browser.close',
    description:
      'Close a browser tab this agent opened (defaults to the active tab). Idempotent: an unknown or already-closed tab is a no-op success, never an error, and this tool can never close the app window or any tab you did not open. 当需要关闭 agent 打开的浏览器标签页时使用（未知/已关闭的标签页是幂等成功，不报错；永远不会关闭应用窗口）/ Use when you need to close a browser tab the agent opened. An unknown or already-closed tab is an idempotent no-op, and the app window is never closed.',
    schema: CloseSchema,
    fn: closeTab,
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
  {
    name: 'browser.fillCredential',
    description:
      'Fill a stored login credential into the current browser page without exposing the password to the model. The host verifies the active page URL against the credential’s allowlisted domains first; secrets never appear in the return value or errors. 当需要用已保存的登录凭据填写当前页面登录表单时使用（仅限凭据允许的域名，绝不返回密码）/ Use to fill a saved login credential into the active login page (allowed domains only; never returns the password).',
    schema: FillCredentialSchema,
    fn: (args: unknown): Promise<Observation> => executeBrowserFillCredential(args),
  },
  ...WEBMCP_TOOLS,
]

export const BROWSER_TOOL_NAMES = BROWSER_TOOLS.map((t) => t.name)

