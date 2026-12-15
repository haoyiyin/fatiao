#!/usr/bin/env node
/**
 * vcRuntime selfcheck — run:
 *   node apps/desktop/src/main/tools/vcRuntime.selfcheck.mjs
 *
 * Pure asserts on the host VC++ runtime provisioning (win32 fff load fix):
 *  - candidate dirs = packaged (resourcesPath) then dev (out/main → resources)
 *  - picks a dir only when ALL 9 DLLs exist (a partial dir must not win)
 *  - PATH prepend on win32 is once-only (idempotent) and untouched elsewhere
 *  - index.ts wires the install at boot, before the single-instance lock
 * node-pure: vcRuntime.ts imports only node:fs/node:path.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MSVC_RUNTIME_DLLS,
  vcRuntimeDirs,
  findMsvcRuntimeDir,
  installVcRuntimePath,
} from './vcRuntime.ts'

const here = dirname(fileURLToPath(import.meta.url))
let failed = 0
let passed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`)
  }
}

// ---- the 9 staged DLLs are the kb-node set ----
check('runtime set = the 9 VC++ 2015-2022 DLLs', MSVC_RUNTIME_DLLS.length === 9 && MSVC_RUNTIME_DLLS.includes('vcruntime140.dll') && MSVC_RUNTIME_DLLS.includes('concrt140.dll') && MSVC_RUNTIME_DLLS.includes('vccorlib140.dll'))

// ---- candidate order: packaged first, dev fallback second ----
{
  const dirs = vcRuntimeDirs({ dirname: join('/app', 'out', 'main'), resourcesPath: join('/app', 'resources') })
  const hostRel = join('msvc', `${process.platform}-${process.arch}`)
  const legacyRel = join('plugins', 'knowledge', 'vendor', 'msvc', `${process.platform}-${process.arch}`)
  check('packaged host candidate first (resourcesPath/msvc/<platform>)', dirs[0] === join('/app', 'resources', hostRel), dirs[0])
  check('dev host candidate second (out/main → resources/msvc/<platform>)', dirs[1] === join('/app', 'resources', hostRel), dirs[1])
  check('legacy knowledge vendor/msvc candidate only as fallback', dirs[2] === join('/app', 'resources', legacyRel), dirs[2])
  const dirsNoRes = vcRuntimeDirs({ dirname: join('/x', 'out', 'main'), resourcesPath: undefined })
  check('no resourcesPath → dev host + dev legacy only', dirsNoRes.length === 2 && dirsNoRes[0].endsWith(hostRel))
  // Works when resources/plugins/knowledge does not exist at all: host dir alone wins.
  check('host dir wins without any knowledge pack dir present', findMsvcRuntimeDir(dirs, (fp) => fp.startsWith(dirs[0])) === dirs[0])
}

// ---- all-9 requirement: a dir with 8 DLLs must not win ----
{
  const full = '/stage/full'
  const partial = '/stage/partial'
  // normalize separators — on win32 join() yields backslashes
  const norm = (p) => p.replace(/\\/g, '/')
  const mk = (p) => {
    const n = norm(p)
    if (n.startsWith(full)) return true
    if (n.startsWith(partial)) return !n.endsWith('vcruntime140_1.dll')
    return false
  }
  check('partial dir (8/9) is skipped, full dir wins', findMsvcRuntimeDir([partial, full], mk) === full)
  check('no full dir → null', findMsvcRuntimeDir([partial], mk) === null)
}

// ---- install: once-only on win32, no-op on other platforms ----
{
  // real temp dir so existsSync drives a REAL check, not a stub
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'vcrt-sc-'))
  for (const f of MSVC_RUNTIME_DLLS) writeFileSync(join(dir, f), '')
  const PATH0 = process.env['PATH'] ?? ''
  try {
    process.env['PATH'] = 'C:\\Windows\\System32'
    const r1 = installVcRuntimePath([dir], 'win32')
    const after1 = process.env['PATH']
    check('win32: prepends the staged dir', r1 === dir && after1.startsWith(dir + ';'), after1.slice(0, 60))
    installVcRuntimePath([dir], 'win32')
    check('win32: idempotent (no duplicate entry)', process.env['PATH'] === after1)
    process.env['PATH'] = 'C:\\Windows\\System32'
    check('win32: missing dir → PATH untouched', installVcRuntimePath(['/nope'], 'win32') === null && process.env['PATH'] === 'C:\\Windows\\System32')
    process.env['PATH'] = '/usr/bin'
    check('darwin/linux: no-op', installVcRuntimePath([dir], 'darwin') === null && process.env['PATH'] === '/usr/bin')
  } finally {
    process.env['PATH'] = PATH0
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---- wiring guard: index.ts calls the installer at boot, before the lock ----
{
  const idx = readFileSync(join(here, '..', 'index.ts'), 'utf8')
  const install = idx.indexOf('installVcRuntimePath(')
  const lock = idx.indexOf('requestSingleInstanceLock')
  check('index.ts calls installVcRuntimePath(', install > -1)
  check('wired before requestSingleInstanceLock', install > -1 && lock > -1 && install < lock, `install@${install} lock@${lock}`)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
