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
 * Pins:
 *   1 four invoke channels + one push channel, nothing token-shaped;
 *   2 every handler gates the sender and answers the Result envelope;
 *   3 login params are zod-validated and the parsed output reaches the client;
 *   4 a failed login does NOT recycle model auth (local providers stay usable);
 *   5 only a revocation transition recycles on refresh (rotation is not one);
 *   6 the file never logs params and never imports fetch.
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
  CH_LOGIN: 'fatiaoai:account:login',
  CH_LOGOUT: 'fatiaoai:account:logout',
  CH_REFRESH: 'fatiaoai:account:refresh',
  CH_CHANGED: 'fatiaoai:account:changed',
}
for (const [constName, channel] of Object.entries(channels)) {
  check(`1 ${constName} is ${channel}`, src.includes(`const ${constName} = '${channel}'`), constName)
}
check('1 no token-shaped channel exists', !/ipcMain\.handle\([^)]*[Tt]oken/.test(src))

const bodies = {
  status: handlerSlice('CH_STATUS'),
  login: handlerSlice('CH_LOGIN'),
  logout: handlerSlice('CH_LOGOUT'),
  refresh: handlerSlice('CH_REFRESH'),
}
for (const [name, body] of Object.entries(bodies)) {
  check(`2 ${name} handler exists in source`, body.length > 60, name)
  check(`2 ${name} gates the sender`, body.includes('if (!trusted(event))'), name)
  check(`2 ${name} answers a Result envelope`, body.includes('return success(') && body.includes('return failure('), name)
}

check('3 login parses params with zod', /const parsed = LoginSchema\.safeParse\(params\)/.test(bodies.login) && /if \(!parsed\.success\)/.test(bodies.login))
check('3 login forwards parsed email/password only', /c\.login\(parsed\.data\.email, parsed\.data\.password\)/.test(bodies.login))
check('3 password is bounded by the schema', src.includes('password: z.string().min(1).max(512)'))
check('3 email is trimmed and bounded', src.includes('email: z.string().trim().min(3).max(254)'))

const catchOf = (body) => {
  const at = body.lastIndexOf('} catch (err)')
  return at < 0 ? '' : body.slice(at)
}
check('4 failed login does not recycle model auth', !catchOf(bodies.login).includes('afterAccountChange'), catchOf(bodies.login))
check('4 successful login recycles after the gateway exists', /await ensureFatiaoAccountGateway\(\)\s*\n\s*afterAccountChange\(status\)/.test(bodies.login))
check('4 logout always recycles', /const status = await c\.logout\(\)\s*\n\s*afterAccountChange\(status\)/.test(bodies.logout))
check(
  '5 refresh recycles only on signed-in -> revoked',
  bodies.refresh.includes("if (before === 'signed-in' && status.state === 'revoked')") &&
    bodies.refresh.includes('afterAccountChange(status)'),
)

check('6 source never logs request params', !/console\.(log|warn|error|debug)/.test(src))
check('6 source never uses fetch directly', !/\bfetch\(/.test(src))
check('6 token fields never reach the renderer envelope', !/success\(\s*\{[^}]*[Tt]oken/.test(src))

console.log(`\n${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
