#!/usr/bin/env node
// channelBrands.selfcheck — the merged Feishu / Lark channel pack lock.
//
// feishu-channel and lark-channel used to be ONE implementation shipped twice
// with a per-pack service pin. They are now ONE pack: each BOT carries a brand
// (`feishu` | `lark`), `brands.js` is the only place the services are named, and
// every request host is derived per bot. This file replaces
// channelTwinPacks.selfcheck.mjs (deleted) and locks:
//
//   (a) no `lark-channel` directory and no surviving reference to it anywhere in
//       the repo or the host code;
//   (b) the two service hosts appear ONLY in brands.js (docs/comments and test
//       fixtures excluded);
//   (c) normalizeBrand semantics (incl. unknown / missing / mixed case);
//   (d) per-brand session-id prefixes (existing rooms keep their prefix);
//   (e) bots.js brand round-trip incl. mask rules and pre-merge records;
//   (f) every module that used to import PACK_BRAND / PACK_BASE_URL now resolves
//       hosts per bot (source-level guard: no PACK_BRAND/PACK_BASE_URL left).
//
// Run: node apps/desktop/scripts/channelBrands.selfcheck.mjs

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const PACKS_DIR = join(REPO, 'apps', 'desktop', 'resources', 'plugins')
const PACK = join(PACKS_DIR, 'feishu-channel')
const SELF = fileURLToPath(import.meta.url)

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

// ── (a) the twin directory + all references are gone ─────────────────────────

ok(!statSync(join(PACKS_DIR, 'lark-channel'), { throwIfNoEntry: false }), 'no lark-channel directory in resources/plugins')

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
      if (file === SELF) continue // this lock names the twin on purpose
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

// ── (b) hosts live only in brands.js ──────────────────────────────────────────

{
  const HOSTS = [/open\.feishu\.cn/, /open\.larksuite\.com/, /accounts\.feishu\.cn/, /accounts\.larksuite\.com/]
  const offenders = []
  for (const file of walk(PACK, ['.js'])) {
    const rel = file.slice(PACK.length + 1)
    if (rel === 'brands.js') continue
    const src = stripComments(readFileSync(file, 'utf8'))
    for (const re of HOSTS) {
      if (re.test(src)) offenders.push(`${rel} (${re})`)
    }
  }
  ok(offenders.length === 0, `service hosts must live only in brands.js:\n    ${offenders.join('\n    ')}`)
  const brands = read('brands.js')
  for (const host of ['https://open.feishu.cn', 'https://open.larksuite.com', 'https://accounts.feishu.cn', 'https://accounts.larksuite.com']) {
    ok(brands.includes(host), `brands.js declares ${host}`)
  }
}

// ── (c) normalizeBrand + brandHosts semantics ─────────────────────────────────

const brandsMod = await import(pathToFileURL(join(PACK, 'brands.js')).href)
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

// ── (d) per-brand session prefixes ────────────────────────────────────────────

{
  const sm = await import(pathToFileURL(join(PACK, 'sessionmap.js')).href)
  const room = 'bot-1|chat:oc_shared'
  const feishu = sm.sessionIdForPeer(room)
  const lark = sm.sessionIdForPeer(room, 'lark')
  const unknown = sm.sessionIdForPeer(room, 'wechat')
  ok(/^plugin_sess_feishu_[0-9a-f]{16}$/.test(feishu), `default prefix is feishu (${feishu})`)
  ok(/^plugin_sess_lark_[0-9a-f]{16}$/.test(lark), `brand lark prefix is lark (${lark})`)
  ok(unknown === feishu, 'unknown brand reads as the feishu prefix')
  ok(feishu.slice('plugin_sess_feishu_'.length) === lark.slice('plugin_sess_lark_'.length), 'the hash is brand-independent')
}

// ── (e) bots.js brand round-trip + mask rules ─────────────────────────────────

{
  const bots = await import(pathToFileURL(join(PACK, 'bots.js')).href)
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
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
    writeFileSync(
      join(dir, 'bots.json'),
      JSON.stringify({ version: 1, bots: [{ ...bots.getBot(dir, 'b-lark'), brand: undefined }] }),
      'utf8',
    )
    ok(bots.listPublicBots(dir)[0].brand === 'feishu', 'a pre-merge record reads as feishu')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── (f) host resolution is per bot; no PACK_* constants survive ───────────────

for (const rel of ['backend.js', 'inbound.js', 'pi-extension.js', 'protocol.js', 'ui/client.js']) {
  const src = read(rel)
  ok(!/PACK_BRAND|PACK_BASE_URL|FEISHU_BASE_URL|LARK_BASE_URL/.test(src), `${rel}: old pack-level service constants must be gone`)
}
ok(read('backend.js').includes('brandHosts(bot.brand)'), 'backend derives the host from the bot brand')
ok(read('inbound.js').includes('brandHosts(bot.brand)'), 'inbound derives the host from the bot brand')
ok(read('pi-extension.js').includes('brandHosts(bot.brand)'), 'pi-extension derives the host from the bot brand')
ok(read('pair.js').includes("brandHosts('feishu').accountsBase"), 'pair begin host comes from brands.js')
ok(read('pair.js').includes("brandHosts('lark').accountsBase"), 'pair switch host comes from brands.js')
ok(read('ui/client.js').includes("call('pairStart', { brand })"), 'the scan flow passes the selected brand')
ok(read('ui/client.js').includes("brand: form.brand === 'lark' ? 'lark' : 'feishu'"), 'the manual flow saves the selected brand')
// The merged pack names itself per locale: Chinese readers get the domestic
// name, every other locale the international one (the host resolves the rest).
{
  const manifest = JSON.parse(read('plugin.json'))
  ok(manifest.name === '飞书渠道', 'zh name is the domestic one')
  ok(manifest.nameEn === 'Lark Channel', 'en name is the international one')
  ok(!/飞书\s*\/\s*Lark|Feishu\s*\/\s*Lark/.test(read('plugin.json')), 'no merged "X / Y" product name is left')
}
{
  const options = JSON.parse(read('options.json'))
  ok(!options.options.some((o) => o.key === 'baseUrl'), 'options.json no longer exposes a service address')
  const progress = options.options.find((o) => o.key === 'replyProgress')
  ok(progress && progress.default === 'verbose', 'replyProgress defaults to verbose')
}
{
  const counts = { js: 0 }
  for (const f of walk(PACK, ['.js'])) counts.js++
  ok(counts.js >= 13, `the pack still ships its modules (${counts.js} js files)`)
}

console.log(`channelBrands: ${passed} passed, ${failed} failed`)
for (const f of fails) console.log('  FAIL ' + f)
process.exit(failed === 0 ? 0 : 1)
