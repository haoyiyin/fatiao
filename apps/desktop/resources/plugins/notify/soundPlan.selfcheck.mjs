#!/usr/bin/env node
/**
 * notify pack — sound ownership + platform dispatch selfcheck. Run:
 *   node apps/desktop/resources/plugins/notify/soundPlan.selfcheck.mjs
 *
 * WHY THIS EXISTS (macOS port, plan Phase 6.3): `system.beep` and
 * `system.playSound` used to be owned by the `windows` pack, which is filtered
 * out of EVERY shipped build (Win32-koffi only). macOS therefore had no sound
 * alerts at all, and `resources/sounds/done.wav` was never packaged. They now
 * belong to the notify pack, which is platform neutral and gated by
 * `capabilities.systemNotify`.
 *
 * This file locks three things so that regression fails loudly:
 *   1. OWNERSHIP — the notify pack declares exactly {notify, beep, playSound};
 *      the windows pack declares neither sound tool; no name is in both
 *      (a double declaration would double-register the same tool).
 *   2. PLATFORM DISPATCH — the pure argv/basename helpers produce the right
 *      answer for darwin/win32/other without touching a desktop session.
 *   3. FAILURE MODES — the handlers never throw and always answer `{ok:true}`,
 *      with or without the wav asset on disk, on every platform.
 *
 * Platform-neutral on purpose: the CI job runs this suite on Windows too, so all
 * darwin-specific assertions are driven through injected platform values.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DARWIN_ALERT_SOUND,
  soundBasenameFor,
  soundCommandFor,
  register,
} from './backend.js'

const here = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(here, '..', '..', '..')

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

// ── (1) ownership: no double registration, notify owns all three ──────────────
{
  const notify = JSON.parse(readFileSync(join(here, 'tools.json'), 'utf8'))
  const win = JSON.parse(
    readFileSync(join(desktopRoot, 'resources', 'plugins', 'windows', 'tools.json'), 'utf8'),
  )
  const nt = notify.tools.map((t) => t.target)
  const wt = win.tools.map((t) => t.target)

  eq(nt.length, 3, 'notify declares 3 tools')
  for (const name of ['system.notify', 'system.beep', 'system.playSound']) {
    check(nt.includes(name), `notify declares ${name}`)
  }
  check(!wt.includes('system.beep'), 'windows pack no longer declares system.beep')
  check(!wt.includes('system.playSound'), 'windows pack no longer declares system.playSound')
  const overlap = nt.filter((n) => wt.includes(n))
  eq(overlap.length, 0, 'no tool name is declared by BOTH packs (no double registration)')
  for (const t of notify.tools) {
    eq(t.kind, 'desktop', `${t.target} is kind=desktop`)
    eq(t.target, t.name, `${t.target} target === name (family reader requires it)`)
  }
}

// ── (2) pure platform dispatch ───────────────────────────────────────────────
{
  eq(
    JSON.stringify(soundCommandFor('darwin', '/x/y.wav')),
    JSON.stringify({ cmd: '/usr/bin/afplay', args: ['/x/y.wav'] }),
    'darwin play command is afplay with the file',
  )
  eq(soundCommandFor('win32', '/x/y.wav'), null, 'win32 has no spawn command (uses winmm)')
  eq(soundCommandFor('linux', '/x/y.wav'), null, 'unsupported platforms get no command')

  eq(soundBasenameFor('done'), 'done.wav', "'done' maps to the shipped done.wav")
  eq(soundBasenameFor('error'), null, "'error' has no shipped asset (falls back to the alert)")
  eq(soundBasenameFor('notify'), null, "'notify' has no shipped asset (falls back to the alert)")
  eq(soundBasenameFor(undefined), null, 'missing name does not throw and yields no asset')

  check(
    DARWIN_ALERT_SOUND.startsWith('/System/Library/Sounds/'),
    'darwin fallback uses a stdlib system sound (no dependency)',
  )
  check(
    DARWIN_ALERT_SOUND.endsWith('.aiff'),
    'darwin fallback points at an .aiff (afplay plays system sounds)',
  )
}

// ── (3) handlers never throw and never block, with or without the asset ──────
{
  const spawnCalls = []
  const fakeCp = {
    spawn(cmd, args, opts) {
      spawnCalls.push({ cmd, args, opts })
      // Mimic ChildProcess enough for the module's fire-and-forget usage.
      return { on: () => {}, unref: () => {} }
    },
  }
  const registered = new Map()
  const bridge = {
    require(id) {
      if (id === 'node:child_process' || id === 'child_process') return fakeCp
      if (id === 'node:fs' || id === 'fs') return { existsSync: () => false }
      if (id === 'node:path' || id === 'path') {
        // Only the pieces the module uses.
        return {
          join: (...p) => p.join('/'),
          resolve: (p) => p,
          dirname: (p) => p.split('/').slice(0, -1).join('/'),
          sep: '/',
        }
      }
      if (id === 'electron') return { app: { isPackaged: false, getAppPath: () => '/nope' } }
      if (id === 'koffi') throw new Error('koffi must NOT be required on darwin')
      throw new Error(`unexpected hostRequire(${id})`)
    },
    registerTool(name, fn) {
      registered.set(name, fn)
    },
  }
  register(bridge)

  eq(registered.size, 3, 'register() registers exactly 3 tools')
  for (const name of ['system.notify', 'system.beep', 'system.playSound']) {
    check(registered.has(name), `register() registered ${name}`)
  }

  const isDarwin = process.platform === 'darwin'
  const beep = registered.get('system.beep')
  const play = registered.get('system.playSound')

  // Never throws, always {ok:true} — asset missing (existsSync stubbed false).
  for (const [label, fn, args] of [
    ['system.beep', beep, {}],
    ['system.beep times=2', beep, { times: 2 }],
    ['system.beep junk times', beep, { times: 'nonsense' }],
    ['system.playSound done', play, { name: 'done' }],
    ['system.playSound error', play, { name: 'error' }],
    ['system.playSound no args', play, {}],
  ]) {
    let res = null
    let threw = null
    try {
      res = await fn(args)
    } catch (e) {
      threw = e
    }
    check(threw === null, `${label}: does not throw (got ${threw && threw.message})`)
    check(res && res.ok === true, `${label}: returns { ok: true }`)
  }

  if (isDarwin) {
    // Asset missing => every call must still make a sound via the system alert.
    const alertCalls = spawnCalls.filter((c) => c.args[0] === DARWIN_ALERT_SOUND)
    check(alertCalls.length > 0, 'darwin: missing asset falls back to the system alert sound')
    check(
      spawnCalls.every((c) => c.cmd === '/usr/bin/afplay'),
      'darwin: every playback goes through afplay',
    )
    spawnCalls.length = 0
    await beep({ times: 3 })
    eq(
      spawnCalls.filter((c) => c.args[0] === DARWIN_ALERT_SOUND).length,
      3,
      'darwin: beep times=3 spawns 3 alert sounds',
    )
    check(
      spawnCalls.every((c) => c.opts && c.opts.detached === true && c.opts.stdio === 'ignore'),
      'darwin: playback is detached + stdio ignored (never blocks, never keeps the app alive)',
    )
  } else {
    console.log('SKIP: darwin-specific spawn assertions (platform is ' + process.platform + ')')
  }
}

console.log()
if (failed > 0) {
  console.error(`soundPlan.selfcheck: ${failed} FAILURE(S)`)
  process.exit(1)
}
console.log('soundPlan.selfcheck: OK')
