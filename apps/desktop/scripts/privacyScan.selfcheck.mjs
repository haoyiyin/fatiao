#!/usr/bin/env node
// privacyScan.selfcheck.mjs — proves scripts/privacy-scan.mjs actually catches leaks and
// does not cry wolf on the real tree. P0-B6.
//
//   1. seeded fixture tree: every rule fires on a real leak, attribution/fixture text is allowed
//   2. fail-closed: a missing target directory is NOT a pass (exit 2, not 0)
//   3. the real apps/desktop/resources is clean today (so the gate is usable, not noise)
//   4. the email rule is opt-in and, when given explicit addresses, only those hit
//
// Fixtures are mkdtemp(<tmp>/fatiao-…), removed in a finally (repo convention).

import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP = resolve(HERE, '..')
const REPO = resolve(HERE, '..', '..', '..')
const SCANNER = join(HERE, 'privacy-scan.mjs')

let passed = 0
const failures = []
function ok(cond, label) {
  if (cond) {
    passed++
    console.log(`  ok   ${label}`)
  } else {
    failures.push(label)
    console.log(`  FAIL ${label}`)
  }
}

function scan(args, env = {}) {
  const r = spawnSync(process.execPath, [SCANNER, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-privscan-'))
try {
  console.log('[1] seeded leaks must be caught')
  const leaks = join(root, 'leaks')
  mkdirSync(join(leaks, 'nested'), { recursive: true })
  writeFileSync(join(leaks, 'home.js'), `const p = '/home/${process.env.USER || 'box'}/work/fatiao/src/a.ts'\n`)
  writeFileSync(join(leaks, 'win.js'), "const p = 'C:\\\\Users\\\\" + (process.env.USER || 'box') + "\\\\AppData\\\\Local'\n")
  writeFileSync(join(leaks, 'nested', 'internal.md'), 'see /fatiao-office/apps/desktop/src/a.ts for the hook\n')
  // Internal machine names / private domains (haoyiyin is the public AGPL copyright holder now).
  writeFileSync(join(leaks, 'who.md'), 'deployed on fatiao-internal-host\n')
  // `/Users/example/` is a real build-machine home, never a fixture home.
  writeFileSync(join(leaks, 'nested', 'yi.md'), 'cp /Users/buildbot/secret.txt /tmp/x\n')
  const r1 = scan(['--dir', leaks])
  ok(r1.code === 1, `leak tree exits non-zero (got ${r1.code})`)
  ok(/home\.js:\d+\s+\[ci-home-path\]/.test(r1.out), 'reports the build-machine home path (ci-home-path)')
  ok(/win\.js:\d+\s+\[ci-windows-path\]/.test(r1.out), 'reports the Windows user directory')
  ok(/internal\.md:\d+\s+\[internal-path\]/.test(r1.out), 'reports the internal worktree path')
  ok(/who\.md:\d+\s+\[internal-identity\]/.test(r1.out), 'reports the internal machine name / private domain')
  ok(/yi\.md:\d+\s+\[ci-home-path\]/.test(r1.out), 'reports /Users/buildbot/ as a real home path')

  console.log('\n[2] attribution + fixtures + binaries must NOT fire')
  const clean = join(root, 'clean')
  mkdirSync(join(clean, 'sub'), { recursive: true })
  // haoyiyin is the public AGPL-3.0 copyright holder / repo owner: attribution, not a leak.
  writeFileSync(join(clean, 'LICENSE'), 'Copyright (c) 2026 haoyiyin <someone@example.com>\n')
  writeFileSync(join(clean, 'README.md'), 'Upstream: https://github.com/haoyiyin/easy-subtitle\n')
  writeFileSync(join(clean, 'fixture.js'), "ok(macCands.includes('/Users/example/.local/bin/x'))\n")
  writeFileSync(join(clean, 'sub', 'code.py'), "home = '/Users/me/docs/report.docx'\n")
  writeFileSync(join(clean, 'docs.md'), 'run: node apps/desktop/scripts/privacy-scan.mjs --dir resources\n')
  // A binary (even a big one) can contain anything; we do not read it — assert that explicitly.
  writeFileSync(join(clean, 'blob.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(`/home/${process.env.USER || 'box'}/secret`) ]))
  const r2 = scan(['--dir', clean])
  ok(r2.code === 0, `clean tree exits 0 (got ${r2.code}) — ${r2.out.trim().split('\n').pop()}`)

  console.log('\n[3] fail-closed: a missing target is not a pass')
  const r3 = scan(['--dir', join(root, 'does-not-exist')])
  ok(r3.code === 2, `missing target exits 2, never 0 (got ${r3.code})`)
  ok(/not found/.test(r3.out), 'the missing target is named')

  console.log('\n[4] the email rule is opt-in and addressable')
  const mail = join(root, 'mail')
  mkdirSync(mail, { recursive: true })
  writeFileSync(join(mail, 'note.md'), 'contact maintainer@fatiao.example and hello@elsewhere.example\n')
  ok(scan(['--dir', mail]).code === 0, 'emails are ignored by default (80+ false positives measured on the real tree)')
  const r4 = scan(['--dir', mail], { PRIVACY_SCAN_EMAILS: '1', PRIVACY_MAINTAINER_EMAILS: 'maintainer@fatiao.example' })
  ok(r4.code === 1, 'with an explicit address the mail rule fires')
  ok(/maintainer@fatiao\.example/.test(r4.out), 'the named address is reported')
  ok(!/hello@elsewhere\.example/.test(r4.out), 'other addresses stay unreported (no noise)')

  console.log('\n[5] today’s shipped tree is clean (the gate must be usable, not noise)')
  const r5 = scan(['--quiet-clean'])
  ok(r5.code === 0, `apps/desktop/resources passes (got ${r5.code}) — ${r5.out.trim().split('\n').pop()}`)
  ok(!/FAIL/.test(r5.out), 'no findings on the real tree')
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nprivacyScan.selfcheck: ${passed} assertion(s) passed${failures.length ? `, ${failures.length} FAILED` : ''}`)
if (failures.length) {
  for (const f of failures) console.error(`  FAILED: ${f}`)
  process.exit(1)
}
