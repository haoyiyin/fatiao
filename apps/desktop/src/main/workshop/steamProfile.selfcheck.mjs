#!/usr/bin/env node
/**
 * steamProfile selfcheck — run from worktree root:
 *   node apps/desktop/src/main/workshop/steamProfile.selfcheck.mjs
 *
 * Imports the REAL steamProfile.ts through Node typeless ESM with the same
 * resolve hook as the other workshop selfchecks. No Steam, no koffi, no
 * electron — only the pure decision/encoding helpers are exercised (the live
 * SDK read is covered by the packaged smoke test).
 *
 * Covers:
 *  - computeSteamEntitlement: demo/no licence → not-owned; free weekend and
 *    borrowed licences rejected; owner==self → ok; missing ids fail closed
 *  - rgbaToBmp: 54-byte header, BGRA swap, top-down rows, exact byte count
 *  - resolveSteamSdkLibPath: platform mapping + asar→asar.unpacked fallback
 *  - readSteamAuthTicket: passes the raised native timeout, serializes per
 *    client without queue poisoning, and keeps distinct clients independent
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'

const zodStubSource =
  'const zf = function(){}; export const z = new Proxy(zf, { get: () => z, apply: () => z })'
const zodStubUrl = 'data:text/javascript,' + encodeURIComponent(zodStubSource)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (specifier === 'zod') {
      return { url: zodStubUrl, shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    // tsx's loader hook intercepts data: URLs before Node's built-in loader;
    // answer the stub here so both `node` and `node --import tsx` work.
    if (url === zodStubUrl) {
      return { format: 'module', source: zodStubSource, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const {
  computeSteamEntitlement,
  rgbaToBmp,
  resolveSteamSdkLibPath,
  steamSdkLibCandidates,
  shouldProbeSteam,
  readSteamAuthTicket,
  ticketBytesToHex,
  STEAM_ENTITLED_APP_IDS,
  STEAM_WEB_API_IDENTITY,
  STEAM_AUTH_TICKET_TIMEOUT_SECONDS,
} = await import('./steamProfile.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const SELF = '76561199655796524'
function verdict(subscribed, fromFreeWeekend, owner, self = SELF) {
  return computeSteamEntitlement({
    subscribed,
    fromFreeWeekend,
    ownerSteamId64: owner,
    selfSteamId64: self,
  })
}

// ── entitlement ──
check('paid app id list holds 1416190', STEAM_ENTITLED_APP_IDS.includes(1416190))
check('owns it → ok', verdict(true, false, SELF).entitled && verdict(true, false, SELF).reason === 'ok')
check('no licence (free/demo build) → not-owned', verdict(false, false, SELF).reason === 'not-owned')
check('no steam id → not-owned', verdict(true, false, SELF, null).reason === 'not-owned')
check('free weekend → rejected', verdict(true, true, SELF).reason === 'free-weekend')
check('borrowed licence → family-shared', verdict(true, false, '76561198000000000').reason === 'family-shared')
check('free weekend wins over borrow', verdict(true, true, '76561198000000000').reason === 'free-weekend')
check('unknown owner (probe failed) → still ok when subscribed', verdict(true, false, null).entitled)
check('entitled false never carries ok reason', verdict(false, false, SELF).entitled === false)

// ── rgbaToBmp ──
const w = 2
const h = 2
const rgba = Buffer.from([
  1, 2, 3, 255,
  4, 5, 6, 255,
  7, 8, 9, 128,
  10, 11, 12, 0,
])
const bmp = rgbaToBmp(rgba, w, h)
check('bmp magic', bmp.subarray(0, 2).toString('ascii') === 'BM')
check('bmp byte length = 54 + w*h*4', bmp.length === 54 + w * h * 4)
check('bmp data offset 54', bmp.readUInt32LE(10) === 54)
check('bmp header size 40', bmp.readUInt32LE(14) === 40)
check('bmp width', bmp.readInt32LE(18) === w)
check('bmp top-down (negative height)', bmp.readInt32LE(22) === -h)
check('bmp bpp 32', bmp.readUInt16LE(28) === 32)
check('bmp pixel byte size', bmp.readUInt32LE(34) === w * h * 4)
check('bmp RGBA→BGRA swap', bmp[54] === 3 && bmp[55] === 2 && bmp[56] === 1 && bmp[57] === 255)
check('bmp keeps alpha', bmp[54 + 2 * 4 + 3] === 128 && bmp[54 + 3 * 4 + 3] === 0)

// ── sdk lib path mapping ──
check('win32 → steam_api64.dll', (resolveSteamSdkLibPath('win32') ?? '').endsWith('steam_api64.dll'))
check('darwin → libsteam_api.dylib', (resolveSteamSdkLibPath('darwin') ?? '').endsWith('libsteam_api.dylib'))
check('linux → libsteam_api.so', (resolveSteamSdkLibPath('linux') ?? '').endsWith('libsteam_api.so'))
check('resolved path avoids app.asar', !(resolveSteamSdkLibPath('darwin') ?? '').includes('app.asar/node_modules'))

// Packaged regression: Electron's fs shim makes an in-archive path look real, but
// native dlopen cannot read through app.asar — the unpacked copy must always win.
const asarDir = '/x/Resources/app.asar/node_modules/steamworks.js'
const packedCandidates = steamSdkLibCandidates(asarDir, 'darwin')
check('packaged: unpacked candidate first', packedCandidates[0].startsWith('/x/Resources/app.asar.unpacked/'))
check('packaged: no in-archive candidate at all', !packedCandidates.some((p) => p.includes('.asar') && !p.includes('.asar.unpacked')))
check('packaged: .dll for win32', steamSdkLibCandidates(asarDir, 'win32')[0].endsWith('steam_api64.dll'))
const asarAwareExists = (p) => p.includes('app.asar')
check(
  'packaged: asar-aware existsSync still picks the unpacked copy',
  (resolveSteamSdkLibPath('darwin', asarDir, asarAwareExists) ?? '').includes('app.asar.unpacked'),
)
check(
  'dev: single candidate, no dup',
  JSON.stringify(steamSdkLibCandidates('/x/node_modules/steamworks.js', 'darwin')) ===
    JSON.stringify(['/x/node_modules/steamworks.js/dist/osx/libsteam_api.dylib']),
)
check('missing package dir → null', resolveSteamSdkLibPath('darwin', null) === null)

// ── shouldProbeSteam (no side effects on plain bundle installs) ──
check('steam-launched process → probe', shouldProbeSteam({ env: { SteamAppId: '1416190' }, steamAlreadyAvailable: false, appIdFileExists: false }))
check('dev steam_appid.txt → probe', shouldProbeSteam({ env: {}, steamAlreadyAvailable: false, appIdFileExists: true }))
check('already initialised → probe', shouldProbeSteam({ env: {}, steamAlreadyAvailable: true, appIdFileExists: false }))
check('plain bundle install → no probe (never launches Steam)', !shouldProbeSteam({ env: {}, steamAlreadyAvailable: false, appIdFileExists: false }))
check('empty env → no probe', !shouldProbeSteam({ env: undefined, steamAlreadyAvailable: false, appIdFileExists: false }))

// ── session ticket handshake (backend contract: see AGENTS.md) ──
check('web api identity is fatiao (must match the backend param)', STEAM_WEB_API_IDENTITY === 'fatiao')
check('ticketBytesToHex: Buffer', ticketBytesToHex(Buffer.from([0x00, 0x0f, 0xff])) === '000fff')
check('ticketBytesToHex: Uint8Array', ticketBytesToHex(new Uint8Array([0xde, 0xad])) === 'dead')

const ticketClient = (auth) => ({ apps: {}, localplayer: { getSteamId: () => ({}) }, auth })
const noAuth = await readSteamAuthTicket(ticketClient(undefined))
check('no auth api → no-ticket (fail closed)', !noAuth.ok && noAuth.reason === 'no-ticket')
const emptyBytes = await readSteamAuthTicket(ticketClient({ getAuthTicketForWebApi: async () => ({ getBytes: () => Buffer.alloc(0) }) }))
check('empty ticket bytes → no-ticket', !emptyBytes.ok && emptyBytes.reason === 'no-ticket')
const nullTicket = await readSteamAuthTicket(ticketClient({ getAuthTicketForWebApi: async () => null }))
check('null ticket → no-ticket', !nullTicket.ok && nullTicket.reason === 'no-ticket')
const threw = await readSteamAuthTicket(ticketClient({ getAuthTicketForWebApi: async () => { throw new Error('steam down') } }))
check('sdk throw → error (fail closed)', !threw.ok && threw.reason === 'error')
const good = await readSteamAuthTicket(ticketClient({ getAuthTicketForWebApi: async (identity) => ({ getBytes: () => Buffer.from(identity, 'utf8') }) }))
check('ticket hex round-trips the raw bytes', good.ok && Buffer.from(good.ticketHex, 'hex').toString('utf8') === STEAM_WEB_API_IDENTITY)

// ── ticket timeout + per-client serialization ──
check('native ticket timeout is exported and >= 30s', STEAM_AUTH_TICKET_TIMEOUT_SECONDS === 60 && STEAM_AUTH_TICKET_TIMEOUT_SECONDS >= 30)
let seenTicketArgs
const timed = await readSteamAuthTicket(ticketClient({
  getAuthTicketForWebApi: async (...args) => {
    seenTicketArgs = args
    return { getBytes: () => Buffer.from([0x01]) }
  },
}))
check(
  'getAuthTicketForWebApi receives identity + raised timeout',
  timed.ok &&
    seenTicketArgs.length === 2 &&
    seenTicketArgs[0] === STEAM_WEB_API_IDENTITY &&
    seenTicketArgs[1] === STEAM_AUTH_TICKET_TIMEOUT_SECONDS,
)

let inFlight = 0
let maxInFlight = 0
let issuedCount = 0
const serialClient = ticketClient({
  getAuthTicketForWebApi: async () => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    const seq = ++issuedCount
    await new Promise((resolve) => setTimeout(resolve, 15))
    inFlight--
    return { getBytes: () => Buffer.from([seq]) }
  },
})
const [firstTicket, secondTicket] = await Promise.all([
  readSteamAuthTicket(serialClient),
  readSteamAuthTicket(serialClient),
])
check('concurrent same-client calls are serialized (maxInFlight === 1)', maxInFlight === 1 && issuedCount === 2)
check(
  'concurrent same-client calls each get a fresh distinct ticket',
  firstTicket.ok && secondTicket.ok && firstTicket.ticketHex !== secondTicket.ticketHex,
)

let failedCalls = 0
const poisonClient = ticketClient({
  getAuthTicketForWebApi: async () => {
    failedCalls++
    if (failedCalls === 1) throw new Error('first ticket failed')
    return { getBytes: () => Buffer.from([0xbb]) }
  },
})
const [poisonFirst, poisonSecond] = await Promise.all([
  readSteamAuthTicket(poisonClient),
  readSteamAuthTicket(poisonClient),
])
check(
  'a failed queued call does not poison the next caller',
  !poisonFirst.ok &&
    poisonFirst.reason === 'error' &&
    poisonSecond.ok &&
    poisonSecond.ticketHex === 'bb' &&
    failedCalls === 2,
)

const withTimeout = (promise, ms = 250) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for result')), ms)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })

let releaseA
let aStarted = false
const aGate = new Promise((resolve) => { releaseA = resolve })
const clientA = ticketClient({
  getAuthTicketForWebApi: async () => {
    aStarted = true
    await aGate
    return { getBytes: () => Buffer.from([0xaa]) }
  },
})
const clientB = ticketClient({
  getAuthTicketForWebApi: async () => ({ getBytes: () => Buffer.from([0xbb]) }),
})
const aPromise = readSteamAuthTicket(clientA)
for (let i = 0; i < 100 && !aStarted; i++) await Promise.resolve()
const bResult = await withTimeout(readSteamAuthTicket(clientB))
check('distinct clients do not block each other', bResult.ok && bResult.ticketHex === 'bb')
releaseA()
const aResult = await withTimeout(aPromise)
check('the pending first client still completes with its own ticket', aResult.ok && aResult.ticketHex === 'aa')

console.log(failed === 0 ? 'OK' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
