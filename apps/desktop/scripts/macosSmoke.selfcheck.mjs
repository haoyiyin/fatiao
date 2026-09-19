#!/usr/bin/env node
/**
 * macosSmoke — the macOS lane's invariant lock. Run:
 *   node apps/desktop/scripts/macosSmoke.selfcheck.mjs
 *
 * WHY: the darwin port added behaviour that is invisible on Windows and easy to
 * delete by accident — a Steam-depot-shaped package target, TCC usage strings,
 * menu-bar assets, a pinned (and integrity-gated) embedding wheel, a kernel
 * sandbox profile, a test-only Steam bypass, and a native-path rewrite for
 * libraries loaded through app.asar. Each of those was verified once by hand.
 * This file makes them re-verifiable in one fast, dependency-free command, so a
 * regression fails loudly here instead of on a customer's Mac.
 *
 * Deliberately fast: no builds, no Electron launch, no network, no Steam, no
 * Python. Everything asserted is either a file on disk or a pure function, so it
 * is safe to run on every platform (Windows CI included) — darwin-only
 * assertions are driven through injected values rather than process.platform.
 */
import { registerHooks } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url)) // .../apps/desktop/scripts
const DESKTOP = resolve(HERE, '..') // .../apps/desktop
const REPO = resolve(DESKTOP, '..', '..')

// steamClient.ts imports '@fatiao/shared' at module scope; stub it so this file
// can import the REAL module and CALL its pure predicate instead of asserting on
// source text. Nothing else is stubbed.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return { url: 'fatiao-shared-stub:', format: 'module', shortCircuit: true }
    }
    // Source files use extensionless relative imports (bundler resolution); plain
    // node needs the .ts appended, mirroring the repo's other selfchecks.
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'fatiao-shared-stub:') {
      return {
        format: 'module',
        source: 'export const FatiaoErrorCode = new Proxy({}, { get: (_t, p) => String(p) })',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}
function eq(actual, expected, label) {
  check(
    actual === expected,
    `${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}
function section(title) {
  console.log(`\n── ${title} ──`)
}

const read = (rel) => readFileSync(join(REPO, rel), 'utf8')
const YMLS = ['apps/desktop/electron-builder.yml', 'apps/desktop/electron-builder.arm64.yml']

// ── (1) packaging: Steam-shaped mac target, identical in both builder configs ──
section('packaging config (both electron-builder ymls)')
{
  const macBlocks = YMLS.map((rel) => {
    const s = read(rel)
    const i = s.indexOf('\nmac:')
    const j = s.indexOf('\nlinux:')
    check(i >= 0 && j > i, `${rel}: has a mac: block`)
    return s.slice(i, j)
  })
  eq(macBlocks[0], macBlocks[1], 'both ymls carry a byte-identical mac: block')

  for (const [k, rel] of YMLS.entries()) {
    const mac = macBlocks[k]
    check(/target:\s*dir/.test(mac), `${rel}: mac target is dir (a Steam depot cannot launch from a .dmg)`)
    check(/arch:\s*\[?\s*arm64/.test(mac), `${rel}: mac arch is arm64`)
    check(/identity:\s*null/.test(mac), `${rel}: identity is null (no Apple Developer account)`)
    check(
      /minimumSystemVersion:\s*['"]?13\.0['"]?/.test(mac),
      `${rel}: minimumSystemVersion pins 13.0 (measured Electron 44 floor)`,
    )
    check(
      /NSMicrophoneUsageDescription:/.test(mac),
      `${rel}: declares NSMicrophoneUsageDescription (TCC kills the process without it)`,
    )
    check(
      /dmg/.test(mac) === false || /#.*dmg/.test(mac),
      `${rel}: no dmg target left in the mac block`,
    )
  }
  check(
    YMLS.every((rel) => /\n\s*to:\s*sounds/.test(read(rel))),
    'both ymls package resources/sounds → sounds (system.playSound asset)',
  )
  check(
    YMLS.every((rel) => /\n\s*to:\s*tray\/trayTemplate\.png/.test(read(rel))),
    'both ymls package the menu-bar template PNGs',
  )
  check(
    YMLS.every((rel) => read(rel).includes('!windows{,/**}')),
    'both ymls still filter the windows pack out of the package',
  )
}

// ── (2) menu-bar assets: real monochrome template PNGs, right sizes ───────────
section('tray template assets')
{
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const dims = (rel) => {
    const buf = readFileSync(join(REPO, rel))
    check(buf.subarray(0, 8).equals(PNG_MAGIC), `${rel}: is a real PNG`)
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
  }
  const d1 = dims('apps/desktop/build/trayTemplate.png')
  const d2 = dims('apps/desktop/build/trayTemplate@2x.png')
  eq(d1.w, 16, 'trayTemplate.png is 16px wide')
  eq(d1.h, 16, 'trayTemplate.png is 16px tall')
  eq(d2.w, 32, 'trayTemplate@2x.png is 32px wide')
  eq(d2.h, 32, 'trayTemplate@2x.png is 32px tall')
}

// ── (3) knowledge: pinned + integrity-gated embedding wheel ──────────────────
section('knowledge KB (llama-cpp-python pin + integrity gate)')
{
  const backend = read('apps/desktop/resources/plugins/knowledge/backend.js')
  const reqs = read('apps/desktop/resources/plugins/knowledge/kb-service/requirements.txt')
  check(
    /LLAMA_CPP_PIN\s*=\s*'llama-cpp-python==0\.3\.29'/.test(backend),
    'backend.js pins llama-cpp-python==0.3.29 (unpinned resolves to a CORRUPT wheel on darwin-arm64)',
  )
  check(
    /^llama-cpp-python==0\.3\.29$/m.test(reqs),
    'requirements.txt pins the same version (single source of truth for the sidecar)',
  )
  check(
    /testzip|Bad CRC|BadZipFile/.test(backend),
    'backend.js gates the wheel with a zip-integrity check before install',
  )
  check(
    /EXTRA_INDEX_URL\s*=\s*'https:\/\/abetlen\.github\.io\/llama-cpp-python\/whl\/cpu'/.test(backend),
    'backend.js still uses the cpu wheel index the pin was verified against',
  )
}

// ── (4) Seatbelt: the profile builder's security posture ─────────────────────
section('Seatbelt profile builder')
{
  const { buildDarwinProfile } = await import(
    pathToFileURL(join(DESKTOP, 'src/main/agent/sandbox/darwinProfile.ts')).href
  )
  const p = buildDarwinProfile({
    writableRoots: ['/tmp/session'],
    proxyPort: 12345,
  })
  check(p.includes('(version 1)'), 'profile declares (version 1)')
  check(
    /^\(deny default\b/m.test(p),
    'profile starts from (deny default …, with message) — deny-by-default posture',
  )
  check(!/\(allow default\)/.test(p), 'profile NEVER contains (allow default)')
  check(
    /file-write\*/.test(p) && p.includes('(subpath "/tmp/session")'),
    'writable roots are emitted as file-write* subpaths',
  )
  check(
    !/file-write\*[^)]*\(subpath "\/"\)/.test(p),
    'the profile never write-allows / (would be an unrestricted-write no-op)',
  )
  check(
    p.includes('network-outbound') && p.includes('12345'),
    'outbound is limited to the loopback proxy port when a proxy is configured',
  )
  check(!/network-outbound\s*\(?allow/.test(p) || !p.includes('(allow network-outbound)'), 'proxy mode does not fall back to broad outbound')
  check(
    buildDarwinProfile({ writableRoots: ['/tmp/x'], allowOutbound: true }).includes(
      '(allow network-outbound)',
    ),
    'allowOutbound=true is the explicit opt-in broad-egress path (sandboxNetwork=open)',
  )

  let threw = false
  try {
    buildDarwinProfile({ writableRoots: ['/'], proxyPort: 1 })
  } catch {
    threw = true
  }
  check(threw, 'a writable root of / is rejected instead of silently granting full write')

  // realpath injection: /tmp must be emitted as its resolved /private/tmp form,
  // because Seatbelt matches resolved paths (measured: a /tmp allow matched nothing).
  const resolved = buildDarwinProfile({
    writableRoots: ['/tmp/session'],
    proxyPort: 1,
    resolvePath: (x) => x.replace(/^\/tmp\//, '/private/tmp/'),
  })
  check(
    resolved.includes('(subpath "/private/tmp/session")') &&
      !resolved.includes('(subpath "/tmp/session")'),
    'the injected realpath resolver is applied to every root (/tmp → /private/tmp)',
  )

  const { SEATBELT_EXEC, sandboxSupported } = await import(
    pathToFileURL(join(DESKTOP, 'src/main/agent/sandbox/darwin.ts')).href
  )
  eq(SEATBELT_EXEC, '/usr/bin/sandbox-exec', 'Seatbelt launcher is the absolute system path')
  const supported = sandboxSupported()
  check(typeof supported === 'boolean', 'sandboxSupported() answers a boolean without throwing')
  if (process.platform !== 'darwin') {
    check(supported === false, 'sandboxSupported() is false off darwin (fail-closed, no Seatbelt)')
  }
}

// ── (5) Steam-relaunch bypass: exact-value rule, packaged-only ───────────────
section('Steam relaunch bypass (test-only escape hatch)')
{
  const { shouldSkipSteamRelaunch } = await import(
    pathToFileURL(join(DESKTOP, 'src/main/workshop/steamClient.ts')).href
  )
  eq(
    shouldSkipSteamRelaunch({ FATIAO_SKIP_STEAM_RELAUNCH: '1' }, true),
    true,
    "'1' + packaged => skip (the only way to enable it)",
  )
  for (const [env, isPackaged, label] of [
    [{ FATIAO_SKIP_STEAM_RELAUNCH: '1' }, false, "env='1' but NOT packaged"],
    [{ FATIAO_SKIP_STEAM_RELAUNCH: '0' }, true, "env='0'"],
    [{ FATIAO_SKIP_STEAM_RELAUNCH: 'true' }, true, "env='true'"],
    [{ FATIAO_SKIP_STEAM_RELAUNCH: 'yes' }, true, "env='yes'"],
    [{ FATIAO_SKIP_STEAM_RELAUNCH: ' 1' }, true, "env=' 1' (padded)"],
    [{ FATIAO_SKIP_STEAM_RELAUNCH: '1 ' }, true, "env='1 ' (trailing space)"],
    [{ FATIAO_SKIP_STEAM_RELAUNCH: '' }, true, 'env empty string'],
    [{}, true, 'env unset'],
    [undefined, true, 'env undefined'],
    [undefined, false, 'env undefined + not packaged'],
  ]) {
    eq(shouldSkipSteamRelaunch(env, isPackaged), false, `${label} => does NOT skip`)
  }
  check(
    !/FATIAO_SKIP_STEAM_RELAUNCH/.test(read('apps/desktop/src/main/index.ts')),
    'index.ts does not reference the bypass (it stays isolated in the Steam client)',
  )
}

// ── (6) @ff-labs native path rewrite (raw dlopen cannot read inside app.asar) ──
section('asar native-path rewrite for @ff-labs')
{
  const { rewriteAsarNativePath } = await import(
    pathToFileURL(join(DESKTOP, 'src/main/tools/asarNativePath.ts')).href
  )
  const packed =
    '/Applications/Fatiao.app/Contents/Resources/app.asar/node_modules/@ff-labs/fff-bin-darwin-arm64/libfff_c.dylib'
  const unpacked =
    '/Applications/Fatiao.app/Contents/Resources/app.asar.unpacked/node_modules/@ff-labs/fff-bin-darwin-arm64/libfff_c.dylib'
  eq(
    rewriteAsarNativePath(packed, (c) => c === unpacked),
    unpacked,
    'a packed @ff-labs path is rewritten to its app.asar.unpacked twin when it exists',
  )
  eq(
    rewriteAsarNativePath(packed, () => false),
    packed,
    'no rewrite when the unpacked twin does not exist (no phantom path)',
  )
  const other =
    '/Applications/Fatiao.app/Contents/Resources/app.asar/node_modules/steamworks.js/dist/osx/libsteam_api.dylib'
  eq(rewriteAsarNativePath(other, () => true), other, 'non-@ff-labs paths are left alone')
  eq(
    rewriteAsarNativePath(unpacked, () => true),
    unpacked,
    'an already-unpacked path is left alone (idempotent)',
  )
  eq(
    rewriteAsarNativePath(rewriteAsarNativePath(packed, (c) => c === unpacked), (c) => c === unpacked),
    unpacked,
    'applying the rewrite twice is a no-op',
  )
}

// ── (7) sound ownership: notify owns the tools, windows does not ─────────────
section('sound tool ownership (macOS got no sound while the windows pack owned them)')
{
  const notify = JSON.parse(read('apps/desktop/resources/plugins/notify/tools.json'))
  const win = JSON.parse(read('apps/desktop/resources/plugins/windows/tools.json'))
  const nt = notify.tools.map((t) => t.target)
  const wt = win.tools.map((t) => t.target)
  for (const name of ['system.notify', 'system.beep', 'system.playSound']) {
    check(nt.includes(name), `notify pack declares ${name}`)
  }
  check(
    !wt.includes('system.beep') && !wt.includes('system.playSound'),
    'windows pack declares neither sound tool any more',
  )
  eq(
    nt.filter((n) => wt.includes(n)).length,
    0,
    'no tool name is declared by both packs (would double-register)',
  )
  const winBackend = read('apps/desktop/resources/plugins/windows/backend.js')
  check(
    !/system\.(beep|playSound)/.test(winBackend) && !/winmm/.test(winBackend),
    'windows backend.js no longer implements sound (no winmm handle left)',
  )
  const notifyBackend = read('apps/desktop/resources/plugins/notify/backend.js')
  check(
    /afplay/.test(notifyBackend),
    'notify backend plays sound on macOS via /usr/bin/afplay (no dependency)',
  )
  check(
    /detached:\s*true/.test(notifyBackend),
    'macOS playback is detached (never blocks the main thread, never keeps the app alive)',
  )
}

console.log()
if (failed > 0) {
  console.error(`macosSmoke.selfcheck: ${failed} FAILURE(S)`)
  process.exit(1)
}
console.log('macosSmoke.selfcheck: OK')
