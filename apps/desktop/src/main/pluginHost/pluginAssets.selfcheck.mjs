#!/usr/bin/env node
/**
 * pluginHost/pluginAssets + mediaGate selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/pluginAssets.selfcheck.mjs
 *
 * Verifies the asset path jail (readPluginAsset), cache read/write + cap
 * accounting (writePluginCache/readPluginCache/safeCacheName), the cache-dir
 * path separation (pluginsCacheRoot vs pluginsRoot), and the media permission
 * gate (mediaGateAllows). Fixture packs are authored to a tmp dataRoot; the
 * directory is removed at the end.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname as dirnamePath } from 'node:path'

const SRC_PATH = joinPath(dirnamePath(fileURLToPath(import.meta.url)), 'pluginAssets.ts')
const pluginAssetsSrc = readFileSync(SRC_PATH, 'utf8')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const pluginAssets = await import('./pluginAssets.ts')
const {
  readPluginAsset,
  writePluginCache,
  readPluginCache,
  safeCacheName,
  pluginsCacheRoot,
  PLUGIN_ASSET_MAX_READ_BYTES,
  PLUGIN_CACHE_CAP_BYTES,
} = pluginAssets
const deletePluginCache = pluginAssets.deletePluginCache
const { mediaGateAllows } = await import('./mediaGate.ts')
const { listPlugins, setPluginDisabledKey, pluginsRoot } = await import('../pluginsStore.ts')

let failed = 0
let warned = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}
function warn(name, detail) {
  warned++
  console.log(`WARN  ${name} — skipped: ${detail}`)
}

const ANCHOR_CLIENT = `return (ctx) => {
  ctx.slots.register(
    { name: 'conversation.input.dock', id: 'anchor' },
    () => null,
  )
}
`

// Author a disk pack: valid plugin.json (api:2, bricks:['ui']) + ui/client.js
// so it is listable/enabled. listPlugins / readUserPluginRow require the brick
// file on disk to load the pack.
function writePack(dataRoot, slug, { capabilities, disabled = false } = {}) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  const manifest = {
    id: slug,
    name: slug,
    version: '1.0.0',
    api: 2,
    bricks: ['ui'],
  }
  if (capabilities) manifest.capabilities = capabilities
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), ANCHOR_CLIENT)
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

const codeOf = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e?.fatiaoCode ?? null
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-pluginassets-'))
try {
  // ── pluginAssets fixtures ──
  const CLIENT_BODY = `console.log('hello plugin ui');\n`
  writePack(dataRoot, 'assetgood')
  writeFileSync(join(dataRoot, 'agent', 'plugins', 'assetgood', 'ui', 'client.js'), CLIENT_BODY)
  writePack(dataRoot, 'assetdisabled', { disabled: true })

  // ── readPluginAsset happy path ──
  const got = readPluginAsset(dataRoot, 'assetgood', 'ui/client.js')
  check('readPluginAsset happy path returns bytes',
    got instanceof Uint8Array && Buffer.from(got).toString('utf8') === CLIENT_BODY)

  // ── readPluginAsset NOT_FOUND ──
  check('readPluginAsset missing relPath NOT_FOUND',
    codeOf(() => readPluginAsset(dataRoot, 'assetgood', 'ui/missing.js')) === 'E_PLUGIN_ASSET_NOT_FOUND')

  // ── readPluginAsset DENIED: absolute, .. segment, empty ──
  const absPath = process.execPath // absolute + exists
  check('readPluginAsset absolute path DENIED',
    codeOf(() => readPluginAsset(dataRoot, 'assetgood', absPath)) === 'E_PLUGIN_ASSET_DENIED')
  check('readPluginAsset .. segment DENIED',
    codeOf(() => readPluginAsset(dataRoot, 'assetgood', '../escape.txt')) === 'E_PLUGIN_ASSET_DENIED')
  check('readPluginAsset nested .. segment DENIED',
    codeOf(() => readPluginAsset(dataRoot, 'assetgood', 'ui/../escape.txt')) === 'E_PLUGIN_ASSET_DENIED')
  check('readPluginAsset empty path DENIED',
    codeOf(() => readPluginAsset(dataRoot, 'assetgood', '')) === 'E_PLUGIN_ASSET_DENIED')

  // ── readPluginAsset symlink escape (skip on platforms that forbid symlinks) ──
  const secretDir = mkdtempSync(join(tmpdir(), 'fatiao-asset-secret-'))
  try {
    const secretFile = join(secretDir, 'secret.txt')
    writeFileSync(secretFile, 'TOP SECRET')
    const linkPath = join(dataRoot, 'agent', 'plugins', 'assetgood', 'evil.js')
    let linked = false
    try {
      symlinkSync(secretFile, linkPath, 'file')
      linked = existsSync(linkPath)
    } catch (e) {
      warn('readPluginAsset symlink escape DENIED', `symlink creation failed: ${e?.code ?? e?.message}`)
    }
    if (linked) {
      check('readPluginAsset symlink escape DENIED',
        codeOf(() => readPluginAsset(dataRoot, 'assetgood', 'evil.js')) === 'E_PLUGIN_ASSET_DENIED')
    }
  } finally {
    rmSync(secretDir, { recursive: true, force: true })
  }

  // ── readPluginAsset disabled / unknown / unsafe slug DENIED ──
  check('readPluginAsset disabled slug DENIED',
    codeOf(() => readPluginAsset(dataRoot, 'assetdisabled', 'ui/client.js')) === 'E_PLUGIN_ASSET_DENIED')
  check('readPluginAsset unknown slug DENIED',
    codeOf(() => readPluginAsset(dataRoot, 'not-a-real-slug', 'ui/client.js')) === 'E_PLUGIN_ASSET_DENIED')
  for (const slug of ['..', 'a b', 'UPPER', 'a/b']) {
    check(`readPluginAsset unsafe slug ${JSON.stringify(slug)} DENIED`,
      codeOf(() => readPluginAsset(dataRoot, slug, 'ui/client.js')) === 'E_PLUGIN_ASSET_DENIED')
  }

  // ── TOO_LARGE: assert the constant + cap constant (seam guard) ──
  check('PLUGIN_ASSET_MAX_READ_BYTES === 64MB', PLUGIN_ASSET_MAX_READ_BYTES === 64 * 1024 * 1024)
  check('PLUGIN_CACHE_CAP_BYTES is a positive number',
    typeof PLUGIN_CACHE_CAP_BYTES === 'number' && PLUGIN_CACHE_CAP_BYTES > 0)

  // ── safeCacheName bad/good ──
  for (const name of ['a/b', 'a\\b', '..', '.', '', 'x'.repeat(256), 'has\0nul']) {
    check(`safeCacheName ${JSON.stringify(name)} BAD_NAME`,
      codeOf(() => safeCacheName(name)) === 'E_PLUGIN_ASSET_BAD_NAME')
  }
  for (const name of ['model.onnx', 'a.b.c']) {
    check(`safeCacheName ${JSON.stringify(name)} passes`, codeOf(() => safeCacheName(name)) === null)
  }

  // ── writePluginCache/readPluginCache round-trip ──
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6])
  writePluginCache(dataRoot, 'assetgood', 'rt.bin', bytes)
  const back = readPluginCache(dataRoot, 'assetgood', 'rt.bin')
  check('writePluginCache/readPluginCache round-trip equal',
    Buffer.from(back).equals(Buffer.from(bytes)))

  // ── writePluginCache cap accounting (isolated slug so rt.bin above
  //  doesn't contaminate the sum) ──
  const capSlug = 'cachecap'
  writePack(dataRoot, capSlug)
  const cap = 10
  writePluginCache(dataRoot, capSlug, 'cap-a', new Uint8Array(6), { cap })
  check('writePluginCache reject-new over cap TOO_LARGE',
    codeOf(() => writePluginCache(dataRoot, capSlug, 'cap-b', new Uint8Array(5), { cap })) === 'E_PLUGIN_ASSET_TOO_LARGE')
  // overwrite same name: delta 8-6=2, total 8 <= 10
  writePluginCache(dataRoot, capSlug, 'cap-a', new Uint8Array(8), { cap })
  const capBack = readPluginCache(dataRoot, capSlug, 'cap-a')
  check('writePluginCache overwrite same name delta-accounts to cap',
    Buffer.from(capBack).equals(Buffer.from(new Uint8Array(8))))

  // keep capSlug referenced for readers
  void capSlug

  // ── writePluginCache BAD_NAME ──
  check('writePluginCache BAD_NAME (a/b)',
    codeOf(() => writePluginCache(dataRoot, capSlug, 'a/b', new Uint8Array(1))) === 'E_PLUGIN_ASSET_BAD_NAME')

  // ── readPluginCache NOT_FOUND ──
  check('readPluginCache NOT_FOUND',
    codeOf(() => readPluginCache(dataRoot, 'assetgood', 'nope.bin')) === 'E_PLUGIN_ASSET_NOT_FOUND')

  // ── disabled slug on cache write/read DENIED ──
  check('writePluginCache disabled slug DENIED',
    codeOf(() => writePluginCache(dataRoot, 'assetdisabled', 'x.bin', new Uint8Array(1))) === 'E_PLUGIN_ASSET_DENIED')
  check('readPluginCache disabled slug DENIED',
    codeOf(() => readPluginCache(dataRoot, 'assetdisabled', 'x.bin')) === 'E_PLUGIN_ASSET_DENIED')

  // ── deletePluginCache round-trip ──
  const drb = new Uint8Array([1, 2, 3, 4, 5])
  writePluginCache(dataRoot, 'assetgood', 'drt.bin', drb)
  const drtOk = readPluginCache(dataRoot, 'assetgood', 'drt.bin')
  check('delete round-trip pre-read equal',
    Buffer.from(drtOk).equals(Buffer.from(drb)))
  const delRes = deletePluginCache(dataRoot, 'assetgood', 'drt.bin')
  check('deletePluginCache removed>=1 and freedBytes>0',
    delRes.removed >= 1 && delRes.freedBytes > 0)
  check('deletePluginCache then read NOT_FOUND',
    codeOf(() => readPluginCache(dataRoot, 'assetgood', 'drt.bin')) === 'E_PLUGIN_ASSET_NOT_FOUND')

  // ── deletePluginCache chunked (meta + 2 parts) ──
  const meta = new TextEncoder().encode(JSON.stringify({ n: 2, total: 10 }))
  writePluginCache(dataRoot, 'assetgood', 'chunk.bin', meta)
  writePluginCache(dataRoot, 'assetgood', 'chunk.bin.p0', new Uint8Array([7, 8, 9]))
  writePluginCache(dataRoot, 'assetgood', 'chunk.bin.p1', new Uint8Array([1, 2, 3]))
  const chunkRes = deletePluginCache(dataRoot, 'assetgood', 'chunk.bin')
  check('deletePluginCache removes 3 chunked entries (meta + 2 parts)',
    chunkRes.removed === 3)

  // ── deletePluginCache nonexistent name → {removed:0} no throw ──
  const ghost = deletePluginCache(dataRoot, 'assetgood', 'ghost.bin')
  check('deletePluginCache nonexistent {removed:0} no throw',
    codeOf(() => deletePluginCache(dataRoot, 'assetgood', 'ghost.bin')) === null && ghost.removed === 0)

  // ── deletePluginCache BAD_NAME (a/b) ──
  check('deletePluginCache BAD_NAME (a/b)',
    codeOf(() => deletePluginCache(dataRoot, 'assetgood', 'a/b')) === 'E_PLUGIN_ASSET_BAD_NAME')

  // ── deletePluginCache disabled slug DENIED ──
  check('deletePluginCache disabled slug DENIED',
    codeOf(() => deletePluginCache(dataRoot, 'assetdisabled', 'x.bin')) === 'E_PLUGIN_ASSET_DENIED')

  // ── deletePluginCache idempotent (delete twice) ──
  writePluginCache(dataRoot, 'assetgood', 'idem.bin', new Uint8Array([1]))
  const first = deletePluginCache(dataRoot, 'assetgood', 'idem.bin')
  check('deletePluginCache idempotent first removes', first.removed >= 1)
  const second = deletePluginCache(dataRoot, 'assetgood', 'idem.bin')
  check('deletePluginCache idempotent second {removed:0}', second.removed === 0)

  // ── structural: pluginsCacheRoot NOT under pluginsRoot ──
  const proot = pluginsRoot(dataRoot)
  const croot = pluginsCacheRoot(dataRoot)
  check('pluginsCacheRoot not under pluginsRoot (path separation)',
    croot !== proot && !croot.startsWith(proot + sep))

  // ── mediaGate ──
  check('mediaGateAllows(undefined, media) true', mediaGateAllows(undefined, 'media') === true)
  check('mediaGateAllows(dataRoot, notifications) true (status-quo)', mediaGateAllows(dataRoot, 'notifications') === true)
  check('mediaGateAllows(dataRoot, geolocation) true (status-quo)', mediaGateAllows(dataRoot, 'geolocation') === true)
  check('mediaGateAllows(dataRoot, media) false (no media-capable pack)',
    mediaGateAllows(dataRoot, 'media') === false)

  writePack(dataRoot, 'mediapack', { capabilities: { media: true } })
  check('mediaGateAllows(dataRoot, media) true with capabilities.media',
    mediaGateAllows(dataRoot, 'media') === true)

  setPluginDisabledKey(dataRoot, 'mediapack', true)
  check('mediaGateAllows(dataRoot, media) false when pack disabled',
    mediaGateAllows(dataRoot, 'media') === false)

  // corrupt manifest pack — must be skipped (deny, not open)
  const corruptDir = join(dataRoot, 'agent', 'plugins', 'corruptmedia')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'plugin.json'), '{ this is not valid json')
  check('mediaGateAllows(dataRoot, media) false with corrupt-only pack',
    mediaGateAllows(dataRoot, 'media') === false)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

// ── static source assertions: cache meta n cap + lstat guards ──
check('source rejects n > 4096 before building candidates',
  /n\s*>\s*4096/.test(pluginAssetsSrc) &&
    /cache meta n out of range/.test(pluginAssetsSrc))
check('source guards candidate resolution with lstatSync',
  /lstatSync\(candPath\)/.test(pluginAssetsSrc) &&
    /\.isSymbolicLink\(\)/.test(pluginAssetsSrc))

console.log(failed === 0 ? `\nPASSED${warned ? ` (${warned} warn)` : ''}` : `\n${failed} failed${warned ? `, ${warned} warn` : ''}`)
if (failed) process.exit(1)
