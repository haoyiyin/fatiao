#!/usr/bin/env node
/**
 * toolchain selfcheck — run:
 *   node apps/desktop/src/main/workspace/toolchain.selfcheck.mjs
 *
 * Proves the pre-dev-server Node/npm probe (lane L1) with an INJECTED
 * dependency matrix. Plain node + typeless ESM: toolchain.ts imports only
 * node:fs / node:child_process / sibling pure modules — never electron — so it
 * loads directly here (`node:module` registerHooks maps the extensionless
 * relative specifiers to `.ts`).
 *
 * Every matrix row has a PASS assertion AND a paired negative control (a
 * deliberately-wrong expectation that must be FALSE). The whole file is
 * additionally mutation-proven in the lane report: deleting the tooOld branch
 * from toolchain.ts makes this selfcheck exit 1.
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { probeToolchain } = await import('./toolchain.ts')
const protocol = await import('./protocol.ts')
const { WORKSPACE_DOCS_URL, SLIDES_SKILL_SLUG, NODE_ENGINE_RANGE } = protocol

let failed = 0
let checks = 0
function check(label, cond) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}
/** Negative control: `wrong` is a deliberately-wrong expectation; it MUST be false. */
function neg(label, wrong) {
  check(`NEG ${label}`, wrong === false || wrong === undefined ? true : false)
}

// ── fixture harness ─────────────────────────────────────────────────────────
const NODE = '/usr/bin/node'
const NPM = '/usr/bin/npm'

function makeDeps(opts = {}) {
  const files = new Set(opts.files ?? [])
  const where = opts.where ?? {}
  const versions = opts.versions ?? {}
  const spawnCount = { value: 0 }
  const diags = []
  const deps = {
    platform: opts.platform ?? 'linux',
    env: opts.env ?? {},
    existsSync: (p) => files.has(p),
    whereFirst: (exe) => (exe in where ? where[exe] : null),
    runVersion: (p) => {
      spawnCount.value++ // mirrors defaultProbeDeps(): ++ only on a real spawn
      const v = versions[p]
      if (typeof v === 'function') return v(p) // may throw on purpose
      return v ?? { status: null, stdout: '', stderr: '', error: 'no fixture' }
    },
    spawnCount,
    onDiagnostic: (m) => diags.push(m),
  }
  return { deps, spawnCount, diags }
}

const v = (s) => ({ status: 0, stdout: s, stderr: '' })
const run = (o) => probeToolchain(o.deps)

// ── 1) node present / npm missing → reason npm-missing ──────────────────────
{
  const o = makeDeps({
    where: { node: NODE, npm: null },
    files: [NODE],
    versions: { [NODE]: v('v22.22.0\n') },
  })
  const r = run(o)
  check('1 node yes / npm no → ok=false', r.ok === false)
  check("1 node yes / npm no → reason='npm-missing'", r.reason === 'npm-missing')
  check('1 node.found=true', r.node.found === true && r.node.path === NODE)
  check('1 npm.found=false', r.npm.found === false)
  neg('1 must NOT misclassify as node-missing (node IS found)', r.reason === 'node-missing')
  neg('1 must NOT report ok=true', r.ok === true)
}

// ── 2) node missing / npm present → reason node-missing ─────────────────────
{
  const o = makeDeps({ where: { node: null, npm: NPM }, files: [NPM] })
  const r = run(o)
  check('2 node no / npm yes → ok=false', r.ok === false)
  check("2 node no / npm yes → reason='node-missing'", r.reason === 'node-missing')
  check('2 node.found=false', r.node.found === false)
  check('2 npm.found=true', r.npm.found === true && r.npm.path === NPM)
  neg('2 must NOT say npm-missing when npm IS present', r.reason === 'npm-missing')
  neg('2 must NOT mark npm.found=false', r.npm.found === false)
}

// ── 3) both missing → node-missing, ZERO spawn ──────────────────────────────
{
  const o = makeDeps({ where: { node: null, npm: null }, files: [] })
  const r = run(o)
  check('3 both missing → ok=false', r.ok === false)
  check("3 both missing → reason='node-missing'", r.reason === 'node-missing')
  check('3 node.found=false && npm.found=false', !r.node.found && !r.npm.found)
  check('3 ZERO child-process spawn', o.spawnCount.value === 0)
  neg('3 must NOT spawn to discover a missing tool', o.spawnCount.value > 0)
  neg('3 must NOT report a path for a missing tool',
    Boolean(r.node.path) || Boolean(r.npm.path))
}

// ── 4) node 20.18.1 (below floor) → tooOld ──────────────────────────────────
{
  const o = makeDeps({
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: v('v20.18.1\n') },
  })
  const r = run(o)
  check('4 node 20.18.1 → ok=false', r.ok === false)
  check("4 node 20.18.1 → reason='node-too-old'", r.reason === 'node-too-old')
  check('4 node.tooOld=true', r.node.tooOld === true)
  check('4 node.found=false (tooOld is NOT found)', r.node.found === false)
  check('4 node.min is non-empty', typeof r.node.min === 'string' && r.node.min.length > 0)
  check('4 node.min === NODE_ENGINE_RANGE', r.node.min === NODE_ENGINE_RANGE)
  neg('4 must NOT treat a too-old node as found', r.node.found === true)
  neg('4 must NOT drop the min floor', r.node.min === undefined)
}

// ── 5) node 22.22.0 → ok:true ───────────────────────────────────────────────
{
  const o = makeDeps({
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: v('v22.22.0\n') },
  })
  const r = run(o)
  check('5 node 22.22.0 + npm → ok=true', r.ok === true)
  check('5 no reason when ok', r.reason === undefined)
  check('5 node.version=v22.22.0', r.node.version === 'v22.22.0')
  check('5 node.tooOld unset', r.node.tooOld === undefined)
  neg('5 a compliant node must NOT be flagged tooOld', r.node.tooOld === true)
  neg('5 must NOT be ok=false', r.ok === false)
}

// ── 6) boundary: 20.19.0 ok ; 21.0.0 tooOld (^20.19 has no 21) ──────────────
{
  const a = makeDeps({
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: v('v20.19.0\n') },
  })
  const ra = run(a)
  check('6 node 20.19.0 (exact floor) → ok=true', ra.ok === true)

  const b = makeDeps({
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: v('v21.0.0\n') },
  })
  const rb = run(b)
  check('6 node 21.0.0 → ok=false', rb.ok === false)
  check('6 node 21.0.0 → tooOld=true', rb.node.tooOld === true)
  neg('6 node 20.19.0 must NOT be tooOld', ra.node.tooOld === true)
  neg('6 node 21.0.0 must NOT be accepted', rb.ok === true)
}

// ── 7) win32: where hit but file absent → not found; install dir still works ─
{
  const fakeWhere = {
    node: 'C:\\stale\\node.exe',
    npm: 'C:\\stale\\npm.cmd',
  }
  const PF = 'C:\\PF'
  const instNode = 'C:\\PF\\nodejs\\node.exe'
  const instNpm = 'C:\\PF\\nodejs\\npm.cmd'
  const o = makeDeps({
    platform: 'win32',
    env: { ProgramFiles: PF },
    where: fakeWhere,
    files: [instNode, instNpm], // where hits DO NOT exist on disk
    versions: { [instNode]: v('v22.22.0\r\n') },
  })
  const r = run(o)
  check('7 win32 where hit w/o file → falls through, still ok', r.ok === true)
  check('7 win32 path is the install-dir hit (not the stale where hit)', r.node.path === instNode)
  check('7 win32 npm.cmd found in install dir', r.npm.path === instNpm)
  neg('7 must NOT trust a where hit that does not exist', r.node.path === fakeWhere.node)
  neg('7 must NOT report node missing while an install dir has it', r.node.found === false)
}

// ── 8) FATIAO_NODE_PATH/NPM_PATH override (highest priority) ────────────────
{
  const OVR_NODE = '/opt/node/bin/node'
  const OVR_NPM = '/opt/node/bin/npm'
  const o = makeDeps({
    env: { FATIAO_NODE_PATH: OVR_NODE, FATIAO_NPM_PATH: OVR_NPM },
    where: { node: NODE, npm: NPM },
    files: [OVR_NODE, OVR_NPM, NODE, NPM],
    versions: { [OVR_NODE]: v('v22.22.0\n'), [NODE]: v('v20.1.0\n') },
  })
  const r = run(o)
  check('8 override → ok=true', r.ok === true)
  check('8 override path wins (node)', r.node.path === OVR_NODE)
  check('8 override path wins (npm)', r.npm.path === OVR_NPM)
  neg('8 must NOT prefer the where hit over the override', r.node.path === NODE)

  // negative: override points at a non-existent file → ignored, falls back
  const bad = makeDeps({
    env: { FATIAO_NODE_PATH: '/nope/node' },
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: v('v22.22.0\n') },
  })
  const rb = run(bad)
  check('8 missing override target → falls back to where', rb.node.path === NODE && rb.ok === true)
  neg('8 must NOT adopt a non-existent override', rb.node.path === '/nope/node')
}

// ── 9) FATIAO_TOOLCHAIN_PROBE=missing → force both missing, ZERO spawn ──────
{
  const o = makeDeps({
    env: { FATIAO_TOOLCHAIN_PROBE: 'missing' },
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: v('v22.22.0\n') },
  })
  const r = run(o)
  check('9 seam=missing → ok=false', r.ok === false)
  check("9 seam=missing → reason='node-missing'", r.reason === 'node-missing')
  check('9 seam=missing → node.found=false', r.node.found === false)
  check('9 seam=missing → npm.found=false', r.npm.found === false)
  check('9 seam=missing → ZERO child-process spawn', o.spawnCount.value === 0)
  neg('9 seam must NOT silently use the real node it can see', r.ok === true)
  neg('9 seam must NOT spawn', o.spawnCount.value > 0)

  // =present must NOT override the real probe
  const p = makeDeps({
    env: { FATIAO_TOOLCHAIN_PROBE: 'present' },
    where: { node: null, npm: null },
    files: [],
  })
  const rp = run(p)
  check("9 seam=present does NOT fake presence (real probe still fails)", rp.ok === false && rp.reason === 'node-missing')
  neg('9 seam=present must NOT invent a node', rp.node.found === true)
}

// ── 10) runVersion throws / non-zero / garbage → complete ProbeResult ───────
{
  const throws = makeDeps({
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: () => { throw new Error('boom') } },
  })
  let r
  let didThrow = false
  try {
    r = run(throws)
  } catch {
    didThrow = true
  }
  check('10 runVersion throws → probe does NOT throw', didThrow === false)
  check('10 throws → complete shape (ok/node/npm/installHint)', !!r && r.ok === false && !!r.node && !!r.npm && !!r.installHint)
  check('10 throws → node found, version unknown', r.node.found === true && r.node.version === undefined)
  check('10 throws → diagnostic captured', throws.diags.length > 0)
  neg('10 must NOT throw out of probeToolchain', didThrow === true)
  neg('10 must NOT silently claim a version', typeof r.node.version === 'string')

  const nonzero = makeDeps({
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: { status: 1, stdout: '', stderr: 'Access is denied.\n' } },
  })
  const rn = run(nonzero)
  check('10 runVersion status!=0 → ok=false, version absent', rn.ok === false && rn.node.version === undefined)
  check('10 runVersion status!=0 → diagnostic captured', nonzero.diags.length > 0)
  neg('10 must NOT accept a non-zero exit as a version', typeof rn.node.version === 'string')

  const garbage = makeDeps({
    where: { node: NODE, npm: NPM },
    files: [NODE, NPM],
    versions: { [NODE]: v('not-a-version\r\n') },
  })
  const rg = run(garbage)
  check('10 runVersion garbage stdout → ok=false, version absent', rg.ok === false && rg.node.version === undefined)
  check('10 garbage → diagnostic captured', garbage.diags.length > 0)
  neg('10 must NOT parse garbage into a version', typeof rg.node.version === 'string')
}

// ── 11) installHint hygiene: language-neutral, no hardcoded zh ──────────────
{
  const o = makeDeps({ where: { node: null, npm: null }, files: [] })
  const r = run(o)
  check('11 installHint.docsUrl === WORKSPACE_DOCS_URL', r.installHint.docsUrl === WORKSPACE_DOCS_URL)
  check('11 installHint.skillSlug === SLIDES_SKILL_SLUG', r.installHint.skillSlug === SLIDES_SKILL_SLUG)
  check('11 installHint.steps includes install-node token', r.installHint.steps.includes('install-node'))
  check('11 installHint.steps is CJK-free (copy lives in i18n)', !/[\u4e00-\u9fff]/.test(r.installHint.steps.join(' ')))
  neg('11 must NOT hardcode Chinese prose in steps', /[\u4e00-\u9fff]/.test(r.installHint.steps.join(' ')))
}

// ── 12) host-managed provision dir is searched (Lane A) ───────────────────
{
  // win32: managed node.exe found even when where + install dirs miss
  const provRoot = 'C:\\Users\\u\\AppData\\Roaming\\Fatiao\\toolchain'
  const provNode = provRoot + '\\node\\node.exe'
  const provNpm = provRoot + '\\node\\npm.cmd'
  const o = makeDeps({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' },
    where: { node: null, npm: null },
    files: [provNode, provNpm],
    versions: { [provNode]: v('v22.23.3\r\n') },
  })
  const r = run(o)
  check('12 managed win32 node found → ok=true', r.ok === true)
  check('12 managed win32 path is the provisioned one', r.node.path === provNode)
  neg('12 must NOT report node-missing when provisioned', r.reason === 'node-missing')

  // override still wins over the managed dir
  const o2 = makeDeps({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', FATIAO_NODE_PATH: NODE, FATIAO_NPM_PATH: NPM },
    where: { node: null, npm: null },
    files: [NODE, NPM, provNode, provNpm],
    versions: { [NODE]: v('v22.22.0\r\n'), [provNode]: v('v22.23.3\r\n') },
  })
  const r2 = run(o2)
  check('12 override beats managed dir', r2.node.path === NODE)
  neg('12 managed dir must NOT shadow the override', r2.node.path === provNode)

  // posix managed dir
  const px = makeDeps({
    platform: 'linux',
    env: { HOME: '/home/u' },
    where: { node: null, npm: null },
    files: ['/home/u/.config/Fatiao/toolchain/node/bin/node', '/home/u/.config/Fatiao/toolchain/node/bin/npm'],
    versions: { '/home/u/.config/Fatiao/toolchain/node/bin/node': v('v22.22.0\n') },
  })
  const rp = run(px)
  check('12 managed posix node found → ok=true', rp.ok === true)
  neg('12 posix must NOT miss a provisioned node', rp.reason === 'node-missing')

  // absent managed dir → no false positive
  const miss = makeDeps({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' },
    where: { node: null, npm: null },
    files: [],
  })
  const rm = run(miss)
  check('12 absent managed dir → still node-missing', rm.ok === false && rm.reason === 'node-missing')
  neg('12 absent managed dir must NOT invent a path', Boolean(rm.node.path))
}

console.log(`\ntoolchain.selfcheck: ${checks - failed}/${checks} passed`)
if (failed) {
  console.error(`${failed} FAILED`)
  process.exit(1)
}
console.log('ALL PASSED')
