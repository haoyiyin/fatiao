#!/usr/bin/env node
// channelBrands.selfcheck — shipped channel catalog lock after removing Feishu/Lark.
//
// The host ships exactly three channel adapters now (`qq`, `telegram`, `wechat`).
// The Feishu/Lark twin and the Signal adapter are gone. This file locks:
//
//   (a) the old standalone pack directories AND the removed `feishu/` adapter
//       directory no longer exist;
//   (b) no Feishu/Lark service host or `lark-channel` reference survives in
//       source / scripts / resources (this file excepted);
//   (c) staticChannels / manager / sessiontitle / CONTRACT no longer carry
//       feishu/lark entries;
//   (d) registry discovery finds exactly the three adapters, id === directory;
//   (e) session ids come from one producer (`sessionmap-core.js`,
//       `plugin_sess_bot_`) and every room key embeds the channel, so two
//       channels never collide.
//
// Run: node --import tsx apps/desktop/scripts/channelBrands.selfcheck.mjs

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const PACKS_DIR = join(REPO, 'apps', 'desktop', 'resources', 'plugins')
// #251: the `agents` pack is gone; its adapters are host code. Same guards, new home.
const PACK = join(REPO, 'apps', 'desktop', 'src', 'main', 'bots', 'channels')
const SELF = fileURLToPath(import.meta.url)
const CHANNEL_IDS = ['qq', 'telegram', 'wechat']

const OLD_PACKS = ['wechat-channel', 'telegram-channel', 'qq-channel', 'feishu-channel', 'signal-channel', 'lark-channel']

let passed = 0
let failed = 0
const fails = []
function ok(cond, name) {
  if (cond) passed++
  else {
    failed++
    fails.push(name)
  }
}

const read = (rel) => {
  try {
    return readFileSync(join(PACK, rel), 'utf8')
  } catch {
    return ''
  }
}
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** Files under a root with the given extensions, skipping node_modules/out/dist. */
function walk(dir, exts, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'out' || name.startsWith('dist') || name === '.git') continue
    const abs = join(dir, name)
    let st
    try {
      st = statSync(abs)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(abs, exts, out)
    else if (exts.some((e) => name.endsWith(e))) out.push(abs)
  }
  return out
}

// ── (a) the old packs + the removed feishu adapter are gone ────────────────

for (const slug of OLD_PACKS) {
  ok(!statSync(join(PACKS_DIR, slug), { throwIfNoEntry: false }), `no ${slug} directory in resources/plugins`)
}
ok(!existsSync(join(PACK, 'feishu')), 'the removed feishu adapter directory must not exist')
ok(!existsSync(join(PACK, 'signal')), 'the removed signal adapter directory must not exist')

{
  const roots = [
    join(REPO, 'apps', 'desktop', 'src'),
    join(REPO, 'apps', 'desktop', 'scripts'),
    join(REPO, 'apps', 'desktop', 'resources', 'plugins'),
    join(REPO, 'apps', 'desktop', 'resources', 'workshop'),
    join(REPO, 'apps', 'desktop', 'resources', 'skills'),
    join(REPO, 'packages'),
  ]
  const offenders = []
  for (const root of roots) {
    for (const file of walk(root, ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.json'])) {
      if (file === SELF) continue // this lock names the deleted twin on purpose
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      if (text.includes('lark-channel')) offenders.push(file.replace(REPO + '/', ''))
    }
  }
  ok(offenders.length === 0, `references to the deleted twin survive:\n    ${offenders.join('\n    ')}`)
}

// ── (b) no Feishu/Lark service hosts survive ───────────────────────────────

{
  const HOSTS = [/open\.feishu\.cn/, /open\.larksuite\.com/, /accounts\.feishu\.cn/, /accounts\.larksuite\.com/]
  const offenders = []
  for (const file of walk(PACK, ['.js'])) {
    const rel = file.slice(PACK.length + 1)
    if (rel.endsWith('.selfcheck.mjs')) continue
    const src = stripComments(readFileSync(file, 'utf8'))
    for (const re of HOSTS) {
      if (re.test(src)) offenders.push(`${rel} (${re})`)
    }
  }
  ok(offenders.length === 0, `Feishu/Lark service hosts must be gone:\n    ${offenders.join('\n    ')}`)
}

// ── (c) static lists / labels / contract carry only the three channels ──────

{
  for (const rel of ['staticChannels.ts', 'manager.ts', 'sessiontitle.js', 'channelset.js', 'CONTRACT.md']) {
    const src = read(rel)
    ok(src !== '', `${rel} must exist`)
    ok(!/feishu|\blark\b/i.test(src), `${rel} must not mention feishu/lark`)
  }
  const statics = read('staticChannels.ts')
  for (const id of CHANNEL_IDS) {
    ok(new RegExp(`from '\\./${id}/index\\.js'`).test(statics), `staticChannels.ts imports ./${id}/index.js`)
  }
  ok(!/\.\/feishu\/index\.js/.test(statics), 'staticChannels.ts must not import the removed feishu adapter')
}

// ── (d) registry discovery finds exactly the three adapters ─────────────────

{
  const { discoverChannels } = await import(pathToFileURL(join(PACK, 'registry.js')).href)
  const modules = await discoverChannels(PACK, { log: () => {} })
  ok(
    JSON.stringify([...modules.keys()].sort()) === JSON.stringify(CHANNEL_IDS),
    `discovered channels must be ${CHANNEL_IDS.join(', ')}`,
  )
  for (const [id, mod] of modules) {
    ok(mod.id === id, `${id}: module id must equal the directory`)
    ok(typeof mod.createRuntime === 'function', `${id}: createRuntime missing`)
    ok(mod.label && typeof mod.label.zh === 'string' && typeof mod.label.en === 'string', `${id}: bilingual label missing`)
  }
}

// ── (e) one session-id producer, channel-scoped room keys ────────────────────

{
  const core = read('sessionmap-core.js')
  ok(/plugin_sess_bot_\$\{hash\.slice\(0, 16\)\}/.test(core), 'sessionmap-core derives plugin_sess_bot_<hash>')
  ok(
    /return \[str\(botId\), str\(channel\), str\(accountId\), str\(peerKey\)\]\.join\('\|'\)/.test(core),
    'the room key embeds bot + channel + account + peer',
  )
  {
    const { roomKeyFor } = await import(pathToFileURL(join(PACK, 'sessionmap-core.js')).href)
    ok(roomKeyFor('a1', 'telegram', 'a1', 'peer') === ['a1', 'telegram', 'a1', 'peer'].join('|'), 'room keys are byte-identical to the pack-era spelling')
  }
  const offenders = []
  for (const file of walk(PACK, ['.js'])) {
    if (file.endsWith('.selfcheck.mjs')) continue
    const rel = file.slice(PACK.length + 1)
    if (rel === 'sessionmap-core.js') continue
    const src = stripComments(readFileSync(file, 'utf8'))
    if (/plugin_sess_(?!bot_)/.test(src)) offenders.push(rel)
  }
  ok(offenders.length === 0, `no file may build an old per-channel session prefix:\n    ${offenders.join('\n    ')}`)

  const { newSessionId, roomKeyFor } = await import(pathToFileURL(join(PACK, 'sessionmap-core.js')).href)
  const ids = new Set()
  for (const channel of CHANNEL_IDS) {
    ids.add(newSessionId(roomKeyFor('a1', channel, 'b1', 'peer')))
  }
  ok(ids.size === CHANNEL_IDS.length, 'the same peer yields three different session ids (one per channel)')
  ok(/^plugin_sess_bot_[0-9a-f]{16}$/.test(newSessionId('a1|telegram|b1|peer')), 'session ids use the new single prefix')
}

// Keep one disposable temp fixture to prove temp-dir handling stays healthy.
{
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-channel-catalog-'))
  try {
    ok(existsSync(dir), 'temp fixture directory exists')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log(`channelBrands: ${passed} passed, ${failed} failed`)
for (const f of fails) console.log('  FAIL ' + f)
process.exit(failed === 0 ? 0 : 1)
