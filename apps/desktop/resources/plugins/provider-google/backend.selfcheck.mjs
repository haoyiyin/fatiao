// provider-google/backend.selfcheck.mjs — the REFERENCE pack's backend contract.
//
// Why: this directory is copy-pasted for the other 14 provider packs (wave 2
// edits DATA only), so the backend has to hold two invariants for every copy:
//
//   1. the sealed-key services forward EXACTLY the args the host expects, and
//      refresh the composer afterwards (a saved key that never reaches the
//      dropdown is indistinguishable from a broken save);
//   2. OAuth services exist IFF provider.json declares `oauth` — an API-key pack
//      must never advertise a login its card does not have, and the two OAuth
//      packs must expose all three.
//
// No framework, no electron: the pack backend is plain ESM with node builtins,
// so it is imported directly with a fake bridge.
//
// Run: node apps/desktop/resources/plugins/provider-google/backend.selfcheck.mjs
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, copyFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKS_DIR = dirname(HERE)
const EXPECTED_ID = 'plugin_provider-google'
// This pack's own DATA, pinned so a copied pack fails by name: the wire
// protocol, the endpoint and the curated model count are exactly what a
// copy-paste from another provider pack gets wrong (and a wrong protocol fails
// at request time, not at load time).
const EXPECTED_API = 'google-generative-ai'
const EXPECTED_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const EXPECTED_MODELS = 10

let passed = 0
const failures = []
function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── fake bridge: records every host call, keeps a fake sealed store ──
function makeBridge() {
  const services = new Map()
  const calls = []
  const state = { hasKey: false, config: {} }
  const host = {
    call: async (name, args) => {
      calls.push({ name, args })
      if (name === 'providerKeyStatus') return { ok: true, value: { hasKey: state.hasKey } }
      if (name === 'saveProviderKey') {
        if (args && args.clear === true) {
          state.hasKey = false
          return { ok: true, value: { saved: false, cleared: true } }
        }
        state.hasKey = true
        return { ok: true, value: { saved: true } }
      }
      if (name === 'getPluginConfig') return state.config
      if (name === 'modelStoreChanged') return { ok: true }
      if (name === 'providerOAuthLogin' || name === 'providerOAuthLogout') {
        return { ok: true, value: { providerId: args && args.providerId } }
      }
      if (name === 'providerOAuthCancel') return { ok: true, value: { cancelled: true } }
      throw new Error('unexpected host call: ' + name)
    },
  }
  const bridge = { registerService: (name, fn) => { services.set(name, fn) }, host }
  return { bridge, services, calls, state }
}

async function loadPack(dir) {
  const mod = await import(pathToFileURL(join(dir, 'backend.js')).href)
  const fake = makeBridge()
  mod.register(fake.bridge)
  const provider = JSON.parse(readFileSync(join(dir, 'provider.json'), 'utf8'))
  return { ...fake, providerId: mod.PROVIDER_PACK_META.providerId, slug: mod.PROVIDER_PACK_META.slug, provider }
}

// ── 1..4: this pack's services ──
const pack = await loadPack(HERE)

// ── 0: this copy's own data, derived or pinned ──
// The id literal is the ONE line a copied pack re-points; if it still names a
// sibling pack the host would write THAT pack's sealed credential.
check('EXPECTED_ID is derived from this directory', EXPECTED_ID === 'plugin_' + basename(HERE), EXPECTED_ID)
check('backend derives the same provider id at load', pack.providerId === EXPECTED_ID, pack.providerId)
check('backend derives the slug from its own directory', pack.slug === basename(HERE), pack.slug)
check('provider.json declares this pack\'s wire protocol', pack.provider.api === EXPECTED_API, String(pack.provider.api))
check(
  'every model resolves to this pack\'s wire protocol',
  pack.provider.models.every((m) => (m.api ?? pack.provider.api) === EXPECTED_API),
  pack.provider.models.map((m) => m.api ?? pack.provider.api).join(','),
)
check('provider.json points at this pack\'s API base', pack.provider.baseUrl === EXPECTED_BASE_URL, String(pack.provider.baseUrl))
check(
  'provider.json uses the sealed-key auth mode',
  pack.provider.auth === 'config-key' && pack.provider.apiKeyConfigKey === 'api-key',
  `${pack.provider.auth}/${pack.provider.apiKeyConfigKey}`,
)
check(
  'provider.json carries this pack\'s curated model count',
  Array.isArray(pack.provider.models) && pack.provider.models.length === EXPECTED_MODELS,
  String(pack.provider.models && pack.provider.models.length),
)
const serviceNames = [...pack.services.keys()].sort()
check(
  'API-key pack registers exactly status/saveKey/clearKey',
  JSON.stringify(serviceNames) === JSON.stringify(['clearKey', 'saveKey', 'status']),
  serviceNames.join(','),
)

const before = await pack.services.get('status')()
check(
  'status reports hasKey:false when the host says so',
  before.ok === true && before.value.hasKey === false && before.value.configured === false,
  JSON.stringify(before),
)
check(
  'status reports the derived provider id + non-OAuth mode',
  before.ok === true && before.value.providerId === EXPECTED_ID && before.value.oauth === false,
  JSON.stringify(before.value),
)

pack.calls.length = 0
const saveRes = await pack.services.get('saveKey')({ apiKey: 'sk-test' })
check('saveKey succeeds', saveRes.ok === true && saveRes.value.saved === true, JSON.stringify(saveRes))
const keyCall = pack.calls.find((c) => c.name === 'saveProviderKey')
check(
  'saveKey forwards exactly {providerId, apiKey} to saveProviderKey',
  !!keyCall && JSON.stringify(keyCall.args) === JSON.stringify({ providerId: EXPECTED_ID, apiKey: 'sk-test' }),
  JSON.stringify(keyCall && keyCall.args),
)
check(
  'saveKey refreshes the composer afterwards (modelStoreChanged)',
  pack.calls.filter((c) => c.name === 'modelStoreChanged').length === 1,
  pack.calls.map((c) => c.name).join(','),
)
check(
  'saveKey calls modelStoreChanged AFTER the store write',
  pack.calls.findIndex((c) => c.name === 'saveProviderKey') <
    pack.calls.findIndex((c) => c.name === 'modelStoreChanged'),
)

const after = await pack.services.get('status')()
check(
  'status reports configured:true after save',
  after.ok === true && after.value.hasKey === true && after.value.configured === true,
  JSON.stringify(after.value),
)

// clearKey — forwards clear:true and refreshes
const pack2 = await loadPack(HERE)
pack2.state.hasKey = true
pack2.calls.length = 0
const clearRes = await pack2.services.get('clearKey')()
check('clearKey succeeds', clearRes.ok === true && clearRes.value.cleared === true, JSON.stringify(clearRes))
const clearCall = pack2.calls.find((c) => c.name === 'saveProviderKey')
check(
  'clearKey forwards exactly {providerId, clear:true}',
  !!clearCall && JSON.stringify(clearCall.args) === JSON.stringify({ providerId: EXPECTED_ID, clear: true }),
  JSON.stringify(clearCall && clearCall.args),
)
check(
  'clearKey refreshes the composer afterwards',
  pack2.calls.filter((c) => c.name === 'modelStoreChanged').length === 1,
)

// empty key is refused BEFORE any host call
const pack3 = await loadPack(HERE)
const emptyRes = await pack3.services.get('saveKey')({ apiKey: '   ' })
check('saveKey("") is refused', emptyRes.ok === false, JSON.stringify(emptyRes))
check('refused saveKey makes no host call at all', pack3.calls.length === 0, pack3.calls.map((c) => c.name).join(','))

// a failing host write must not report success
const pack4 = await loadPack(HERE)
const realCall = pack4.bridge.host.call
pack4.bridge.host.call = async (name, args) => {
  if (name === 'saveProviderKey') return { ok: false, message: 'plugin providers may only write their own key' }
  return realCall(name, args)
}
const refused = await pack4.services.get('saveKey')({ apiKey: 'sk-test' })
check(
  'a refused host write surfaces as ok:false (never a fake success)',
  refused.ok === false && /own key/.test(refused.message || ''),
  JSON.stringify(refused),
)

// ── 5: OAuth services exist IFF provider.json declares `oauth` ──
const OAUTH_SERVICES = ['cancelLogin', 'login', 'logout']
function oauthGateFailure(services, provider) {
  const declared = provider.oauth !== undefined && provider.oauth !== null
  const present = OAUTH_SERVICES.filter((n) => services.has(n))
  if (declared && present.length !== OAUTH_SERVICES.length) {
    return `declares oauth but exposes [${present.join(',') || 'none'}]`
  }
  if (!declared && present.length > 0) {
    return `no oauth in provider.json but exposes [${present.join(',')}]`
  }
  // An adopt-builtin pack (providerId set) speaks for the builtin provider, whose key
  // lives in the builtin's own credential slot. A `saveKey` service could only ever
  // write `plugin_<slug>`, so offering it would advertise a capability that is
  // refused by construction. Adopted packs therefore expose the OAuth trio only.
  const adopted = typeof provider.providerId === 'string' && provider.providerId.length > 0
  const expected = adopted
    ? ['cancelLogin', 'login', 'logout', 'status']
    : declared
      ? ['cancelLogin', 'clearKey', 'login', 'logout', 'saveKey', 'status']
      : ['clearKey', 'saveKey', 'status']
  const actual = [...services.keys()].sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    return `service set [${actual.join(',')}] != [${expected.join(',')}]`
  }
  return null
}

// Lane scoping (drift from the reference pack): the reference scanned every
// sibling `provider-*` directory. Wave 2 runs four lanes CONCURRENTLY, so a
// sibling lane's half-written pack would red this pack's gate — a file this lane
// does not own. Scan this lane's three packs instead; the per-pack assertion
// (OAuth services IFF provider.json.oauth) is unchanged.
const LANE_PACKS = ['provider-anthropic', 'provider-deepseek', 'provider-google']
const providerDirs = LANE_PACKS.filter((name) => {
  try {
    readFileSync(join(PACKS_DIR, name, 'provider.json'))
    return readFileSync(join(PACKS_DIR, name, 'backend.js')).length > 0
  } catch {
    return false
  }
})

check('all three lane packs are present to scan', providerDirs.length === LANE_PACKS.length, providerDirs.join(','))
check('this pack is among the scanned dirs', providerDirs.includes(basename(HERE)), providerDirs.join(','))

const scanned = []
for (const name of providerDirs) {
  const dir = join(PACKS_DIR, name)
  const loaded = await loadPack(dir)
  const failure = oauthGateFailure(loaded.services, loaded.provider)
  scanned.push({ name, oauth: loaded.provider.oauth !== undefined, failure })
  check(`${name}: OAuth services match provider.json.oauth`, failure === null, failure || `oauth=${loaded.provider.oauth !== undefined}`)
}
// The two OAuth packs are shipped by a later wave; this assertion is the one
// that will name them the moment they land with a missing/extra service.
const oauthPacks = scanned.filter((s) => s.oauth).map((s) => s.name)
check(
  'every pack declaring oauth exposes login/logout/cancelLogin',
  scanned.filter((s) => s.oauth).every((s) => s.failure === null),
  oauthPacks.join(',') || 'none yet',
)

// ── negative control: the gate must go red on a pack that always registers OAuth ──
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-provider-google-'))
try {
  const mutant = join(tmp, 'provider-mutant')
  mkdirSync(mutant)
  const src = readFileSync(join(HERE, 'backend.js'), 'utf8')
  const broken = src.replace('if (IS_OAUTH) {', 'if (true) {')
  check('negative control rewrote the oauth gate', broken !== src)
  writeFileSync(join(mutant, 'backend.js'), broken)
  writeFileSync(join(mutant, 'plugin.json'), readFileSync(join(HERE, 'plugin.json')))
  writeFileSync(
    join(mutant, 'provider.json'),
    JSON.stringify({ baseUrl: 'https://api.example.com/v1', auth: 'config-key', apiKeyConfigKey: 'api-key', models: [{ id: 'm', name: 'M' }] }),
  )
  const loaded = await loadPack(mutant)
  const failure = oauthGateFailure(loaded.services, loaded.provider)
  check('gate is RED for a pack without oauth that registers login', failure !== null, failure || 'no failure reported')
  // and copying the real files into a FRESH dir keeps it green (the reference
  // shape itself is clean). A fresh dir matters: ESM caches modules by URL, so
  // rewriting the mutant's backend.js in place would re-import the broken copy.
  const healedDir = join(tmp, 'provider-healed')
  mkdirSync(healedDir)
  copyFileSync(join(HERE, 'plugin.json'), join(healedDir, 'plugin.json'))
  copyFileSync(join(HERE, 'provider.json'), join(healedDir, 'provider.json'))
  copyFileSync(join(HERE, 'backend.js'), join(healedDir, 'backend.js'))
  const healed = await loadPack(healedDir)
  check(
    'gate is GREEN again with the real backend + provider.json',
    oauthGateFailure(healed.services, healed.provider) === null,
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\nprovider-google backend selfcheck: ${passed} passed, ${failures.length} failed`)
for (const f of failures) console.log(`  - ${f}`)
process.exit(failures.length ? 1 : 0)
