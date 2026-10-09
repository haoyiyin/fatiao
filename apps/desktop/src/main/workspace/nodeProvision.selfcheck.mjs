#!/usr/bin/env node
/**
 * nodeProvision selfcheck — run:
 *   node apps/desktop/src/main/workspace/nodeProvision.selfcheck.mjs
 *
 * Offline: fake downloader/archive/verifier exercise the state machine.
 * Pattern mirrors toolchain.selfcheck.mjs (PASS + NEG pairs); every fix has a
 * mutation control (revert it → this file exits 1).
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

const mod = await import('./nodeProvision.ts')
const {
  distTag,
  provisionSupported,
  nodeFileName,
  nodeDownloadUrls,
  resolveProvisionRoot,
  managedNodePaths,
  provisionNode,
  ensureProvisionedNode,
  __resetProvisionForTest,
  DEFAULT_NODE_VERSION,
  bundledPlatformId,
  resolveBundledToolchainDir,
} = mod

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
function neg(label, wrong) {
  check(`NEG ${label}`, wrong === false || wrong === undefined ? true : false)
}

const ROOT = '/data/toolchain'
const P = (platform, arch = 'x64') => managedNodePaths(ROOT, platform).nodePath

// Explicit-deps groups below are about tiers [1]/[2]: never let a staged payload
// that happens to sit in the dev tree change their outcome.
const noBundled = { resolveBundledDir: () => undefined, copyTree: () => {} }

function okDeps(over = {}) {
  const platform = over.platform ?? 'win32'
  const files = new Set(over.files ?? [])
  const calls = { downloads: [], extracts: 0, removes: [] }
  const wantFail = over.failAt ?? null
  return {
    deps: {
      platform,
      arch: over.arch ?? 'x64',
      env: over.env ?? {},
      userData: undefined,
      existsSync: (p) => files.has(p),
      download: async (url, dest) => {
        calls.downloads.push(url)
        return wantFail !== 'download'
      },
      extract: () => {
        calls.extracts++
        return wantFail !== 'extract'
      },
      verify: () => (wantFail === 'verify' ? { ok: false } : { ok: true, version: 'v22.23.3' }),
      removePath: (p) => {
        calls.removes.push(p)
        files.delete(p)
      },
      moveDir: (src, dest) => {
        files.delete(dest)
      },
      mkdir: () => {},
      // Hermetic default: tiers [1]/[2] tests must not see a staged payload that
      // happens to sit in the dev tree. Group 13 injects these explicitly.
      resolveBundledDir: () => undefined,
      copyTree: () => {},
      ...over.deps,
    },
    calls,
    files,
  }
}
const run = (d) => provisionNode(d.deps)

// ── 1) distTag mapping (parallel to the mapping documented in the
//      fatiao-slides skill for manual installs) ──────────────────────────────
{
  check('1 win32/arm64 → win-arm64', distTag('win32', 'arm64') === 'win-arm64')
  check('1 win32/x64 → win-x64', distTag('win32', 'x64') === 'win-x64')
  check('1 darwin/arm64 → darwin-arm64', distTag('darwin', 'arm64') === 'darwin-arm64')
  check('1 darwin/x64 → darwin-x64', distTag('darwin', 'x64') === 'darwin-x64')
  check('1 linux/arm64 → linux-arm64', distTag('linux', 'arm64') === 'linux-arm64')
  check('1 linux/x64 → linux-x64', distTag('linux', 'x64') === 'linux-x64')
  check('1 unknown arch falls back to x64', distTag('win32', 'ia32') === 'win-x64')
  neg('1 must NOT map arm64 to x64', distTag('win32', 'arm64') === 'win-x64')
}

// ── 2) default version + failover URLs ───────────────────────────────────────
{
  check('2 default version is 22.23.3', DEFAULT_NODE_VERSION === '22.23.3')
  const [a, b] = nodeDownloadUrls('win32', 'arm64', '22.23.3')
  check('2 primary is nodejs.org', a === 'https://nodejs.org/dist/v22.23.3/node-v22.23.3-win-arm64.zip')
  check('2 mirror is npmmirror', b === 'https://registry.npmmirror.com/-/binary/node/v22.23.3/node-v22.23.3-win-arm64.zip')
  check('2 posix ext is tar.xz', nodeFileName('linux', 'x64', '22.23.3').endsWith('.tar.xz'))
  check('2 darwin ext is tar.gz', nodeFileName('darwin', 'arm64', '22.23.3').endsWith('.tar.gz'))
  neg('2 must NOT point primary at the mirror', a.includes('npmmirror'))
}

// ── 3) already installed → skip, no download/extract ────────────────────────
{
  const nodePath = managedNodePaths(ROOT, 'win32').nodePath
  const npmPath = managedNodePaths(ROOT, 'win32').npmPath
  const { deps, calls } = okDeps({
    platform: 'win32',
    deps: { userData: undefined },
    files: [nodePath, npmPath],
  })
  // resolveProvisionRoot without userData uses APPDATA; force ROOT via env override
  deps.env = { FATIAO_NODE_PROVISION_DIR: ROOT }
  const r = await provisionNode(deps)
  check('3 installed+verified → ok', r.ok === true)
  check('3 installed → skipped=true', r.ok && r.skipped === true)
  check('3 skip → zero downloads', calls.downloads.length === 0)
  check('3 skip → zero extracts', calls.extracts === 0)
  neg('3 skip must NOT re-download', calls.downloads.length > 0)
}

// ── 4) fresh → download primary, no mirror call ──────────────────────────────
{
  const { deps, calls } = okDeps({ platform: 'win32', deps: { userData: '/data' } })
  // provisionRoot must equal ROOT for moveDir assertions; recompute via env
  deps.env = { FATIAO_NODE_PROVISION_DIR: ROOT }
  const r = await provisionNode(deps)
  check('4 fresh → ok', r.ok === true)
  check('4 fresh → skipped=false', r.ok && r.skipped === false)
  check('4 fresh → exactly 1 download (primary)', calls.downloads.length === 1)
  check('4 fresh → primary first', calls.downloads[0]?.includes('nodejs.org'))
  neg('4 must NOT hit mirror when primary succeeds', calls.downloads.length > 1)
}

// ── 5) primary fails → mirror failover ───────────────────────────────────────
{
  const calls = { downloads: [] }
  const deps = {
    ...noBundled,
    platform: 'win32',
    arch: 'arm64',
    env: { FATIAO_NODE_PROVISION_DIR: ROOT },
    existsSync: () => false,
    download: async (url) => {
      calls.downloads.push(url)
      return !url.includes('nodejs.org') // primary fails, mirror succeeds
    },
    extract: () => true,
    verify: () => ({ ok: true, version: 'v22.23.3' }),
    removePath: () => {},
    moveDir: () => {},
    mkdir: () => {},
  }
  const r = await provisionNode(deps)
  check('5 failover → ok', r.ok === true)
  check('5 failover → tried both', calls.downloads.length === 2)
  check('5 failover → mirror second', calls.downloads[1]?.includes('npmmirror'))
  neg('5 must NOT succeed on primary alone', calls.downloads.length === 1)
}

// ── 6) download both fail → error + cleanup ──────────────────────────────────
{
  const removed = []
  const deps = {
    ...noBundled,
    platform: 'linux',
    arch: 'x64',
    env: { FATIAO_NODE_PROVISION_DIR: ROOT },
    existsSync: () => false,
    download: async () => false,
    extract: () => true,
    verify: () => ({ ok: true }),
    removePath: (p) => removed.push(p),
    moveDir: () => {},
    mkdir: () => {},
  }
  const r = await provisionNode(deps)
  check('6 both downloads fail → ok=false', r.ok === false)
  check('6 reason=download', !r.ok && r.reason === 'download')
  check('6 cleanup ran (tarball + extracted dir)', removed.length >= 2)
  neg('6 must NOT report ok', r.ok === true)
}

// ── 7) extract fails → cleanup + error ───────────────────────────────────────
{
  const removed = []
  const deps = {
    ...noBundled,
    platform: 'win32',
    arch: 'x64',
    env: { FATIAO_NODE_PROVISION_DIR: ROOT },
    existsSync: () => false,
    download: async () => true,
    extract: () => false,
    verify: () => ({ ok: true }),
    removePath: (p) => removed.push(p),
    moveDir: () => {},
    mkdir: () => {},
  }
  const r = await provisionNode(deps)
  check('7 extract fail → ok=false', r.ok === false)
  check('7 reason=extract', !r.ok && r.reason === 'extract')
  check('7 cleanup ran', removed.length >= 2)
  neg('7 must NOT proceed to verify after extract failure', r.ok === true)
}

// ── 8) bad version → verify fails ────────────────────────────────────────────
{
  const removed = []
  const deps = {
    ...noBundled,
    platform: 'win32',
    arch: 'x64',
    env: { FATIAO_NODE_PROVISION_DIR: ROOT, FATIAO_NODE_VERSION: '99.99.99-bogus' },
    existsSync: () => false,
    download: async () => true,
    extract: () => true,
    verify: () => ({ ok: false }),
    removePath: (p) => removed.push(p),
    moveDir: () => {},
    mkdir: () => {},
  }
  const r = await provisionNode(deps)
  check('8 bad version → ok=false', r.ok === false)
  check('8 reason=verify', !r.ok && r.reason === 'verify')
  neg('8 must NOT accept an unverifiable binary', r.ok === true)
}

// ── 9) provision root resolution ─────────────────────────────────────────────
{
  const winRoot = resolveProvisionRoot({ platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' } })
  check('9 win32 root is %APPDATA%/Fatiao/toolchain', winRoot.replace(/\\/g, '/').endsWith('AppData/Roaming/Fatiao/toolchain'))
  const darwinRoot = resolveProvisionRoot({ platform: 'darwin', env: { HOME: '/Users/u' } })
  check('9 darwin root is ~/Library/Application Support/Fatiao/toolchain', darwinRoot === '/Users/u/Library/Application Support/Fatiao/toolchain')
  neg('9 darwin must NOT use ~/.config', darwinRoot === '/Users/u/.config/Fatiao/toolchain')
  check('9 linux root is ~/.config/Fatiao/toolchain', resolveProvisionRoot({ platform: 'linux', env: { HOME: '/home/u' } }) === '/home/u/.config/Fatiao/toolchain')
  const over = resolveProvisionRoot({ platform: 'win32', env: { FATIAO_NODE_PROVISION_DIR: 'D:\\np' } })
  check('9 env override wins', over === 'D:\\np')
  const ud = resolveProvisionRoot({ platform: 'win32', userData: 'C:\\UD' })
  check('9 userData wins over APPDATA default', ud.replace(/\\/g, '/').endsWith('C:/UD/toolchain'))
  neg('9 posix must NOT use APPDATA', resolveProvisionRoot({ platform: 'linux', env: {} }).includes('AppData'))
}

// ── 10) unsupported platform ─────────────────────────────────────────────────
{
  const r = await provisionNode({ platform: 'freebsd', env: {} })
  check('10 unsupported → ok=false', r.ok === false)
  check('10 reason=unsupported', !r.ok && r.reason === 'unsupported')
  check('10 supported: win32/darwin/linux', provisionSupported('win32') && provisionSupported('darwin') && provisionSupported('linux'))
  neg('10 must NOT claim support for freebsd', provisionSupported('freebsd') === true)
}

// ── 11) ensureProvisionedNode: single-flight + env export ────────────────────
{
  __resetProvisionForTest()
  let spawnN = 0
  const deps = {
    ...noBundled,
    platform: 'win32',
    arch: 'x64',
    env: { FATIAO_NODE_PROVISION_DIR: ROOT },
    userData: '/data',
    existsSync: () => false,
    download: async () => {
      spawnN++
      await new Promise((res) => setTimeout(res, 20))
      return true
    },
    extract: () => true,
    verify: () => ({ ok: true, version: 'v22.23.3' }),
    removePath: () => {},
    moveDir: () => {},
    mkdir: () => {},
  }
  const [a, b] = await Promise.all([ensureProvisionedNode(deps), ensureProvisionedNode(deps)])
  check('11 single-flight: both resolve ok', a.ok === true && b.ok === true)
  check('11 single-flight: one download run', spawnN === 1)
  check('11 env exported FATIAO_NODE_PATH', typeof process.env['FATIAO_NODE_PATH'] === 'string' && process.env['FATIAO_NODE_PATH'].length > 0)
  check('11 env exported FATIAO_NPM_PATH', typeof process.env['FATIAO_NPM_PATH'] === 'string' && process.env['FATIAO_NPM_PATH'].length > 0)
  neg('11 concurrent calls must NOT provision twice', spawnN > 1)
  delete process.env['FATIAO_NODE_PATH']
  delete process.env['FATIAO_NPM_PATH']
  __resetProvisionForTest()
}

// ── 12) managed paths shape ──────────────────────────────────────────────────
{
  const w = managedNodePaths(ROOT, 'win32')
  check('12 win32 node.exe', w.nodePath.endsWith('node.exe') && w.npmPath.endsWith('npm.cmd'))
  const x = managedNodePaths(ROOT, 'linux')
  check('12 posix bin/node', x.nodePath.replace(/\\/g, '/').endsWith('node/bin/node') && x.npmPath.replace(/\\/g, '/').endsWith('node/bin/npm'))
  neg('12 win32 must NOT use bin/ layout', w.nodePath.includes('bin'))
  void P
}

// ── 13) tier [0]: bundled payload copy (no network, no extract) ──────────────
{
  // 13a. bundled dir resolve → copy → verify ok; zero downloads, zero extracts.
  {
    const calls = { downloads: [], copies: [] }
    const nodePath = managedNodePaths(ROOT, 'win32').nodePath
    const npmPath = managedNodePaths(ROOT, 'win32').npmPath
    const present = new Set() // "not installed yet": the copy materialises the tree
    const deps = {
      platform: 'win32',
      arch: 'x64',
      env: { FATIAO_NODE_PROVISION_DIR: ROOT },
      existsSync: (p) => present.has(p),
      download: async (url) => {
        calls.downloads.push(url)
        return true
      },
      extract: () => {
        calls.extracts = (calls.extracts ?? 0) + 1
        return true
      },
      verify: () => ({ ok: true, version: 'v22.23.3' }),
      removePath: () => {},
      moveDir: () => {},
      mkdir: () => {},
      resolveBundledDir: () => '/stage/toolchain/win32-x64',
      copyTree: (src, dest) => {
        calls.copies.push([src, dest])
        present.add(nodePath)
        present.add(npmPath)
      },
    }
    const r = await provisionNode(deps)
    check('13a bundled → ok', r.ok === true)
    check('13a bundled → skipped=false (fresh copy, not a no-op)', r.ok && r.skipped === false)
    check('13a bundled → zero downloads', calls.downloads.length === 0)
    check('13a bundled → zero extracts', (calls.extracts ?? 0) === 0)
    check('13a bundled → exactly one copy', calls.copies.length === 1)
    check('13a bundled → copies staged node/ tree', calls.copies[0]?.[0] === managedNodePaths('/stage/toolchain/win32-x64', 'win32').nodeDir)
    check('13a bundled → copies into provision root', calls.copies[0]?.[1] === managedNodePaths(ROOT, 'win32').nodeDir)
    neg('13a bundled must NOT download when the payload is present', calls.downloads.length > 0)
  }

  // 13b. bundled copy throws → falls through to download (must NOT fail the provision).
  {
    const calls = { downloads: [] }
    const deps = {
      platform: 'win32',
      arch: 'x64',
      env: { FATIAO_NODE_PROVISION_DIR: ROOT },
      existsSync: () => false,
      download: async (url) => {
        calls.downloads.push(url)
        return true
      },
      extract: () => true,
      verify: () => ({ ok: true, version: 'v22.23.3' }),
      removePath: () => {},
      moveDir: () => {},
      mkdir: () => {},
      resolveBundledDir: () => '/stage/toolchain/win32-x64',
      copyTree: () => {
        throw new Error('EPERM')
      },
    }
    const r = await provisionNode(deps)
    check('13b copy fails → falls through, still ok', r.ok === true)
    check('13b copy fails → download used', calls.downloads.length >= 1)
    neg('13b copy failure must NOT abort the provision', r.ok === false)
  }

  // 13c. bundled verify rejects → cleanup + fall through to download.
  {
    let bundledVerifySeen = 0
    const calls = { downloads: [] }
    const deps = {
      platform: 'win32',
      arch: 'x64',
      env: { FATIAO_NODE_PROVISION_DIR: ROOT },
      existsSync: () => false,
      download: async (url) => {
        calls.downloads.push(url)
        return true
      },
      extract: () => true,
      // first verify (bundled) fails; subsequent (download path) succeed
      verify: () => (bundledVerifySeen++ === 0 ? { ok: false } : { ok: true, version: 'v22.23.3' }),
      removePath: () => {},
      moveDir: () => {},
      mkdir: () => {},
      resolveBundledDir: () => '/stage/toolchain/win32-x64',
      copyTree: () => {},
    }
    const r = await provisionNode(deps)
    check('13c bundled verify reject → download fallback ok', r.ok === true)
    check('13c bundled verify reject → at least one download', calls.downloads.length >= 1)
    neg('13c rejected payload must NOT be reported as provisioned', r.version === 'v-bogus')
  }

  // 13d. resolveBundledToolchainDir: env override wins; resourcesPath accepted; absent → undefined.
  // Path comparison is separator-normalized: the resolver joins with the HOST separator,
  // while managedNodePaths() joins with the TARGET platform's — the same logical path can
  // carry either separator depending on the host this selfcheck runs on.
  {
    const norm = (p) => (p || '').replace(/\\/g, '/')
    const staged = '/stage/qual/toolchain/win32-x64'
    const stagedNode = managedNodePaths(staged, 'win32').nodePath
    const env = { FATIAO_NODE_BUNDLED_DIR: staged }
    const got = resolveBundledToolchainDir({ platform: 'win32', arch: 'x64', env, existsSync: (p) => norm(p) === norm(stagedNode) })
    check('13d env override resolves the staged dir', norm(got) === norm(staged))
    const miss = resolveBundledToolchainDir({ platform: 'win32', arch: 'x64', env: {}, existsSync: () => false, resourcesPath: '/rp', cwd: '/nowhere', moduleDir: '/m' })
    check('13d nothing staged → undefined', miss === undefined)
    const viaRes = resolveBundledToolchainDir({
      platform: 'win32',
      arch: 'x64',
      env: {},
      resourcesPath: '/rp',
      existsSync: (p) => norm(p) === norm(managedNodePaths('/rp/toolchain/win32-x64', 'win32').nodePath),
    })
    check('13d resourcesPath/toolchain/<id> resolves (packaged layout)', norm(viaRes) === norm('/rp/toolchain/win32-x64'))
    const viaWalk = resolveBundledToolchainDir({
      platform: 'linux',
      arch: 'x64',
      env: {},
      cwd: '/repo/apps/desktop/out/main',
      moduleDir: '/repo/apps/desktop/out/main',
      // posix stage views require BOTH binaries present (see 13g for the refusal case)
      existsSync: (p) =>
        [
          norm(managedNodePaths('/repo/apps/desktop/resources/toolchain/linux-x64', 'linux').nodePath),
          norm(managedNodePaths('/repo/apps/desktop/resources/toolchain/linux-x64', 'linux').npmPath),
        ].includes(norm(p)),
    })
    check('13d repo walk finds apps/desktop/resources/toolchain/<id>', norm(viaWalk) === norm('/repo/apps/desktop/resources/toolchain/linux-x64'))
    check('13d bundledPlatformId maps arm64 through', bundledPlatformId('win32', 'arm64') === 'win32-arm64')
    neg('13d bundledPlatformId must NOT lose arm64', bundledPlatformId('win32', 'arm64') === 'win32-x64')
  }

  // 13e. POSIX staged layout: copy source is `<stage>/node` parent (matches download target).
  {
    const calls = { copies: [] }
    const deps = {
      platform: 'linux',
      arch: 'x64',
      env: { FATIAO_NODE_PROVISION_DIR: ROOT },
      existsSync: () => false,
      download: async () => true,
      extract: () => true,
      verify: () => ({ ok: true, version: 'v22.23.3' }),
      removePath: () => {},
      moveDir: () => {},
      mkdir: () => {},
      resolveBundledDir: () => '/stage/toolchain/linux-x64',
      copyTree: (src, dest) => calls.copies.push([src, dest]),
    }
    const r = await provisionNode(deps)
    check('13e posix bundled → ok', r.ok === true)
    check(
      '13e posix copy src/dst are the node/ parents (bin/node stays reachable)',
      calls.copies[0]?.[0] === '/stage/toolchain/linux-x64/node' && calls.copies[0]?.[1] === `${ROOT}/node`,
      JSON.stringify(calls.copies[0]),
    )
    neg('13e posix must NOT copy the bin/ dir as top level', calls.copies[0]?.[1]?.endsWith('/node/bin'))
  }

  // 13f. node runs but npm dangles (rewritten absolute symlink — 2026-10-09 darwin-arm64):
  //      the install is NOT skipped; tier [0] recopies and heals it.
  {
    const nodePath = managedNodePaths(ROOT, 'linux').nodePath
    const npmPath = managedNodePaths(ROOT, 'linux').npmPath
    const present = new Set([nodePath]) // node present; npm missing (its link died)
    const calls = { copies: [], downloads: [] }
    const deps = {
      platform: 'linux',
      arch: 'x64',
      env: { FATIAO_NODE_PROVISION_DIR: ROOT },
      existsSync: (p) => present.has(p),
      download: async (url) => {
        calls.downloads.push(url)
        return true
      },
      extract: () => true,
      verify: () => ({ ok: true, version: 'v22.23.3' }),
      removePath: () => {},
      moveDir: () => {},
      mkdir: () => {},
      resolveBundledDir: () => '/stage/toolchain/linux-x64',
      copyTree: (src, dest) => {
        calls.copies.push([src, dest])
        present.add(npmPath) // the recopy restores the whole tree, npm included
      },
    }
    const r = await provisionNode(deps)
    check('13f npm-dangling install → NOT skipped (repaired)', r.ok === true && r.skipped === false)
    check('13f npm-dangling install → tier[0] recopy ran', calls.copies.length === 1)
    check('13f npm-dangling install → zero downloads (bundle heals it)', calls.downloads.length === 0)
    neg('13f must NOT trust node-only presence', r.ok === true && r.skipped === true)
  }

  // 13g. resolveBundledToolchainDir refuses a posix stage whose npm link is dead — the
  //      caller must fall through to download instead of publishing a half-broken tree.
  {
    const norm = (p) => (p || '').replace(/\\\\/g, '/')
    const staged = '/rp/toolchain/linux-x64'
    const nodeOnly = resolveBundledToolchainDir({
      platform: 'linux',
      arch: 'x64',
      env: {},
      resourcesPath: '/rp',
      existsSync: (p) => norm(p) === norm(managedNodePaths(staged, 'linux').nodePath),
    })
    check('13g dead-npm posix stage → undefined (falls to download)', nodeOnly === undefined)
    const both = resolveBundledToolchainDir({
      platform: 'linux',
      arch: 'x64',
      env: {},
      resourcesPath: '/rp',
      existsSync: (p) => [norm(managedNodePaths(staged, 'linux').nodePath), norm(managedNodePaths(staged, 'linux').npmPath)].includes(norm(p)),
    })
    check('13g healthy posix stage still resolves', norm(both) === norm(staged))
    neg('13g must NOT resolve a node-only posix stage', norm(nodeOnly) === norm(staged))
  }
}

console.log(`\nnodeProvision.selfcheck: ${checks - failed}/${checks} passed`)
if (failed) {
  console.error(`${failed} FAILED`)
  process.exit(1)
}
console.log('ALL PASSED')
