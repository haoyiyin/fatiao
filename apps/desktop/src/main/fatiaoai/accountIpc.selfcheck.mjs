/**
 * accountIpc.selfcheck — pins the FatiaoAI account IPC surface.
 *
 * run: node apps/desktop/src/main/fatiaoai/accountIpc.selfcheck.mjs
 * (plain node; pure source gate — it must NOT import electron)
 *
 * The handler bodies cannot be executed here (they need electron), so this gate
 * reads the real source and asserts the shape of each handler. Each assertion
 * looks at one handler's slice, so a same-named string elsewhere cannot make it
 * green.
 *
 * Pins (2026-11-12: website OAuth replaced email/password):
 *   1 four invoke channels + one push channel, nothing token-shaped;
 *   2 every handler gates the sender and answers the Result envelope;
 *   3 sign-in takes NO parameters — main builds the start URL, the renderer
 *     supplies nothing (no email, no password, no URL);
 *   4 a started sign-in does NOT recycle model auth (nothing has changed yet);
 *   5 only a revocation transition recycles on refresh (rotation is not one);
 *   6 the deep-link completion runs the same side effects as an IPC transition;
 *   7 the file never logs params and never imports fetch.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, 'accountIpc.ts'), 'utf8')

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' - ' + String(detail).slice(0, 300) : ''}`)
  }
}

/** Text from `ipcMain.handle(NAME,` up to the next handler registration. */
function handlerSlice(name) {
  const start = src.indexOf(`ipcMain.handle(${name},`)
  if (start < 0) return ''
  const next = src.indexOf('ipcMain.handle(', start + 1)
  return src.slice(start, next < 0 ? src.length : next)
}

const channels = {
  CH_STATUS: 'fatiaoai:account:status',
  CH_SIGN_IN: 'fatiaoai:account:sign-in',
  CH_LOGOUT: 'fatiaoai:account:logout',
  CH_REFRESH: 'fatiaoai:account:refresh',
  CH_CHANGED: 'fatiaoai:account:changed',
}
for (const [constName, channel] of Object.entries(channels)) {
  check(`1 ${constName} is ${channel}`, src.includes(`const ${constName} = '${channel}'`), constName)
}
check('1 no token-shaped channel exists', !/ipcMain\.handle\([^)]*[Tt]oken/.test(src))
check('1 exactly four invoke channels are registered', (src.match(/ipcMain\.handle\(/g) ?? []).length === 4)

const bodies = {
  status: handlerSlice('CH_STATUS'),
  signIn: handlerSlice('CH_SIGN_IN'),
  logout: handlerSlice('CH_LOGOUT'),
  refresh: handlerSlice('CH_REFRESH'),
}
for (const [name, body] of Object.entries(bodies)) {
  check(`2 ${name} handler exists in source`, body.length > 60, name)
  check(`2 ${name} gates the sender`, body.includes('if (!trusted(event))'), name)
  check(`2 ${name} answers a Result envelope`, body.includes('return success(') && body.includes('return failure('), name)
}

check('3 sign-in handler takes no parameters', /CH_SIGN_IN, async \(event\): Promise<Result<\{ started: true \}>>/.test(src), bodies.signIn.slice(0, 140))
check('3 sign-in delegates to the pure start helper', /await startDesktopSignIn\(\)/.test(bodies.signIn))
check('3 sign-in never forwards a caller-supplied URL', !/openExternal/.test(bodies.signIn) && !/params\./.test(bodies.signIn))
check('3 no zod login schema remains', !/LoginSchema|email:\s*z\.string|password:\s*z\.string/.test(src))
check('3 the sign-in result carries no URL', !/success\(\s*\{[^}]*url/i.test(src))

const catchOf = (body) => {
  const at = body.lastIndexOf('} catch (err)')
  return at < 0 ? '' : body.slice(at)
}
check('4 a started sign-in does not recycle model auth', !bodies.signIn.includes('afterAccountChange'), bodies.signIn.slice(-200))
check('4 logout always recycles', /const status = await c\.logout\(\)\s*\n\s*afterAccountChange\(status\)/.test(bodies.logout))
check(
  '5 refresh recycles only on signed-in -> revoked',
  bodies.refresh.includes("if (before === 'signed-in' && status.state === 'revoked')") &&
    bodies.refresh.includes('afterAccountChange(status)'),
)
check('6 the deep-link completion exists', /export async function completeDesktopSignIn/.test(src))
check(
  '6 the deep-link completion runs the same side effects',
  /if \(outcome\.status === 'signed-in'\) \{\s*\n\s*afterAccountChange\(outcome\.account\)/.test(src),
)
check(
  '6 a failed exchange clears the renderer waiting state',
  /if \(outcome\.status === 'failed'\) pushAccountState\(/.test(src),
)
check('6 the failure push carries a code, never a URL or a code value', /failed: outcome\.reason/.test(src))
check(
  '6 the deep link only reaches the pure parser + client',
  /const outcome = await handleDesktopAuthCallback\(rawUrl\)/.test(src) && !/console\.(log|warn|error|debug)/.test(src),
)
check('7 source never logs request params', !/console\.(log|warn|error|debug)/.test(src))
check('7 source never uses fetch directly', !/\bfetch\(/.test(src))
check('7 token fields never reach the renderer envelope', !/success\(\s*\{[^}]*[Tt]oken/.test(src))

// ── 8 PKCE lifecycle ───────────────────────────────────────────────────────
// signIn.ts owns the verifier registry; this file must never see a verifier and
// must drop the pending flows at logout (and be the only place that does so
// besides app exit).
check('8 the IPC file imports no verifier/challenge helper', !/from '\.\/pkce'/.test(src) && !/codeVerifier|code_challenge/.test(src))
check(
  '8 logout clears the pending sign-ins BEFORE the session changes',
  /clearPendingSignIns\(\)\s*\n\s*const status = await c\.logout\(\)/.test(bodies.logout),
  bodies.logout.slice(0, 300),
)
check('8 the sign-in handler cannot receive a verifier', !/codeVerifier|code_verifier/.test(bodies.signIn))
check('8 the deep-link outcome carries no verifier', !/outcome\.(verifier|challenge)/.test(src))

console.log(`\n${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
