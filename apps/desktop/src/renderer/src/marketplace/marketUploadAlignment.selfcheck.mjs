// why: #U3 — the Steam Workshop upload button was in the WRONG place on two of
//      the three Market tabs. `MarketPage` rendered `<WorkshopUploadButton
//      kind="bot">` in the top `.ft-skills-header.ft-market-tabs` row (far right,
//      across from the `Skills | Plugins | Bots` switch), but on the Skills and
//      Plugins tabs it mounted `<SkillsPanel catalog view="workshop">` /
//      `<PluginsPanel catalog view="workshop">`, which dropped their own
//      `<Segmented>` (pinned view) yet KEPT their `.ft-skills-header` bar — a
//      second row whose only flex child was the upload button, i.e. far LEFT of a
//      second bar instead of the far right of the one top bar.
//
//      This gate pins the fix structurally, because it is a LAYOUT contract that
//      no unit test can see (`.ft-skills-header` is
//      `justify-content: space-between`, so "same far-right slot" means "same
//      header row, second flex child"):
//        1. `MarketPage.tsx` paints EXACTLY ONE `.ft-skills-header` row, and it is
//           the `.ft-market-tabs` one.
//        2. That row has exactly one `<Segmented>` and three
//           `<WorkshopUploadButton>`s — kind="skill" | "plugin" | "bot", one per
//           tab branch, every one of them AFTER (right of) the switch — and no
//           upload button anywhere else.
//        3. `MarketPage` hands `hideWorkshopHeader` (and the hoisted refresh key /
//           agreement banner) to BOTH `<SkillsPanel` and `<PluginsPanel`.
//        4. Both panels paint their `.ft-skills-header` only when
//           `hideWorkshopHeader` is not suppressing it on the pinned workshop
//           view, AND still keep that header (with its upload button / create
//           button) for every non-market caller (standalone, Manage, bot config).
//
// run: node apps/desktop/src/renderer/src/marketplace/marketUploadAlignment.selfcheck.mjs
//      FATIAO_MARKET_MUT=upload-left      ... (must exit 1)  a header button moves into the body
//      FATIAO_MARKET_MUT=no-hide-prop     ... (must exit 1)  MarketPage stops telling the panel to stand down
//      FATIAO_MARKET_MUT=panel-header-back ... (must exit 1) a panel paints its second bar again
//      FATIAO_MARKET_MUT=second-row       ... (must exit 1)  MarketPage grows a second header row
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const RENDERER = join(here, '..')
const MARKET_PAGE_PATH = join(here, 'MarketPage.tsx')
const SKILLS_PANEL_PATH = join(RENDERER, 'skills', 'SkillsPanel.tsx')
const PLUGINS_PANEL_PATH = join(RENDERER, 'plugins', 'PluginsPanel.tsx')

const MUT = process.env.FATIAO_MARKET_MUT
if (MUT && !['upload-left', 'no-hide-prop', 'panel-header-back', 'second-row'].includes(MUT)) {
  console.error(`unknown FATIAO_MARKET_MUT=${MUT}`)
  process.exit(2)
}

/** Read a source through the mutation under test (so the negative controls bite). */
function read(path) {
  let src = readFileSync(path, 'utf8')
  if (path === MARKET_PAGE_PATH) {
    if (MUT === 'upload-left') {
      // The pre-#U3 shape: the skills button leaves the top row and lands in the body.
      const m = /[ \t]*<WorkshopUploadButton\s+kind="skill"[\s\S]*?\/>\n/.exec(src)
      assert.ok(m, 'mutation needs a kind="skill" upload button in MarketPage')
      src = src.replace(m[0], '')
      src = src.replace('<div className="ft-market-body">', `${m[0]}<div className="ft-market-body">`)
    } else if (MUT === 'no-hide-prop') {
      src = src.replace(/(<SkillsPanel\n[\s\S]*?)\n\s*hideWorkshopHeader\n/, '$1\n')
    } else if (MUT === 'second-row') {
      // A redundant header bar sneaks back in under the tabs row.
      src = src.replace(
        '<div className="ft-market-body">',
        '<div className="ft-skills-header"><WorkshopUploadButton kind="plugin" items={pluginItems} /></div>\n      <div className="ft-market-body">',
      )
    }
  } else {
    if (MUT === 'panel-header-back') {
      src = src.replace('{suppressWorkshopHeader ? null : (', '{false ? null : (')
    }
    if (MUT === 'no-hide-prop') {
      src = src.replace('const suppressWorkshopHeader = ', 'const suppressWorkshopHeader = false && ')
    }
  }
  return src
}

const marketPage = read(MARKET_PAGE_PATH)
const skillsPanel = read(SKILLS_PANEL_PATH)
const pluginsPanel = read(PLUGINS_PANEL_PATH)

/** The `{ … }` JSX child that starts at `from` (used for the panels' upload span). */
function sliceDiv(src, from) {
  const re = /<div\b|<\/div>/g
  re.lastIndex = from
  let depth = 0
  let m
  while ((m = re.exec(src)) !== null) {
    if (m[0] === '</div>') {
      depth -= 1
      if (depth === 0) return src.slice(from, m.index + m[0].length)
    } else {
      depth += 1
    }
  }
  throw new Error(`unbalanced <div> at offset ${from}`)
}

/** Every `.ft-skills-header` JSX element in a source, as raw text. */
function headerRows(src) {
  const rows = []
  const needle = '<div className="ft-skills-header'
  let at = src.indexOf(needle)
  while (at >= 0) {
    rows.push(sliceDiv(src, at))
    at = src.indexOf(needle, at + needle.length)
  }
  return rows
}

/** The `matchAll` count of a pattern. */
function count(text, re) {
  return [...text.matchAll(re)].length
}

let pass = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`PASS ${name}`)
  } catch (e) {
    failures.push(name)
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── 1. MarketPage: one header row, and it is the tabs row ──────────────────────
const rows = headerRows(marketPage)
check('MarketPage paints exactly ONE .ft-skills-header row (no second bar under the tabs)', () => {
  assert.equal(rows.length, 1, `expected 1 .ft-skills-header row, found ${rows.length}`)
  assert.ok(
    rows[0].startsWith('<div className="ft-skills-header ft-market-tabs">'),
    'the single row must be the .ft-market-tabs row shared by all three tabs',
  )
})

const header = rows[0] ?? ''

// ── 2. The upload slot: three kinds, one per tab, all right of the switch ──────
check('the top row keeps its ONE <Segmented> (Skills | Plugins | Bots)', () => {
  assert.equal(count(header, /<Segmented\b/g), 1, `expected 1 <Segmented>, found ${count(header, /<Segmented\b/g)}`)
  for (const key of ['marketplace.tab.skills', 'marketplace.tab.plugins', 'marketplace.tab.bots']) {
    assert.ok(header.includes(key), `top row lost the ${key} option`)
  }
})

check('the far-right slot renders <WorkshopUploadButton> for ALL THREE kinds', () => {
  assert.equal(
    count(header, /<WorkshopUploadButton\b/g),
    3,
    `expected 3 <WorkshopUploadButton>, found ${count(header, /<WorkshopUploadButton\b/g)}`,
  )
  for (const kind of ['skill', 'plugin', 'bot']) {
    assert.equal(
      count(header, new RegExp(`<WorkshopUploadButton\\s+kind="${kind}"`, 'g')),
      1,
      `the top row must hold exactly one kind="${kind}" upload button`,
    )
  }
})

check('the upload slot is the RIGHT sibling of the switch, inside the same row', () => {
  const segAt = header.indexOf('<Segmented')
  assert.ok(segAt >= 0, 'no <Segmented> in the row')
  const segEnd = header.indexOf('/>', segAt) + 2
  const buttons = [...header.matchAll(/<WorkshopUploadButton\b/g)].map((m) => m.index)
  assert.equal(buttons.length, 3, 'expected three upload buttons')
  for (const at of buttons) {
    assert.ok(at > segEnd, 'an upload button renders BEFORE the switch — that is the left-hand slot again')
  }
})

check('one button per tab branch: skills → plugin → bot, no shared duplicate', () => {
  const at = (kind) => header.search(new RegExp(`<WorkshopUploadButton\\s+kind="${kind}"`))
  assert.ok(at('skill') < at('plugin'), 'the skill button must sit in the first branch, before the plugin one')
  assert.ok(at('plugin') < at('bot'), 'the plugin button must precede the bot branch')
  for (const branch of ["tab === 'skills'", "tab === 'plugins'"]) {
    assert.ok(header.includes(branch), `the upload slot lost its ${branch} branch`)
  }
})

check('every hoisted upload button is wired (onUploaded + onNeedAgreement)', () => {
  assert.ok(count(header, /onUploaded=/g) >= 3, 'a hoisted upload button lost onUploaded')
  assert.ok(count(header, /onNeedAgreement=/g) >= 3, 'a hoisted upload button lost onNeedAgreement')
})

check('no upload button survives OUTSIDE the top row (the second bar is gone)', () => {
  const outside = count(marketPage, /<WorkshopUploadButton\b/g) - count(header, /<WorkshopUploadButton\b/g)
  assert.equal(outside, 0, `${outside} upload button(s) render outside the .ft-market-tabs row`)
})

check('the picker is fed the real local rows, with the panels’ own catalog calls', () => {
  assert.ok(marketPage.includes('skillsList({ catalog: true })'), 'MarketPage must list skills via skillsList({ catalog: true })')
  assert.ok(marketPage.includes('pluginsList({})'), 'MarketPage must list plugins with the same pluginsList({}) call PluginsPanel makes')
  for (const state of ['skillItems', 'pluginItems', 'bots.map(']) {
    assert.ok(header.includes(`items={${state}`) || header.includes(`items={${state.split('(')[0]}?.`), `the ${state} picker source is not wired to items=`)
  }
})

// ── 3. MarketPage hands the hoisted contract to BOTH panels ────────────────────
function jsxElement(src, tag) {
  // `<Tag\n` — the rendered element, not a `<Tag …>` mention inside a doc comment.
  const at = src.search(new RegExp(`<${tag}\\n`))
  assert.ok(at >= 0, `<${tag}> not rendered by MarketPage`)
  const end = src.indexOf('/>', at)
  assert.ok(end > at, `<${tag}> has no self-closing tag`)
  return src.slice(at, end)
}

for (const tag of ['SkillsPanel', 'PluginsPanel']) {
  check(`MarketPage passes the hoisted header contract to <${tag}>`, () => {
    const el = jsxElement(marketPage, tag)
    assert.match(el, /\n\s*hideWorkshopHeader\b/, `<${tag}> must be told the upload button is hoisted`)
    assert.match(el, /\n\s*externalWorkshopRefreshKey=\{refreshKey\}/, `<${tag}> must get the page's refresh key`)
    assert.match(
      el,
      /\n\s*externalAgreement=\{\{ needed: agreementNeeded, url: agreementUrl \}\}/,
      `<${tag}> must get the page's agreement banner state`,
    )
    assert.match(el, /\n\s*onExternalAgreementHandled=/, `<${tag}> must be able to dismiss the page's banner`)
    assert.match(el, /\n\s*view="workshop"/, `<${tag}> must stay pinned to the workshop shelf here`)
    assert.match(el, /\n\s*catalog\b/, `<${tag}> must stay in catalog mode here`)
  })
}

check('switching tabs disarms the previous tab’s agreement banner', () => {
  const onChange = /onChange=\{\(v\) => \{([\s\S]*?)\}\}/.exec(marketPage)
  assert.ok(onChange, 'the market <Segmented> lost its onChange')
  assert.match(onChange[1], /setTab\(v as MarketTab\)/, 'the switch must still set the tab')
  assert.match(onChange[1], /setAgreementNeeded\(false\)/, 'switching tabs must clear agreementNeeded')
})

// ── 4. Panels: suppress the bar for the market, keep it for everyone else ──────
const PANELS = [
  {
    tag: 'SkillsPanel',
    label: 'SkillsPanel.tsx',
    src: skillsPanel,
    viewFlag: "view === 'workshop'",
    uploadKind: 'skill',
  },
  {
    tag: 'PluginsPanel',
    label: 'PluginsPanel.tsx',
    src: pluginsPanel,
    viewFlag: "activeTab === 'workshop'",
    uploadKind: 'plugin',
  },
]

for (const panel of PANELS) {
  const panelRows = headerRows(panel.src)

  check(`${panel.tag} keeps exactly one .ft-skills-header for non-market callers`, () => {
    assert.equal(panelRows.length, 1, `expected 1 .ft-skills-header, found ${panelRows.length}`)
    assert.ok(
      panelRows[0].includes(`<WorkshopUploadButton`) && panelRows[0].includes(`kind="${panel.uploadKind}"`),
      `${panel.tag} lost its own upload button — the non-market path must keep it`,
    )
  })

  check(`${panel.tag} gates that header on hideWorkshopHeader && the pinned workshop view`, () => {
    // The suppression flag: opt-IN (`=== true`) and coupled to the pinned workshop view.
    assert.match(
      panel.src,
      /const suppressWorkshopHeader = hideWorkshopHeader === true && \w+ === 'workshop'/,
      `${panel.tag} must compute hideWorkshopHeader === true && <view> === 'workshop'`,
    )
    assert.ok(panel.src.includes(panel.viewFlag), `${panel.tag} must test ${panel.viewFlag}`)
    // …and the ONLY header row is inside that conditional: `{flag ? null : (<div …`.
    const at = panel.src.indexOf('<div className="ft-skills-header')
    assert.ok(at > 0, `${panel.tag} header row missing`)
    const before = panel.src.slice(Math.max(0, at - 80), at)
    assert.match(
      before,
      /\{suppressWorkshopHeader\s*\?\s*null\s*:\s*\(\s*$/,
      `${panel.tag} must render its header only when the market page is NOT hoisting it`,
    )
  })

  check(`${panel.tag} has an OPTIONAL hideWorkshopHeader prop (old call sites unchanged)`, () => {
    assert.match(panel.src, /\n\s*hideWorkshopHeader\?: boolean\b/, 'hideWorkshopHeader must be optional')
    assert.match(
      panel.src,
      /\n\s*hideWorkshopHeader = false,/,
      'hideWorkshopHeader must default to false so an omitted prop keeps the header',
    )
  })

  check(`${panel.tag} feeds the shelf the combined refresh key and the merged banner`, () => {
    assert.ok(
      panel.src.includes('workshopRefreshKey + (externalWorkshopRefreshKey ?? 0)'),
      'the shelf refresh key must add the hoisted one to the local one',
    )
    const list = /<WorkshopList\b[\s\S]*?\/>/.exec(panel.src)
    assert.ok(list, `${panel.tag} lost its <WorkshopList>`)
    assert.match(list[0], /refreshKey=\{shelfRefreshKey\}/, 'the shelf must read the combined refresh key')
    assert.ok(
      panel.src.includes('externalAgreement?.needed ? externalAgreement : workshopAgreement'),
      'the hoisted banner must win over the local one',
    )
    assert.match(list[0], /agreementNeeded=\{agreement\.needed\}/, 'the shelf must read the merged banner')
    assert.match(list[0], /agreementUrl=\{agreement\.url\}/, 'the shelf must read the merged banner URL')
    assert.match(list[0], /onAgreementHandled=\{handleAgreementHandled\}/, 'the shelf must clear both banner owners')
    assert.ok(
      panel.src.includes('onExternalAgreementHandled?.()'),
      'dismissing the banner must reach the hoisting caller',
    )
  })
}

const failed = failures.length
console.log(`\n${pass} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
