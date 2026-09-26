// winPresentation.ts — Windows presentation fallback decisions.
//
// Why this module exists: Chromium on Windows can present STALE window surfaces
// (an old page, a previously used dialog, another app bleeding through) on
// machines without a usable GPU. Measured on the affected Alibaba Cloud ECS
// instance (Wuying virtual display): deviceString=Microsoft Basic Render
// Driver, displayType=ANGLE_D3D11_WARP, featureStatus.gpu_compositing=
// disabled_software, SystemInfo auxAttributes.directComposition=true.
// Flag A/B on that machine: --disable-direct-composition and
// --disable-gpu-compositing still glitched; --disable-gpu was stable.
//
// The decisions are kept ELECTRON-FREE (node:fs/node:path only) on purpose so
// index.ts can apply them and a plain-node selfcheck can prove them: index.ts
// touches `app.commandLine` at module load, so the selfcheck cannot import it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Chromium command-line switch: [key] or [key, value]. */
export type ChromeSwitch = [string] | [string, string]

/**
 * Explicit GPU override — ANY non-empty value (case-insensitive) wins over the
 * self-healing marker and suppresses writing one. Single source for the switch
 * decision and the marker-write guard so the two can never drift apart.
 *   dc | soft        → --disable-direct-composition
 *   compositing      → --disable-gpu-compositing
 *   off              → --disable-gpu (+ compositing) = software rendering
 *   keep / anything  → no GPU switches
 */
export function winGpuOverride(env: Record<string, string | undefined>): string {
  return (env['FATIAO_WIN_GPU'] ?? '').trim()
}

/** Device strings Chromium reports when the machine has no real GPU. */
const SOFTWARE_GPU_RE = /basic render|swiftshader|llvmpipe|softpipe|software/i

/**
 * True only when Chromium enumerated at least one device AND every named device
 * is a software renderer. This is the HARDWARE signal used to write the
 * self-healing marker — deliberately not the transient `gpu_compositing:
 * disabled_software` status, which also shows up for one session after a GPU
 * process crash on a perfectly healthy machine.
 */
export function gpuDevicesAreAllSoftware(
  devices: Array<{ deviceString?: string } | undefined> | undefined,
): boolean {
  const named = (devices ?? []).filter(
    (d): d is { deviceString: string } =>
      !!d && typeof d.deviceString === 'string' && d.deviceString.trim() !== '',
  )
  if (named.length === 0) return false
  return named.every((d) => SOFTWARE_GPU_RE.test(d.deviceString))
}

/**
 * Chromium switches for this launch. Pure (no electron, no fs): the caller
 * passes the platform, the environment and the persisted marker.
 */
export function winPresentationSwitches(opts: {
  platform: string
  env: Record<string, string | undefined>
  marker: { gpu?: string } | null
}): ChromeSwitch[] {
  if (opts.platform !== 'win32') return []
  const out: ChromeSwitch[] = []
  // The OS occlusion tracker stops frame submission while DWM keeps compositing
  // the stale surface; the flash is focus-change triggered, so this path is
  // implicated directly. Negligible cost: a hidden window is not "occluded".
  if ((opts.env['FATIAO_WIN_OCCLUSION'] ?? '').toLowerCase() !== 'keep') {
    out.push(['disable-features', 'CalculateNativeWinOcclusion'])
  }
  const mode = winGpuOverride(opts.env).toLowerCase()
  // Marker = "a previous launch found no real GPU" → software rendering.
  const markerWantsSoftwareGpu = mode === '' && opts.marker?.gpu === 'off'
  if (mode === 'dc' || mode === 'soft') out.push(['disable-direct-composition'])
  if (mode === 'compositing' || mode === 'off' || markerWantsSoftwareGpu) {
    out.push(['disable-gpu-compositing'])
  }
  if (mode === 'off' || markerWantsSoftwareGpu) out.push(['disable-gpu'])
  return out
}

/**
 * The post-GPU-crash software signal for crash-driven escalation, derived from
 * the `getGPUInfo('basic')` probe. Pure (no electron, no fs) so the escalation
 * input is pinned by the selfcheck.
 *
 * ONLY the durable hardware enumeration counts (`gpuDevicesAreAllSoftware`),
 * the same HARDWARE signal the startup self-heal path trusts. The transient
 * `featureStatus.gpu_compositing === 'disabled_software'` status and the runtime
 * `auxAttributes.software_rendering` flag both flip to software for a session
 * after ANY GPU-process crash on a machine WITH a real GPU, so acting on them
 * would let crash escalation permanently downgrade a healthy machine.
 */
export function gpuInfoIsSoftwareRendering(
  info: { gpuDevice?: Array<{ deviceString?: string } | undefined> } | null | undefined,
): boolean {
  return gpuDevicesAreAllSoftware(info?.gpuDevice)
}

/**
 * Crash-driven escalation: should a run of GPU-process crashes persist the
 * software-rendering marker for the NEXT launch? Pure (no electron, no fs).
 *
 * The report's machine kept its GPU process crashing (exitCode=-1) even after
 * the marker had already degraded it. A single crash on a healthy machine is
 * transient, so it must NOT write the marker — two or more crashes in one launch
 * whose post-crash probe reports a software-only device list are required.
 * Guards, in order: an explicit FATIAO_WIN_GPU=* always wins; an existing 'off'
 * marker has nothing left to escalate.
 */
export function shouldEscalateToSoftwareGpu(opts: {
  gpuCrashes: number
  postCrashSoftwareRendering: boolean
  overrideActive: boolean
  markerGpu?: string | undefined
}): boolean {
  if (opts.overrideActive) return false
  if (opts.markerGpu === 'off') return false
  return opts.gpuCrashes >= 2 && opts.postCrashSoftwareRendering
}

/**
 * One human-readable line describing the presentation mode in effect for THIS
 * launch, for logs/errors.log. Derived from the same switches the caller
 * applied, so the log cannot drift from what Chromium was told.
 */
export function describePresentationMode(opts: {
  marker: { gpu?: string } | null
  override: string
  switches: ChromeSwitch[]
}): string {
  const names = opts.switches.map((parts) => parts.join('='))
  if (names.includes('disable-gpu')) {
    const source =
      opts.override !== ''
        ? `FATIAO_WIN_GPU=${opts.override}`
        : opts.marker?.gpu === 'off'
          ? 'marker'
          : 'switches'
    return `software-rendering fallback ACTIVE (${source})`
  }
  if (names.includes('disable-gpu-compositing')) return 'gpu on (software compositing)'
  if (opts.override !== '') return `gpu override FATIAO_WIN_GPU=${opts.override}`
  return 'gpu on'
}

/** Marker path inside a dataRoot. */
export function winPresentationMarkerPath(dataRoot: string): string {
  return join(dataRoot, 'agent', 'win-presentation.json')
}

/**
 * Read the persisted marker. Any unreadable/corrupt file resolves to null, so a
 * damaged marker only costs the fallback (never blocks startup).
 */
export function readWinPresentationMarker(file: string): { gpu?: string } | null {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8')) as { gpu?: string }
  } catch {
    return null
  }
}

/** Best-effort persist of the fallback decision (applies on the NEXT launch). */
export function writeWinPresentationMarker(file: string, next: { gpu: string }): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...next, ts: new Date().toISOString() }, null, 2))
  } catch {
    // best-effort: a failed marker write only costs one more flashing launch
  }
}
