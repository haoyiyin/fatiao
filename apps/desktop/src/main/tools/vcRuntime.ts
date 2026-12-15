// tools/vcRuntime.ts — Windows VC++ runtime provisioning for the host's native loads.
//
// WHY: @ff-labs/fff-node (file.search/file.grep) loads fff_c.dll, which imports
// VCRUNTIME140.dll. A machine without the VC++ 2015-2022 redistributable fails
// that native load with an opaque "The specified module could not be found.
// (os error 126)" — measured on win-arm64 2026-10-10 (the x64 box had the runtime
// in System32, the ARM64 box did not; fff_c.dll itself was present with the
// correct architecture, and prepending the staged dir produced {ok:true}).
// The host stages the official 9 DLLs at resources/msvc/<platform>/
// (stage-kb-node.mjs --msvc-only; #31 decoupled this from the workshop-only
// knowledge pack, whose vendor/msvc/ remains only a legacy fallback). The
// host prepends the staged dir once at boot so its fff load no longer
// depends on System32. 9, not 4:
// the office engine's native helper needs the wider CRT-adjacent set on a
// redist-less machine (KB-original 4 insufficient, fresh-VM evidence).
//
// node-pure (no electron import) so a plain-node selfcheck can drive it.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** The 9 DLLs the VC++ 2015-2022 redistributable provides (the set kb-node stages). */
export const MSVC_RUNTIME_DLLS = [
  'concrt140.dll',
  'msvcp140.dll',
  'msvcp140_1.dll',
  'msvcp140_2.dll',
  'msvcp140_atomic_wait.dll',
  'msvcp140_codecvt_ids.dll',
  'vccorlib140.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
] as const

/** Candidate dirs holding the staged runtime, packaged location first. */
export function vcRuntimeDirs(i: { dirname: string; resourcesPath?: string | undefined }): string[] {
  const plat = `${process.platform}-${process.arch}`
  const hostRel = join('msvc', plat)
  const legacyRel = join('plugins', 'knowledge', 'vendor', 'msvc', plat)
  const dirs: string[] = []
  if (i.resourcesPath) dirs.push(join(i.resourcesPath, hostRel)) // packaged host: <install>/resources/msvc/<platform>
  dirs.push(join(i.dirname, '..', '..', 'resources', hostRel)) // dev host: out/main → apps/desktop/resources/msvc/<platform>
  if (i.resourcesPath) dirs.push(join(i.resourcesPath, legacyRel)) // legacy fallback only
  dirs.push(join(i.dirname, '..', '..', 'resources', legacyRel))
  return dirs
}

/** First candidate that holds ALL 9 DLLs, else null. */
export function findMsvcRuntimeDir(dirs: string[], exists: (p: string) => boolean = existsSync): string | null {
  for (const dir of dirs) {
    if (MSVC_RUNTIME_DLLS.every((f) => exists(join(dir, f)))) return dir
  }
  return null
}

/** Prepend the staged runtime dir to PATH once (win32 only; no-op elsewhere). */
export function installVcRuntimePath(dirs: string[], platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'win32') return null
  const dir = findMsvcRuntimeDir(dirs)
  if (!dir) return null
  const cur = process.env['PATH'] ?? ''
  if (!cur.split(';').includes(dir)) {
    process.env['PATH'] = cur ? `${dir};${cur}` : dir
    console.log(`[vcRuntime] PATH prepend ${dir}`)
  }
  return dir
}
