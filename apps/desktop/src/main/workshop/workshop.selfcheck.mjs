#!/usr/bin/env node
/**
 * workshop selfcheck — run from worktree root:
 *   node apps/desktop/src/main/workshop/workshop.selfcheck.mjs
 *
 * Imports the REAL steamClient.ts + pluginsStore.ts via Node typeless ESM
 * with the same resolve hook as pluginsStore.selfcheck.mjs. steamClient lazy-
 * requires electron/steamworks.js inside getSteamClient, which this file
 * never calls — no electron, no Steam init, no steamworks.js load here.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (specifier === 'zod') {
      return {
        url: 'data:text/javascript,' + encodeURIComponent("const zf = function(){}; export const z = new Proxy(zf, { get: () => z, apply: () => z })"),
        shortCircuit: true,
      }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.includes('/node_modules/zod/')) {
      return {
        format: 'module',
        source: 'export const z = { object: () => ({}), enum: () => ({}) }',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const {
  STEAM_APP_ID,
  WORKSHOP_TAG_SKILL,
  WORKSHOP_TAG_PLUGIN,
  publishedFileIdToString,
  parsePublishedFileId,
  itemReadyToImport,
} = await import('./steamClient.ts')

const { isSafeSlug } = await import('../pluginsStore.ts')

const {
  publishedMapKey,
  readPublishedMap,
  writePublishedId,
  UGC_VISIBILITY_PUBLIC,
  UGC_VISIBILITY_FRIENDS,
  UGC_VISIBILITY_PRIVATE,
  stageWorkshopPackage,
  validatePreviewPath,
  buildWorkshopTags,
  WORKSHOP_MAX_CONTENT_BYTES,
  stagedContentBytes,
} = await import('./workshopPublish.ts')

const { derivePackageSlug, restoreParkedPluginState, dirSignature, hashPackageDir, readSubscriptions, pollItemReady } =
  await import('./workshopInstall.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── constants ──
check(STEAM_APP_ID === 1416190, `STEAM_APP_ID = 1416190`)
check(WORKSHOP_TAG_SKILL === 'skill', `WORKSHOP_TAG_SKILL = 'skill'`)
check(WORKSHOP_TAG_PLUGIN === 'plugin', `WORKSHOP_TAG_PLUGIN = 'plugin'`)

// ── itemReadyToImport (EItemState bits) ──
check(itemReadyToImport(4) === true, 'itemReadyToImport(4) true (installed)')
check(itemReadyToImport(1 | 4) === true, 'itemReadyToImport(1|4) true (subscribed+installed)')
check(itemReadyToImport(4 | 8) === false, 'itemReadyToImport(4|8) false (needs update)')
check(itemReadyToImport(4 | 16) === false, 'itemReadyToImport(4|16) false (downloading)')
check(itemReadyToImport(4 | 32) === false, 'itemReadyToImport(4|32) false (download pending)')
check(itemReadyToImport(0) === false, 'itemReadyToImport(0) false (none)')
check(itemReadyToImport(8) === false, 'itemReadyToImport(8) false (only needs update)')

// ── published file id stringify / parse ──
const idStr = publishedFileIdToString(14161901234567890n)
check(idStr === '14161901234567890', 'publishedFileIdToString is stable decimal string')
check(parsePublishedFileId(idStr) === 14161901234567890n, 'parsePublishedFileId round-trips')

for (const bad of ['', 'abc', '12.3', '-1']) {
  let threw = false
  try {
    parsePublishedFileId(bad)
  } catch {
    threw = true
  }
  check(threw, `parsePublishedFileId rejects ${JSON.stringify(bad)}`)
}

// ── isSafeSlug (pluginsStore) ──
check(isSafeSlug('my-skill') === true, "isSafeSlug('my-skill') ok")
check(isSafeSlug('MySkill') === false, "isSafeSlug('MySkill') rejected")
check(isSafeSlug('skill_1') === false, "isSafeSlug('skill_1') rejected")
check(isSafeSlug('') === false, "isSafeSlug('') rejected")

// ── published map helpers (no Steam) ──
check(publishedMapKey('skill', 'my-slug') === 'skill:my-slug', 'publishedMapKey skill')
check(publishedMapKey('plugin', 'my-slug') === 'plugin:my-slug', 'publishedMapKey plugin')
check(
  publishedMapKey('skill', 'my-slug') === 'skill:my-slug',
  'skill uploaded with tag plugin still keys as skill:<slug>',
)
check(UGC_VISIBILITY_PUBLIC === 0, 'UGC_VISIBILITY_PUBLIC = 0')
check(UGC_VISIBILITY_FRIENDS === 1, 'UGC_VISIBILITY_FRIENDS = 1')
check(UGC_VISIBILITY_PRIVATE === 2, 'UGC_VISIBILITY_PRIVATE = 2')

const tmpRoot = mkdtempSync(joinPath(tmpdir(), 'workshop-map-'))
try {
  check(Object.keys(readPublishedMap(tmpRoot)).length === 0, 'readPublishedMap missing → {}')
  writePublishedId(tmpRoot, 'skill', 'demo-skill', '1416190999')
  const round = readPublishedMap(tmpRoot)
  check(round['skill:demo-skill'] === '1416190999', 'writePublishedId + readPublishedMap round-trip')
  let badIdThrew = false
  try {
    writePublishedId(tmpRoot, 'skill', 'demo-skill', 'not-digits')
  } catch {
    badIdThrew = true
  }
  check(badIdThrew, 'writePublishedId rejects non-digit itemId')
} finally {
  rmSync(tmpRoot, { recursive: true, force: true })
}

// ── stageWorkshopPackage (no Steam) ──
const pluginSrc = mkdtempSync(joinPath(tmpdir(), 'workshop-stage-src-'))
let staging
let stageError = null
try {
  mkdirSync(pluginSrc, { recursive: true })
  writeFileSync(joinPath(pluginSrc, 'PLUGIN.md'), '---\nname: demo-plug\n---\n', 'utf-8')
  writeFileSync(joinPath(pluginSrc, 'tools.json'), '{}\n', 'utf-8')
  writeFileSync(joinPath(pluginSrc, 'config.json'), 'SECRET=1\n', 'utf-8')
  staging = stageWorkshopPackage('plugin', 'demo-plug', pluginSrc)
  check(
    existsSync(joinPath(staging, 'demo-plug', 'PLUGIN.md')),
    'stage plugin: PLUGIN.md under <tmp>/demo-plug/',
  )
  check(
    !existsSync(joinPath(staging, 'demo-plug', 'config.json')),
    'stage plugin: config.json (secrets) not in staged tree',
  )
  check(
    existsSync(joinPath(staging, 'demo-plug', 'tools.json')),
    'stage plugin: tools.json still staged',
  )
  const children = readdirSync(staging)
  check(
    children.length === 1 && children[0] === 'demo-plug',
    'stage plugin: UGC root has exactly one child named demo-plug',
  )
} catch (err) {
  stageError = err
  console.error('FAIL: stage plugin threw:', err)
  failed++
} finally {
  if (staging) rmSync(staging, { recursive: true, force: true })
  rmSync(pluginSrc, { recursive: true, force: true })
}
check(stageError === null, 'stage plugin: no throw')

const skillSrc = mkdtempSync(joinPath(tmpdir(), 'workshop-stage-src-'))
staging = null
stageError = null
try {
  writeFileSync(joinPath(skillSrc, 'SKILL.md'), '---\nname: my-skill\n---\n', 'utf-8')
  staging = stageWorkshopPackage('skill', 'my-skill', skillSrc)
  check(
    existsSync(joinPath(staging, 'my-skill', 'SKILL.md')),
    'stage skill: SKILL.md under <tmp>/my-skill/',
  )
  const children = readdirSync(staging)
  check(
    children.length === 1 && children[0] === 'my-skill',
    'stage skill: UGC root has exactly one child named my-skill',
  )
} catch (err) {
  stageError = err
  console.error('FAIL: stage skill threw:', err)
  failed++
} finally {
  if (staging) rmSync(staging, { recursive: true, force: true })
  rmSync(skillSrc, { recursive: true, force: true })
}
check(stageError === null, 'stage skill: no throw')

// ── derivePackageSlug: nested child vs Steam numeric root ──
const slugRoot = mkdtempSync(joinPath(tmpdir(), 'workshop-slug-'))
try {
  const steamFolder = joinPath(slugRoot, '1416190123')
  const nested = joinPath(steamFolder, '42')
  mkdirSync(nested, { recursive: true })
  writeFileSync(joinPath(nested, 'SKILL.md'), '---\nname: display-name\n---\n', 'utf-8')
  check(
    derivePackageSlug(nested, steamFolder, 'SKILL.md', true) === '42',
    'derivePackageSlug nested digit slug accepted',
  )
  writeFileSync(joinPath(steamFolder, 'SKILL.md'), '---\nname: my-skill\n---\n', 'utf-8')
  check(
    derivePackageSlug(steamFolder, steamFolder, 'SKILL.md', true) === 'my-skill',
    'derivePackageSlug steam-root digits uses frontmatter',
  )
} finally {
  rmSync(slugRoot, { recursive: true, force: true })
}

// ── restoreParkedPluginState keeps user state across reinstall ──
// config.json = secrets, data/ = the pack's runtime store. A workshop update must
// preserve BOTH or a reinstall silently destroys the user's memory/history.
const reinstallRoot = mkdtempSync(joinPath(tmpdir(), 'workshop-reinstall-'))
try {
  const parked = joinPath(reinstallRoot, 'parked')
  const dest = joinPath(reinstallRoot, 'dest')
  mkdirSync(joinPath(parked, 'data'), { recursive: true })
  mkdirSync(dest, { recursive: true })
  writeFileSync(joinPath(parked, 'config.json'), '{"api-key":"SECRET"}', 'utf-8')
  writeFileSync(joinPath(parked, 'data', 'MEMORY.md'), 'user prefers terse', 'utf-8')
  writeFileSync(joinPath(dest, 'PLUGIN.md'), '---\nname: x\n---\n', 'utf-8')
  restoreParkedPluginState(parked, dest)
  check(
    existsSync(joinPath(dest, 'config.json')) &&
      readFileSync(joinPath(dest, 'config.json'), 'utf-8').includes('SECRET'),
    'restoreParkedPluginState copies parked config.json',
  )
  check(
    existsSync(joinPath(dest, 'data', 'MEMORY.md')) &&
      readFileSync(joinPath(dest, 'data', 'MEMORY.md'), 'utf-8').includes('terse'),
    'restoreParkedPluginState copies the pack data/ store',
  )
} finally {
  rmSync(reinstallRoot, { recursive: true, force: true })
}

const previewRoot = mkdtempSync(joinPath(tmpdir(), 'workshop-preview-'))
try {
  const jpg = joinPath(previewRoot, 'cover.jpg')
  const txt = joinPath(previewRoot, 'notes.txt')
  writeFileSync(jpg, 'x')
  writeFileSync(txt, 'nope')
  check(validatePreviewPath(jpg) === jpg, 'validatePreviewPath accepts jpg')
  check(validatePreviewPath(txt) === null, 'validatePreviewPath rejects txt')
  check(validatePreviewPath(joinPath(previewRoot, 'missing.png')) === null, 'validatePreviewPath rejects missing')
} finally {
  rmSync(previewRoot, { recursive: true, force: true })
}

check(JSON.stringify(buildWorkshopTags('plugin')) === JSON.stringify(['plugin']), 'buildWorkshopTags plugin no extras → [plugin]')
check(JSON.stringify(buildWorkshopTags('skill')) === JSON.stringify(['skill']), 'buildWorkshopTags skill no extras → [skill]')
check(
  JSON.stringify(buildWorkshopTags('plugin', ['skill', 'Skill', ' plugin ', 'foo', 'Bar'])) ===
    JSON.stringify(['plugin', 'foo', 'bar']),
  'buildWorkshopTags plugin strips skill/plugin variants, keeps others lowercased',
)
check(
  JSON.stringify(buildWorkshopTags('skill', ['plugin', ' PLUGIN ', 'hello'])) ===
    JSON.stringify(['skill', 'hello']),
  'buildWorkshopTags skill strips plugin variants',
)

check(WORKSHOP_MAX_CONTENT_BYTES === 1073741824, 'WORKSHOP_MAX_CONTENT_BYTES === 1024**3')

{
  const szRoot = mkdtempSync(joinPath(tmpdir(), 'workshop-bytes-'))
  try {
    writeFileSync(joinPath(szRoot, 'a.txt'), 'abc')
    mkdirSync(joinPath(szRoot, 'sub'), { recursive: true })
    writeFileSync(joinPath(szRoot, 'sub', 'b.txt'), 'hello')
    check(stagedContentBytes(szRoot) === 8, 'stagedContentBytes sums nested files (3+5=8)')
  } finally {
    rmSync(szRoot, { recursive: true, force: true })
  }
}

// ── dirSignature: cheap size+mtime tree signature (no content reads) ──
{
  const sigRoot = mkdtempSync(joinPath(tmpdir(), 'workshop-sig-'))
  try {
    mkdirSync(joinPath(sigRoot, 'sub'), { recursive: true })
    writeFileSync(joinPath(sigRoot, 'SKILL.md'), '---\nname: my-skill\n---\n', 'utf-8')
    writeFileSync(joinPath(sigRoot, 'sub', 'body.txt'), 'hello', 'utf-8')
    // Same file set as hashPackageDir, but sizes/mtimes only. config.json is
    // excluded from BOTH (never staged) — mutating it must not move the sig.
    writeFileSync(joinPath(sigRoot, 'config.json'), '{"secret":1}', 'utf-8')

    const a = dirSignature(sigRoot, 'SKILL.md')
    const b = dirSignature(sigRoot, 'SKILL.md')
    check(a === b && a.length === 40, 'dirSignature stable for identical tree (sha1)')
    check(a !== hashPackageDir(sigRoot, 'SKILL.md'), 'dirSignature differs from content hash')
    check(
      dirSignature(sigRoot, 'plugin.json') !== a,
      'dirSignature binds marker (skill vs plugin)',
    )

    // Second call ignoring config.json mutation: excluded from the file set.
    writeFileSync(joinPath(sigRoot, 'config.json'), '{"secret":123456789}', 'utf-8')
    check(dirSignature(sigRoot, 'SKILL.md') === a, 'dirSignature ignores config.json (same set as hash)')

    // Size change -> sig changes.
    writeFileSync(joinPath(sigRoot, 'sub', 'body.txt'), 'hello world', 'utf-8')
    const afterSize = dirSignature(sigRoot, 'SKILL.md')
    check(afterSize !== a, 'dirSignature changes when a file size changes')

    // Mtime change only -> sig changes.
    const now = new Date()
    utimesSync(joinPath(sigRoot, 'sub', 'body.txt'), now, now)
    check(
      dirSignature(sigRoot, 'SKILL.md') !== afterSize,
      'dirSignature changes when a file mtime changes',
    )
  } finally {
    rmSync(sigRoot, { recursive: true, force: true })
  }
}

// ── pollItemReady: timeout means "still downloading" (null), not a throw ──
// Regression for issue #5: a slow Steam download must not surface as an
// E_WORKSHOP_TIMEOUT install failure when the subscribe already succeeded.
{
  const neverReady = {
    workshop: {
      state: async () => 1 | 16, // subscribed + downloading
      installInfo: async () => ({ folder: '/steam/ws/42' }),
    },
  }
  let threw = false
  let result
  try {
    result = await pollItemReady(neverReady, 1416190123n, {
      deadlineMs: 40,
      intervalMs: 1,
      sleep: async () => {},
    })
  } catch (err) {
    threw = true
    console.error('FAIL: pollItemReady threw on timeout:', err)
    failed++
  }
  check(!threw, 'pollItemReady does not throw when the item never becomes ready')
  check(result === null, 'pollItemReady returns null on timeout (caller reports downloading)')

  let polls = 0
  const eventuallyReady = {
    workshop: {
      state: async () => (++polls >= 3 ? 4 : 16),
      installInfo: async () => ({ folder: '/steam/ws/42' }),
    },
  }
  const ready = await pollItemReady(eventuallyReady, 1416190124n, {
    deadlineMs: 60_000,
    intervalMs: 1,
    sleep: async () => {},
  })
  check(ready?.folder === '/steam/ws/42', 'pollItemReady returns the folder once state is ready')

  const noFolder = {
    workshop: {
      state: async () => 4,
      installInfo: async () => null,
    },
  }
  check(
    (await pollItemReady(noFolder, 1416190125n, { deadlineMs: 40, intervalMs: 1, sleep: async () => {} })) ===
      null,
    'pollItemReady requires a folder (ready state alone is not enough)',
  )
}

// ── readSubscriptions: sig passthrough + legacy {kind,slug} tolerance ──
{
  const subRoot = mkdtempSync(joinPath(tmpdir(), 'workshop-subs-'))
  try {
    mkdirSync(joinPath(subRoot, 'agent'), { recursive: true })
    writeFileSync(
      joinPath(subRoot, 'agent', 'workshop-subscriptions.json'),
      JSON.stringify({
        '1416190111': { kind: 'skill', slug: 'demo-skill', sig: 'deadbeef' },
        '1416190222': { kind: 'plugin', slug: 'demo-plug' },
        '1416190333': { kind: 'skill', slug: 'demo-skill', sig: 42 },
        notAnId: { kind: 'skill', slug: 'demo-skill' },
      }),
      'utf-8',
    )
    const subs = readSubscriptions(subRoot)
    check(subs['1416190111']?.sig === 'deadbeef', 'readSubscriptions passes sig through')
    check(
      subs['1416190111']?.kind === 'skill' && subs['1416190111']?.slug === 'demo-skill',
      'readSubscriptions keeps kind/slug alongside sig',
    )
    check(
      subs['1416190222'] !== undefined && !('sig' in subs['1416190222']),
      'readSubscriptions tolerates legacy {kind,slug} without sig',
    )
    check(!('sig' in (subs['1416190333'] ?? {})), 'readSubscriptions drops non-string sig')
    check(subs['notAnId'] === undefined, 'readSubscriptions skips non-numeric itemId keys')
  } finally {
    rmSync(subRoot, { recursive: true, force: true })
  }
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
