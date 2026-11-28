#!/usr/bin/env node
// channelBrands.selfcheck — the agents pack's Feishu / Lark brand lock.
//
// The five standalone channel packs are gone: `agents` serves every channel
// from `channels/<id>/`, and the Feishu/Lark twins are ONE channel that carries
// a per-BOT brand (`feishu` | `lark`). `feishu/brands.js` is the only
// place the two services are named; every request host is derived per bot. This
// file locks:
//
//   (a) none of the old pack directories exist and no source file still names
//       `lark-channel` (or any `*-channel` pack directory);
//   (b) the two service hosts appear ONLY in feishu/brands.js;
//   (c) normalizeBrand / brandHosts semantics (unknown / missing / mixed case);
//   (d) bots.js per-bot brand round-trip + mask rules + pre-merge records;
//   (e) no pack-level service constants survive; the UI carries the brand radio
//       and passes the selected brand into the scan-to-create flow;
//   (f) session ids come from one producer (`sessionmap-core.js`, `plugin_sess_bot_`)
//       and every room key embeds the channel, so two channels never collide.
//
// Run: node apps/desktop/scripts/channelBrands.selfcheck.mjs

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const PACKS_DIR = join(REPO, 'apps', 'desktop', 'resources', 'plugins')
// #251: the `agents` pack is gone; its adapters are host code. Same guards, new home.
const PACK = join(REPO, 'apps', 'desktop', 'src', 'main', 'bots', 'channels')
const FEISHU = join(PACK, 'feishu')
const SELF = fileURLToPath(import.meta.url)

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

const read = (rel) => readFileSync(join(PACK, rel), 'utf8')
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

// ── (a) the five old packs + the lark twin are gone, and unreferenced ────────

for (const slug of OLD_PACKS) {
  ok(!statSync(join(PACKS_DIR, slug), { throwIfNoEntry: false }), `no ${slug} directory in resources/plugins`)
}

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

// ── (b) hosts live only in feishu/brands.js ─────────────────────────

{
  const HOSTS = [/open\.feishu\.cn/, /open\.larksuite\.com/, /accounts\.feishu\.cn/, /accounts\.larksuite\.com/]
  const offenders = []
  for (const file of walk(PACK, ['.js'])) {
    const rel = file.slice(PACK.length + 1)
    if (rel === 'feishu/brands.js') continue
    if (rel.endsWith('.selfcheck.mjs')) continue
    const src = stripComments(readFileSync(file, 'utf8'))
    for (const re of HOSTS) {
      if (re.test(src)) offenders.push(`${rel} (${re})`)
    }
  }
  ok(offenders.length === 0, `service hosts must live only in feishu/brands.js:\n    ${offenders.join('\n    ')}`)
  const brands = read('feishu/brands.js')
  for (const host of ['https://open.feishu.cn', 'https://open.larksuite.com', 'https://accounts.feishu.cn', 'https://accounts.larksuite.com']) {
    ok(brands.includes(host), `brands.js declares ${host}`)
  }
}

// ── (c) normalizeBrand + brandHosts semantics ─────────────────────────────────

const brandsMod = await import(pathToFileURL(join(FEISHU, 'brands.js')).href)
const { DEFAULT_BRAND, BRAND_IDS, normalizeBrand, brandHosts, consoleUrl, qrPageUrl } = brandsMod

ok(DEFAULT_BRAND === 'feishu', 'default brand is feishu')
ok(JSON.stringify([...BRAND_IDS]) === JSON.stringify(['feishu', 'lark']), 'both brands are declared')
for (const [input, expected] of [
  ['feishu', 'feishu'],
  ['lark', 'lark'],
  ['LARK', 'lark'],
  ['  Lark  ', 'lark'],
  ['wechat', 'feishu'],
  ['', 'feishu'],
  [null, 'feishu'],
  [undefined, 'feishu'],
  [42, 'feishu'],
  [{}, 'feishu'],
]) {
  ok(normalizeBrand(input) === expected, `normalizeBrand(${JSON.stringify(input)}) === ${expected}`)
}
ok(brandHosts('lark').apiBase === 'https://open.larksuite.com', 'lark apiBase')
ok(brandHosts('feishu').apiBase === 'https://open.feishu.cn', 'feishu apiBase')
ok(brandHosts('junk').id === 'feishu', 'unknown brand resolves to feishu hosts')
ok(consoleUrl('lark').startsWith('https://open.larksuite.com/'), 'lark console URL')
ok(qrPageUrl('lark', 'uc-1') === 'https://open.larksuite.com/page/cli?user_code=uc-1', 'lark QR fallback page')
ok(qrPageUrl('feishu', 'a b') === 'https://open.feishu.cn/page/cli?user_code=a%20b', 'user code is URL-encoded')

// ── (d) bots.js brand round-trip + mask rules ────────────────────────────────

{
  const bots = await import(pathToFileURL(join(FEISHU, 'bots.js')).href)
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-brand-lock-'))
  try {
    const added = bots.addBot(dir, { id: 'b-lark', label: 'L', appId: 'cli_l', appSecret: 's', brand: 'lark' })
    ok(added.brand === 'lark', 'addBot stores the explicit brand')
    ok(bots.publicBot(added).brand === 'lark', 'publicBot exposes the brand')
    ok(!JSON.stringify(bots.publicBot(added)).includes('"s"'), 'publicBot still masks the secret')
    bots.updateBot(dir, 'b-lark', { appSecret: bots.SECRET_MASK })
    ok(bots.getBot(dir, 'b-lark').secret.appSecret === 's', 'a mask patch keeps the stored secret')
    ok(bots.getBot(dir, 'b-lark').brand === 'lark', 'a mask patch keeps the brand')
    bots.updateBot(dir, 'b-lark', { brand: 'wechat' })
    ok(bots.getBot(dir, 'b-lark').brand === 'feishu', 'unknown brand writes as feishu')
    // A pre-merge record (no brand field) reads as the default brand.
    writeFileSync(join(dir, 'bots.json'), JSON.stringify({ version: 1, bots: [{ ...bots.getBot(dir, 'b-lark'), brand: undefined }] }), 'utf8')
    ok(bots.listPublicBots(dir)[0].brand === 'feishu', 'a pre-merge record reads as feishu')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── (e) host resolution is per bot; no pack-level constants survive ──────────

for (const rel of ['feishu/index.js', 'feishu/inbound.js', 'feishu/hooks.js', 'feishu/outbound.js']) {
  const src = read(rel)
  ok(!/PACK_BRAND|PACK_BASE_URL|FEISHU_BASE_URL|LARK_BASE_URL/.test(src), `${rel}: old pack-level service constants must be gone`)
}
ok(read('feishu/index.js').includes('brandHosts(bot.brand)'), 'the runtime derives the host from the bot brand')
ok(read('feishu/inbound.js').includes('brandHosts(bot.brand)'), 'inbound derives the host from the bot brand')
ok(read('feishu/hooks.js').includes('brandHosts(bot.brand)'), 'hooks derive the host from the bot brand')
ok(read('feishu/pair.js').includes("brandHosts('feishu').accountsBase"), 'pair begin host comes from brands.js')
ok(read('feishu/pair.js').includes("brandHosts('lark').accountsBase"), 'pair switch host comes from brands.js')
{
  // #251: the pack's `ui/client.js` is gone (the six`settings.tab`/`shell.nav.item` seats
  // and the whole pairing page were pack UI). What remains testable is that the
  // pair SERVICE still accepts and persists a brand, which is the contract the UI
  // used to drive — asserted on the adapter source instead of on deleted JSX.
  const pair = read('feishu/pair.js')
  ok(/brand/.test(pair), 'feishu/pair.js still carries the brand switch')
  const idx = read('feishu/index.js')
  ok(/'pairStart'|pairStart\s*:/.test(idx), 'feishu runtime still serves pairStart')
  ok(/normalizeBrand/.test(idx + pair), 'the brand is normalized through brands.js, not accepted raw')
}

// ── (f) one session-id producer, channel-scoped room keys ────────────────────

{
  const core = read('sessionmap-core.js')
  ok(/plugin_sess_bot_\$\{hash\.slice\(0, 16\)\}/.test(core), 'sessionmap-core derives plugin_sess_bot_<hash>')
  ok(
    /return \[str\(botId\), str\(channel\), str\(accountId\), str\(peerKey\)\]\.join\('\|'\)/.test(core),
    'the room key embeds bot + channel + account + peer',
  )
  // #251 byte-compat: the pack called them agentId/botId, the host calls them
  // botId/accountId — SAME four segments, SAME order, SAME separator, so a
  // migrated agent's room keys (and therefore its session ids) do not change.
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
  for (const channel of ['wechat', 'telegram', 'qq', 'feishu', 'signal']) {
    ids.add(newSessionId(roomKeyFor('a1', channel, 'b1', 'peer')))
  }
  ok(ids.size === 5, 'the same peer yields five different session ids (one per channel)')
  ok(/^plugin_sess_bot_[0-9a-f]{16}$/.test(newSessionId('a1|telegram|b1|peer')), 'session ids use the new single prefix')
}

console.log(`channelBrands: ${passed} passed, ${failed} failed`)
for (const f of fails) console.log('  FAIL ' + f)
process.exit(failed === 0 ? 0 : 1)
