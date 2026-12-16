#!/usr/bin/env node
/**
 * check-crossplatform-config.selfcheck — locks the electron-builder packaging config
 * for the macOS (darwin-arm64) Steam depot so a Windows edit cannot silently regress it.
 *
 * Why this exists (Stage 1 / plan Phase 1.1):
 *   - The macOS Steam depot ships a FOLDER (`dir` target) containing Fatiao.app, not a
 *     dmg/zip. Phase 0 spike 0.5 measured that electron-builder `dir` preserves the 14
 *     framework symlinks, so `dir` is the chosen target.
 *   - The two packager configs (base + Windows-arm64) intentionally duplicate the `mac:`
 *     block; they must stay byte-identical or the arm64 build would emit a different .app.
 *   - Windows behaviour must not regress: the plugins `extraResources` filter must keep
 *     excluding the `windows` plugin, and the NSIS installer options must stay as-is.
 *   - asarUnpack must keep unpacking the native binaries (@ff-labs, *.dylib) and must NOT
 *     grow a negation that removes steamworks.js.
 *
 * Implementation note: this deliberately does NOT add a YAML dependency. The two files use
 * a tiny, flat subset of YAML (indented mappings + a couple of inline string arrays), so a
 * ~40-line indentation parser is enough and keeps the repo dependency-free.
 *
 * Run: node apps/desktop/scripts/check-crossplatform-config.selfcheck.mjs
 * (auto-discovered by scripts/run-selfchecks.mjs — any *.selfcheck.mjs in this dir runs)
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const desktop = join(here, '..')
const BASE_YML = join(desktop, 'electron-builder.yml')
const ARM64_YML = join(desktop, 'electron-builder.arm64.yml')
const PKG_JSON = join(desktop, 'package.json')

let failures = 0
function check(cond, label) {
  if (cond) console.log('PASS', label)
  else {
    console.error('FAIL', label)
    failures += 1
  }
}

// ── tiny hand-rolled YAML subset helpers (no yaml dep) ─────────────────────────
const readText = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

/** Extract the lines of a top-level `key:` block (through the next top-level key). */
function extractBlock(text, key) {
  const lines = text.split('\n')
  const out = []
  let inBlock = false
  for (const line of lines) {
    if (!inBlock) {
      if (line.startsWith(key + ':')) {
        inBlock = true
        out.push(line)
      }
      continue
    }
    if (/^\S/.test(line) && !line.startsWith('#')) break // next top-level key
    out.push(line)
  }
  // drop trailing blank lines so cosmetic whitespace does not fail the identity check
  while (out.length && out[out.length - 1].trim() === '') out.pop()
  return out
}

function parseValue(raw) {
  const v = raw.trim()
  if (v === '') return ''
  if (v.startsWith('[') && v.endsWith(']')) {
    return v
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.replace(/^["']|["']$/g, ''))
  }
  if (v === 'null' || v === '~') return null
  if (v === 'true') return true
  if (v === 'false') return false
  return v.replace(/^["']|["']$/g, '')
}

/** First scalar value of `key:` anywhere in a block (undefined if absent). */
function findScalar(block, key) {
  const re = new RegExp('^\\s*' + key + ':\\s*(.*)$')
  for (const line of block) {
    const m = line.match(re)
    if (m) return parseValue(m[1])
  }
  return undefined
}

/** Parse a `key:` sequence of mappings (each `- ` item) into an array of objects. */
function parseSeqOfMaps(block, key) {
  const idx = block.findIndex((l) => new RegExp('^\\s*' + key + ':\\s*$').test(l))
  if (idx < 0) return null
  const baseIndent = block[idx].match(/^\s*/)[0].length
  const items = []
  let cur = null
  for (let i = idx + 1; i < block.length; i++) {
    const line = block[i]
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const indent = line.match(/^\s*/)[0].length
    if (indent <= baseIndent) break
    const item = line.match(/^\s*-\s+(.*)$/)
    if (item) {
      cur = {}
      items.push(cur)
      const kv = item[1].match(/^([\w.-]+):\s*(.*)$/)
      if (kv) cur[kv[1]] = parseValue(kv[2])
    } else if (cur) {
      const kv = line.match(/^\s*([\w.-]+):\s*(.*)$/)
      if (kv) cur[kv[1]] = parseValue(kv[2])
    }
  }
  return items
}

/** Parse a `key:` sequence of scalars into an array. */
function parseSeqOfScalars(block, key) {
  const idx = block.findIndex((l) => new RegExp('^\\s*' + key + ':\\s*$').test(l))
  if (idx < 0) return null
  const baseIndent = block[idx].match(/^\s*/)[0].length
  const items = []
  for (let i = idx + 1; i < block.length; i++) {
    const line = block[i]
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const indent = line.match(/^\s*/)[0].length
    if (indent <= baseIndent) break
    const m = line.match(/^\s*-\s+(.*)$/)
    if (m) items.push(parseValue(m[1]))
  }
  return items
}

// ── load inputs ───────────────────────────────────────────────────────────────
let baseText, arm64Text, pkg
try {
  baseText = readText(BASE_YML)
  arm64Text = readText(ARM64_YML)
} catch (e) {
  console.error('FAIL cannot read electron-builder yml files: ' + e.message)
  process.exit(1)
}
try {
  pkg = JSON.parse(readText(PKG_JSON))
} catch (e) {
  console.error('FAIL cannot parse apps/desktop/package.json: ' + e.message)
  process.exit(1)
}

const baseMac = extractBlock(baseText, 'mac')
const arm64Mac = extractBlock(arm64Text, 'mac')
check(baseMac.length > 1, 'electron-builder.yml has a non-empty mac: block')
check(arm64Mac.length > 1, 'electron-builder.arm64.yml has a non-empty mac: block')

// (a) both yml files carry an identical mac: block
check(
  baseMac.join('\n') === arm64Mac.join('\n'),
  'mac: block is byte-identical in electron-builder.yml and electron-builder.arm64.yml ' +
    '(the two files duplicate it; keep them in sync)',
)

// (b) mac.target resolves to a dir target for arm64
const targets = parseSeqOfMaps(baseMac, 'target')
const dirArg = JSON.stringify(targets)
check(Array.isArray(targets) && targets.length > 0, `mac.target is a non-empty list (got ${dirArg})`)
if (Array.isArray(targets)) {
  const dirEntries = targets.filter((t) => t && t.target === 'dir')
  check(
    targets.length === 1 && dirEntries.length === 1,
    `mac.target has exactly one entry and it is "dir" for the Steam depot (got ${dirArg})`,
  )
  const arm64Ok = dirEntries.every((t) => Array.isArray(t.arch) && t.arch.includes('arm64'))
  check(arm64Ok, `mac.target arch is [arm64] (got ${dirArg})`)
  const noDmgZip = targets.every((t) => t && t.target !== 'dmg' && t.target !== 'zip')
  check(noDmgZip, `no dmg/zip mac target remains (got ${dirArg})`)
}

// (c) identity is null
check(findScalar(baseMac, 'identity') === null, 'mac.identity is null (unsigned)')

// (d) mac.minimumSystemVersion is present (Electron 44 minos 13.0, spike 0.7)
const minOs = findScalar(baseMac, 'minimumSystemVersion')
check(minOs === '13.0', `mac.minimumSystemVersion is "13.0" (got ${JSON.stringify(minOs)})`)

// Task 1 extra: hardenedRuntime stays false; mic usage string present (TCC).
check(findScalar(baseMac, 'hardenedRuntime') === false, 'mac.hardenedRuntime is false')
check(
  /^\s+NSMicrophoneUsageDescription:\s*\S/m.test(baseMac.join('\n')),
  'mac.extendInfo.NSMicrophoneUsageDescription is present (TCC kills the process without it)',
)
// The mic string must be a single-quoted/double-quoted scalar on one line (bilingual).
check(
  /^\s+NSMicrophoneUsageDescription:\s*["'].+["']\s*$/m.test(baseMac.join('\n')),
  'mac.extendInfo.NSMicrophoneUsageDescription is a quoted one-line string',
)

// (e) extraResources filter: the installer carries every pack EXCEPT the two explicit
//     groups below. Spelled as exclusions because electron-builder's `filter` is
//     `['**/*', '!<slug>{,/**}', …]`: a NEW pack missing from this list would silently
//     ride along in the installer, so the two blocks below make the classification
//     closed — every pack on disk is either bundled or explicitly excluded.
//       WORKSHOP_ONLY  — never bundled, never auto-subscribed (user installs from the panel)
//     (AGPL-3.0 public release 2026-10: the workshop-hosted proxy/provider packs were removed
//     from the repository entirely, so the bundled set is the locale packs + the remaining
//     on-disk capability/provider packs.)
//     (crawl4ai / cf-publish / ddgs moved from bundled to workshop-only 2026-10-02, user
//     decision: bundle shrink. Their catalog itemIds stay only as the manual-install registry;
//     the bundled `crawl4ai` / `web-search` skills — not the 1.04 GB/135 MB plugins — carry
//     page-scraping and multi-engine search now.)
//     (knowledge is workshop-only since #31: its payload ships via the Workshop
//      item, not the installer; the directory stays in-repo for publishing.)
//     (proactive is likewise workshop-only: not bundled, not auto-subscribed;
//      the directory stays in-repo and its catalog entry is the manual-install
//      registry, mirroring knowledge.)
const WORKSHOP_ONLY = ['windows', 'desktop-pet', 'tavern', 'crawl4ai', 'cf-publish', 'ddgs', 'web', 'knowledge', 'proactive']
const IN_REPO_WORKSHOP_ONLY = ['knowledge', 'proactive']
const NOT_BUNDLED = [...WORKSHOP_ONLY]
const EXPECTED_BUNDLED = [
  'agent-phone',
  'ask',
  'automation',
  'browser',
  'computer-use',
  'evolution',
  'file',
  'locale-ar',
  'locale-es',
  'locale-ja',
  'locale-ko',
  'locale-ru',
  'locale-vi',
  'locale-zh-hant',
  'memory',
  'provider-anthropic',
  'provider-azure',
  'provider-deepseek',
  'provider-github-copilot',
  'provider-google',
  'provider-groq',
  'provider-minimax',
  'provider-mistral',
  'provider-moonshot',
  'provider-openai',
  'provider-openai-codex',
  'provider-openrouter',
  'provider-qwen',
  'provider-xai',
  'provider-zai',
  'subagent',
  'three-tone-chime',
  'todo',
  'voice-input',
].sort()
const sortedEq = (a, b) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')
for (const [label, text] of [
  ['electron-builder.yml', baseText],
  ['electron-builder.arm64.yml', arm64Text],
]) {
  const block = extractBlock(text, 'extraResources')
  // The plugins entry is not the only one carrying a filter (the skills and
  // approval-model extraResources carry one too, and they sit above it), so take
  // the filter of the entry that actually starts at `from: resources/plugins` —
  // otherwise this reads someone else's filter and the assertions below judge the
  // wrong list.
  const pluginsAt = block.findIndex((l) => /^\s*-\s*from:\s*resources\/plugins\s*$/.test(l))
  const filterLine = (pluginsAt >= 0 ? block.slice(pluginsAt) : block).find((l) => /^\s*filter:/.test(l)) ?? ''
  // NB: a hand-rolled split on ',' would break on `{,/**}` — pull the quoted tokens out
  // and prove nothing else is left (an unquoted entry would otherwise vanish silently).
  const raw = filterLine.replace(/^\s*filter:\s*/, '').trim()
  const patterns = [...raw.matchAll(/'([^']*)'/g)].map((m) => m[1])
  const residue = raw.replace(/'[^']*'/g, '').replace(/[[\],\s]/g, '')
  check(residue === '', `${label}: every plugins filter entry is a quoted string (residue ${JSON.stringify(residue)})`)
  check(
    patterns.length === NOT_BUNDLED.length + 1,
    `${label}: plugins filter has 1 include + ${NOT_BUNDLED.length} exclusions (got ${patterns.length})`,
  )
  check(patterns[0] === '**/*', `${label}: plugins filter starts from '**/*'`)
  check(
    patterns.slice(1).every((p) => /^![\w-]+\{\,\/\*\*\}$/.test(p)),
    `${label}: every other entry is exactly '!<slug>{,/**}' (nothing else filtered out)`,
  )
  const excluded = patterns.slice(1).map((p) => p.slice(1).replace('{,/**}', ''))
  check(
    sortedEq(excluded, NOT_BUNDLED),
    `${label}: plugins filter excludes exactly the non-bundled packs (workshop-only + subscribe-only) — got ${JSON.stringify(excluded)}`,
  )
}

// (e1) the bundle set is closed on what is on disk: every pack under
//      resources/plugins is either bundled (not excluded → rides along in the
//      installer) or explicitly excluded. A new pack that nobody classified fails
//      here instead of silently inflating the installer.
{
  const pluginsDir = join(here, '..', 'resources', 'plugins')
  const onDisk = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort()
  const bundled = onDisk.filter((s) => !NOT_BUNDLED.includes(s))
  check(
    JSON.stringify(bundled) === JSON.stringify(EXPECTED_BUNDLED),
    `installer bundle is exactly the locale packs + remaining payload/offline packs (${EXPECTED_BUNDLED.length} pack(s)) — got ${JSON.stringify(bundled)}`,
  )
  const lingering = NOT_BUNDLED.filter((s) => onDisk.includes(s) && !IN_REPO_WORKSHOP_ONLY.includes(s))
  check(lingering.length === 0, `no workshop-only plugin remains in resources/plugins (lingering: ${lingering.join(', ') || 'none'})`)

  // (e1b) every excluded pack is reachable for a new user: it needs its catalog itemId
  //       (that IS its delivery channel — without it a fresh install has no way to ever
  //       get the pack), and it may not sit in AUTO_SUBSCRIBE_SKIP_PLUGINS, which would
  //       strand it exactly the same way. The bundled set, conversely, pays for itself:
  //       every bundled pack must be in the auto-subscribe plan too (asserted in
  //       autoSubscribe.selfcheck.mjs), so Steam still carries its updates.
  const cat = JSON.parse(readFileSync(join(here, '..', 'resources', 'workshop', 'catalog.json'), 'utf-8'))
  const noItem = NOT_BUNDLED.filter((s) => typeof cat.plugins?.[s] !== 'string' || !/^\d+$/.test(cat.plugins[s]))
  check(
    noItem.length === 0,
    `every non-bundled pack carries a workshop itemId in catalog.json (missing: ${noItem.join(', ') || 'none'})`,
  )
  const auto = readText(join(here, '..', 'src', 'main', 'workshop', 'autoSubscribe.ts'))
  const skipMatch = auto.match(/AUTO_SUBSCRIBE_SKIP_PLUGINS\s*=\s*new Set<string>\(\[([^\]]*)\]\)/)
  const skip = skipMatch ? [...skipMatch[1].matchAll(/'([\w-]+)'/g)].map((m) => m[1]) : []
  check(
    sortedEq(skip, WORKSHOP_ONLY),
    `AUTO_SUBSCRIBE_SKIP_PLUGINS is exactly the workshop-only set (bundled packs must auto-subscribe) — got ${JSON.stringify(skip)}`,
  )
  // (#31) knowledge stays on disk for Workshop publishing but must be excluded
  // from both installer configs, win.extraResources must carry host MSVC, and
  // seedPlugins must skip it.
  check(IN_REPO_WORKSHOP_ONLY.includes('knowledge') && onDisk.includes('knowledge'), '#31: knowledge remains in-repo for Workshop publishing (IN_REPO_WORKSHOP_ONLY)')
  for (const [label, text] of [['electron-builder.yml', baseText], ['electron-builder.arm64.yml', arm64Text]]) {
    check(text.includes("'!knowledge{,/**}'") && text.includes('from: resources/plugins'), `${label} (#31): plugins filter excludes '!knowledge{,/**}'`)
  }
  check(/from:\s*resources\/msvc\/win32-x64[\s\S]*?to:\s*msvc\/win32-x64/.test(baseText), 'electron-builder.yml (#31): win.extraResources maps resources/msvc/win32-x64 → msvc/win32-x64')
  check(/from:\s*resources\/msvc\/win32-arm64[\s\S]*?to:\s*msvc\/win32-arm64/.test(arm64Text), 'electron-builder.arm64.yml (#31): win.extraResources maps resources/msvc/win32-arm64 → msvc/win32-arm64')
  const seedSrc = readText(join(here, '..', 'src', 'main', 'seedPlugins.ts'))
  check(/WORKSHOP_ONLY_SEED_SKIP[^\n]*knowledge/.test(seedSrc) && !/RETIRED_BUNDLED_SLUGS[^\]]*'knowledge'/.test(seedSrc.split('RETIRED_BUNDLED_SLUGS')[1]?.split('])')[0] ?? ''), "seedPlugins.ts (#31): WORKSHOP_ONLY_SEED_SKIP includes 'knowledge' and RETIRED_BUNDLED_SLUGS does not")
  // proactive: workshop-only like knowledge — stays in-repo for Workshop
  // publishing, excluded from both installer configs, skipped by the seeder,
  // and NOT retired (pre-existing/manually installed copies keep working).
  check(IN_REPO_WORKSHOP_ONLY.includes('proactive') && onDisk.includes('proactive'), 'proactive remains in-repo for Workshop publishing (IN_REPO_WORKSHOP_ONLY)')
  for (const [label, text] of [['electron-builder.yml', baseText], ['electron-builder.arm64.yml', arm64Text]]) {
    check(text.includes("'!proactive{,/**}'") && text.includes('from: resources/plugins'), `${label}: plugins filter excludes '!proactive{,/**}'`)
  }
  check(/WORKSHOP_ONLY_SEED_SKIP[^\n]*proactive/.test(seedSrc), "seedPlugins.ts: WORKSHOP_ONLY_SEED_SKIP includes 'proactive'")
  check(!/RETIRED_BUNDLED_SLUGS[^\]]*'proactive'/.test(seedSrc.split('RETIRED_BUNDLED_SLUGS')[1]?.split('])')[0] ?? ''), "seedPlugins.ts: RETIRED_BUNDLED_SLUGS does not include 'proactive'")
}

// (e2) the auto-subscribe catalog only names packs that actually ship: a renamed or
//      deleted pack would otherwise leave catalog entries pointing at nothing (and a
//      fresh install would silently auto-subscribe nothing for that feature).
{
  const repoRoot = join(here, '..', '..', '..')
  const catalogPath = join(repoRoot, 'apps', 'desktop', 'resources', 'workshop', 'catalog.json')
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8'))
  const packDirs = (kind) => {
    const base = join(repoRoot, 'apps', 'desktop', 'resources', kind)
    return new Set(readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name))
  }
  for (const [key, kind] of [
    ['plugins', 'plugins'],
    ['skills', 'skills'],
  ]) {
    const dirs = packDirs(kind)
    const missing = Object.keys(catalog[key] ?? {}).filter((slug) => !dirs.has(slug) && !(key === 'plugins' && WORKSHOP_ONLY.includes(slug)))
    check(
      missing.length === 0,
      `catalog.json ${key}: every entry has a bundled ${kind}/<slug> dir (missing: ${missing.join(', ') || 'none'})`,
    )
  }
  // (e3) no bundled pack declares a default model. capabilityRegistry.declaredDefaultModel
  // takes the first declarer in slug order and the composer hoists it, so a new declaration
  // silently changes what a fresh install starts on. The public AGPL build ships provider
  // packs + custom models only: the user picks (or logs in) on first run, and
  // declaredDefaultModel() returning null is the expected, handled state.
  const declarers = [...packDirs('plugins')].filter((slug) => {
    try {
      const manifest = JSON.parse(
        readFileSync(join(repoRoot, 'apps', 'desktop', 'resources', 'plugins', slug, 'plugin.json'), 'utf-8'),
      )
      return Boolean(manifest.capabilities?.defaultModel)
    } catch {
      return false
    }
  }).sort()
  check(
    declarers.length === 0,
    `no bundled pack declares capabilities.defaultModel — got ${JSON.stringify(declarers)}`,
  )
}

// (f) win32 nsis block untouched
for (const [label, text] of [
  ['electron-builder.yml', baseText],
  ['electron-builder.arm64.yml', arm64Text],
]) {
  const nsis = extractBlock(text, 'nsis')
  check(findScalar(nsis, 'oneClick') === true, `${label}: nsis.oneClick is true (unchanged)`)
  check(findScalar(nsis, 'perMachine') === false, `${label}: nsis.perMachine is false (unchanged)`)
  check(findScalar(nsis, 'allowElevation') === false, `${label}: nsis.allowElevation is false (unchanged)`)
}

// (g) asarUnpack still lists the native paths; steamworks.js is NOT removed; *.dylib present
for (const [label, text] of [
  ['electron-builder.yml', baseText],
  ['electron-builder.arm64.yml', arm64Text],
]) {
  const block = extractBlock(text, 'asarUnpack')
  const file = block.join('\n')
  const entries = parseSeqOfScalars(block, 'asarUnpack') || []
  check(
    entries.includes('**/node_modules/@ff-labs/**'),
    `${label}: asarUnpack still lists '**/node_modules/@ff-labs/**'`,
  )
  check(entries.includes('**/*.dylib'), `${label}: asarUnpack still lists '**/*.dylib'`)
  const removesSteamworks = block.some((l) => /!\s*.*steamworks\.js/.test(l))
  check(!removesSteamworks, `${label}: asarUnpack does NOT remove '**/node_modules/steamworks.js/**' (${file.length} chars)`)

  // Also confirm the known-bad negation class is not present anywhere in the block.
  const anyNegation = block.filter((l) => /(^|\s)!\S/.test(l))
  check(
    anyNegation.length === 0,
    `${label}: asarUnpack carries no negation entries (got ${JSON.stringify(anyNegation)})`,
  )
}

// ── package.json: the new mac dir script exists; Windows scripts untouched ──────
const scripts = pkg.scripts || {}
const macDir = scripts['package:mac:dir']
check(typeof macDir === 'string', 'package.json defines scripts["package:mac:dir"]')
// P0-B5 (packaged export smoke) appends a tail step to every package script:
//   … electron-builder … <target> && node ./scripts/packaged-export-smoke.mjs --target <id> --allow-skip
// So the target assertions anchor on the electron-builder target ARGUMENT (followed by whitespace/&&/EOS)
// instead of end-of-string, and the only command allowed after it is that smoke tail.
const SMOKE_TAIL_RE = /&&\s*node \.\/scripts\/packaged-export-smoke\.mjs[^&]*$/
function hasTarget(script, target) {
  const esc = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${esc}(\\s|&&|$)`).test(script)
}
check(
  typeof macDir === 'string' && hasTarget(macDir, '--mac dir'),
  'scripts["package:mac:dir"] runs `electron-builder ... --mac dir`',
)
check(
  typeof macDir === 'string' && macDir.includes('--mac dir'),
  'scripts["package:mac:dir"] invokes the mac dir target',
)
// Existing Windows scripts must not have been changed into mac scripts.
check(hasTarget(scripts.package || '', '--win nsis'), 'scripts.package still runs `--win nsis` (unchanged)')
check(hasTarget(scripts['package:dir'] || '', '--win dir'), 'scripts["package:dir"] still runs `--win dir` (unchanged)')
check(
  hasTarget(scripts['package:desktop:x64'] || '', '--win nsis') &&
    !(scripts['package:desktop:x64'] || '').includes('--mac'),
  'scripts["package:desktop:x64"] still runs `--win nsis` (unchanged)',
)
check(
  hasTarget(scripts['package:desktop:arm64'] || '', '--win nsis') &&
    (scripts['package:desktop:arm64'] || '').includes('electron-builder.arm64.yml'),
  'scripts["package:desktop:arm64"] still targets electron-builder.arm64.yml + `--win nsis` (unchanged)',
)
// P0-B5 tail wiring must be present (and be the LAST command) on these scripts.
for (const name of ['package', 'package:dir', 'package:mac:dir', 'package:desktop:x64', 'package:desktop:arm64']) {
  check(
    SMOKE_TAIL_RE.test(scripts[name] || ''),
    `scripts["${name}"] ends with the packaged export smoke tail step (P0-B5)`,
  )
}

if (failures > 0) {
  console.error(`\ncheck-crossplatform-config.selfcheck: ${failures} FAILURE(S)`)
  process.exit(1)
}
console.log('\ncheck-crossplatform-config.selfcheck: all passed')
