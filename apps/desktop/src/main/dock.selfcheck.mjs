#!/usr/bin/env node
/**
 * dock.selfcheck — run:
 *   node apps/desktop/src/main/dock.selfcheck.mjs
 *
 * Locks the macOS Dock-attention wrapper (added by the macOS port). Plain node
 * with a mutable `electron` stub (same registerHooks mechanism as
 * permissions.selfcheck.mjs) because the wrapper must be exercised with the
 * Electron surface missing / throwing / working:
 *
 *   (a) off darwin NOTHING is called even when a full app.dock exists — the
 *       platform gate wins, which is what keeps Windows/CI runs clean,
 *   (b) darwin without app.dock, or with a throwing dock, never throws,
 *   (c) darwin with a working dock forwards the bounce kind, the cancel id and
 *       the badge text; clearBadge forwards an empty string,
 *   (d) bounce returns the id the dock handed back, -1 otherwise,
 *   (e) negative / non-number cancel ids are ignored,
 *   (f) a dock without bounce() (older Electron) degrades to -1.
 */
import { registerHooks } from 'node:module'

const calls = []
const resetCalls = () => { calls.length = 0 }

// Live binding: dock.ts reads `electron.app` on every call.
const stubSource = `
export let app = undefined
export const __setApp = (next) => { app = next }
`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'virtual://stub/electron', shortCircuit: true }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'virtual://stub/electron') {
      return { format: 'module', source: stubSource, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const electron = await import('virtual://stub/electron')
const { bounce, cancelBounce, setBadge, clearBadge, DOCK_ATTENTION_BADGE } = await import('./dock.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else { failed++; console.log(`FAIL  ${name}`) }
}

const workingDock = {
  bounce: (type) => { calls.push(['bounce', type]); return 42 },
  cancelBounce: (id) => calls.push(['cancelBounce', id]),
  setBadge: (text) => calls.push(['setBadge', text]),
}

// ── (a) platform gate wins even when a full dock surface exists ───────────────
electron.__setApp({ dock: workingDock })
resetCalls()
check('win32: bounce returns -1', bounce('critical', 'win32') === -1)
setBadge(DOCK_ATTENTION_BADGE, 'win32')
clearBadge('win32')
cancelBounce(7, 'win32')
check('win32: nothing reached the dock (platform gate wins)', calls.length === 0)

// ── (b) darwin with no surface / a throwing surface ──────────────────────────
electron.__setApp(undefined)
resetCalls()
check('darwin without app: bounce returns -1', bounce('critical', 'darwin') === -1)
let threw = false
try { setBadge('1', 'darwin'); clearBadge('darwin'); cancelBounce(1, 'darwin') } catch { threw = true }
check('darwin without app: never throws, no calls', threw === false && calls.length === 0)

const boom = { bounce: () => { throw new Error('boom') }, setBadge: () => { throw new Error('boom') }, cancelBounce: () => { throw new Error('boom') } }
electron.__setApp({ dock: boom })
threw = false
let value = null
try { value = bounce('critical', 'darwin'); setBadge('1', 'darwin'); clearBadge('darwin'); cancelBounce(1, 'darwin') } catch { threw = true }
check('throwing dock: never throws, bounce returns -1', threw === false && value === -1)

// ── (c)(d) working dock on darwin ────────────────────────────────────────────
electron.__setApp({ dock: workingDock })
resetCalls()
check('darwin: bounce forwards the kind and returns the id', bounce('critical', 'darwin') === 42 && calls.at(-1)[1] === 'critical')
check('darwin: default kind is informational', bounce(undefined, 'darwin') === 42 && calls.at(-1)[1] === 'informational')
setBadge(DOCK_ATTENTION_BADGE, 'darwin')
check('darwin: setBadge forwards the attention badge', JSON.stringify(calls.at(-1)) === JSON.stringify(['setBadge', '1']))
clearBadge('darwin')
check('darwin: clearBadge forwards an empty string', JSON.stringify(calls.at(-1)) === JSON.stringify(['setBadge', '']))
cancelBounce(42, 'darwin')
check('darwin: cancelBounce forwards the id', JSON.stringify(calls.at(-1)) === JSON.stringify(['cancelBounce', 42]))

// ── (e) invalid cancel ids are ignored ───────────────────────────────────────
resetCalls()
cancelBounce(-1, 'darwin')
cancelBounce('7', 'darwin')
check('darwin: negative / non-number cancel ids are ignored', calls.length === 0)

// ── (f) older Electron without bounce() degrades to -1 ───────────────────────
electron.__setApp({ dock: {} })
check('dock without bounce(): returns -1', bounce('critical', 'darwin') === -1)

console.log(failed === 0 ? '\nOK — macOS dock wrapper' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
