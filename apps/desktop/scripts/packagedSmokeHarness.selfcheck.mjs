#!/usr/bin/env node
/**
 * packagedSmokeHarness.selfcheck — the invariant lock for P0-B5.
 *
 * WHY
 * `packaged-export-smoke.mjs` is the only thing standing between "we packaged an app" and "we know
 * the packaged app can still export". A smoke that degrades into a SKIP when its input is missing
 * would report green while verifying nothing — the exact failure it exists to catch — and the
 * FATIAO_E2E_ENTRY hook is the only way into the packaged entry, so an allowlist that accepts an
 * unknown value (or interpolates the env value into a path) would be a real security/behaviour bug.
 * Both are asserted here, on every platform, without needing a packaged build (fast, no Electron):
 *
 *   1. missing FATIAO_PACKAGED_DIR            → non-zero (and specifically exit 2), never SKIP/PASS
 *   2. dir exists but resources/app.asar gone → non-zero, message names what is missing
 *   3. --allow-skip does NOT rescue an explicitly named missing dir
 *   4. the index.ts allowlist is fail-closed and never builds a path from the env value
 *   5. the entry is registered in the vite config and wired as a package-script tail step
 *
 * Deliberately fast: no builds, no Electron launch, no network, no display. The three smoke
 * invocations all fail at the pre-flight checks, so nothing heavy ever runs.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const DESKTOP = resolve(HERE, '..') // apps/desktop
const ROOT = resolve(DESKTOP, '..', '..') // repo root
const SMOKE = join(HERE, 'packaged-export-smoke.mjs')
const INDEX_TS = join(DESKTOP, 'src', 'main', 'index.ts')
const VITE_CFG = join(DESKTOP, 'electron.vite.config.ts')
const PKG_JSON = join(DESKTOP, 'package.json')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

function runSmoke(env, extraArgs = []) {
  const res = spawnSync(process.execPath, [SMOKE, ...extraArgs], {
    env: { ...process.env, ...env },
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  })
  return {
    status: res.status,
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`,
    error: res.error,
  }
}

const bogusDir = join(tmpdir(), `fatiao-packed-smoke-absent-${process.pid}`)
const fakeDir = mkdtempSync(join(tmpdir(), 'fatiao-packed-smoke-fake-'))

try {
  // ── 1. missing packaged dir → fail-closed, never SKIP-as-green ──────────────
  {
    const r = runSmoke({ FATIAO_PACKAGED_DIR: bogusDir })
    check(r.status !== 0, `missing FATIAO_PACKAGED_DIR exits non-zero (got ${r.status})`)
    check(r.status === 2, `missing FATIAO_PACKAGED_DIR exits 2 — the documented fail-closed code (got ${r.status})`)
    check(/does not exist/.test(r.out), 'the failure says the packaged directory does not exist')
    check(!/^SKIP/m.test(r.out), 'the missing-dir path does not SKIP')
    check(!/SMOKE SUMMARY: PASS/.test(r.out), 'the missing-dir path never reports PASS')
  }

  // ── 2. directory exists but the package is incomplete ───────────────────────
  {
    const exeName = process.platform === 'win32' ? 'Fatiao.exe' : 'fatiao-desktop'
    const fakeExe = join(fakeDir, exeName)
    writeFileSync(fakeExe, '')
    chmodSync(fakeExe, 0o755)
    const r = runSmoke({ FATIAO_PACKAGED_DIR: fakeDir })
    check(r.status !== 0, `incomplete packaged dir exits non-zero (got ${r.status})`)
    check(r.status === 1, `incomplete packaged dir exits 1 (got ${r.status})`)
    check(/app\.asar/.test(r.out), 'the failure names the missing resources/app.asar')
    check(/dsoffice/.test(r.out), 'the failure names the missing office launcher (resources/office/bin/dsoffice)')
    check(!/SMOKE SUMMARY: PASS/.test(r.out), 'the incomplete-dir path never reports PASS')
  }

  // ── 3. --allow-skip is scoped to the platform gap, not to a named dir ───────
  {
    const r = runSmoke({ FATIAO_PACKAGED_DIR: bogusDir }, ['--allow-skip'])
    check(r.status === 2, `--allow-skip does not rescue an explicitly named missing dir (got ${r.status})`)
    check(!/^SKIP/m.test(r.out), '--allow-skip prints no SKIP for an explicitly named missing dir')
  }

  // ── 4. the FATIAO_E2E_ENTRY allowlist hook in src/main/index.ts ─────────────
  {
    const src = readFileSync(INDEX_TS, 'utf8')
    const mapMatch = src.match(/const PACKAGED_E2E_ENTRIES: Record<string, string> = \{([\s\S]*?)\n\}/)
    check(Boolean(mapMatch), 'index.ts declares a PACKAGED_E2E_ENTRIES allowlist object')

    let map = null
    if (mapMatch) {
      // Evaluate ONLY the extracted object literal, so the check is about the data, not a grep.
      try {
        // eslint-disable-next-line no-new-func
        map = new Function(`return ({${mapMatch[1]}});`)()
      } catch (e) {
        console.error('FAIL: could not evaluate the allowlist literal:', e.message)
        failed++
      }
    }

    if (map) {
      check(
        typeof map.packagedExportE2e === 'string' && map.packagedExportE2e.startsWith('./'),
        'the allowlist maps packagedExportE2e to a relative bundle name',
      )
      check(
        map.__definitely_not_an_entry__ === undefined,
        'an unknown entry name is NOT present in the allowlist (so it can only be rejected)',
      )
      check(
        Object.values(map).every((v) => /^\.\/[\w.-]+$/.test(v)),
        'every allowlist value is a bare relative name — none can escape the out/main directory',
      )
    }

    check(
      /resolvePackagedE2eEntry\(\s*process\.env\[['"]FATIAO_E2E_ENTRY['"]\]\s*\)/.test(src),
      'the env value is resolved through the allowlist, not used directly',
    )
    check(
      /packagedE2eEntryFile === null[\s\S]{0,400}?app\.exit\(2\)/.test(src),
      'an unknown FATIAO_E2E_ENTRY exits 2 (fail-closed) instead of falling through to the GUI',
    )
    check(
      /createRequire\(__filename\)\(\s*join\(__dirname,\s*packagedE2eEntryFile\s*\)\s*\)/.test(src),
      'the entry path is built from __dirname + the allowlist value',
    )
    check(
      !/join\(\s*__dirname,\s*(packagedE2eEntryName|process\.env)/.test(src),
      'the raw env value is never interpolated into a path/require',
    )
  }

  // ── 5. wiring: the entry is built, and the smoke is a package-script tail step ─
  {
    const vite = readFileSync(VITE_CFG, 'utf8')
    check(
      /packagedExportE2e:\s*resolve\('src\/main\/packagedExportE2e\.ts'\)/.test(vite),
      'electron.vite.config.ts registers the packagedExportE2e main input',
    )

    const pkg = JSON.parse(readFileSync(PKG_JSON, 'utf8'))
    const wantTails = [
      'package',
      'package:dir',
      'package:mac',
      'package:mac:dir',
      'package:linux',
      'package:desktop:x64',
      'package:desktop:arm64',
    ]
    for (const name of wantTails) {
      const script = pkg.scripts?.[name] ?? ''
      check(
        script.includes('packaged-export-smoke.mjs') && /packaged-export-smoke\.mjs[^&]*$/.test(script),
        `"${name}" runs the packaged export smoke as its tail step`,
      )
    }
  }
} finally {
  try {
    rmSync(fakeDir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    /* best effort */
  }
}

if (!existsSync(SMOKE)) {
  console.error(`FAIL: smoke script not found at ${SMOKE}`)
  failed++
}

if (failed) {
  console.error(`packagedSmokeHarness.selfcheck: ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log('packagedSmokeHarness.selfcheck: all checks passed')
