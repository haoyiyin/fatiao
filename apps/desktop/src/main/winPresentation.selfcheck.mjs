#!/usr/bin/env node
/**
 * winPresentation selfcheck — run:
 *   node apps/desktop/src/main/winPresentation.selfcheck.mjs
 *
 * The user-visible bug: on Windows without a real GPU the Fatiao window flashes
 * STALE frames (an old page, a previously used dialog, another app bleeding
 * through) whenever a popup opens or the window is re-focused. Two independent
 * Chromium paths are involved; the decision table lives in ./winPresentation.ts
 * and is proven here directly (it is electron-free by design).
 *
 * Measured on the affected machine (Alibaba Cloud ECS): Microsoft Basic Render
 * Driver, ANGLE_D3D11_WARP, gpu_compositing=disabled_software and
 * auxAttributes.directComposition=true. Flag A/B by the user: only
 * --disable-gpu was stable → that is what the self-healing marker requests.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const {
  describePresentationMode,
  gpuDevicesAreAllSoftware,
  gpuInfoIsSoftwareRendering,
  readWinPresentationMarker,
  shouldEscalateToSoftwareGpu,
  winGpuOverride,
  winPresentationMarkerPath,
  winPresentationSwitches,
  writeWinPresentationMarker,
} = await import('./winPresentation.ts')

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label, detail !== undefined ? `| ${detail}` : '')
  }
}

const props = (switches) => switches.map((p) => p.join('='))
const sw = (env, marker, platform = 'win32') => props(winPresentationSwitches({ platform, env, marker }))

// ── platform guard: nothing may change on non-win32 ──
check('darwin gets no switches at all', sw({}, { gpu: 'off' }, 'darwin').length === 0)
check('linux gets no switches at all', sw({}, { gpu: 'off' }, 'linux').length === 0)

// ── baseline win32: occlusion workaround only ──
const base = sw({}, null)
check('win32 disables the occlusion tracker by default', base.includes('disable-features=CalculateNativeWinOcclusion'))
check('win32 default keeps the GPU path untouched', !base.some((s) => s.startsWith('disable-gpu') || s.startsWith('disable-direct')))
check('FATIAO_WIN_OCCLUSION=keep drops only that switch', sw({ FATIAO_WIN_OCCLUSION: 'keep' }, null).length === 0)
check('FATIAO_WIN_OCCLUSION=KEEP is case-insensitive', sw({ FATIAO_WIN_OCCLUSION: 'KEEP' }, null).length === 0)

// ── explicit overrides ──
check('dc → only direct composition off', sw({ FATIAO_WIN_GPU: 'dc' }, null).includes('disable-direct-composition') && !sw({ FATIAO_WIN_GPU: 'dc' }, null).includes('disable-gpu'))
check('compositing → only compositing off', sw({ FATIAO_WIN_GPU: 'compositing' }, null).includes('disable-gpu-compositing') && !sw({ FATIAO_WIN_GPU: 'compositing' }, null).includes('disable-gpu'))
check('off → both software-rendering switches', sw({ FATIAO_WIN_GPU: 'off' }, null).includes('disable-gpu') && sw({ FATIAO_WIN_GPU: 'off' }, null).includes('disable-gpu-compositing'))
check('off is case-insensitive', sw({ FATIAO_WIN_GPU: 'OFF' }, null).includes('disable-gpu'))

// ── the marker: only honoured when no override is set ──
check('marker requests software rendering', sw({}, { gpu: 'off' }).includes('disable-gpu') && sw({}, { gpu: 'off' }).includes('disable-gpu-compositing'))
check('marker is ignored when FATIAO_WIN_GPU=keep', !sw({ FATIAO_WIN_GPU: 'keep' }, { gpu: 'off' }).some((s) => s.startsWith('disable-gpu')))
check('marker is ignored when an explicit mode is set', sw({ FATIAO_WIN_GPU: 'dc' }, { gpu: 'off' }).join() === 'disable-features=CalculateNativeWinOcclusion,disable-direct-composition')
check('unknown/other marker payload does not downgrade the GPU', !sw({}, { gpu: 'whatever' }).some((s) => s.startsWith('disable-gpu')))
check('null marker (no file) does not downgrade the GPU', !sw({}, null).some((s) => s.startsWith('disable-gpu')))

// ── the write-side gate: hardware signal, never the transient status ──
check('software-only device list → marker eligible', gpuDevicesAreAllSoftware([{ deviceString: 'Microsoft Basic Render Driver' }]) === true)
check('real GPU present → never (mixed list)', gpuDevicesAreAllSoftware([{ deviceString: 'Microsoft Basic Render Driver' }, { deviceString: 'NVIDIA GeForce RTX 4060' }]) === false)
check('real GPU only → never', gpuDevicesAreAllSoftware([{ deviceString: 'Intel(R) UHD Graphics 630' }]) === false)
check('other software renderers are covered', gpuDevicesAreAllSoftware([{ deviceString: 'Google SwiftShader' }]) && gpuDevicesAreAllSoftware([{ deviceString: 'llvmpipe (LLVM 15.0.7, 256 bits)' }]))
check('no/blank device list → never (fail closed, no marker)', gpuDevicesAreAllSoftware([]) === false && gpuDevicesAreAllSoftware(undefined) === false && gpuDevicesAreAllSoftware([{ deviceString: '  ' }]) === false)

// ── override helper (single source for read AND write) ──
check('winGpuOverride trims and tolerates empties', winGpuOverride({ FATIAO_WIN_GPU: '  off ' }) === 'off' && winGpuOverride({}) === '')
check('any non-empty override suppresses the marker write', winGpuOverride({ FATIAO_WIN_GPU: 'KEEP' }) !== '' && winGpuOverride({ FATIAO_WIN_GPU: 'keep' }) !== '')

// ── marker IO: round-trip, corrupt file, missing file ──
const dir = mkdtempSync(join(tmpdir(), 'fatiao-winpres-'))
try {
  const file = winPresentationMarkerPath(join(dir, 'data'))
  check('marker path is <dataRoot>/agent/win-presentation.json', file.endsWith(join('agent', 'win-presentation.json')), file)
  check('missing marker reads as null', readWinPresentationMarker(file) === null)
  writeWinPresentationMarker(file, { gpu: 'off' })
  check('marker round-trips', readWinPresentationMarker(file)?.gpu === 'off')
  const target = readWinPresentationMarker(file)
  check('marker records a timestamp for diagnosis', typeof JSON.parse(readFileSync(file, 'utf8')).ts === 'string')
  writeFileSync(file, '{not json')
  check('corrupt marker reads as null (never blocks startup)', readWinPresentationMarker(file) === null)
  writeFileSync(file, JSON.stringify({ gpu: 'off' }))
  check('corrupt-then-valid still resolves', readWinPresentationMarker(file)?.gpu === 'off' && target?.gpu === 'off')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ── crash-driven escalation policy (pure) ──
// One GPU-process crash on a healthy machine is transient; only repeated
// crashes with software rendering after them may persist the marker.
const esc = (o) => shouldEscalateToSoftwareGpu({ gpuCrashes: 0, postCrashSoftwareRendering: false, overrideActive: false, markerGpu: undefined, ...o })
check('no crash → never escalate', esc({}) === false)
check('1 crash alone → never escalate', esc({ gpuCrashes: 1, postCrashSoftwareRendering: true }) === false)
check('≥2 crashes + software after → escalate', esc({ gpuCrashes: 2, postCrashSoftwareRendering: true }) === true && esc({ gpuCrashes: 5, postCrashSoftwareRendering: true }) === true)
check('≥2 crashes but hardware after → never escalate', esc({ gpuCrashes: 3, postCrashSoftwareRendering: false }) === false)
check('override set → never escalate (override wins)', esc({ gpuCrashes: 9, postCrashSoftwareRendering: true, overrideActive: true }) === false)
check('marker already off → never escalate (nothing to write)', esc({ gpuCrashes: 9, postCrashSoftwareRendering: true, markerGpu: 'off' }) === false)

// ── post-crash software derivation (mirrors index.ts) ──
// The transient post-crash status/flag must NOT make a real-GPU machine look
// software-rendering, or crash escalation would permanently downgrade it.
check('post-crash signal: real GPU stays hardware despite transient software flags', gpuInfoIsSoftwareRendering({ gpuDevice: [{ deviceString: 'NVIDIA GeForce RTX 4060' }, { deviceString: 'Intel(R) UHD Graphics 630' }], auxAttributes: { software_rendering: true } }) === false)
check('post-crash signal: software-only device list is software', gpuInfoIsSoftwareRendering({ gpuDevice: [{ deviceString: 'Microsoft Basic Render Driver' }], auxAttributes: { software_rendering: false } }) === true)
check('post-crash signal: missing/empty probe fails closed (no downgrade)', gpuInfoIsSoftwareRendering(null) === false && gpuInfoIsSoftwareRendering({}) === false)
check('post-crash escalation: real GPU + 2 crashes + transient flag → no marker', esc({ gpuCrashes: 2, postCrashSoftwareRendering: gpuInfoIsSoftwareRendering({ gpuDevice: [{ deviceString: 'NVIDIA GeForce RTX 4060' }], auxAttributes: { software_rendering: true } }) }) === false)

// ── presentation-mode formatter (log line) ──
check('mode line names the marker as the source', describePresentationMode({ marker: { gpu: 'off' }, override: '', switches: [['disable-gpu'], ['disable-gpu-compositing']] }) === 'software-rendering fallback ACTIVE (marker)')
check('mode line names an explicit override', describePresentationMode({ marker: null, override: 'off', switches: [['disable-gpu'], ['disable-gpu-compositing']] }) === 'software-rendering fallback ACTIVE (FATIAO_WIN_GPU=off)')
check('mode line reports plain gpu on', describePresentationMode({ marker: null, override: '', switches: [['disable-features', 'CalculateNativeWinOcclusion']] }) === 'gpu on')
check('mode line reports software compositing', describePresentationMode({ marker: null, override: 'compositing', switches: [['disable-gpu-compositing']] }) === 'gpu on (software compositing)')

// ── index.ts wiring guards (the table is applied, not re-implemented) ──
const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
check('index applies the pure table (no local copy of the rules)', (() => {
  const at = src.indexOf('winPresentationSwitches({')
  if (at === -1) return false
  // The win32 launch block must not hard-code any switch name — all rules live
  // in ./winPresentation.ts (the darwin block still owns its own flags).
  const block = src.slice(Math.max(0, at - 900), at + 600)
  return !/'disable-gpu'|'disable-direct-composition'|'CalculateNativeWinOcclusion'/.test(block)
})())
check('index reads the marker before app-ready', /readWinPresentationMarker\(winMarkerPath\(\)\)/.test(src))
check('marker write is gated on the hardware signal + override + current state', /gpuDevicesAreAllSoftware\(info\.gpuDevice\)/.test(src) && /winGpuOverride\(process\.env\) === ''/.test(src) && /readWinPresentationMarker\(winMarkerPath\(\)\)\?\.gpu !== 'off'/.test(src))
check('marker path uses the resolved dataRoot (isolated runs included)', /resolveDataRoot\(process\.env, process\.platform, homedir\(\), electronAppDataPath\(\)\)/.test(src))
check('GPU process deaths are logged (diagnosis for stale-frame reports)', /app\.on\('child-process-gone'/.test(src))
check('crash handling calls the pure escalation policy', /shouldEscalateToSoftwareGpu\(/.test(src))
check('crash handling derives the software signal from the hardware probe, not the transient status', /postCrashSoftwareRendering = gpuInfoIsSoftwareRendering\(info\)/.test(src) && !/gpu_compositing === 'disabled_software'/.test(src.slice(src.indexOf("child-process-gone"), src.indexOf('// Self-healing presentation fallback'))))
check('launch records the effective presentation mode', /describePresentationMode\(/.test(src))
check('active GPU + compositing status recorded at startup', /getGPUInfo\('basic'\)/.test(src) && /getGPUFeatureStatus\(\)/.test(src) && /appendCrash\(\s*'gpu-info'/.test(src))
check('darwin flags untouched', /process\.platform === 'darwin'[\s\S]{0,400}Fontations/.test(src))

console.log(failed === 0 ? 'winPresentation: all passed' : `winPresentation: ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
