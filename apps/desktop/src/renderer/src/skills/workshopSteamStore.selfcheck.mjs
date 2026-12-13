#!/usr/bin/env node
/**
 * workshopSteamStore selfcheck — run from the worktree root:
 *   node apps/desktop/src/renderer/src/skills/workshopSteamStore.selfcheck.mjs
 *
 * Also clean under `node --import tsx`; `run-selfchecks.mjs` picks it up by
 * placement (no per-file list to maintain).
 *
 * Why this gate exists: the Market page's Steam-offline state now offers an
 * external "Fatiao on Steam" button. That widens the renderer → shell.openExternal
 * surface, so two things must never silently regress:
 *
 *   (a) main forwards ONLY https URLs on exactly `steamcommunity.com` /
 *       `store.steampowered.com`, with no embedded credentials — otherwise a
 *       lookalike host (`store.steampowered.com.evil.example`), an
 *       `https://user:pass@…` URL, or a `http:`/`steam:` scheme reaches the OS
 *       shell from renderer-controlled input;
 *   (b) the button is OFFLINE-ONLY (arch-unsupported / helper-missing are host
 *       limitations a Store page cannot fix), and a refused/failed open on the
 *       main side surfaces `workshop.steamStoreOpenFailed` instead of dying
 *       silently;
 *   (c) both new keys exist in the renderer union + zh + en, and in the nested
 *       dict of all seven shipped locale packs (hostLocaleParity is the
 *       bidirectional gate; this one pins the keys exist at all).
 *
 * Behaviour leg: imports the REAL `main/workshop/workshopIpc.ts`. Its `electron`
 * import and its sibling main-process imports are stubbed with real FILES in an
 * mkdtemp() dir — file URLs, not `data:` URLs, so the gate is also clean under
 * `node --import tsx`. That keeps the huge agent/plugin graph out of a pure-node
 * selfcheck while still executing the shipped `isAllowedWorkshopExternalUrl`.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = join(HERE, '..', '..', '..', '..') // apps/desktop
const MAIN_WORKSHOP = join(DESKTOP, 'src', 'main', 'workshop')
const IPC_TS = join(MAIN_WORKSHOP, 'workshopIpc.ts')
const LIST_TSX = join(HERE, 'WorkshopList.tsx')
const I18N_TS = join(DESKTOP, 'src', 'renderer', 'src', 'i18n', 'i18n.ts')
const PACKS_DIR = join(DESKTOP, 'resources', 'plugins')

const STORE_URL = 'https://store.steampowered.com/app/1416190'
const LOCALE_CODES = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const ipcSrc = readFileSync(IPC_TS, 'utf8')
const listSrc = readFileSync(LIST_TSX, 'utf8')
const i18nSrc = readFileSync(I18N_TS, 'utf8')

// ───────────────────────────────────────────────────────────────────────────
// A) main: the REAL allowlist helper, executed out of the shipped module
// ───────────────────────────────────────────────────────────────────────────
const STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-workshop-steam-store-'))
try {
  writeFileSync(
    join(STUB_DIR, 'electron.mjs'),
    [
      'export const app = { isPackaged: false }',
      'export const ipcMain = { handle() {} }',
      'export const shell = { openExternal: async () => {} }',
      'export const BrowserWindow = { getAllWindows: () => [] }',
      '',
    ].join('\n'),
  )

  // Every `import { … } from './sibling'` of workshopIpc.ts becomes a callable
  // facade, so the gate survives that file's import-list changing underneath it.
  const stubs = new Map()
  let stubIndex = 0
  for (const m of ipcSrc.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'(\.[^']+)'/g)) {
    const [, namesRaw, specifier] = m
    const names = namesRaw
      .split(',')
      .map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
      .filter((s) => s.length > 0)
    if (names.length === 0) continue
    const file = join(STUB_DIR, `stub${stubIndex++}.mjs`)
    writeFileSync(
      file,
      [
        'const facade = new Proxy(function () {}, {',
        "  get: (t, p) => (p === 'then' || p === 'default' ? undefined : facade),",
        '  apply: () => facade,',
        '  construct: () => facade,',
        '})',
        ...names.map((n) => `export const ${n} = facade`),
        '',
      ].join('\n'),
    )
    stubs.set(specifier, pathToFileURL(file).href)
  }
  check('workshopIpc.ts sibling imports were stubbed for the pure-node leg', stubs.size > 0)

  const IPC_URL = pathToFileURL(IPC_TS).href
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') {
        return { url: pathToFileURL(join(STUB_DIR, 'electron.mjs')).href, shortCircuit: true, format: 'module' }
      }
      if (context.parentURL === IPC_URL && stubs.has(specifier)) {
        return { url: stubs.get(specifier), shortCircuit: true, format: 'module' }
      }
      // Plain node does not add extensions: mirror the repo's resolve hook so
      // unresolvable relative specifiers still reach the .ts files.
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !/\.[cm]?[jt]sx?$|\.json$/.test(specifier)
      ) {
        return nextResolve(`${specifier}.ts`, context)
      }
      return nextResolve(specifier, context)
    },
  })

  const ipc = await import(IPC_URL)
  const isAllowed = ipc.isAllowedWorkshopExternalUrl
  check(
    'workshopIpc.ts exports the pure helper isAllowedWorkshopExternalUrl',
    typeof isAllowed === 'function',
  )

  if (typeof isAllowed === 'function') {
    // Positive controls — the two URLs the workshop UI legitimately opens.
    const allowed = [
      'https://store.steampowered.com/app/1416190',
      'https://steamcommunity.com/sharedfiles/workshoplegalagreement',
    ]
    for (const url of allowed) check(`allow ${url}`, isAllowed(url) === true)

    // Negative controls — scheme, lookalike host, credentials, other domains.
    const rejected = [
      'http://store.steampowered.com/app/1416190',
      'https://store.steampowered.com.evil.example/app/1416190',
      'https://user:pass@store.steampowered.com/app/1416190',
      'steam://store/1416190',
      'https://example.com',
      '',
    ]
    for (const url of rejected) {
      check(`reject ${JSON.stringify(url)}`, isAllowed(url) === false)
    }

    // A URL that parses but carries a lone username must not pass either.
    check('reject https://user@steamcommunity.com/', isAllowed('https://user@steamcommunity.com/') === false)
    // Exact-host matching: a sibling domain must not be treated as the steam host.
    check('reject community.steamcommunity.com.evil.example', isAllowed('https://community.steamcommunity.com.evil.example/') === false)
  }
} finally {
  rmSync(STUB_DIR, { recursive: true, force: true })
}
check('temp stub dir was cleaned up', !existsSync(STUB_DIR))

// Wiring: the IPC handler must delegate to the helper instead of comparing
// hostnames inline (that is how `http:`/credential URLs slipped in before).
const handler = ipcSrc.slice(ipcSrc.indexOf("ipcMain.handle('workshop:openExternal'"))
check(
  "workshop:openExternal calls isAllowedWorkshopExternalUrl(parsed.data.url)",
  handler.includes('if (!isAllowedWorkshopExternalUrl(parsed.data.url))'),
)
check(
  "workshop:openExternal no longer compares hostnames inline",
  !/u\.hostname\s*!==\s*'steamcommunity\.com'/.test(ipcSrc),
)

// ───────────────────────────────────────────────────────────────────────────
// B) renderer: constant, callback, offline-only gating, failure copy
// ───────────────────────────────────────────────────────────────────────────
check(
  `WorkshopList.tsx exports FATIAO_STEAM_STORE_URL = '${STORE_URL}'`,
  listSrc.includes(`export const FATIAO_STEAM_STORE_URL = '${STORE_URL}'`),
)
check(
  'openSteamStore calls api().workshopOpenExternal({ url: FATIAO_STEAM_STORE_URL })',
  /api\(\)\.workshopOpenExternal\(\{\s*url:\s*FATIAO_STEAM_STORE_URL\s*\}\)/.test(listSrc),
)
check(
  'openSteamStore inspects the IpcResult envelope',
  /const res = \(await api\(\)\.workshopOpenExternal[\s\S]{0,160}as IpcResult<null>/.test(listSrc),
)
const failCopies = (listSrc.match(/t\(locale, 'workshop\.steamStoreOpenFailed'\)/g) ?? []).length
check(
  `failure copy workshop.steamStoreOpenFailed on both !ok and throw (${failCopies}/2)`,
  failCopies >= 2,
)

// The gate: `{offline ? (<Button …/>) : null}` — never unconditional, and only
// inside the offline / archUnsupported / helperMissing Empty branch.
const branchStart = listSrc.indexOf('if (offline || archUnsupported || helperMissing) {')
const branchEnd = listSrc.indexOf('if (loadFailed) {', branchStart)
check('WorkshopList.tsx keeps the combined offline Empty branch', branchStart > 0 && branchEnd > branchStart)
const branch = branchStart >= 0 && branchEnd > branchStart ? listSrc.slice(branchStart, branchEnd) : ''
check('offline branch renders <Empty', branch.includes('<Empty'))
check(
  'offline branch keeps the steamOffline / arch / helper description keys',
  branch.includes("'workshop.steamOffline'") &&
    branch.includes("'workshop.archUnsupported'") &&
    branch.includes("'workshop.helperMissing'"),
)

const gateStart = listSrc.indexOf('{offline ? (')
const gateEnd = gateStart >= 0 ? listSrc.indexOf(') : null}', gateStart) : -1
const gate = gateStart >= 0 && gateEnd > gateStart ? listSrc.slice(gateStart, gateEnd) : ''
check('the store button is gated on `offline ?`', gateStart > 0 && gateEnd > gateStart)
check(
  'the gate sits inside the offline Empty branch (renderable children)',
  gateStart > branchStart && gateEnd < branchEnd && branch.includes('<Empty'),
)
check('gated node is a Button', gate.includes('<Button'))
check('store button carries data-ft-workshop-steam-store="1"', gate.includes('data-ft-workshop-steam-store="1"'))
check(
  'store button is wired to openSteamStore',
  gate.includes('onClick={() => void openSteamStore()}'),
)
check("store button label is translated", gate.includes("t(locale, 'workshop.openSteamStore')"))
check(
  'the whole file renders the store button exactly once (no unconditional copy)',
  (listSrc.match(/data-ft-workshop-steam-store="1"/g) ?? []).length === 1,
)
check(
  'store button is a child of the offline Empty (not a sibling rendered for every state)',
  branch.indexOf('data-ft-workshop-steam-store') > branch.indexOf('<Empty') &&
    branch.indexOf('data-ft-workshop-steam-store') < branch.indexOf('</Empty>'),
)

// Existing invariants that must survive this change.
check('busyIds Set is preserved', /const busyIds = new Set<string>\(\)/.test(listSrc))
check(
  'busyIds add/delete/has are preserved',
  listSrc.includes('busyIds.add(item.itemId)') &&
    listSrc.includes('busyIds.delete(item.itemId)') &&
    listSrc.includes('busyIds.has(item.itemId)'),
)
check('no per-item setBusyId was reintroduced', !/\bsetBusyId\b/.test(listSrc))
check(
  `freeNotice still renders in every return branch (${(listSrc.match(/\{freeNotice\}/g) ?? []).length}/4)`,
  (listSrc.match(/\{freeNotice\}/g) ?? []).length >= 4,
)
check('entitled === false gate is untouched', listSrc.includes('entitled === false'))

const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/u
for (const [file, src] of [
  ['WorkshopList.tsx', listSrc],
  ['i18n.ts', i18nSrc],
]) {
  const hit = src.match(EMOJI)
  check(`${file} carries zero emoji characters`, hit === null)
}

// ───────────────────────────────────────────────────────────────────────────
// C) i18n: union + zh + en, plus all seven shipped locale packs
// ───────────────────────────────────────────────────────────────────────────
const KEYS = {
  'workshop.openSteamStore': {
    zh: '前往 Steam 商店',
    en: 'Open Fatiao on Steam',
  },
  'workshop.steamStoreOpenFailed': {
    zh: '无法打开 Steam 商店页面，请手动访问 store.steampowered.com/app/1416190',
    en: 'Could not open the Steam Store page. Please visit store.steampowered.com/app/1416190 manually.',
  },
}
for (const [key, copy] of Object.entries(KEYS)) {
  check(`I18nKey union carries ${key}`, i18nSrc.includes(`| '${key}'`))
  check(`zh carries ${key}`, i18nSrc.includes(`'${key}': '${copy.zh}'`))
  check(`en carries ${key}`, i18nSrc.includes(`'${key}': '${copy.en}'`) || i18nSrc.includes(`'${key}':\n    '${copy.en}'`))
}

for (const code of LOCALE_CODES) {
  const path = join(PACKS_DIR, `locale-${code}`, 'hostLocales.json')
  check(`locale-${code}/hostLocales.json exists`, existsSync(path))
  if (!existsSync(path)) continue
  const raw = readFileSync(path, 'utf8')
  const data = JSON.parse(raw)
  const topKeys = Object.keys(data)
  check(`locale-${code} keeps one nested locale object`, topKeys.length === 1 && topKeys[0] === code)
  const dict = data[topKeys[0]] ?? {} // nested dict only — root level is not a locale
  for (const key of Object.keys(KEYS)) {
    check(
      `locale-${code} nested '${key}' is a non-empty string`,
      typeof dict[key] === 'string' && dict[key].trim().length > 0,
    )
    check(`locale-${code} did not put '${key}' at root level`, !(key in data))
  }
  check(
    `locale-${code} copy keeps the Fatiao brand capitalised`,
    typeof dict['workshop.openSteamStore'] === 'string' && !/fatiao/.test(dict['workshop.openSteamStore'] + dict['workshop.steamStoreOpenFailed']),
  )
  check(`locale-${code} hostLocales.json is 2-space formatted`, raw === `${JSON.stringify(data, null, 2)}\n`)
}

console.log(`\nworkshopSteamStore.selfcheck: ${passed} assertions, ${failed} failed`)
if (failed > 0) {
  assert.fail(`${failed} assertion(s) failed`)
}
console.log('PASS: Steam Store allowlist, offline-only button and 7 locale packs')
