// driverProbe.mjs — does the bundled-first driver path actually work end to end?
//
// Loads the computer-use pack from a directory (default: the repo pack, which carries
// vendor/<platform>/), points the driver home at a throwaway directory, forbids
// downloads, and asks the tool for something harmless. Then it reports whether the
// archive was extracted out of the pack — which is the part the real-device run is
// suspected of failing.
//
//   node apps/desktop/scripts/driverProbe.mjs [packDir]

import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = process.argv[2] || join(HERE, '..', 'resources', 'plugins', 'computer-use')

const home = mkdtempSync(join(tmpdir(), 'cua-home-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.APPDATA = join(home, 'AppData', 'Roaming')
process.env.LOCALAPPDATA = join(home, 'AppData', 'Local')
process.env.FATIAO_CUA_DRIVER_SKIP_DOWNLOAD = '1' // proves the archive comes from the pack
delete process.env.FATIAO_CUA_DRIVER_CMD
delete process.env.FATIAO_CUA_DRIVER_ALLOW_UNSIGNED

const mod = await import(new URL(`file://${join(PACK, 'backend.js')}`).href)
const spec = mod.driverSpecFor(process.platform)
const bundled = existsSync(join(PACK, 'vendor'))
console.log(`pack   : ${PACK}`)
console.log(`platform: ${process.platform}/${process.arch} -> spec ${spec && spec.id} (${spec && spec.archiveType})`)
console.log(`vendor/ : ${bundled ? readdirSync(join(PACK, 'vendor')).join(', ') : 'MISSING'}`)
console.log(`driver home (isolated): ${home}`)

const tools = new Map()
await mod.register({
  registerTool: (name, fn) => tools.set(name, fn),
  registerIpcChannel: () => {},
  registerService: () => {},
  registerRetrieval: () => {},
  require: async () => {
    throw new Error('no host modules')
  },
  host: { call: async () => ({}) },
  onLifecycle: () => {},
})

const tool = [...tools.values()][0]
let result
for (let i = 0; i < 60; i++) {
  result = await tool({ action: 'list_windows' }).catch((e) => ({ status: 'throw', message: String(e && e.message ? e.message : e) }))
  if (!result?.preparing && result?.message !== 'cua-driver preparing (100%): retry shortly') break
  await new Promise((r) => setTimeout(r, 500))
}
console.log('tool result:', JSON.stringify(result).slice(0, 400))

const binDirs = [
  mod.driverBinDir(process.platform, process.env, home),
  join(home, 'Library', 'Application Support', 'Fatiao', 'bin'),
  join(home, 'AppData', 'Roaming', 'fatiao', 'bin'),
  join(home, '.local', 'share', 'fatiao', 'bin'),
]
let found = 0
for (const d of binDirs) {
  if (!existsSync(d)) continue
  const entries = readdirSync(d)
  console.log(`binDir ${d}: ${entries.join(', ') || '(empty)'}`)
  for (const e of entries) {
    const p = join(d, e)
    const size = statSync(p).isDirectory() ? '' : ` ${(statSync(p).size / 1024 / 1024).toFixed(1)}MB`
    console.log(`   ${e}${size}`)
    if (e === 'cua-driver' || e === 'cua-driver.exe' || e === 'CuaDriver.app') found++
  }
}
console.log(found ? `\nRESULT: bundled archive extracted (${found} artefacts) - the patch works` : '\nRESULT: nothing extracted from the pack')
try { rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch { /* driver may still hold the exe */ }
process.exit(found ? 0 : 1)
