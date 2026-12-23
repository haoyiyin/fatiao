#!/usr/bin/env node
/**
 * familyDecl selfcheck — run:
 *   node apps/desktop/src/main/tools/familyDecl.selfcheck.mjs
 *
 * Locks the four factory packs' tools.json declarations so later slices that
 * replace the static host tool lists with these declarations cannot silently
 * drift. Fail-closed: prints PASS/FAIL per check and exits 1 if any FAIL.
 *
 * Plain node ESM — fs + path only, no TS imports.
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
// .../apps/desktop/src/main/tools -> 3 up = .../apps/desktop ; packs live at
// .../apps/desktop/resources/plugins/<slug>/tools.json
const PACKS_ROOT = join(here, '../../../resources/plugins')
const PLUGINS_DIR = PACKS_ROOT

let failed = 0
function check(label, cond) {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}`)
  }
}

const TOOL_RISKS = new Set(['none', 'mutate', 'input', 'network'])

// Canonical name snapshot — the lock. Derived from the packs' current
// tools.json at snapshot time. Per pack: exact, order-insensitive set equality.
const PACKS = [
  {
    slug: 'windows',
    expected: [
      'mouse.moveTo', 'mouse.moveR', 'mouse.leftClick', 'mouse.rightClick',
      'mouse.middleClick', 'mouse.leftDown', 'mouse.leftUp', 'mouse.rightDown',
      'mouse.rightUp', 'mouse.wheelUp', 'mouse.wheelDown', 'mouse.doubleClick',
      'key.press', 'key.down', 'key.up', 'key.getState', 'key.sendText',
      'vision.capture', 'vision.getColor', 'vision.findPic', 'vision.findColor',
      'vision.cmpColor', 'vision.clickPic',
      'window.find', 'window.bind', 'window.unbind', 'window.isBind',
      'window.getTitle', 'window.getClientRect', 'window.getMousePointWindow',
      'window.getState', 'window.setState', 'window.setPos', 'window.setSize',
      'window.setClientSize', 'window.setTitle', 'window.setTransparent',
      'window.clickClient',
    ],
  },
  { slug: 'file', expected: ['file.search', 'file.grep'] },
  {
    slug: 'browser',
    expected: [
      'browser.open', 'browser.read', 'browser.dom', 'browser.screenshot', 'browser.getState',
      'browser.back', 'browser.forward', 'browser.reload', 'browser.close', 'browser.click',
      'browser.type', 'browser.fillCredential', 'browser.listSiteTools', 'browser.callSiteTool',
    ],
  },
  { slug: 'web', expected: ['web.fetch', 'web.search'] },
]

// Family namespace each declaration's tool names must belong to (mirrors
// familyTools.toFamilyDecls' FAMILY_NAMESPACE gate), keyed by the declaring dir.
const FAMILY_NS_RE = {
  windows: /^(?:mouse|key|vision|window)\./,
  file: /^file\./,
  browser: /^browser\./,
  web: /^web\./,
}

// Load each pack -> { tools: [...], byName: Map(name -> entry) }.
const loaded = {}
for (const pack of PACKS) {
  if (!existsSync(join(PLUGINS_DIR, pack.slug))) continue
  const file = join(pack.root ?? PACKS_ROOT, pack.slug, 'tools.json')
  let data = null
  try {
    data = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    check(`${pack.slug}: tools.json parses as JSON`, false)
    continue
  }
  const tools = data && Array.isArray(data.tools) ? data.tools : null
  check(`${pack.slug}: tools.json is {tools:[...]} non-empty array`,
    tools !== null && tools.length > 0)
  if (!tools) continue

  const byName = new Map()
  let shapeOk = true
  for (const entry of tools) {
    if (!entry || typeof entry !== 'object') {
      shapeOk = false
      continue
    }
    const nameOk = typeof entry.name === 'string' && entry.name.length > 0
    const descOk = typeof entry.description === 'string' && entry.description.trim().length > 0
    const kindOk = entry.kind === 'desktop'
    const targetOk = entry.target === entry.name
    const riskOk = TOOL_RISKS.has(entry.risk)
    const paramsOk = entry.parameters
      && typeof entry.parameters === 'object'
      && entry.parameters.type === 'object'
    if (!(nameOk && descOk && kindOk && targetOk && riskOk && paramsOk)) {
      shapeOk = false
      check(`${pack.slug}/${entry?.name ?? '<entry>'}: shape (name/desc/kind/target/risk/params)`, false)
      byName.set(entry && typeof entry.name === 'string' ? entry.name : `<bad:${tools.indexOf(entry)}>`, entry)
      continue
    }
    byName.set(entry.name, entry)
  }
  check(`${pack.slug}: all entries well-formed`, shapeOk)
  loaded[pack.slug] = byName

  // Name must belong to this pack's family namespace (mirrors familyTools).
  const nsBad = [...byName.keys()].filter((n) => !n.startsWith('<bad:') && !FAMILY_NS_RE[pack.slug].test(n))
  check(`${pack.slug}: all names match family namespace (${FAMILY_NS_RE[pack.slug]})`, nsBad.length === 0)
  if (nsBad.length) console.log(`      outside-namespace: ${nsBad.join(', ')}`)

  // Exact set equality: no extra, no missing.
  const actual = [...byName.keys()].sort()
  const expected = [...pack.expected].sort()
  const extra = actual.filter((n) => !pack.expected.includes(n))
  const missing = expected.filter((n) => !byName.has(n))
  check(`${pack.slug}: name set matches snapshot (${expected.length} names; extra=${extra.length} missing=${missing.length})`,
    extra.length === 0 && missing.length === 0)
  if (extra.length) console.log(`      extra: ${extra.join(', ')}`)
  if (missing.length) console.log(`      missing: ${missing.join(', ')}`)
}

// ── risk mapping spot checks ──
function riskOf(slug, name) {
  return loaded[slug] && loaded[slug].has(name) ? loaded[slug].get(name).risk : undefined
}

// windows
if (loaded.windows) {
  const win = loaded.windows || new Map()
  const winMouse = [...win.keys()].filter((n) => n.startsWith('mouse.'))
  check('windows: all mouse.* risk input',
    winMouse.length === 12 && winMouse.every((n) => riskOf('windows', n) === 'input'))
  const winKey = [...win.keys()].filter((n) => n.startsWith('key.'))
  check('windows: all key.* risk input',
    winKey.length === 5 && winKey.every((n) => riskOf('windows', n) === 'input'))
  const winVision = [...win.keys()].filter((n) => n.startsWith('vision.'))
  check('windows: vision.* risk mutate except vision.clickPic input',
    winVision.length === 6
    && winVision.every((n) => (n === 'vision.clickPic' ? riskOf('windows', n) === 'input' : riskOf('windows', n) === 'mutate')))
  check('windows: window.clickClient risk input', riskOf('windows', 'window.clickClient') === 'input')
  check('windows: sound tools no longer declared by the windows pack',
    riskOf('windows', 'system.beep') === undefined && riskOf('windows', 'system.playSound') === undefined)
}

// file
check('file: all risk none', ['file.search', 'file.grep'].every((n) => riskOf('file', n) === 'none'))
// clipboard retired with the clipboard pack (removed 2026-09-29): nothing may
// re-declare the family without also re-owning the clipboard capability. The
// host executors are gone too (familyTools no longer loads them).
check('no pack declares clipboard.* tools (clipboard pack removed)',
  Object.values(loaded).every((m) => ![...m.keys()].some((n) => n.startsWith('clipboard.'))))
// system.* retired with the notify pack (removed 2026-09-24): nothing may
// re-declare the family without also re-owning the systemNotify capability. The
// host executors are gone too (familyTools no longer loads them).
check('no pack declares system.* tools (notify pack removed)',
  Object.values(loaded).every((m) => ![...m.keys()].some((n) => n.startsWith('system.'))))
// This lane deleted the shared host executor file outright; the two guards above
// plus this existence check are the falsifiable form of the retirement decision.
check('host executor clipboardNotifyTools.ts is deleted',
  !existsSync(join(here, 'clipboardNotifyTools.ts')))

// browser
check('browser: open/read/screenshot/getState/listSiteTools risk network',
  ['browser.open', 'browser.read', 'browser.dom', 'browser.screenshot', 'browser.getState', 'browser.listSiteTools']
    .every((n) => riskOf('browser', n) === 'network'))
check('browser: back/forward/reload/close/click/type/fillCredential/callSiteTool risk input',
  ['browser.back', 'browser.forward', 'browser.reload', 'browser.close', 'browser.click', 'browser.type', 'browser.fillCredential', 'browser.callSiteTool']
    .every((n) => riskOf('browser', n) === 'input'))
// browser.close (issue #152) is the pack's only close capability: it must stay a
// risk:input desktop declaration with an optional tabId and no extra properties,
// and the host executor for it must be declared as browser.close.
{
  const closeDecl = loaded.browser && loaded.browser.get('browser.close')
  check('browser.close declared as desktop target=browser.close risk input',
    !!closeDecl && closeDecl.kind === 'desktop' && closeDecl.target === 'browser.close' && closeDecl.risk === 'input')
  const props = closeDecl && closeDecl.parameters && closeDecl.parameters.properties
  check('browser.close parameters: only optional tabId, no additional properties',
    !!props
    && Array.isArray(closeDecl.parameters.required) === false
    && Object.keys(props).join(',') === 'tabId'
    && props.tabId.type === 'string'
    && closeDecl.parameters.additionalProperties === false)
}

// web
if (loaded.web) {
  check('web: both risk network',
    ['web.fetch', 'web.search'].every((n) => riskOf('web', n) === 'network'))
}

// deck retired with the slides skill (removed 2026-09-30): nothing may
// re-declare deck.* without also re-owning the family capability. The host deck
// executor and the skill are both gone.
check('no pack declares deck.* tools (slides skill removed)',
  Object.values(loaded).every((m) => ![...m.keys()].some((n) => n.startsWith('deck.'))))

// deck family deleted from the registration layer too (not just the packs):
// familyTools.ts must have no skill-owned family dir, no deck branch and no
// deck namespace, and routineAllowlist must carry no deck.py whitelist.
{
  const familyTools = readFileSync(join(here, 'familyTools.ts'), 'utf8')
  check('familyTools.ts has no SKILL_FAMILY_DIRS (deck family path deleted)',
    !familyTools.includes('SKILL_FAMILY_DIRS'))
  check('familyTools.ts has no deck family cap', !/['"]deck['"]/.test(familyTools))
  check('familyTools.ts does not import a deck executor', !familyTools.includes('deckTools'))

  const routine = readFileSync(join(here, '..', 'agent', 'routineAllowlist.ts'), 'utf8')
  check('routineAllowlist.ts carries no deck reference', !/deck/i.test(routine))
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
if (failed) process.exit(1)
