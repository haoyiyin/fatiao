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

import { buildDarwinProfile, toCaseInsensitiveSbplRegex } from './darwinProfile.ts'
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

// (d) outbound networking is always allowed; other Seatbelt restrictions remain
{
  const p = buildDarwinProfile({ writableRoots: ['/tmp/foo'] })
  check(p.includes('(allow network-outbound)'), 'broad outbound grant is always emitted')
  check(!p.includes('(allow default)'), 'builder never emits (allow default)')
}

// (e) protected host paths are explicitly write-denied after the root allows
//     (Seatbelt is last-match-wins); only agent/plugins/<slug>/data stays open.
{
  const dataRoot = '/data'
  const profile = buildDarwinProfile({
    writableRoots: ['/data/sessions', '/data/agent', '/private/tmp/run'],
  })
  check(!profile.includes('(subpath "/data")'), 'whole dataRoot is NOT a writable subpath')

  const unescapeSbpl = (s) => s.replace(/\\(.)/g, '$1')
  const writeDecision = (target) => {
    let allowed = false
    for (const line of profile.split('\n')) {
      const m = /^\((allow|deny) file-write\* (.*)\)$/.exec(line)
      if (!m) continue
      const kind = m[1]
      const clause = m[2]
      let matched = false
      for (const sm of clause.matchAll(/\(subpath "((?:[^"\\]|\\.)*)"\)/g)) {
        const root = unescapeSbpl(sm[1])
        if (target === root || target.startsWith(root.endsWith('/') ? root : root + '/')) matched = true
      }
      for (const rm of clause.matchAll(/\(regex #"((?:[^"\\]|\\.)*)"\)/g)) {
        // `#"..."` is a raw SBPL regex literal: backslashes reach the POSIX ERE
        // engine intact, so do not unescape the pattern here.
        const pattern = rm[1].replace(/\\"/g, '"')
        if (new RegExp(pattern).test(target)) matched = true
      }
      if (matched) allowed = kind === 'allow'
    }
    return allowed
  }

  const denied = [
    '/data/settings.json',
    '/data/settings.json.bak',
    '/data/settings.json.tmp-123-1',
    '/data/bots.json',
    '/data/bots/bots.json',
    '/data/agent/credentials.enc',
    '/data/agent/auth.json',
    '/data/agent/models.json',
    '/data/agent/mcp.json',
    '/data/agent/custom-models.json',
    '/data/agent/plugins/foo/backend.js',
    '/data/agent/plugins/foo/plugin.json',
    '/data/agent/plugins/disabled.json',
    // macOS APFS is case-insensitive; SBPL regexes must match case variants.
    '/data/Settings.JSON',
    '/data/AGENT/Credentials.ENC',
    '/data/agent/MCP.JSON',
    '/data/agent/Plugins/foo/backend.js',
    '/data/agent/Plugins/foo/plugin.json',
    '/data/bots/bot-qa/credentials.enc',
    '/data/bots/bot-qa/credentials.enc.tmp',
    '/data/bots/Bot-QA/Credentials.ENC',
  ]
  for (const target of denied) {
    check(writeDecision(target) === false, `Seatbelt DENIES write: ${target}`)
  }
  const allowed = [
    '/data/sessions/s1/out.txt',
    '/data/agent/skills/custom/x.md',
    '/data/agent/plugins/foo/data/state.json',
    '/data/agent/Plugins/foo/Data/state.json',
    '/private/tmp/run/tmp.txt',
  ]
  for (const target of allowed) {
    check(writeDecision(target) === true, `Seatbelt ALLOWS write: ${target}`)
  }
}

// (e2) per-bot encrypted vault deny regex sits after the root allows and
//      matches credentials.enc + atomic/backup siblings only (memory stays open).
{
  const dataRoot = '/data'
  const profile = buildDarwinProfile({
    writableRoots: [`${dataRoot}/sessions`, `${dataRoot}/bots`],
    dataRoot,
  })
  const lines = profile.split('\n')
  const allowIdx = lines.findIndex((l) => l.startsWith('(allow file-write* ') && l.includes('(subpath "/data/bots")'))
  const regexes = []
  for (let i = 0; i < lines.length; i++) {
    // Only the write-deny rule belongs to this assertion; #141 adds a separate
    // read-deny rule for the same path after the read allows.
    if (!lines[i].startsWith('(deny file-write* ')) continue
    for (const m of lines[i].matchAll(/\(regex #"((?:[^"\\]|\\.)*)"\)/g)) {
      regexes.push({ idx: i, src: m[1].replace(/\\"/g, '"') })
    }
  }
  const vaultRegex = regexes.find((r) => {
    try { return new RegExp(r.src).test('/data/bots/bot-qa/credentials.enc') } catch { return false }
  })
  check(!!vaultRegex, 'per-bot credentials.enc deny regex is emitted')
  check(!!vaultRegex && allowIdx !== -1 && vaultRegex.idx > allowIdx, 'vault deny regex comes after the bots write-allow')
  if (vaultRegex) {
    const re = new RegExp(vaultRegex.src)
    check(re.test('/data/bots/bot-qa/credentials.enc'), 'vault regex matches credentials.enc')
    check(re.test('/data/bots/bot-qa/credentials.enc.tmp'), 'vault regex matches credentials.enc.tmp')
    check(re.test('/data/bots/bot-qa/credentials.enc.bak-1'), 'vault regex matches credentials.enc backup sibling')
    check(re.test('/data/bots/BOT-QA/Credentials.ENC'), 'vault regex matches case variants')
    check(!re.test('/data/bots/bot-qa/memory/MEMORY.md'), 'vault regex does not match memory/MEMORY.md')
  }
}

// (e3) #141: sealed credential stores are read-denied AFTER `(allow file-read*)`
//      and any readRoots allows; everything else the worker needs stays readable.
{
  const dataRoot = '/data'
  const profile = buildDarwinProfile({
    writableRoots: [`${dataRoot}/sessions`, `${dataRoot}/agent`, `${dataRoot}/bots`],
    readRoots: [`${dataRoot}/agent`, `${dataRoot}/bots`],
    dataRoot,
  })
  const unescapeSbpl = (s) => s.replace(/\\(.)/g, '$1')
  const readDecision = (target) => {
    let allowed = false
    for (const line of profile.split('\n')) {
      const m = /^\((allow|deny) file-read\*(?: (.*))?\)$/.exec(line)
      if (!m) continue
      const kind = m[1]
      const clause = m[2] ?? ''
      let matched = false
      if (clause === '') {
        matched = true // bare (allow file-read*) / (deny file-read*)
      }
      for (const sm of clause.matchAll(/\(subpath "((?:[^"\\]|\\.)*)"\)/g)) {
        const root = unescapeSbpl(sm[1])
        if (target === root || target.startsWith(root.endsWith('/') ? root : root + '/')) matched = true
      }
      for (const rm of clause.matchAll(/\(regex #"((?:[^"\\]|\\.)*)"\)/g)) {
        const pattern = rm[1].replace(/\\"/g, '"')
        if (new RegExp(pattern).test(target)) matched = true
      }
      if (matched) allowed = kind === 'allow'
    }
    return allowed
  }
  const lines = profile.split('\n')
  const readAllIdx = lines.findIndex((l) => l === '(allow file-read*)')
  const agentReadRootIdx = lines.findIndex((l) => l.startsWith('(allow file-read* ') && l.includes('(subpath "/data/agent")'))
  const botsReadRootIdx = lines.findIndex((l) => l.startsWith('(allow file-read* ') && l.includes('(subpath "/data/bots")'))
  const denyReadRegexes = (target) => {
    const out = []
    for (let i = 0; i < lines.length; i++) {
      const m = /^\(deny file-read\* \(regex #"((?:[^"\\]|\\.)*)"\)\)$/.exec(lines[i])
      if (!m) continue
      const src = m[1].replace(/\\"/g, '"')
      if (new RegExp(src).test(target)) out.push({ idx: i, src })
    }
    return out
  }
  const agentCredDenies = denyReadRegexes('/data/agent/credentials.enc')
  const botCredDenies = denyReadRegexes('/data/bots/bot-qa/credentials.enc')
  check(!!agentCredDenies.length, 'agent credentials.enc read-deny regex is emitted')
  check(!!botCredDenies.length, 'per-bot credentials.enc read-deny regex is emitted')
  check(
    readAllIdx !== -1 && agentReadRootIdx !== -1 && botsReadRootIdx !== -1 &&
      agentCredDenies.length > 0 && botCredDenies.length > 0 &&
      agentCredDenies.every((d) => d.idx > readAllIdx && d.idx > agentReadRootIdx) &&
      botCredDenies.every((d) => d.idx > readAllIdx && d.idx > botsReadRootIdx),
    'credential read-denies are emitted AFTER (allow file-read*) and readRoots allows',
  )

  const deniedReads = [
    '/data/agent/credentials.enc',
    '/data/agent/credentials.enc.tmp',
    '/data/AGENT/Credentials.ENC',
    '/data/bots/bot-qa/credentials.enc',
    '/data/bots/bot-qa/credentials.enc.tmp',
    '/data/bots/bot-qa/credentials.enc.bak-1',
    '/data/bots/Bot-QA/Credentials.ENC',
  ]
  for (const target of deniedReads) {
    check(readDecision(target) === false, `Seatbelt DENIES read: ${target}`)
  }
  const allowedReads = [
    '/data/agent/auth.json',
    '/data/agent/models.json',
    '/data/settings.json',
    '/data/bots/bot-qa/memory/MEMORY.md',
    '/data/sessions/s1/out.txt',
  ]
  for (const target of allowedReads) {
    check(readDecision(target) === true, `Seatbelt ALLOWS read: ${target}`)
  }

  // tricky dataRoot with spaces, dots and parens must still emit single-backslash
  // escaped read-deny regexes that match both exact and uppercase variants.
  const tricky = '/Users/a/my.app (v1)'
  const trickyProfile = buildDarwinProfile({
    writableRoots: [`${tricky}/sessions`, `${tricky}/agent`, `${tricky}/bots`],
    readRoots: [`${tricky}/agent`],
    dataRoot: tricky,
  })
  const trickyReadDenySources = []
  for (const line of trickyProfile.split('\n')) {
    const m = /^\(deny file-read\* \(regex #"((?:[^"\\]|\\.)*)"\)\)$/.exec(line)
    if (m) trickyReadDenySources.push(m[1].replace(/\\"/g, '"'))
  }
  check(
    trickyReadDenySources.length === 2 &&
      trickyReadDenySources.every((p) => p.includes('\\.') && p.includes('\\(') && p.includes('\\)')),
    'tricky dataRoot read-deny regexes escape dot/parens with single backslashes',
  )
  check(
    !trickyReadDenySources.some((p) => p.includes('\\\\')),
    'tricky dataRoot read-deny regexes do not contain doubled escapes',
  )
  const matchesAnyTrickyReadDeny = (target) =>
    trickyReadDenySources.some((src) => {
      try { return new RegExp(src).test(target) } catch { return false }
    })
  check(
    matchesAnyTrickyReadDeny(`${tricky}/agent/credentials.enc`) &&
      matchesAnyTrickyReadDeny(`${tricky}/AGENT/Credentials.ENC`) &&
      matchesAnyTrickyReadDeny(`${tricky}/bots/Bot-QA/Credentials.ENC`),
    'tricky dataRoot read-deny regex matches exact and uppercase credential paths',
  )
}

// (f) SBPL `#"..."` is a raw regex literal — regex escapes must reach Seatbelt
//     with a single backslash, otherwise `credentials\.enc` / `mcp\.json` match
//     a literal backslash + any char and the deny rules are bypassed on macOS.
{
  const sbplRegexSources = (profile) => {
    const out = []
    for (const line of profile.split('\n')) {
      for (const m of line.matchAll(/\(regex #"((?:[^"\\]|\\.)*)"\)/g)) {
        out.push(m[1].replace(/\\"/g, '"'))
      }
    }
    return out
  }
  const matchesRegex = (profile, target) =>
    sbplRegexSources(profile).some((src) => {
      try {
        return new RegExp(src).test(target)
      } catch {
        return false
      }
    })

  const profile = buildDarwinProfile({ writableRoots: ['/data/agent'] })
  const patterns = sbplRegexSources(profile)
  const matchesPath = (src, target) => {
    try {
      return new RegExp(src).test(target)
    } catch {
      return false
    }
  }
  const credPattern = patterns.find((p) => matchesPath(p, '/data/agent/credentials.enc'))
  const mcpPattern = patterns.find((p) => matchesPath(p, '/data/agent/mcp.json'))
  check(
    !!credPattern && credPattern.includes('\\.') && !credPattern.includes('\\\\'),
    'credentials.enc deny regex uses single-backslash \\.',
  )
  check(
    !!mcpPattern && mcpPattern.includes('\\.') && !mcpPattern.includes('\\\\'),
    'mcp.json deny regex uses single-backslash \\.',
  )
  check(
    !profile.includes('credentials\\\\.enc'),
    'profile does NOT emit double-backslash credentials\\\\\\.enc',
  )
  check(
    !profile.includes('mcp\\\\.json'),
    'profile does NOT emit double-backslash mcp\\\\\\.json',
  )
  check(
    matchesRegex(profile, '/data/agent/credentials.enc') &&
      matchesRegex(profile, '/data/agent/Credentials.ENC'),
    'credentials deny regex matches lowercase and case-variant paths',
  )
  check(
    matchesRegex(profile, '/data/agent/mcp.json') &&
      matchesRegex(profile, '/data/agent/MCP.JSON'),
    'mcp.json deny regex matches lowercase and uppercase paths',
  )

  // dataRoot with spaces, dots and parens must still escape regex metacharacters
  // exactly once (e.g. `\.`, `\(`, `\)`), not twice.
  const tricky = '/Users/a/my.app (v1)'
  const trickyProfile = buildDarwinProfile({
    writableRoots: [`${tricky}/sessions`, `${tricky}/agent`],
    dataRoot: tricky,
  })
  const trickyPatterns = sbplRegexSources(trickyProfile)
  check(
    trickyPatterns.some(
      (p) => p.includes('\\.') && p.includes('\\(') && p.includes('\\)'),
    ),
    'tricky dataRoot escapes dot/parens with single backslashes',
  )
  check(
    !trickyPatterns.some((p) => p.includes('\\\\')),
    'tricky dataRoot does not contain doubled regex escapes',
  )
  check(
    matchesRegex(trickyProfile, `${tricky}/agent/mcp.json`) &&
      matchesRegex(trickyProfile, `${tricky}/agent/MCP.JSON`),
    'tricky dataRoot regex matches exact path and uppercase case variant',
  )

  // direct helper assertions: ASCII letters become [aA] classes, metachars /
  // quotes are escaped once for the raw SBPL regex literal.
  const ci = toCaseInsensitiveSbplRegex('MCP.JSON"x')
  check(
    ci === '[mM][cC][pP]\\.[jJ][sS][oO][nN]\\"[xX]',
    `toCaseInsensitiveSbplRegex converts letters/metachars/quotes (got ${ci})`,
  )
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
