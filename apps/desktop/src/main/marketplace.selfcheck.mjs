#!/usr/bin/env node
/**
 * marketplace selfcheck (#265) -- run:
 *   node --import tsx apps/desktop/src/main/marketplace.selfcheck.mjs
 *
 * #265 replaced the app-global Plugins page with a Marketplace that installs
 * BOTH kinds (skills and plugins) from ONE shared catalog, and pushed the on/off
 * switch down to a single bot. That split puts "delete" (the catalog, one page)
 * and "toggle" (one bot, many pages) in different places, and the dangerous half
 * is the toggle: bot A flipping a pack must never move bot B's row, and a bot
 * page must never offer the delete that empties the catalog for everyone.
 *
 * What this pins:
 *   A. rail order -- Activity / Library / Marketplace, no standalone Plugins page
 *      (`MainView` dropped `plugins`, gained `marketplace`);
 *   B. `MarketplacePage` exposes BOTH tabs -- Skills and Plugins -- in `catalog`
 *      mode (it is the one place that installs/uninstalls);
 *   C. `BotConfigView` has the `Plugins` tab beside `Skills`, mounts both panels
 *      BOT-SCOPED (`botId`, never `catalog`), and the bot-scoped panels hide the
 *      delete action for catalog items while keeping the enable/disable toggle;
 *   D. per-bot isolation with the real `pluginsStore`: A off / B on, B off / A on,
 *      the catalog-level (`default`, no bot id) row untouched, and the writes
 *      land in `disabled-bots.json` (slug -> [botIds]), not `disabled.json`;
 *   E. the same for SKILLS (`skillsStore`): toggling a catalog skill for A leaves
 *      B's copy on, `marketplace` stays true while off (so the bot page keeps
 *      hiding delete), and uninstall drops the shared catalog entry.
 *
 * Mutation proof -- each mode below edits the file on disk, re-reads/re-imports
 * it, runs the SAME checks, and restores the exact bytes in `finally`:
 *   FATIAO_265_MUT=bot-catalog    (source) SkillsPanel `row.marketplace ? null :`
 *     and PluginsPanel `row.source === 'marketplace' ? null :` become
 *     `false ? null :` => a bot page offers the Marketplace delete again => C red.
 *   FATIAO_265_MUT=catalog-shared (runtime) pluginsStore loses the bot scope on
 *     BOTH sides: `readDisabled`'s `if (botId !== DEFAULT_BOT_ID)` becomes
 *     `if (false)` and `writeDisabled(dataRoot, disabled, id)` writes
 *     `DEFAULT_BOT_ID`, i.e. the toggle IS the shared catalog switch => D red
 *     (A's toggle moves B).
 *   FATIAO_265_MUT=market-flat    (source, #271) the page loses the 管理/市场 axis
 *     and goes back to one flat tab strip => B red.
 *   FATIAO_265_MUT=label-old      (source, #271) `nav.marketplace` reverts to
 *     「插件市场」 => B red.
 *
 * #271 renamed that rail stop 连接器 / Connectors and split its page into
 * 管理 ▸ 市场 × 技能 ▸ 插件. The label is pinned here as well as in
 * `layout/navOrder.selfcheck.mjs`, because it is the only name a user has for
 * this page and it has to be right in zh, en AND all 7 built-in locale dictionaries.
 * Plain re-run afterwards is green again.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const renderer = resolve(join(here, '../renderer/src'))
const read = (p) => readFileSync(p, 'utf-8')

const SKILLS_PANEL = join(renderer, 'skills/SkillsPanel.tsx')
const PLUGINS_PANEL = join(renderer, 'plugins/PluginsPanel.tsx')
const PLUGINS_STORE = join(here, 'pluginsStore.ts')
const MAIN_VIEW = join(renderer, 'layout/mainView.ts')
const RAIL = join(renderer, 'layout/BotRail.tsx')
const BOT_MODEL = join(renderer, 'bots/botConfigModel.ts')
const BOT_VIEW = join(renderer, 'bots/BotConfigView.tsx')
const MARKET_PAGE = join(renderer, 'marketplace/MarketplacePage.tsx')
const I18N = join(renderer, 'i18n/i18n.ts')
const LOCALE_PACKS = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant'].map((code) =>
  join(here, '../renderer/src/i18n/locales', code + '.json'),
)

/** The two gates a bot page uses to keep the Marketplace delete out of reach. */
const SKILLS_GATE = 'row.marketplace ? null : ('
const PLUGINS_GATE = "row.source === 'marketplace' ? null : ("
/** The per-bot read/write pair in pluginsStore (both only exercised by a toggle). */
const BOT_READ = 'if (botId !== DEFAULT_BOT_ID) {\n    // `disabled-bots.json` is slug'
const SHARED_READ = 'if (false) {\n    // `disabled-bots.json` is slug'
const BOT_WRITE = 'writeDisabled(dataRoot, disabled, id)'
const SHARED_WRITE = 'writeDisabled(dataRoot, disabled, DEFAULT_BOT_ID)'

const MUT = process.env.FATIAO_265_MUT
if (MUT && !['bot-catalog', 'catalog-shared', 'market-flat', 'label-old'].includes(MUT)) {
  console.error('unknown FATIAO_265_MUT=' + MUT)
  process.exit(2)
}

let passed = 0
let failed = 0
function check(label, cond, detail = '') {
  if (cond) {
    passed++
    console.log('PASS ' + label)
  } else {
    failed++
    console.log('FAIL ' + label + (detail ? ' -- ' + detail : ''))
  }
}

/** Apply `from` -> `to` in `file`, run `fn`, always put the original bytes back. */
async function withMutation(file, from, to, fn) {
  const original = read(file)
  if (!original.includes(from)) {
    throw new Error('mutation anchor missing in ' + file + ': ' + from)
  }
  writeFileSync(file, original.split(from).join(to), 'utf-8')
  try {
    // `await` inside the try so an async body still runs against the mutation.
    return await fn()
  } finally {
    writeFileSync(file, original, 'utf-8')
  }
}

/** A. the rail: Activity / Library / Marketplace, no standalone Plugins page. */
function railChecks() {
  const mainView = read(MAIN_VIEW)
  const rail = read(RAIL)
  const start = rail.indexOf('ft-rail-seg--global')
  const end = rail.indexOf('ft-rail-footer', start)
  check('A) rail renders a global segment and a footer', start >= 0 && end > start)
  const globalSeg = rail.slice(start, end > start ? end : rail.length)
  const order = [...globalSeg.matchAll(/globalRow\('([a-z]+)'/g)].map((m) => m[1])
  check(
    'A) rail order starts Activity -> Library -> Marketplace -> Market',
    order[0] === 'activity' && order[1] === 'library' && order[2] === 'marketplace' && order[3] === 'market',
    order.join(','),
  )
  check('A) rail has no standalone plugins page', !globalSeg.includes("globalRow('plugins'"))
  check(
    'A) MainView drops plugins and gains marketplace + market',
    /'marketplace'/.test(mainView) && /'market'/.test(mainView) && !/'plugins'/.test(mainView),
  )
  check('A) rail labels Marketplace via nav.marketplace', globalSeg.includes('nav.marketplace'))
  check('A) rail labels Market via nav.market', globalSeg.includes('nav.market'))
}

/** B. MarketplacePage: 管理 ▸ 市场, each with 技能 ▸ 插件; both in catalog mode. */
function marketplacePageChecks() {
  const page = read(MARKET_PAGE)
  check(
    'B) MarketplacePage imports both panels',
    page.includes('skills/SkillsPanel') && page.includes('plugins/PluginsPanel'),
  )
  check(
    'B) both tab labels are rendered',
    page.includes('marketplace.tab.skills') && page.includes('marketplace.tab.plugins'),
  )
  check('B) Skills tab mounts SkillsPanel in catalog mode', /<SkillsPanel\s+catalog/.test(page))
  check('B) Plugins tab mounts PluginsPanel in catalog mode', /<PluginsPanel\s+catalog/.test(page))
  check(
    'B) both panels accept the catalog prop',
    /catalog\?: boolean/.test(read(SKILLS_PANEL)) && /catalog\?: boolean/.test(read(PLUGINS_PANEL)),
  )
  // ── #289 — single Segmented for Skills/Plugins only (local management)
  check(
    'B) the page has ONE Segmented for Skills/Plugins tabs',
    (page.match(/<Segmented\b/g) ?? []).length === 1,
    'expected one Segmented control',
  )
  check(
    'B) the page shows SkillsPanel with view="skills" and PluginsPanel with view="installed"',
    /view="skills"/.test(page) && /view="installed"/.test(page),
  )
  check(
    'B) both panels honour a pinned view prop',
    /view\?: SkillsView/.test(read(SKILLS_PANEL)) && /view\?: PluginsTab/.test(read(PLUGINS_PANEL)),
  )
  check(
    'B) the panel keys are per kind, so switching Skills/Plugins remounts',
    page.includes('key="skills-manage"') && page.includes('key="plugins-manage"'),
  )
  // ── #271 — the rename: one word, five places (union + zh + en + 7 packs) ──
  const i18n = read(I18N)
  check('B) nav.marketplace is 连接器 in zh', /\n {2}'nav\.marketplace': '连接器',\n/.test(i18n), 'the zh copy still says 插件市场')
  check('B) nav.marketplace is Connectors in en', /\n {2}'nav\.marketplace': 'Connectors',\n/.test(i18n))
  check(
    'B) the two section labels exist in the union + both dicts',
    i18n.includes("| 'marketplace.section.manage'") &&
      i18n.includes("'marketplace.section.manage': '管理'") &&
      i18n.includes("'marketplace.section.market': '市场'") &&
      i18n.includes("'marketplace.section.manage': 'Manage'") &&
      i18n.includes("'marketplace.section.market': 'Market'"),
  )
  let packsBad = 0
  for (const pack of LOCALE_PACKS) {
    const row = JSON.parse(read(pack))
    const code = pack.split('/').pop().replace(/\.json$/, '')
    const ok =
      typeof row['nav.marketplace'] === 'string' &&
      row['nav.marketplace'].length > 0 &&
      typeof row['marketplace.section.manage'] === 'string' &&
      row['marketplace.section.manage'].length > 0 &&
      typeof row['marketplace.section.market'] === 'string' &&
      row['marketplace.section.market'].length > 0
    if (!ok) packsBad++
    check('B) built-in ' + code + ' carries the renamed + new keys', ok)
  }
  check('B) all 7 built-in locale dictionaries are translated (no pack left on the old copy)', packsBad === 0)
}

/** C. BotConfigView tabs + the bot-scoped "toggle, never delete" split. */
function botConfigChecks() {
  const model = read(BOT_MODEL)
  const view = read(BOT_VIEW)
  const skills = read(SKILLS_PANEL)
  const plugins = read(PLUGINS_PANEL)
  const tabsSrc = /BOT_CONFIG_TABS = \[([^\]]*)\]/.exec(model)?.[1] ?? ''
  const tabs = [...tabsSrc.matchAll(/'([a-z]+)'/g)].map((m) => m[1])
  check('C) bot config tabs carry both skills and plugins', tabs.includes('skills') && tabs.includes('plugins'), tabs.join(','))
  check(
    'C) plugins sits beside skills',
    Math.abs(tabs.indexOf('plugins') - tabs.indexOf('skills')) === 1,
    tabs.join(','),
  )
  check('C) the plugins tab has an i18n key', /plugins: 'bot\.tab\.plugins'/.test(model))
  check('C) BotConfigView mounts SkillsPanel bot-scoped', /<SkillsPanel\s+botId=\{botId\}/.test(view))
  check('C) BotConfigView mounts PluginsPanel bot-scoped', /<PluginsPanel\s+botId=\{botId\}/.test(view))
  check(
    'C) BotConfigView mounts neither panel in catalog mode',
    !/<SkillsPanel\s+catalog/.test(view) && !/<PluginsPanel\s+catalog/.test(view),
  )
  check('C) SkillsPanel keeps the enable toggle on every row', skills.includes('<Switch'))
  check('C) SkillsPanel hides delete for a catalog row', skills.includes(SKILLS_GATE))
  check('C) SkillsPanel still renders delete for a local row', /skills\.uninstallConfirm/.test(skills))
  check('C) PluginsPanel keeps the enable toggle on every row', plugins.includes('<Switch'))
  check('C) PluginsPanel hides delete for a catalog row', plugins.includes(PLUGINS_GATE))
  check('C) PluginsPanel still renders delete for a local row', /plugins\.uninstallConfirm/.test(plugins))
}

/** D. Real store: one bot's toggle stays inside that bot. */
async function isolationChecks(store, tag) {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-marketplace-'))
  try {
    const mk = (slug) =>
      store.authorPlugin(root, {
        slug,
        name: slug,
        description: slug + ' pack',
        body: '# ' + slug,
        tools: [
          {
            name: 'ping',
            description: 'ping',
            kind: 'text',
            template: 'pong',
            parameters: { type: 'object', properties: {} },
          },
        ],
      })
    mk('market-a')
    mk('market-b')

    const row = (botId, slug) => store.listPlugins(root, botId).find((r) => r.slug === slug)
    check(
      'D) ' + tag + 'fixture: both packs listed for bot A and bot B',
      !!row('bot-a', 'market-a') && !!row('bot-b', 'market-a') && !!row('bot-b', 'market-b'),
    )

    store.setPluginEnabled(root, 'market-a', false, 'bot-a')
    check('D) ' + tag + 'bot A sees the pack it switched off as disabled', row('bot-a', 'market-a')?.enabled === false)
    check('D) ' + tag + 'bot A switching a pack off does NOT move bot B', row('bot-b', 'market-a')?.enabled === true)
    check('D) ' + tag + 'bot B still sees its own pack on', row('bot-b', 'market-b')?.enabled === true)
    check('D) ' + tag + 'the catalog-level default row is untouched', row('default', 'market-a')?.enabled === true)

    store.setPluginEnabled(root, 'market-b', false, 'bot-b')
    check('D) ' + tag + 'bot B switching a pack off does NOT move bot A', row('bot-a', 'market-b')?.enabled === true)
    check('D) ' + tag + 'the catalog-level default still sees market-b on', row('default', 'market-b')?.enabled === true)

    store.setPluginEnabled(root, 'market-a', true, 'bot-a')
    check('D) ' + tag + 're-enabling on bot A leaves bot B unaffected', row('bot-b', 'market-a')?.enabled === true)

    // ── #265 follow-up: TWO non-default bots may switch the SAME pack off, and
    // BOTH must stay off (the old `if (map.has(slug)) continue` kept only the
    // first bot's id, so the second toggle silently did nothing).
    store.setPluginEnabled(root, 'market-a', false, 'bot-a')
    store.setPluginEnabled(root, 'market-a', false, 'bot-b')
    check(
      'D) ' + tag + 'bot A and bot B can BOTH disable the same pack and both stay disabled',
      row('bot-a', 'market-a')?.enabled === false && row('bot-b', 'market-a')?.enabled === false,
      `bot-a=${row('bot-a', 'market-a')?.enabled} bot-b=${row('bot-b', 'market-a')?.enabled}`,
    )

    // ── `isPluginEnabledForAnyBot`: the union gate the backend lifecycle uses.
    // It must include `default` even when bots.json exists, and it is TRUE while
    // ANY bot still has the pack on — FALSE only when every bot in bots.json has
    // switched it off.
    mkdirSync(join(root, 'bots'), { recursive: true })
    writeFileSync(
      join(root, 'bots', 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          { id: 'default', name: 'Fatiao' },
          { id: 'bot-a', name: 'A' },
          { id: 'bot-b', name: 'B' },
        ],
      }),
      'utf-8',
    )
    check('D) ' + tag + 'isPluginEnabledForAnyBot is true while default still has the pack on', store.isPluginEnabledForAnyBot(root, 'market-a') === true)
    store.setPluginEnabled(root, 'market-a', false, 'default')
    check(
      'D) ' + tag + 'isPluginEnabledForAnyBot is false only when default AND every bot have it off',
      store.isPluginEnabledForAnyBot(root, 'market-a') === false,
    )
    store.setPluginEnabled(root, 'market-a', true, 'bot-a')
    check(
      'D) ' + tag + 'isPluginEnabledForAnyBot is true when default is off but bot A is on',
      store.isPluginEnabledForAnyBot(root, 'market-a') === true,
    )
    check('D) ' + tag + 'listEnabledBackendPluginMetas keeps a pack another bot still has on', store.listEnabledBackendPluginMetas(root).some((r) => r.slug === 'market-a'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** E. Skills: per-bot toggle, catalog membership survives OFF, uninstall drops it. */
async function skillCatalogChecks(store, install, tag) {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-marketplace-skills-'))
  const writeSkill = (botId, slug) => {
    const dir = join(store.skillsRoot(root, botId), slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'SKILL.md'),
      '---\nname: ' + slug + '\ndescription: ' + slug + ' skill\n---\n\n# ' + slug + '\n',
    )
  }
  try {
    // A catalog skill installed for both bots: each bot has its own folder copy.
    for (const bot of ['bot-a', 'bot-b']) writeSkill(bot, 'market-skill')
    install(root, 'market-skill', true)

    const row = (botId, slug) => store.listSkills(root, botId).find((r) => r.slug === slug)
    check('E) ' + tag + 'catalog skill is marked marketplace on both bots', row('bot-a', 'market-skill')?.marketplace === true && row('bot-b', 'market-skill')?.marketplace === true)

    store.setSkillEnabled(root, 'skill:market-skill', false, 'bot-a')
    check('E) ' + tag + 'bot A sees the skill it switched off as disabled', row('bot-a', 'market-skill')?.enabled === false)
    check('E) ' + tag + 'switching it off for bot A does NOT move bot B', row('bot-b', 'market-skill')?.enabled === true)
    check(
      'E) ' + tag + 'a catalog skill stays delete-gated even while switched off',
      row('bot-a', 'market-skill')?.marketplace === true,
    )

    // Uninstall from the Marketplace drops the shared catalog entry.
    store.setInstalledFromMarketplace(root, 'market-skill', false)
    check(
      'E) ' + tag + 'uninstall clears the shared catalog entry',
      store.readInstalledCatalog(root).has('market-skill') === false,
    )
    check(
      'E) ' + tag + 'after uninstall no bot labels it marketplace',
      row('bot-a', 'market-skill')?.marketplace !== true && row('bot-b', 'market-skill')?.marketplace !== true,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function main() {
  if (MUT === 'bot-catalog') {
    // A bot page regains the Marketplace delete: both gates stop gating, so C
    // must go red by name.
    await withMutation(SKILLS_PANEL, SKILLS_GATE, 'false ? null : (', () =>
      withMutation(PLUGINS_PANEL, PLUGINS_GATE, 'false ? null : (', botConfigChecks),
    )
  } else if (MUT === 'market-flat') {
    // The 管理/市场 axis is gone: both section labels collapse onto one tab key, so
    // the page is back to a single flat strip and B must go red by name.
    await withMutation(MARKET_PAGE, 'marketplace.section.manage', 'marketplace.tab.skills', () =>
      withMutation(MARKET_PAGE, 'marketplace.section.market', 'marketplace.tab.plugins', marketplacePageChecks),
    )
  } else if (MUT === 'label-old') {
    // The pre-#271 shop copy comes back, so the rename check must go red.
    await withMutation(I18N, "'nav.marketplace': '连接器'", "'nav.marketplace': '插件市场'", marketplacePageChecks)
  } else if (MUT === 'catalog-shared') {
    // The toggle loses its bot scope on both sides (read + write) and becomes
    // the shared catalog switch, so D must go red by name. A fresh module URL
    // evaluates the mutated source even though this file already imported it.
    await withMutation(PLUGINS_STORE, BOT_READ, SHARED_READ, () =>
      withMutation(PLUGINS_STORE, BOT_WRITE, SHARED_WRITE, async () => {
        const mutated = await import('./pluginsStore.ts?mut=catalog-shared')
        await isolationChecks(mutated, 'mutated: ')
      }),
    )
  } else {
    railChecks()
    marketplacePageChecks()
    botConfigChecks()
    const store = await import('./pluginsStore.ts')
    await isolationChecks(store, '')
    const skills = await import('./skillsStore.ts')
    await skillCatalogChecks(skills, skills.setInstalledFromMarketplace, '')
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed')
  if (failed > 0) process.exit(1)
}

await main()
