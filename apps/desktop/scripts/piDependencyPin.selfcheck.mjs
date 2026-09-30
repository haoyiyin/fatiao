#!/usr/bin/env node
/**
 * piDependencyPin.selfcheck — run:
 *   node apps/desktop/scripts/piDependencyPin.selfcheck.mjs
 *
 * Auto-collected by scripts/run-selfchecks.mjs — every apps/desktop/scripts/*.selfcheck.mjs
 * is picked up by its readdirSync(scriptsDir) scan, so placement in this directory is the
 * registration (there is no per-file list in the runner).
 *
 * WHY THIS EXISTS
 *   The desktop app bundles whatever `node_modules/@earendil-works/pi-coding-agent`
 *   pnpm resolved from apps/desktop/package.json. A RANGE specifier (e.g. "^0.80.3")
 *   does not pin the shipped build: it merely records the version that happened to be
 *   resolved last time. Any later `pnpm install` / lockfile re-lock can silently jump
 *   to a newer 0.8x.y and ship different pi internals — with no diff in package.json
 *   to explain it. So the specifier must be an EXACT "x.y.z", and it must equal the
 *   `specifier:` pnpm-lock.yaml records for the apps/desktop importer (otherwise the
 *   manifest and the lockfile disagree and `--frozen-lockfile` behaviour is a coin flip).
 *
 *   Contract (all four must hold, else this file exits 1):
 *     1. apps/desktop/package.json dependencies["@earendil-works/pi-coding-agent"] is a
 *        non-empty string.
 *     2. it matches /^\d+\.\d+\.\d+$/  (exact version, no range syntax).
 *     3. it contains none of ^ ~ * > < | and no whitespace / `||` / `x` wildcard.
 *     4. pnpm-lock.yaml importers.apps/desktop.dependencies["…pi-coding-agent"].specifier
 *        is byte-identical to it.
 *
 * Path overrides (both optional, used to test the lockfile rule against a FIXTURE copy
 * so this selfcheck never has to mutate the real lockfile):
 *   FATIAO_PI_PKG_JSON=/abs/path/to/package.json
 *   FATIAO_PI_LOCKFILE=/abs/path/to/pnpm-lock.yaml
 *
 * No third-party deps: the lockfile is read with a ~30-line indentation scanner, not a
 * YAML library (same choice as scripts/check-crossplatform-config.selfcheck.mjs).
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const repoRoot = resolve(here, '..', '..', '..')

const PKG_JSON = process.env.FATIAO_PI_PKG_JSON || join(repoRoot, 'apps/desktop/package.json')
const LOCKFILE = process.env.FATIAO_PI_LOCKFILE || join(repoRoot, 'pnpm-lock.yaml')

const DEP = '@earendil-works/pi-coding-agent'
const EXACT_VERSION = /^\d+\.\d+\.\d+$/
// Any one of these characters means the specifier is a range/wildcard, not a pin.
const RANGE_CHARS = /[\^~*>|<]|\s|\|\|/
const WHY =
  'pi 依赖必须是精确版本，禁止写 range，因为 app 实际加载的是 node_modules 里解析出来的那份，' +
  'range 会让重锁 lockfile 时静默跳到更新版本'

let failures = 0
function check(cond, label, detail) {
  if (cond) console.log('PASS', label)
  else {
    failures += 1
    console.error(`FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── minimal YAML indentation scanner (no yaml dep) ──────────────────────────────
const readText = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
const indentOf = (line) => line.length - line.trimStart().length

/** Dequoted `key: value` at exactly `indent` spaces, or null. */
function kvAt(line, indent) {
  const m = line.match(/^( *)(.*?):(?: (.*))?$/)
  if (!m || m[1].length !== indent) return null
  return {
    key: m[2].replace(/^['"]|['"]$/g, ''),
    value: m[3] === undefined ? undefined : m[3].trim().replace(/^['"]|['"]$/g, ''),
  }
}

/** The child lines of the mapping that starts at `lines[idx]` (deeper indent, blanks kept). */
function childrenOf(lines, idx) {
  const base = indentOf(lines[idx])
  for (let i = idx + 1; i < lines.length; i++) {
    const l = lines[i]
    if (l.trim() === '') continue
    if (indentOf(l) <= base) return lines.slice(idx + 1, i)
  }
  return lines.slice(idx + 1)
}

/**
 * Walk `importers → apps/desktop → dependencies → <DEP>` and return the entry's
 * `specifier` value string, or undefined when any hop is missing.
 */
function readDesktopPiSpecifier(lockText) {
  const lines = lockText.split('\n')
  const importersIdx = lines.findIndex((l) => kvAt(l, 0)?.key === 'importers')
  if (importersIdx < 0) return undefined
  const importers = childrenOf(lines, importersIdx)
  const desktopIdx = importers.findIndex((l) => kvAt(l, 2)?.key === 'apps/desktop')
  if (desktopIdx < 0) return undefined
  const desktop = childrenOf(importers, desktopIdx)
  const depsIdx = desktop.findIndex((l) => kvAt(l, 4)?.key === 'dependencies')
  if (depsIdx < 0) return undefined
  const deps = childrenOf(desktop, depsIdx)
  const piIdx = deps.findIndex((l) => kvAt(l, 6)?.key === DEP)
  if (piIdx < 0) return undefined
  const entry = childrenOf(deps, piIdx)
  for (const l of entry) {
    const kv = kvAt(l, 8)
    if (kv && kv.key === 'specifier') return kv.value
  }
  return undefined
}

// ── load inputs ────────────────────────────────────────────────────────────────
let pkg
try {
  pkg = JSON.parse(readText(PKG_JSON))
} catch (e) {
  console.error(`FAIL cannot parse ${PKG_JSON}: ${e.message}`)
  process.exit(1)
}
let lockText
try {
  lockText = readText(LOCKFILE)
} catch (e) {
  console.error(`FAIL cannot read ${LOCKFILE}: ${e.message}`)
  process.exit(1)
}

// ── (1) present and a non-empty string ─────────────────────────────────────────
const raw = pkg.dependencies?.[DEP]
check(
  typeof raw === 'string' && raw.trim() !== '',
  `dependencies["${DEP}"] exists and is a non-empty string`,
  `got ${JSON.stringify(raw)} — missing/empty is a FAIL (${WHY})`,
)

const spec = typeof raw === 'string' ? raw : ''

// ── (2) exact version, no range syntax ─────────────────────────────────────────
check(
  EXACT_VERSION.test(spec.trim()) && !RANGE_CHARS.test(spec),
  `dependencies["${DEP}"] is an exact x.y.z version (no range)`,
  `got ${JSON.stringify(raw)} — ${WHY}`,
)

// ── (3) blunt boundary: any range char / whitespace / wildcard is a FAIL ────────
const rangeChar = spec.match(/[\^~*>|<]/)
const wildcard = /[xX*]/.test(spec)
check(
  !rangeChar && !/\s/.test(spec) && !/\|\|/.test(spec) && !wildcard,
  `dependencies["${DEP}"] carries no ^ ~ * > < |, whitespace or x-wildcard`,
  `got ${JSON.stringify(raw)}${
    rangeChar ? ` (found "${rangeChar[0]}")` : wildcard ? ' (found x/* wildcard)' : ''
  } — ${WHY}`,
)

// ── (4) manifest specifier === pnpm-lock.yaml apps/desktop specifier ────────────
const lockSpec = readDesktopPiSpecifier(lockText)
check(
  lockSpec !== undefined,
  `pnpm-lock.yaml importers.apps/desktop.dependencies["${DEP}"].specifier is present`,
  `not found in ${LOCKFILE}`,
)
check(
  lockSpec !== undefined && lockSpec === spec,
  `pnpm-lock.yaml apps/desktop specifier matches apps/desktop/package.json exactly`,
  `package.json ${JSON.stringify(spec)} vs lockfile ${JSON.stringify(lockSpec)} — re-run ` +
    `\`pnpm install --lockfile-only\` after editing the manifest so both agree`,
)

if (failures > 0) {
  console.error(`\npiDependencyPin.selfcheck: ${failures} FAILURE(S) — ${WHY}`)
  process.exit(1)
}
console.log('\npiDependencyPin.selfcheck: all passed')
