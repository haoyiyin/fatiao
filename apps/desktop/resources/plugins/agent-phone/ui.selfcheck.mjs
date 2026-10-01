/**
 * ui.selfcheck — the client half's static gate. Dependency-free (plain node): it evaluates
 * ui/client.js the way the host's dry-run does, then checks what a compile or a single render
 * cannot see.
 *
 * Why this exists: `ui/client.js` is a string evaluated with only `React + antd` in scope, so an
 * identifier renamed in one place but not another — e.g. a shorthand `{ provider }` left behind
 * when the page's const became `providerName` — is a ReferenceError at *render* time, in whichever
 * branch happens to run. The host then shows "entry crashed: provider is not defined" and the pack
 * looks broken while every other surface still works. Valid syntax, so `new Function` passes; and
 * one fixture only renders the branches it reaches, so a render check can miss it. Scan for it.
 *
 * Resolve paths from import.meta.url — the host harness runs every selfcheck from the repo root.
 */
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SLUG = path.basename(HERE)

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) passed += 1
  else {
    failed += 1
    console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`)
  }
}

// ── sources: every pack module, the client half included (it lives in ui/) ───
async function collectSources(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'data' || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await collectSources(full)))
    else if (/\.js$/.test(entry.name) && !/\.selfcheck\.js$/.test(entry.name)) out.push(full)
  }
  return out
}
const files = await collectSources(HERE)
const sources = new Map(await Promise.all(files.map(async (f) => [f, await readFile(f, 'utf8')])))
const client = sources.get(path.join(HERE, 'ui', 'client.js'))
check('ui/client.js 存在', typeof client === 'string')
if (typeof client !== 'string') {
  console.log(`\nui.selfcheck: ${passed} passed, ${failed} failed`)
  process.exit(1)
}
const locales = JSON.parse(await readFile(path.join(HERE, 'locales.json'), 'utf8'))

// Comments carry prose (apostrophes, braces) that would break every scan below — drop them first.
const stripComments = (src) =>
  src
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')

// ── 1. it compiles the way the host evaluates it ─────────────────────────────
try {
  new Function('React', 'antd', 'noteError', client)
  passed += 1
} catch (err) {
  check('client.js compiles with (React, antd, noteError)', false, String(err && err.message))
}

// ── 2. each component is declared once, and a seat is registered ─────────────
const headers = [...client.matchAll(/^ {2}function ([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1])
check('至少一个组件函数', headers.length >= 1, `found ${headers.length}`)
for (const name of new Set(headers)) {
  const n = headers.filter((h) => h === name).length
  check(`组件 ${name} 只声明一次`, n === 1, `declared ${n}×`)
}
check('client.js 里有 ctx.slots.register 调用', /slots\s*\.\s*register\s*\(/.test(client))

// ── 3. no shorthand identifier without a declaration ────────────────────────
// `h(Card, { key: 'x' })` is fine (colon); `tx('numbers.buyHint', { provider })` is not unless
// `provider` is declared somewhere in the file.
const codeOnly = stripComments(client)
  .replace(/'(?:[^'\\\n]|\\.)*'/g, "''") // string contents — the fallback locale table lives here too
  .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
  .replace(/(?:const|let|var)\s*\{[^}]*\}\s*=/g, '') // destructuring declares its names
const shorthand = [...codeOnly.matchAll(/\{\s*([A-Za-z_$][\w$]*)\s*\}/g)].map((m) => m[1])
// Only real declaration forms count as declaring a name. Object-literal KEYS are excluded on
// purpose: `{ provider: providerName }` is a legitimate prop, and treating `ident:` as a
// declaration is exactly how a missing `{ provider }` slips through a checker like this one.
const declared = (ident) =>
  new RegExp(`(?:const|let|var|function)\\s+${ident}\\b`).test(client) || // const/let/var/function X
  new RegExp(`\\(\\s*${ident}\\s*[,)]`).test(client) || // first parameter
  new RegExp(`[,{]\\s*${ident}\\s*[,)]`).test(client) || // later parameter / destructured param
  new RegExp(`(?:^|[^.\\w$])${ident}\\s*=>`).test(client) // arrow parameter
const orphans = [...new Set(shorthand)].filter((ident) => !declared(ident))
check('简写属性 { ident } 都有声明（改名漏改会在这里现形）', orphans.length === 0, orphans.join(', '))

// ── 3b. every CALLED identifier is declared (or a JS builtin) ───────────────
// The shorthand scan above only sees `{ ident }`. A handler that was deleted but is still
// referenced inside an `onClick` closure is worse: the page renders fine and the button simply
// does nothing (React logs the ReferenceError to the console the user never opens). Scan the call
// position too.
const callCode = stripComments(client)
  .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
  .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
const calledNames = new Set()
for (const m of callCode.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) calledNames.add(m[1])
const declaredNames = new Set()
for (const m of client.matchAll(/(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) declaredNames.add(m[1])
for (const m of client.matchAll(/\{([^{}]*)\}\s*=/g))
  for (const part of m[1].split(',')) declaredNames.add(part.trim().split(':').pop().trim())
for (const m of client.matchAll(/\[([^[\]]*)\]\s*=/g)) // const [status, setStatus] = React.useState(…)
  for (const part of m[1].split(',')) {
    const id = part.trim().split('=')[0].trim()
    if (/^[A-Za-z_$][\w$]*$/.test(id)) declaredNames.add(id)
  }
for (const m of client.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g))
  for (const part of m[1].split(',')) {
    const id = part.trim().split(/[:=]/).pop().replace(/[{}.\s]/g, '')
    if (id) declaredNames.add(id)
  }
for (const m of client.matchAll(/([A-Za-z_$][\w$]*)\s*=>/g)) declaredNames.add(m[1])

const JS_BUILTINS = new Set([
  'React', 'CustomEvent', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Math', 'JSON', 'Date',
  'Promise', 'Set', 'Map', 'WeakMap', 'WeakSet', 'RegExp', 'Error', 'TypeError', 'Symbol', 'BigInt',
  'Proxy', 'Reflect', 'globalThis', 'isNaN', 'isFinite', 'parseInt', 'parseFloat', 'setTimeout',
  'clearTimeout', 'setInterval', 'clearInterval', 'encodeURIComponent', 'decodeURIComponent',
  'console', 'window', 'document', 'requestAnimationFrame', 'if', 'for', 'while', 'switch', 'catch',
  'return', 'typeof', 'function', 'new', 'await', 'async', 'of', 'in', 'do', 'else', 'try', 'throw',
  'delete', 'void', 'case', 'break', 'continue', 'default', 'yield', 'super', 'this', 'true', 'false',
  'null', 'undefined',
])
const undeclaredCalls = [...calledNames].filter((n) => !declaredNames.has(n) && !JS_BUILTINS.has(n)).sort()
check(
  '每个被调用的名字都有定义（onClick 里引用已删除的函数 = 按钮点了没反应）',
  undeclaredCalls.length === 0,
  undeclaredCalls.join(', ')
)

// ── 4. locale keys: used ⇄ declared ─────────────────────────────────────────
// A key counts as used only when it is the argument of a translation call in some pack module —
// never merely because it appears in a literal (client.js carries a fallback table with every key).
// Runtime-composed keys count through their literal prefix: `t('voice.' + c)` and `twilio.h${code}`.
const CALLS = /(?:\btx|\bt|msg|lookup|localize)\(\s*[`'"]([^`'"]*)/g
const usedCalls = new Set()
for (const src of sources.values()) {
  for (const m of stripComments(src).matchAll(CALLS)) {
    const arg = m[1].split('${')[0].trim()
    if (arg.length >= 3 && /^[a-z][\w.-]*$/.test(arg)) usedCalls.add(arg)
  }
}
// Key families composed at runtime, never seen as a literal by the call scanner:
// `lookup('twilio.h' + code)`, `msg(key)` where key = `reason.short.${code}`, `tx('voice.' + c)`.
const RUNTIME_PREFIXES = ['voice.', 'reason.short.', 'twilio.h', 'err.']
const usedByPrefix = (key) =>
  RUNTIME_PREFIXES.some((p) => key.startsWith(p)) ||
  [...usedCalls].some((lit) => key === lit || key.startsWith(lit))
const keyNames = Object.keys(locales.zh || {})

const neverUsed = keyNames.filter((k) => !usedByPrefix(k))
check('语言包没有死键（前缀匹配也算用到）', neverUsed.length === 0, neverUsed.join(', '))

const notDeclared = [...usedCalls].filter(
  (k) => !keyNames.includes(k) && !keyNames.some((declaredKey) => declaredKey.startsWith(k))
)
check('用到的键都在语言包里（前缀也算）', notDeclared.length === 0, notDeclared.join(', '))

check(
  'zh / en 键集合一致',
  JSON.stringify([...keyNames].sort()) === JSON.stringify(Object.keys(locales.en || {}).sort())
)
check(
  'slug 目录名与本地化前缀一致',
  client.includes(`plugin.${SLUG}.`) || [...sources.values()].some((s) => s.includes(`plugin.${SLUG}.`))
)

console.log(`\nui.selfcheck: ${passed} passed, ${failed} failed  (扫描 ${files.length} 个文件)`)
process.exit(failed ? 1 : 0)
