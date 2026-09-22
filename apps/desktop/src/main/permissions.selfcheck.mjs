#!/usr/bin/env node
/**
 * permissions.selfcheck — run:
 *   node apps/desktop/src/main/permissions.selfcheck.mjs
 *
 * Plain node with electron stubbed/mocked (same registerHooks mechanism as
 * tray.selfcheck.mjs). Locks the TCC wrapper contract:
 *
 *   (a) the wrapper NEVER throws when the Electron APIs are missing
 *       (no `systemPreferences`, no `shell`, or exporting `undefined`),
 *   (b) win32 returns the neutral state and calls NOTHING (the mock records
 *       every invocation, so a single accidental call fails the check),
 *   (c) the System Settings deep-link URL is exactly the documented one,
 *   (d) darwin with a real API returns the mapped state / forwards the badge.
 *
 * The virtual `electron` module exposes a mutable object so each case can swap
 * the surface between "missing", "throwing" and "working" without re-importing.
 */
import { registerHooks } from 'node:module'

// ── mutable electron stub ────────────────────────────────────────────────────
const calls = []
function resetCalls() {
  calls.length = 0
}

// Live bindings: permissions.ts reads `electron.systemPreferences` /
// `electron.shell` / `electron.app` on every call, so assigning here is seen.
const stubSource = `
export let systemPreferences = undefined
export let shell = undefined
export let app = undefined
export const __setSurface = (next) => {
  systemPreferences = next.systemPreferences
  shell = next.shell
  app = next.app
}
export const __reset = () => {
  systemPreferences = undefined
  shell = undefined
  app = undefined
}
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

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

async function noThrow(label, fn, expected) {
  try {
    const value = await fn()
    check(`${label} does not throw and returns ${JSON.stringify(expected)}`, value === expected)
  } catch (err) {
    check(`${label} does not throw (threw ${err && err.message})`, false)
  }
}

const stub = await import('electron')
const {
  getMediaAccessState,
  getMicrophoneAccessState,
  askForMediaAccess,
  askForMicrophoneAccess,
  openSystemSettingsUrl,
  openMicrophoneSettings,
  openAccessibilitySettings,
  openScreenRecordingSettings,
  MICROPHONE_SETTINGS_URL,
  ACCESSIBILITY_SETTINGS_URL,
  SCREEN_RECORDING_SETTINGS_URL,
  NEUTRAL_MEDIA_ACCESS_STATE,
} = await import('./permissions.ts')

// ── (c) documented deep-link URL, verbatim ───────────────────────────────────
check(
  'MICROPHONE_SETTINGS_URL is the documented value',
  MICROPHONE_SETTINGS_URL ===
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
)
check(
  'ACCESSIBILITY_SETTINGS_URL is the documented value',
  ACCESSIBILITY_SETTINGS_URL ===
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
)
check(
  'SCREEN_RECORDING_SETTINGS_URL is the documented value',
  SCREEN_RECORDING_SETTINGS_URL ===
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
)
check(
  'NEUTRAL_MEDIA_ACCESS_STATE is documented as unknown',
  NEUTRAL_MEDIA_ACCESS_STATE === 'unknown',
)

// ── (a) missing APIs: never throw, neutral/false everywhere ──────────────────
stub.__reset()
await noThrow('getMediaAccessState(mic) with no APIs', () => getMediaAccessState('microphone'), 'unknown')
await noThrow('getMicrophoneAccessState with no APIs', () => getMicrophoneAccessState(), 'unknown')
await noThrow('askForMediaAccess(mic) with no APIs', () => askForMediaAccess('microphone'), false)
await noThrow('askForMicrophoneAccess with no APIs', () => askForMicrophoneAccess(), false)
await noThrow('openSystemSettingsUrl with no APIs', () => openSystemSettingsUrl('http://x'), false)
await noThrow('openMicrophoneSettings with no APIs', () => openMicrophoneSettings(), false)

// ── (a2) throwing APIs: still never throw ────────────────────────────────────
stub.__setSurface({
  systemPreferences: {
    getMediaAccessStatus() {
      throw new Error('boom-status')
    },
    askForMediaAccess() {
      throw new Error('boom-ask')
    },
  },
  shell: {
    openExternal() {
      throw new Error('boom-open')
    },
  },
})
await noThrow('getMediaAccessState with throwing API', () => getMediaAccessState('microphone'), 'unknown')
await noThrow('askForMediaAccess with throwing API', () => askForMediaAccess('microphone'), false)
await noThrow('openMicrophoneSettings with throwing API', () => openMicrophoneSettings(), false)

// ── (b) win32 returns neutral and calls NOTHING ──────────────────────────────
// Install a fully working, call-recording mock FIRST; win32 must still skip it.
resetCalls()
stub.__setSurface({
  systemPreferences: {
    getMediaAccessStatus(type) {
      calls.push(['getMediaAccessStatus', type])
      return 'granted'
    },
    askForMediaAccess(type) {
      calls.push(['askForMediaAccess', type])
      return Promise.resolve(true)
    },
  },
  shell: {
    openExternal(url) {
      calls.push(['openExternal', url])
      return Promise.resolve()
    },
  },
  app: {
    dock: {
      bounce(type) {
        calls.push(['bounce', type])
        return 7
      },
      cancelBounce(id) {
        calls.push(['cancelBounce', id])
      },
      setBadge(text) {
        calls.push(['setBadge', text])
      },
    },
  },
})

check('win32 getMediaAccessState is neutral', getMediaAccessState('microphone', 'win32') === 'unknown')
check('win32 getMicrophoneAccessState is neutral', getMicrophoneAccessState('win32') === 'unknown')
check('win32 askForMediaAccess is false', (await askForMediaAccess('microphone', 'win32')) === false)
check('win32 askForMicrophoneAccess is false', (await askForMicrophoneAccess('win32')) === false)
check('win32 openMicrophoneSettings is false', (await openMicrophoneSettings('win32')) === false)
check('win32 openSystemSettingsUrl is false', (await openSystemSettingsUrl(MICROPHONE_SETTINGS_URL, 'win32')) === false)
check('win32 made zero calls into Electron', calls.length === 0)

// ── (d) darwin with a working API: mapping + forwarding ──────────────────────
resetCalls()
stub.__setSurface({
  systemPreferences: {
    getMediaAccessStatus(type) {
      calls.push(['getMediaAccessStatus', type])
      return type === 'microphone' ? 'denied' : 'granted'
    },
    askForMediaAccess(type) {
      calls.push(['askForMediaAccess', type])
      return Promise.resolve(false)
    },
  },
  shell: {
    openExternal(url) {
      calls.push(['openExternal', url])
      return Promise.resolve()
    },
  },
  app: {
    dock: {
      bounce(type) {
        calls.push(['bounce', type])
        return 7
      },
      cancelBounce(id) {
        calls.push(['cancelBounce', id])
      },
      setBadge(text) {
        calls.push(['setBadge', text])
      },
    },
  },
})

check('darwin getMediaAccessState maps denied', getMediaAccessState('microphone', 'darwin') === 'denied')
check('darwin getMediaAccessState forwards the media kind', calls.some((c) => c[0] === 'getMediaAccessStatus' && c[1] === 'microphone'))
check('darwin askForMediaAccess returns the boolean', (await askForMediaAccess('microphone', 'darwin')) === false)

resetCalls()
check('darwin openMicrophoneSettings succeeds', (await openMicrophoneSettings('darwin')) === true)
check(
  'darwin openMicrophoneSettings opened the exact documented URL',
  calls.length === 1 && calls[0][0] === 'openExternal' && calls[0][1] === MICROPHONE_SETTINGS_URL,
)

// Unknown/misbehaving return values collapse to neutral.
stub.__setSurface({
  systemPreferences: { getMediaAccessStatus: () => 'bogus-state' },
})
check('unrecognised status collapses to unknown', getMediaAccessState('microphone', 'darwin') === 'unknown')
stub.__setSurface({
  systemPreferences: { getMediaAccessStatus: () => undefined },
})
check('undefined status collapses to unknown', getMediaAccessState('microphone', 'darwin') === 'unknown')

// ── dock.ts: no-op off darwin, never throws ──────────────────────────────────
const {
  bounce: dockBounce,
  cancelBounce: dockCancelBounce,
  setBadge: dockSetBadge,
  clearBadge: dockClearBadge,
} = await import('./dock.ts')

resetCalls()
stub.__setSurface({
  app: {
    dock: {
      bounce(type) {
        calls.push(['bounce', type])
        return 7
      },
      cancelBounce(id) {
        calls.push(['cancelBounce', id])
      },
      setBadge(text) {
        calls.push(['setBadge', text])
      },
    },
  },
})
check('dock.bounce off darwin returns -1', dockBounce('critical', 'win32') === -1)
dockCancelBounce(7, 'win32')
dockSetBadge('1', 'win32')
dockClearBadge('win32')
check('dock helpers made zero calls off darwin', calls.length === 0)

resetCalls()
check('dock.bounce on darwin returns the id', dockBounce('critical', 'darwin') === 7)
dockSetBadge('1', 'darwin')
dockCancelBounce(7, 'darwin')
check('dock.bounce called with the requested type', calls.some((c) => c[0] === 'bounce' && c[1] === 'critical'))
check('dock.setBadge forwarded', calls.some((c) => c[0] === 'setBadge' && c[1] === '1'))
check('dock.cancelBounce forwarded', calls.some((c) => c[0] === 'cancelBounce' && c[1] === 7))
check('dock.cancelBounce ignores -1', (() => { resetCalls(); dockCancelBounce(-1, 'darwin'); return calls.length === 0 })())

// Missing dock surface → still never throws.
stub.__reset()
check('dock.bounce with no API returns -1', dockBounce('informational', 'darwin') === -1)
check('dock helpers with no API never throw', (() => {
  dockCancelBounce(3, 'darwin')
  dockSetBadge('2', 'darwin')
  dockClearBadge('darwin')
  return true
})())

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
