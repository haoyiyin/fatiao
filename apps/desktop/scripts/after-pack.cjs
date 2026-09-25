/**
 * electron-builder afterPack hook — ship the x64 VC++ runtime beside the
 * steamworks native binding.
 *
 * steamworksjs.win32-x64-msvc.node imports VCRUNTIME140.dll. Windows resolves
 * an imported DLL relative to the module being loaded (libuv's uv_dlopen uses
 * LoadLibraryExW with LOAD_WITH_ALTERED_SEARCH_PATH), so a copy next to the
 * exe does NOT satisfy it — the file must sit in the .node's own directory.
 * A fresh ARM64 Windows VM (and any machine without the VC++ redistributable)
 * has no x64 vcruntime140.dll at all, so the binding fails to load with
 * ERR_DLOPEN_FAILED "The specified module could not be found" and the workshop
 * + account badge go dark with no visible error (2026-09-25, Parallels VM).
 *
 * The DLLs come from the python-build-standalone distribution already vendored
 * for the knowledge pack (Microsoft permits app-local redistribution of the
 * VC++ runtime). Source of record: resources/steam/vcruntime140*.dll.
 */
const { copyFileSync, existsSync } = require('node:fs')
const { join } = require('node:path')

const RUNTIME_DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll']

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return
  const sourceDir = join(context.packager.projectDir, 'resources', 'steam')
  const bindingDir = join(
    context.appOutDir,
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'steamworks.js',
    'dist',
    'win64',
  )
  // Layout change (steamworks.js moved its native build) → leave it alone;
  // the packaged smoke test would catch a binding that cannot load.
  if (!existsSync(bindingDir)) return
  for (const name of RUNTIME_DLLS) {
    const from = join(sourceDir, name)
    if (existsSync(from)) copyFileSync(from, join(bindingDir, name))
  }
}
