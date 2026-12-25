#!/usr/bin/env node
// channelUiConsistency.selfcheck — the channel seam after the `agents` pack died.
//
// #251 folded the three channel adapters into the host (`src/main/bots/channels/`)
// and deleted the pack. The cross-channel gate that used to police the pack's
// single `ui/client.js` now polices the opposite: there must be NO pack UI and NO
// pack metadata left, the desktop renders channels itself, and the packaged
// single-file build still ships every adapter.
//
//   1. no channel pack, no `agents` pack: `resources/plugins/<id>` must not exist,
//      and nothing under `bots/channels/` may be a plugin (`plugin.json`,
//      `backend.js`, `ui/client.js` would re-open the retired pack path);
//   2. `staticChannels.ts` statically imports all three adapters — the packaged
//      main is ONE rollup file with no `channels/` tree on disk, so a missing
//      static import = three channels silently absent from the build;
//   3. `SHIPPED_CHANNEL_IDS` === `manager.SHIPPED_CHANNELS` === the directories,
//      so the build, the manager and the disk cannot drift;
//   4. one QR vocabulary: the wire is `qr:{size,rows}`, the channels root owns the
//      single `qr.js`, and no adapter builds a data: URL;
//   5. PORT A legality: `RENDERER_CHANNEL_METHODS` is the only method surface the
//      renderer can reach, and the preload cannot name a method directly.
//
// Fully offline: source text + two module imports; nothing renders, nothing connects.
//
// Run: node apps/desktop/src/main/channelUiConsistency.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..', '..')
const REPO = resolve(DESKTOP, '..', '..')
const PACKS = join(DESKTOP, 'resources', 'plugins')
const CHANNELS = join(HERE, 'bots', 'channels')
const CHANNEL_IDS = ['qq', 'telegram', 'wechat']

let pass = 0
let fail = 0
const failures = []
function ok(cond, name, detail) {
  if (cond) {
    pass += 1
    console.log(`ok - ${name}`)
    return
  }
  fail += 1
  failures.push(name)
  console.error(`FAIL - ${name}${detail ? `: ${detail}` : ''}`)
}
const read = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

// ── (1) no pack survives ────────────────────────────────────────────────────

for (const id of [...CHANNEL_IDS, 'feishu', 'signal', 'agents', 'agent-bot']) {
  ok(!existsSync(join(PACKS, id)), `resources/plugins/${id} must not exist`)
}
ok(!existsSync(join(CHANNELS, 'signal')), 'the removed signal adapter directory must not exist')
for (const banned of ['plugin.json', 'backend.js', 'ui', 'locales.json']) {
  ok(!existsSync(join(CHANNELS, banned)), `bots/channels/${banned} must not exist (no pack metadata)`)
}
for (const id of CHANNEL_IDS) {
  ok(!existsSync(join(CHANNELS, id, 'plugin.json')), `${id}: no plugin.json`)
  ok(!existsSync(join(CHANNELS, id, 'ui')), `${id}: no ui/ dir`)
}

// ── (2) the packaged build still ships three adapters ───────────────────────

{
  const statics = stripComments(read(join(CHANNELS, 'staticChannels.ts')))
  ok(statics !== '', 'staticChannels.ts must exist')
  for (const id of CHANNEL_IDS) {
    ok(
      new RegExp(`from '\\./${id}/index\\.js'`).test(statics),
      `staticChannels.ts must import ./${id}/index.js (the packaged bundle has no channels/ tree)`,
    )
  }
  ok(/export const STATIC_CHANNELS/.test(statics), 'staticChannels.ts exports STATIC_CHANNELS')
  ok(/export const SHIPPED_CHANNEL_IDS/.test(statics), 'staticChannels.ts exports SHIPPED_CHANNEL_IDS')
  // No eager adapter code at module scope: `staticChannels` only imports.
  ok(!/createRuntime\s*\(/.test(statics), 'staticChannels.ts must not create a runtime at import time')
}

// ── (3) three lists, one truth ──────────────────────────────────────────────

{
  const manager = await import(pathToFileURL(join(CHANNELS, 'manager.ts')).href)
  const statics = await import(pathToFileURL(join(CHANNELS, 'staticChannels.ts')).href)
  const disk = readdirSync(CHANNELS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(CHANNELS, name, 'index.js')))
    .sort()
  ok(
    JSON.stringify(disk) === JSON.stringify(CHANNEL_IDS),
    'the channel directories are exactly the three shipped ids',
    disk.join(', '),
  )
  ok(
    JSON.stringify([...manager.SHIPPED_CHANNELS]) === JSON.stringify(CHANNEL_IDS),
    'manager.SHIPPED_CHANNELS must equal the shipped set',
    [...manager.SHIPPED_CHANNELS].join(', '),
  )
  ok(
    JSON.stringify([...statics.SHIPPED_CHANNEL_IDS]) === JSON.stringify(CHANNEL_IDS),
    'SHIPPED_CHANNEL_IDS must equal the shipped set',
    [...statics.SHIPPED_CHANNEL_IDS].join(', '),
  )
  ok(
    Object.keys(statics.STATIC_CHANNELS).sort().join(',') === CHANNEL_IDS.join(','),
    'STATIC_CHANNELS must carry exactly the three module namespaces',
  )
  for (const id of CHANNEL_IDS) {
    const mod = statics.STATIC_CHANNELS[id]
    ok(typeof mod?.createRuntime === 'function', `${id}: the static module exposes createRuntime`)
    ok(typeof mod?.label?.zh === 'string' && typeof mod?.label?.en === 'string', `${id}: static label is bilingual`)
  }
}

// ── (4) one QR vocabulary ───────────────────────────────────────────────────

{
  const qr = await import(pathToFileURL(join(CHANNELS, 'qr.js')).href)
  const art = qr.qrMatrixText('https://example.test/pair')
  ok(
    art && typeof art === 'object' && Array.isArray(art.rows) && Number.isInteger(art.size),
    'the QR wire is {size, rows}',
    typeof art,
  )
  ok(art.rows.length === art.size, 'every QR row is present')
  ok(art.rows.every((row) => typeof row === 'string'), 'QR rows are strings (no data: URL, no HTML)')
  const copies = []
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), next)
      else if (entry.name === 'qr.js') copies.push(next)
    }
  }
  walk(CHANNELS, '')
  ok(copies.length === 1 && copies[0] === 'qr.js', 'exactly one qr.js, at the channels root', copies.join(', '))
}

// ── (5) the renderer method surface is an allowlist ─────────────────────────

{
  const manager = await import(pathToFileURL(join(CHANNELS, 'manager.ts')).href)
  const methods = manager.RENDERER_CHANNEL_METHODS
  ok(Array.isArray(methods) && methods.length > 0, 'RENDERER_CHANNEL_METHODS must be a non-empty list')
  ok(!methods.includes('botsAddAll'), 'the allowlist lists real methods only')
  ok(manager.isRendererChannelMethod('status') === true, 'a listed method passes')
  ok(manager.isRendererChannelMethod('__proto__') === false, 'an unlisted method is refused')
  ok(manager.isRendererChannelMethod('constructor') === false, 'the allowlist is not a prototype lookup')
  ok(manager.isRendererChannelMethod('botsAddAll') === false, 'botsAddAll is not a real adapter method')
  ok(manager.isRendererChannelMethod('toString') === false, 'Object.prototype names are refused')

  // Every real PORT A method declared by the three shipped adapters must be
  // reachable; a missing one turns the matching UI button into a refusal.
  const expectedMethods = [
    'status',
    'config',
    'globalGet',
    'globalSet',
    'allowlistText',
    'botsList',
    'botsAdd',
    'botsUpdate',
    'botsRemove',
    'botsSetEnabled',
    'botsReconnect',
    'botsAllowPeer',
    'botsVerify',
    'pairStart',
    'pairPoll',
    'pairCancel',
    'pairingResult',
    'loginStart',
    'logout',
    'openLoginUrl',
    'openBotFather',
    'openPlatform',
    'sync',
    'drainOutbox',
  ]
  const missingExpected = expectedMethods.filter((name) => !methods.includes(name))
  ok(missingExpected.length === 0, 'every required adapter PORT A method is allowlisted', missingExpected.join(', '))
  ok(!methods.includes('runtimeInstall') && !methods.includes('runtimeDelete'), 'removed signal runtime methods are not allowlisted')
  const discovered = new Set()
  for (const id of CHANNEL_IDS) {
    const source = read(join(CHANNELS, id, 'index.js'))
    const start = source.indexOf('const services = {')
    ok(start >= 0, `${id}: services map must exist`)
    const end = source.indexOf('\n  }', start)
    const block = source.slice(start, end < 0 ? undefined : end)
    const names = [...block.matchAll(/^\s{2,6}(?:'([^']+)'|([a-zA-Z][a-zA-Z0-9_]*))\s*:/gm)].map((m) => m[1] ?? m[2])
    ok(names.length > 0, `${id}: services map must declare methods`)
    for (const name of names) {
      discovered.add(name)
      ok(manager.isRendererChannelMethod(name) === true, `${id}: service '${name}' is allowlisted`)
    }
  }
  ok(discovered.size >= expectedMethods.length, 'adapter services cover the required method set')

  // The two guards live next to the allowlist, in ONE place (manager.ts).
  const managerSrc = stripComments(read(join(CHANNELS, 'manager.ts')))
  ok(/if \(!isRendererChannelMethod\(method\)\) throw/.test(managerSrc), 'callChannelService refuses an unlisted method')
  ok(/return sanitize\(result\)/.test(managerSrc), 'callChannelService sanitizes every reply')
  ok(/runtime\.service\(str\(method\)/.test(managerSrc), 'the adapter is reached through one call site')
  ok(/SAFE_METADATA_KEYS/.test(managerSrc) && /'hasToken'/.test(managerSrc) && /'tokenHint'/.test(managerSrc), 'sanitize keeps safe metadata keys')
  const ipc = stripComments(read(join(CHANNELS, 'ipc.ts')))
  ok(/callChannelService\(/.test(ipc), 'the IPC handler goes through callChannelService (no second path)')
  ok(!/runtime\.service\(/.test(ipc), 'the IPC handler must not call an adapter directly')
  ok(/hostRequire:\s*async \(id\)/.test(ipc) && /id === 'electron'/.test(ipc) && /\{ shell \}/.test(ipc), 'hostRequire exposes electron.shell for openExternal services')
  ok(/channels:changed/.test(ipc), 'channel mutations broadcast channels:changed')
  ok(/MUTATING_CHANNEL_METHODS/.test(ipc) && /'botsUpdate'/.test(ipc) && /'pairCancel'/.test(ipc), 'mutating service methods are broadcast')
  ok(!/'runtimeInstall'|'runtimeDelete'/.test(ipc), 'removed signal runtime methods are not mutating/broadcast')
  const preload = read(join(DESKTOP, 'src', 'preload', 'index.ts'))
  ok(/channels:\s*\{/.test(preload), 'preload exposes a `channels` block')
  ok(/channels:changed/.test(preload) && /onChanged:/.test(preload), 'preload exposes channels.onChanged on channels:changed')
  ok(
    !/RENDERER_CHANNEL_METHODS/.test(preload),
    'the preload must not mirror the method list (a drift would look allowed)',
  )
}

console.log(`\nchannelUiConsistency: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.error('failed checks:')
  for (const name of failures) console.error(`  - ${name}`)
}
process.exit(fail === 0 ? 0 : 1)
