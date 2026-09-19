#!/usr/bin/env node
/**
 * darwinProfile + fsJail case-sensitivity selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/darwinProfile.selfcheck.mjs
 *
 * Two subjects, both plain-SBPL / plain-fs (no Electron, no koffi, no spawn):
 *   1. buildDarwinProfile() — the pure Seatbelt profile builder.
 *   2. isCaseInsensitiveFS() / isPathUnderSafe() — the fsJail darwin fix.
 *
 * Node's native type stripping lets us import the .ts sources directly, so this
 * also runs under the repo's `node --import tsx` selfcheck harness.
 */
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, accessSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildDarwinProfile } from './darwinProfile.ts'
import { isCaseInsensitiveFS, isPathUnderSafe, canonicalizePath } from './fsJail.ts'

let failed = 0
function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── A tiny SBPL reader: pull the subpaths out of a `(allow file-write* …)` line ──
function writeSubpaths(profile) {
  const line = profile
    .split('\n')
    .find((l) => l.startsWith('(allow file-write* '))
  if (!line) return []
  const out = []
  const re = /\(subpath "((?:[^"\\]|\\.)*)"\)/g
  let m
  while ((m = re.exec(line)) !== null) out.push(m[1].replace(/\\(.)/g, '$1'))
  return out
}

// ── 1. The profile builder ────────────────────────────────────────────────────

// (a) always deny-by-default + versioned
{
  const p = buildDarwinProfile({ writableRoots: ['/tmp/foo'] })
  check(p.includes('(version 1)'), 'builder emits (version 1)')
  check(p.includes('(deny default'), 'builder emits (deny default)')
  check(!p.includes('(allow default)'), 'builder never emits (allow default)')
}

// (b) every root goes through the injected realpath-style resolver.
//     This is the Phase-0 gotcha: /tmp is a symlink to /private/tmp and Seatbelt
//     matches the RESOLVED path, so emitting the configured path would deny the
//     very thing it meant to allow.
{
  const resolvePath = (p) => (p === '/tmp/foo' ? '/private/tmp/foo' : p)
  const p = buildDarwinProfile({ writableRoots: ['/tmp/foo'], resolvePath })
  check(
    p.includes('(subpath "/private/tmp/foo")'),
    'injected resolver rewrites /tmp/foo -> /private/tmp/foo',
  )
  check(!p.includes('(subpath "/tmp/foo")'), 'the unresolved path is NOT emitted')
}

// (c) the write-allow list is exactly the resolved roots, and never a bare "/"
{
  const resolvePath = (p) => (p.startsWith('/tmp/') ? p.replace(/^\/tmp/, '/private/tmp') : p)
  const p = buildDarwinProfile({
    writableRoots: ['/tmp/a', '/tmp/b', '/data'],
    resolvePath,
  })
  const got = writeSubpaths(p).sort()
  const want = ['/data', '/private/tmp/a', '/private/tmp/b'].sort()
  check(
    JSON.stringify(got) === JSON.stringify(want),
    `write-allow list is exactly the roots given (got ${JSON.stringify(got)})`,
  )
  check(!/(?:^|[\s(])\(subpath "\/"\)/.test(p), 'no bare "/" subpath anywhere')
  check(!p.includes('(subpath "/"'), 'no bare "/" write root')

  // a bare "/" write root is rejected outright (silent no-op guard)
  let threw = false
  try {
    buildDarwinProfile({ writableRoots: ['/'] })
  } catch {
    threw = true
  }
  check(threw, 'a bare "/" writable root is rejected')
}

// (d) the network clause pins a port; with no proxy port, network stays denied
{
  const p = buildDarwinProfile({ writableRoots: ['/tmp/foo'], proxyPort: 19090 })
  check(
    p.includes('(allow network-outbound (remote ip "localhost:19090"))'),
    'network clause pins the egress-proxy port',
  )
  check(!/(?:^|\n)\(allow network-outbound\)/.test(p), 'no blanket network-outbound when a port is set')

  const noProxy = buildDarwinProfile({ writableRoots: ['/tmp/foo'] })
  check(!noProxy.includes('network-outbound'), 'no proxy port => no outbound grant')

  const openNet = buildDarwinProfile({ writableRoots: ['/tmp/foo'], allowOutbound: true })
  check(openNet.includes('(allow network-outbound)'), 'allowOutbound emits the broad grant')
  check(!openNet.includes('(allow default)'), 'allowOutbound still never emits (allow default)')
}

// ── 2. fsJail case sensitivity (task 5) ───────────────────────────────────────

// The predicate must treat darwin's default (case-insensitive) APFS as
// case-insensitive, exactly like win32, while linux stays case-sensitive.
check(isCaseInsensitiveFS('darwin') === true, 'isCaseInsensitiveFS(darwin) === true')
check(isCaseInsensitiveFS('win32') === true, 'isCaseInsensitiveFS(win32) === true')
check(isCaseInsensitiveFS('linux') === false, 'isCaseInsensitiveFS(linux) === false')

// On a case-insensitive volume a mixed-case path must resolve to the same file
// as its lowercase twin AND be accepted as inside a mixed-case root.
{
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'fatiao-grade-')))
  const dir = join(base, 'MixedCaseDir')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'MyFile.txt')
  writeFileSync(file, 'x')

  let volumeCaseInsensitive = false
  try {
    accessSync(join(base, 'MIXEDCASEDIR', 'myfile.txt'))
    volumeCaseInsensitive = true
  } catch {
    /* case-sensitive volume */
  }

  if (volumeCaseInsensitive) {
    check(
      canonicalizePath(join(dir, 'MYFILE.TXT')) === canonicalizePath(join(dir, 'myfile.txt')),
      'mixed-case path canonicalizes to the same file as its lowercase twin',
    )
    check(
      isPathUnderSafe(join(base, 'MIXEDCASEDIR', 'MyFILE.TXT'), join(base, 'mixedcasedir')),
      'mixed-case descendant is inside a mixed-case root',
    )
  } else {
    console.log('SKIP: volume is case-sensitive — case-insensitive path assertions not applicable')
  }
  // the realpath-resolved ancestor walk still holds regardless of the fast path
  check(
    isPathUnderSafe(join(dir, 'MyFile.txt'), dir),
    'dev/ino ancestor walk still accepts a real file inside its root',
  )

  rmSync(base, { recursive: true, force: true })
}

if (failed) {
  console.error(`darwinProfile.selfcheck FAILED (${failed})`)
  process.exit(1)
}
console.log('darwinProfile.selfcheck PASSED')
