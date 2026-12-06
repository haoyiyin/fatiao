// why: #252 moved every APP-GLOBAL destination out of the sidebar and onto the
//      52px bot rail. #263 then removed the sidebar's last two rows as rows: the
//      bot's NAME in the brand header opens its main chat, and the bottom-right
//      footer pencil opened Bot Settings. #271 retired that pencil too: BOTH
//      bot-scoped doors (编辑 / 删除) are now the 3-dot menu sitting right of the
//      bot's name inside `.ft-sidebar-brand`. What is left in the sidebar nav block
//      is the search field — so the rail's workbench order
//      (活动 → 资源库 → 连接器 → 设置) is the only navigation order there is, and it
//      drifted once before (#212), so pin it here — plus "no global skills page",
//      which is a standing decision: a skill belongs to ONE bot, so there is no
//      app-level skills destination.
// #265 — the third stop is the Marketplace: the global Plugins page became the one
//      place that installs BOTH kinds (skills and plugins), so the rail label moved
//      to `nav.marketplace` and the sidebar must not grow a `marketplace` row back.
// #271 — that stop is NAMED 连接器 / Connectors now (it is where a bot's outside
//      world gets wired up, not a shop), and its page splits into 管理 ▸ 市场 with
//      技能 ▸ 插件 under each. The rail label copy and that 2×2 shape are pinned
//      below, because a rename that only touches one of (i18n union, zh dict, en
//      dict, the 7 shipped packs) is exactly the kind of drift this gate exists for.
// #289 — MarketPage gained a third tab strip (Bots) on top of the Connectors page's
//      管理 ▸ 市场 split. The rail stays at 4 stops; the page now has 3 tabs total.
// run: node --import tsx apps/desktop/src/renderer/src/layout/navOrder.selfcheck.mjs
//      FATIAO_NAV_MUT=rail-swap     ... (must exit 1)
//      FATIAO_NAV_MUT=sidebar-swap  ... (must exit 1)
//      FATIAO_NAV_MUT=skills-back   ... (must exit 1)
//      FATIAO_NAV_MUT=label-old     ... (must exit 1)  插件市场 copy sneaks back
//      FATIAO_NAV_MUT=sections-flat ... (must exit 1)  Market loses its 2×2 shape
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const RAIL = join(here, 'BotRail.tsx')
const SIDEBAR = join(here, 'LeftSidebar.tsx')
const PAGE = join(here, '..', 'marketplace', 'MarketplacePage.tsx')
const MARKET_PAGE = join(here, '..', 'marketplace', 'MarketPage.tsx')
const I18N = join(here, '..', 'i18n', 'i18n.ts')
/** Rail workbench order — the app-global segment, bottom to top as rendered. */
const EXPECTED_RAIL = ['activity', 'library', 'marketplace', 'market', 'settings']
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
/** #263/#271 — the bot-scoped doors: the brand entry (main chat) + the brand 3-dot menu. */
let entryText = sidebarSrc.slice(sidebarSrc.indexOf('ft-sidebar-brand"'))
let pageText = readFileSync(PAGE, 'utf8')
let marketPageText = readFileSync(MARKET_PAGE, 'utf8')
let i18nText = readFileSync(I18N, 'utf8')
/** Ordered `globalRow('<view>' …) calls of the rail's workbench segment. */
function railOrder(text) {
  return [...text.matchAll(/globalRow\('([a-z]+)'/g)].map((m) => m[1])
}
/** The zh or en value of one `'<key>': '<value>'` row of a shipped dict. */
function dictValue(src, key, marker) {
  const from = src.indexOf(marker)
  assert.ok(from >= 0, `anchor missing: ${marker}`)
  const m = new RegExp(`'${key.replace(/\./g, '\\.')}': '([^']*)'`).exec(src.slice(from))
  assert.ok(m, `missing value for ${key} after "${marker}"`)
  return m[1]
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
    // Bot Settings before Main Chat: the brand-row order must go red.
    entryText = entryText
      .replaceAll('handleMainChat', '@@MAIN')
      .replaceAll('onOpenBotConfig', 'handleMainChat')
      .replaceAll('@@MAIN', 'onOpenBotConfig')
  } else if (MUT === 'skills-back') {
    // A global skills entry sneaks back onto the rail: the absence check must go red.
    railText += `\n${"{globalRow('skills', 'nav.skills', null)}"}\n`
  } else if (MUT === 'label-old') {
    // The pre-#271 shop copy comes back on the rail label: the copy check must go red.
    i18nText = i18nText.replace('\'nav\.marketplace\': \'连接器\'', '\'nav.marketplace\': \'插件市场\'')
  } else if (MUT === 'sections-flat') {
    // The page drops the 管理/市场 axis and goes back to one flat tab strip: red.
    pageText = pageText.replace(/marketplace\.section\.(manage|market)/g, 'marketplace.tab.skills')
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
check('rail workbench order: 活动 → 资源库 → 连接器 → 设置', () => {
  assert.deepEqual(railOrder(railText), EXPECTED_RAIL)
})
check('#271 the third stop is labelled 连接器 / Connectors on its tooltip', () => {
  // The tooltip copy is `nav.marketplace`: one union key, one zh row, one en row —
  // and the rail may not hardcode its own label instead.
  assert.match(i18nText, /\n {2}\| 'nav\.marketplace'\n/, 'nav.marketplace left the MESSAGE_KEYS union')
  assert.equal(dictValue(i18nText, 'nav.marketplace', 'const zh: Record<MessageKey, string> = {'), '连接器')
  assert.equal(dictValue(i18nText, 'nav.marketplace', 'const en: Record<MessageKey, string> = {'), 'Connectors')
  assert.ok(!/'nav\.marketplace': '插件市场'/.test(i18nText), 'the pre-#271 「插件市场」 copy came back')
  assert.ok(!/'nav\.marketplace': 'Marketplace'/.test(i18nText), 'the pre-#271 "Marketplace" copy came back')
  assert.ok(railText.includes("globalRow('marketplace', 'nav.marketplace'"), 'the rail must keep reading the key')
})
check('#271 the Connectors page is 管理 ▸ 市场，each with 技能 ▸ 插件', () => {
  // Two switches, both real `Segmented` controls, both reading i18n keys.
  const segments = pageText.match(/<Segmented\b/g) ?? []
  assert.equal(segments.length, 1, `expected the Skills/Plugins switch, found ${segments.length}`)
  for (const kind of ['marketplace.tab.skills', 'marketplace.tab.plugins']) {
    assert.ok(pageText.includes(kind), `MarketplacePage lost ${kind}`)
  }
  // …and each cell mounts the ONE panel that owns it, in catalog mode, with the
  // cell's view pinned — skills = installed list, plugins = installed packs.
  assert.match(pageText, /<SkillsPanel\s+catalog/, 'Skills cell must mount SkillsPanel in catalog mode')
  assert.match(pageText, /<PluginsPanel\s+catalog/, 'Plugins cell must mount PluginsPanel in catalog mode')
  assert.match(pageText, /view="skills"/, 'SkillsPanel must have view=skills')
  assert.match(pageText, /view="installed"/, 'PluginsPanel must have view=installed')
})
check('#289 MarketPage has 3-tab Steam Workshop (Skills / Plugins / Bots)', () => {
  // One Segmented for the 3 tabs.
  const segments = marketPageText.match(/<Segmented\b/g) ?? []
  assert.equal(segments.length, 1, `MarketPage expected 1 Segmented, found ${segments.length}`)
  for (const tab of ['marketplace.tab.skills', 'marketplace.tab.plugins', 'marketplace.tab.bots']) {
    assert.ok(marketPageText.includes(tab), `MarketPage lost ${tab}`)
  }
})
check('sidebar nav block has no destination rows left; 主对话 → 机器人设置 live in the brand row', () => {
  assert.ok(!/className=\{\`ft-nav-item/.test(sidebarText), 'a destination row came back into the sidebar nav block')
  assert.ok(!/'nav\.mainChat'/.test(sidebarText), '主对话 is the brand header now, not a nav row')
  assert.ok(!/'nav\.settings'/.test(sidebarText), 'the window Settings page lives on the rail')
  assert.ok(entryText.includes('handleMainChat'), 'main chat entry missing (brand header)')
  assert.ok(entryText.includes('onOpenBotConfig'), 'bot settings entry missing (brand 3-dot menu)')
  assert.ok(entryText.indexOf('handleMainChat') < entryText.indexOf('onOpenBotConfig'), 'main chat must come first')
  // #271 — and the footer pencil that used to be the settings door is GONE.
  assert.ok(!/ft-sidebar-settings-btn/.test(sidebarSrc), 'the bottom-right pencil came back')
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
