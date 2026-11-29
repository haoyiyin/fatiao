// why: #252 moved every APP-GLOBAL destination out of the sidebar and onto the
//      52px bot rail. #263 then removed the sidebar's last two rows as rows: the
//      bot's NAME in the brand header opens its main chat, and the bottom-right
//      footer button (pencil) opens Bot Settings. What is left in the sidebar nav
//      block is the search field — so the rail's workbench order (活动 → 资源库 →
//      插件市场 → 设置) is the only navigation order there is, and it drifted once
//      before (#212), so pin it here — plus "no global skills page", which is a
//      standing decision: a skill belongs to ONE bot, so there is no app-level
//      skills destination.
// #265 — the third stop is the Marketplace: the global Plugins page became the one
//      place that installs BOTH kinds (skills and plugins), so the rail label moved
//      to `nav.marketplace` and the sidebar must not grow a `marketplace` row back.
// run: node --import tsx apps/desktop/src/renderer/src/layout/navOrder.selfcheck.mjs
//      FATIAO_NAV_MUT=rail-swap    ... (must exit 1)
//      FATIAO_NAV_MUT=sidebar-swap ... (must exit 1)
//      FATIAO_NAV_MUT=skills-back  ... (must exit 1)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const RAIL = join(here, 'BotRail.tsx')
const SIDEBAR = join(here, 'LeftSidebar.tsx')

/** Rail workbench order — the app-global segment, bottom to top as rendered. */
const EXPECTED_RAIL = ['activity', 'library', 'marketplace', 'settings']

function slice(src, from, to) {
  const a = src.indexOf(from)
  assert.ok(a >= 0, `anchor missing: ${from}`)
  const b = src.indexOf(to, a)
  assert.ok(b > a, `anchor missing after "${from}": ${to}`)
  return src.slice(a, b)
}

let railText = slice(readFileSync(RAIL, 'utf8'), 'ft-rail-seg--global', 'ft-rail-footer')
const sidebarSrc = readFileSync(SIDEBAR, 'utf8')
let sidebarText = slice(sidebarSrc, '<div className="ft-sidebar-nav">', 'ft-sidebar-list-header')
/** #263 — the two bot-scoped destinations, now a header entry and a footer button. */
let entryText = sidebarSrc.slice(sidebarSrc.indexOf('ft-sidebar-brand"'))

/** Ordered `globalRow('<view>' …)` calls of the rail's workbench segment. */
function railOrder(text) {
  return [...text.matchAll(/globalRow\('([a-z]+)'/g)].map((m) => m[1])
}

const MUT = process.env.FATIAO_NAV_MUT
if (MUT) {
  if (MUT === 'rail-swap') {
    // Swap two neighbouring global entries: order must go red.
    const [x, y] = railOrder(railText)
    assert.ok(x && y, 'need two rail entries to swap')
    railText = railText
      .replaceAll(`globalRow('${x}'`, `globalRow('@@${x}'`)
      .replaceAll(`globalRow('${y}'`, `globalRow('${x}'`)
      .replaceAll(`globalRow('@@${x}'`, `globalRow('${y}'`)
  } else if (MUT === 'sidebar-swap') {
    // Bot Settings before Main Chat: the entry order must go red.
    entryText = entryText
      .replaceAll('handleMainChat', '@@MAIN')
      .replaceAll('onOpenBotConfig', 'handleMainChat')
      .replaceAll('@@MAIN', 'onOpenBotConfig')
  } else if (MUT === 'skills-back') {
    // A global skills entry sneaks back onto the rail: the absence check must go red.
    railText += `\n${"{globalRow('skills', 'nav.skills', null)}"}\n`
  } else {
    assert.ok(false, `unknown FATIAO_NAV_MUT=${MUT}`)
  }
}

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (e) {
    fail++
    console.log(`FAIL ${name}: ${e.message}`)
  }
}

check('rail workbench order: 活动 → 资源库 → 插件市场 → 设置', () => {
  assert.deepEqual(railOrder(railText), EXPECTED_RAIL)
})

check('sidebar nav block has no destination rows left; 主对话 → 机器人设置 survive as brand entry → footer button', () => {
  assert.ok(!/className=\{\`ft-nav-item/.test(sidebarText), 'a destination row came back into the sidebar nav block')
  assert.ok(!/'nav\.mainChat'/.test(sidebarText), '主对话 is the brand header now, not a nav row')
  assert.ok(!/'nav\.settings'/.test(sidebarText), 'the window Settings page lives on the rail')
  assert.ok(entryText.includes('handleMainChat'), 'main chat entry missing (brand header)')
  assert.ok(entryText.includes('onOpenBotConfig'), 'bot settings entry missing (footer button)')
  assert.ok(entryText.indexOf('handleMainChat') < entryText.indexOf('onOpenBotConfig'), 'main chat must come first')
  for (const gone of ['activity', 'library', 'marketplace', 'plugins', 'skills', 'ideas']) {
    assert.ok(!sidebarText.includes(`'${gone}'`), `${gone} must live on the rail, not in the sidebar nav`)
  }
})

check('no app-global skills destination exists (skills are per bot)', () => {
  assert.ok(!railOrder(railText).includes('skills'), 'rail grew a skills entry')
  assert.ok(!/'nav\.skills'/.test(railText), 'rail renders nav.skills')
  assert.ok(!sidebarText.includes("'skills'"), 'sidebar routes to a skills view')
  const appShell = readFileSync(join(here, 'AppShell.tsx'), 'utf8')
  assert.ok(!/mainView === 'skills'/.test(appShell), "AppShell still renders a 'skills' main view")
  assert.ok(!/SkillsPanel/.test(appShell), 'AppShell still mounts the global SkillsPanel')
})

check('the removed Ideas row stays absent from both columns', () => {
  const rail = readFileSync(RAIL, 'utf8')
  assert.ok(!/'nav\.ideas'/.test(rail), 'rail renders nav.ideas')
  assert.ok(!/onMainViewChange\('ideas'\)/.test(rail), 'rail routes to ideas')
  const sidebar = readFileSync(SIDEBAR, 'utf8')
  assert.ok(!/'nav\.ideas'/.test(sidebar), 'sidebar renders nav.ideas')
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
