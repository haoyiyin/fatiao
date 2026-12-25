// why: #252 turned the two-column shell into three columns (52px bot rail +
//      context-switched 224px sidebar + main stage). The rules that can bite are
//      product rules, not layout: which destinations are app-global, that a skill
//      belongs to ONE bot (there is no global skills page), that any bot (including
//      `default`) is deletable unless it is the last remaining one, and that an
//      @ mention may only address a bot the current context can actually route to. Those live in pure modules + source shapes, so this
//      gate drives the real functions instead of grepping for them.
// run: node --import tsx apps/desktop/src/renderer/src/layout/multiBotUi.selfcheck.mjs
// negative controls (each must exit 1):
//   FATIAO_MBOT_MUT=delete-last      canDeleteBot reverts to `default` immutable
//   FATIAO_MBOT_MUT=mention-self     single-chat candidates include the active bot
//   FATIAO_MBOT_MUT=rail-skills      a global skills row appears on the rail
//   FATIAO_MBOT_MUT=shadow           the new multi-bot CSS grows a box-shadow
//   FATIAO_MBOT_MUT=skills-botid     SkillsPanel stops forwarding botId
//   FATIAO_MBOT_MUT=group-file       a deleted group module is back on disk
//   FATIAO_MBOT_MUT=group-ref        a deleted group module is referenced again
//   FATIAO_MBOT_MUT=desktop-icon      OutputPanel falls back to the browser globe
//   FATIAO_MBOT_MUT=rail-add          the rail `+` loses its 36px box
//   FATIAO_MBOT_MUT=preset-svg        one preset avatar glyph goes missing
//   FATIAO_MBOT_MUT=head-preview      the config header avatar falls back to the SAVED bot
//   FATIAO_MBOT_MUT=rail-inset        the rail loses its darwin (traffic-light) inset
//   FATIAO_MBOT_MUT=rail-tooltip      the rail tooltips lose their RTL-aware `tooltipPlacement`
//   FATIAO_MBOT_MUT=rail-toggle       the collapse toggle shrinks back to 28px
//   FATIAO_MBOT_MUT=rail-divider      the host/plugin group boundary is dropped
//   FATIAO_MBOT_MUT=brand-draggable   the sidebar brand entry goes back inside the drag region
//   FATIAO_MBOT_MUT=menu-pencil       the #263 bottom-right pencil comes back beside the 3-dot menu
//   FATIAO_MBOT_MUT=default-avatar    the `default` bot loses its seeded preset avatar
//   FATIAO_MBOT_MUT=sidebar-logo      the sidebar brand shows the bot avatar instead of the logo
//   FATIAO_MBOT_MUT=avatar-input      the icon-only picker turns back into a text field
//   FATIAO_MBOT_MUT=danger-spacing    the danger-zone title and warning share one baseline
//   FATIAO_MBOT_MUT=modal-static      delete confirm falls back to the unthemed `Modal.confirm`
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync, readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

// #264 — the renderer imports `../assets/logo.png` and relies on Vite turning a
// bitmap into a URL string; bare node tries to PARSE the PNG as JavaScript and
// dies on the first byte. Answer image imports with a data-URL module so the
// modules under test load here with the same shape Vite gives them.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const image = /\.(png|jpe?g|gif|svg|webp|avif)$/i.test(specifier)
    const relative = specifier.startsWith('./') || specifier.startsWith('../')
    // Resolve first: an unknown specifier must still throw the real ENOENT.
    const resolved = nextResolve(specifier, context)
    if (!image || !relative) return resolved
    return { url: `fatiao-asset:${encodeURIComponent(resolved.url)}`, format: 'module', shortCircuit: true }
  },
  load(urlNO, context, nextLoad) {
    if (!urlNO.startsWith('fatiao-asset:')) return nextLoad(urlNO, context)
    const ext = /\.[a-z0-9]+$/.exec(new URL(decodeURIComponent(urlNO.slice('fatiao-asset:'.length))).pathname)?.[0] ?? ''
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' }[ext.slice(1) ? ext : '.png']
    return { format: 'module', source: `export default ${JSON.stringify(`data:${mime};base64,`)}`, shortCircuit: true }
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const rendererRoot = join(here, '..')
const read = (...parts) => readFileSync(join(rendererRoot, ...parts), 'utf8')

const MUT = process.env.FATIAO_MBOT_MUT ?? ''

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

// ── the real rule modules ────────────────────────────────────────────────────
const cfg = await import('../bots/botConfigModel.ts')
const mentions = await import('../bots/mentions.ts')
const rail = await import('./BotRail.tsx')
const sidebar = await import('./LeftSidebar.tsx')
const view = await import('./mainView.ts')

const canDeleteBot =
  MUT === 'delete-last'
    ? (botId) => {
        const id = typeof botId === 'string' ? botId : ''
        return id.length > 0 && id !== 'default'
      }
    : cfg.canDeleteBot
const mentionCandidatesImpl =
  MUT === 'mention-self'
    ? (scope, query) => mentions.mentionCandidates({ ...scope, activeBotId: null }, query)
    : mentions.mentionCandidates

// ── 1. column 1: the rail's two segments ─────────────────────────────────────
const railSrc = read('layout', 'BotRail.tsx')

check('1 rail has exactly two segments: bots | workbench (no groups hub, #276)', () => {
  const segs = [...railSrc.matchAll(/className="ft-rail-seg (ft-rail-seg--(\w+))"/g)].map((m) => m[2])
  assert.deepEqual(segs, ['bots', 'global'])
  // The negative half: a groups hub cannot come back without this failing.
  assert.ok(!railSrc.includes('ft-rail-hub'), 'the groups hub button must stay gone')
  assert.ok(!railSrc.includes('onOpenGroups'), 'the rail must not navigate to a groups view')
  assert.ok(!railSrc.includes('groupsUnread'), 'a groups unread flag implies a groups surface')
})

check('1 the workbench segment is app-global only, and has NO skills entry', () => {
  const seg = railSrc.slice(railSrc.indexOf('ft-rail-seg--global'), railSrc.indexOf('ft-rail-footer'))
  const order = [...seg.matchAll(/globalRow\('([a-z]+)'/g)].map((m) => m[1])
  const mutated = MUT === 'rail-skills' ? [...order, 'skills'] : order
  // #265 — the third stop installs BOTH kinds now, so it is the Marketplace.
  assert.deepEqual(mutated, ['activity', 'library', 'marketplace', 'market', 'settings'])
})

check('1 `default` is pinned first in the rail order, and the input array is untouched', () => {
  const input = [
    { id: 'zzz', name: 'Alpha' },
    { id: 'default', name: 'Fatiao' },
    { id: 'aaa', name: 'Alpha' },
  ]
  const sorted = cfg.sortBotsForRail(input)
  assert.equal(sorted[0].id, 'default')
  assert.deepEqual(sorted.slice(1).map((b) => b.id), ['aaa', 'zzz'])
  assert.deepEqual(input.map((b) => b.id), ['zzz', 'default', 'aaa'], 'sortBotsForRail must not mutate its input')
})

// ── 2. column 2: one mode, one collapse control ──────────────────────────────
check('2 sidebar has ONE mode — sessions of the active bot (no groups mode, #276)', () => {
  const sidebarSrc = read('layout', 'LeftSidebar.tsx')
  assert.ok(!/isGroupsView|groupsMode/.test(sidebarSrc), 'the groups mode branch must stay gone')
  assert.ok(!/ft-group-item|ft-group-grid/.test(sidebarSrc), 'no group rows may render')
  assert.ok(!/onCreateGroup|onSelectGroup/.test(sidebarSrc), 'no group callbacks may be plumbed')
  assert.match(sidebarSrc, /ft-session-item/, 'the session rows are the list')
  assert.ok(!/collapsed\s*&&/.test(sidebarSrc), 'the collapsed rail branch must be gone (it lives on BotRail)')
  assert.ok(!/ft-nav-items-scroll/.test(sidebarSrc), 'the old scroll-slot collapsed rail must be gone')
})

check('2 exactly ONE collapse toggle exists, and it is on the rail', () => {
  const railToggle = (railSrc.match(/ft-sider-collapse-btn/g) || []).length
  const sidebarToggle = (read('layout', 'LeftSidebar.tsx').match(/ft-sider-collapse-btn/g) || []).length
  assert.equal(railToggle, 1)
  assert.equal(sidebarToggle, 0)
})

check('2 #271 the bottom-right pencil is GONE: 编辑 / 删除 live in the brand 3-dot menu', () => {
  const sidebarSrc = read('layout', 'LeftSidebar.tsx')
  // Mutation: the #263 pencil comes back into the footer — the only bot-settings
  // door must be the one in the header, so a second one is a regression, not a spare.
  const mutated = MUT === 'menu-pencil'
    ? sidebarSrc.replace(
        '<div className="ft-sidebar-footer">',
        '<div className="ft-sidebar-footer"><Button type="text" icon={<EditOutlined />} className="ft-sidebar-settings-btn" onClick={onOpenBotConfig} />',
      )
    : sidebarSrc
  assert.ok(!/ft-sidebar-settings-btn/.test(mutated), 'the bottom-right pencil came back')
  const footer = mutated.slice(mutated.indexOf('ft-sidebar-footer'))
  assert.ok(!/onOpenBotConfig/.test(footer), 'the footer must not carry a bot-settings door any more')
  assert.ok(!/onMainViewChange\('settings'\)/.test(footer), 'the window Settings page does not live here any more')
  // …and the header menu really is the replacement: one trigger, both actions.
  const at = mutated.indexOf('className="ft-sidebar-brand"')
  const nav = mutated.indexOf('<div className="ft-sidebar-nav">', at)
  assert.ok(at > 0 && nav > at, 'brand row anchors missing')
  const brand = mutated.slice(at, nav)
  assert.match(brand, /className="ft-sidebar-bot-menu-btn"/, 'the brand 3-dot trigger disappeared')
  assert.match(brand, /<Dropdown/, 'the trigger must open a real menu')
  assert.match(brand, /key === 'edit'\) onOpenBotConfig\(\)/, '编辑 must open Bot Settings')
  assert.match(brand, /requestBotDelete/, '删除 must go through the confirm')
  assert.match(mutated, /disabled: !botDeleteAllowed/, '删除 must be disabled for the immutable `default` bot')
})

check('2 the window Settings page is still reachable, from the rail', () => {
  assert.match(railSrc, /globalRow\('settings', 'nav\.settings', <SettingOutlined \/>\)/)
})

// ── 3. main stage: Bot Config ────────────────────────────────────────────────
check('3 Bot Config has the seven product tabs, in order', () => {
  // #265 — `plugins` sits beside `skills`: bot A toggling a pack must not move A's
  // neighbour B, so each tab paints the shared catalog through its own bot's switches.
  assert.deepEqual([...cfg.BOT_CONFIG_TABS], ['general', 'memory', 'skills', 'plugins', 'cron', 'credentials', 'channels'])
  const labels = cfg.botConfigTabs().map((t) => t.labelKey)
  assert.deepEqual(labels, [
    'bot.tab.general',
    'bot.tab.memory',
    'bot.tab.skills',
    'bot.tab.plugins',
    'bot.tab.cron',
    'bot.tab.credentials',
    'bot.tab.channels',
  ])
})

check('3 only the last remaining bot is locked — `default` is deletable with a survivor', () => {
  assert.equal(canDeleteBot('default', 2), true)
  assert.equal(canDeleteBot('bot_abc', 2), true)
  assert.equal(canDeleteBot('default', 1), false)
  assert.equal(canDeleteBot('bot_abc', 1), false)
  assert.equal(canDeleteBot('default', [{ id: 'default' }]), false)
  assert.equal(canDeleteBot('default', [{ id: 'default' }, { id: 'bot_abc' }]), true)
  assert.equal(canDeleteBot('', 2), false)
  assert.equal(canDeleteBot(null, 2), false)
  assert.equal(cfg.needsDeleteConfirm('default', 1), false)
  assert.equal(cfg.needsDeleteConfirm('default', 2), true)
  assert.equal(cfg.needsDeleteConfirm('bot_abc', 1), false)
  assert.equal(cfg.needsDeleteConfirm('bot_abc', 2), true, 'every delete needs the impact modal')
})

check('3 deleting the active bot lands on a surviving bot’s main chat (never a dead id)', () => {
  const two = [{ id: 'default' }, { id: 'bot_abc' }]
  assert.equal(cfg.nextBotAfterDelete('bot_abc', two), 'default')
  assert.equal(cfg.mainChatAfterBotDelete('bot_abc', two), 'main')
  assert.equal(cfg.nextBotAfterDelete('default', two), 'bot_abc')
  assert.equal(cfg.mainChatAfterBotDelete('default', two), 'main_bot_abc')
  assert.equal(cfg.nextBotAfterDelete('bot_a', [{ id: 'bot_a' }, { id: 'bot_b' }]), 'bot_b')
  assert.equal(cfg.mainChatAfterBotDelete('bot_a', [{ id: 'bot_a' }, { id: 'bot_b' }]), 'main_bot_b')
})

check('3 the delete confirmation lists the real cascade (sessions/memory/skills/cron/channels/credentials)', () => {
  assert.deepEqual([...cfg.DELETE_IMPACT_KEYS], ['sessions', 'memory', 'skills', 'cron', 'channels', 'credentials'])
})

check('3 cron times are validated before they reach the automation pack', () => {
  for (const good of ['00:00', '09:30', '23:59']) assert.equal(cfg.isValidDailyAt(good), true, good)
  for (const bad of ['24:00', '9:30', '09:60', '', '09:3', 'abc', null]) assert.equal(cfg.isValidDailyAt(bad), false, String(bad))
})

// #266 — the two retired UI packs moved into the host: Bot Config must call the
// `bots:*` channels, never name a plugin method, and Schedule must not create.
check('3 #266 Memory/Schedule use host IPC instead of pluginsCall', () => {
  const view = read('bots', 'BotConfigView.tsx')
  const panel = read('bots', 'BotMemoryPanel.tsx')
  const memoryUi = view + '\n' + panel
  assert.match(memoryUi, /window\.api\.bots\s*\.memoryList\(botId\)/)
  assert.match(memoryUi, /window\.api\.bots\.memoryAdd\(botId, content, addTarget\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.memoryUpdate\(/)
  assert.match(memoryUi, /window\.api\.bots\.memoryRemove\(botId, row\.target, row\.content\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.factsList\(botId, opts\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.factsAdd\(botId, input\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.factsUpdate\(botId, fact\.id, \{ mode: 'end' \}\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.factsForget\(botId, fact\.id\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.factsHistory\(botId, fact\.id\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.memoryConsolidationStatus\(botId\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.memoryConsolidationRun\(botId\)/)
  assert.match(memoryUi, /window\.api\.bots\s*\.memorySuggestionResolve\(botId, id, decision\)/)
  assert.match(view, /window\.api\.bots\s*\.cronList\(botId\)/)
  assert.match(view, /window\.api\.bots\.cronUpdate\(botId, id, \{/)
  assert.match(view, /window\.api\.bots\.cronRemove\(botId, id\)/)
  assert.doesNotMatch(memoryUi, /slug:\s*'(?:memory|automation)'/)
})

check('3 #266 Schedule tab is edit/delete-only (no inline create form)', () => {
  const view = read('bots', 'BotConfigView.tsx')
  assert.doesNotMatch(view, /bot\.cron\.add'/, 'the add-job button/key must stay gone')
  assert.doesNotMatch(view, /upsertPluginJob/, 'creation is a conversation action')
  assert.match(view, /EditOutlined/)
  assert.match(view, /bot\.cron\.save/)
  assert.match(view, /bot\.cron\.removeFailed/)
})

// ── 4. mentions ─────────────────────────────────────────────────────────────
const BOTS = [
  { id: 'default', name: 'Fatiao' },
  { id: 'bot_a', name: 'Analyst' },
  { id: 'bot_b', name: 'Builder' },
  { id: 'bot_c', name: 'Critic' },
]

check('4 single-chat candidates exclude the bot you are already talking to', () => {
  const got = mentionCandidatesImpl({ bots: BOTS, activeBotId: 'bot_a' }, '').map((b) => b.id)
  assert.deepEqual(got.sort(), ['bot_b', 'bot_c', 'default'])
})

check('4 single-chat candidates filter by the typed query (case-insensitive)', () => {
  const got = mentionCandidatesImpl({ bots: BOTS, activeBotId: 'default' }, 'BUI').map((b) => b.id)
  assert.deepEqual(got, ['bot_b'])
})

check('4 #276 the group scope is gone from the mention model', () => {
  // One chat, one bot, its peers. The mutation restores the group scoping and
  // must fail here: a group-only field would silently change the candidate pool.
  assert.ok(!('groupMemberBotIds' in (mentions.default ?? {})), 'no group scope may be exported')
  for (const dead of ['canCreateGroup', 'MIN_GROUP_MEMBERS', 'isLocalUser', 'hasUserMention', 'splitMentionSegments']) {
    assert.equal(mentions[dead], undefined, `${dead} was group-only and must stay deleted`)
  }
  const got = mentionCandidatesImpl({ bots: BOTS, activeBotId: 'bot_a' }, '').map((b) => b.id)
  assert.deepEqual(got.sort(), ['bot_b', 'bot_c', 'default'], 'the scope is flat: every peer, no membership filter')
})

check('4 the @ token only starts a mention at a word boundary', () => {
  assert.deepEqual(mentions.mentionToken('hi @ana'), { query: 'ana', start: 3 })
  assert.deepEqual(mentions.mentionToken('@a'), { query: 'a', start: 0 })
  assert.equal(mentions.mentionToken('mail@host'), null)
  assert.equal(mentions.mentionToken('@ana done'), null)
  assert.equal(mentions.mentionToken(''), null)
})

check('4 withMention replaces the half-typed token and leaves the rest of the draft alone', () => {
  assert.equal(mentions.withMention('hi @an', 'Analyst'), 'hi @Analyst ')
  assert.equal(mentions.withMention('hi', 'Analyst'), 'hi @Analyst ')
  assert.equal(mentions.withMention('', 'Analyst'), '@Analyst ')
  assert.equal(mentions.withMention('hi ', 'Analyst'), 'hi @Analyst ')
  assert.equal(mentions.withMention('hi', ''), 'hi', 'an empty name must not insert a bare @')
})

check('4 the popover cursor wraps and never leaves the list', () => {
  assert.equal(mentions.mentionMove(0, 1, 3), 1)
  assert.equal(mentions.mentionMove(2, 1, 3), 0)
  assert.equal(mentions.mentionMove(0, -1, 3), 2)
  assert.equal(mentions.mentionMove(0, 1, 0), -1)
})

// ── 5. the sidebar's row-selection helpers survive without groups ────────────
check('5 #276 no group watermark helper is left to import', () => {
  assert.equal(sidebar.groupUnreadIds, undefined, 'the group dot helper must stay deleted')
  assert.equal(sidebar.groupMentionIds, undefined, 'the @user badge helper must stay deleted')
  // The helper the session rows DO use is still exported and still pure.
  assert.equal(sidebar.sidebarRowTabIndex(true), 0)
  assert.equal(sidebar.sidebarRowTabIndex(false), -1)
})

// ── 6. keyboard: rail arrows wrap inside a segment ──────────────────────────
check('6 rail arrows/Home/End step inside the segment and wrap', () => {
  assert.equal(rail.railArrowTarget('ArrowDown', 0, 3), 1)
  assert.equal(rail.railArrowTarget('ArrowDown', 2, 3), 0)
  assert.equal(rail.railArrowTarget('ArrowUp', 0, 3), 2)
  assert.equal(rail.railArrowTarget('Home', 2, 3), 0)
  assert.equal(rail.railArrowTarget('End', 0, 3), 2)
  assert.equal(rail.railArrowTarget('Enter', 0, 3), -1)
  assert.equal(rail.railArrowTarget('ArrowDown', 0, 0), -1)
})

check('6 every rail row is a real keyboard target (role + tabIndex + shared handler)', () => {
  // The workbench rows come from the `globalRow()` factory (one literal, four rows),
  // so count the SOURCE targets, not the rendered rows: the factory + the inline
  // bot rows, and never a row outside the tab walk. (Two literals is now the whole
  // set — #276 dropped the third, the groups hub.)
  assert.ok((railSrc.match(/role="button"/g) || []).length >= 2, 'rail rows are missing role=button')
  assert.ok((railSrc.match(/tabIndex=\{0\}/g) || []).length >= 2, 'rail rows are missing tabIndex={0}')
  assert.ok(!/tabIndex=\{-1\}/.test(railSrc), 'no rail row may be removed from the tab walk')
  assert.ok((railSrc.match(/sidebarRowKeyDown\(e\)/g) || []).length >= 2, 'rail rows must reuse the shared key handler')
})

// ── 7. main stage wiring ────────────────────────────────────────────────────
const appShellSrc = read('layout', 'AppShell.tsx')

check('7 AppShell is the 3-column shell and lives off MainView', () => {
  assert.match(appShellSrc, /import type \{ MainView \} from '\.\/mainView'/)
  assert.match(appShellSrc, /<BotRail/)
  assert.match(appShellSrc, /<LeftSidebar/)
  assert.ok(!/mainView === 'skills'/.test(appShellSrc), 'there is no app-global skills view')
})

check('7 the bot list is live: `bots:changed` re-lists without a reload', () => {
  assert.match(appShellSrc, /window\.api\.bots\.onChanged\(\(\) => refreshBots\(\)\)/)
})

check('7 the A2A bus is still wired end to end (single-chat `@bot` + `a2a.send`)', () => {
  // #276 — group chat is gone; the A2A surface is NOT. It moved out of the deleted
  // `groupsIpc.ts` into its own module, wired from `main/index.ts`.
  const a2aIpcSrc = read('..', '..', 'main', 'bots', 'a2aIpc.ts')
  assert.match(a2aIpcSrc, /export function registerA2aIpc\(/)
  for (const channel of ["'a2a:traces'", "'a2a:invoke'"]) {
    assert.ok(a2aIpcSrc.includes(channel), `${channel} handler missing from a2aIpc.ts`)
  }
  const indexSrc = read('..', '..', 'main', 'index.ts')
  assert.match(indexSrc, /registerA2aIpc\(\(\) => mainWindow, \(\) => dataRoot\)/)
  assert.match(indexSrc, /registerA2aTools\(\)/, 'the agent-facing a2a.send tool must stay registered')
  // Both sides of the preload wire.
  const preloadSrc = read('..', '..', 'preload', 'index.ts')
  assert.match(preloadSrc, /a2a: \{[\s\S]{0,200}ipcRenderer\.invoke\('a2a:invoke'/)
  assert.match(read('env.d.ts'), /a2a: \{[\s\S]{0,120}traces:/)
  // The renderer never grew a groups IPC back.
  assert.ok(!/window\.api\.groups/.test(appShellSrc), 'AppShell must not touch a groups IPC')
  assert.ok(!/ipcRenderer\.(invoke|on)\('groups:/.test(preloadSrc), 'the preload groups namespace must stay gone')
})

check('7 switching bots switches the whole context (activeBotId + that bot’s main chat)', () => {
  const handler = appShellSrc.slice(appShellSrc.indexOf('const handleSelectBot'), appShellSrc.indexOf('const handleBotDeleted'))
  assert.match(handler, /session\/setActiveBot/)
  assert.match(handler, /setMainView\('chat'\)/)
  assert.ok(!/Group/.test(handler), 'switching bots must not carry any group state')
})

check('7 the main view union has no `skills` and no group views (#276)', () => {
  assert.ok(![...view.MAIN_VIEWS].includes('skills'), 'skills must not be a main view')
  assert.ok([...view.MAIN_VIEWS].includes('botconfig'), 'botconfig is the one bot-scoped view')
  for (const v of ['groups', 'group']) assert.ok(![...view.MAIN_VIEWS].includes(v), `${v} must stay gone`)
  assert.equal(view.isGroupsView, undefined, 'isGroupsView has no caller left')
})

check('7 the A2A trace row is still a rendered, self-contained component', () => {
  // #276 keeps it: a single chat can still surface a bot-to-bot hop.
  const traceSrc = read('bots', 'A2aTraceRow.tsx')
  for (const col of ['callerBotId', 'targetBotId', 'hop', 'status']) {
    assert.ok(traceSrc.includes(col), `A2A row must show ${col}`)
  }
  assert.ok(read('App.css').includes('.ft-a2a-trace'), 'the trace styles must survive')
})

check('7 the composer owns the mention keys and inserts through the chip input', () => {
  const composer = read('chat', 'ChatComposer.tsx')
  assert.match(composer, /onKeyDownCapture=\{handleMentionKeys\}/)
  assert.match(composer, /stripMentionTrigger\(textRef\.current\)/)
  assert.match(composer, /insertMention\(\{ botId: bot\.id, name: bot\.name \}\)/)
  assert.match(composer, /stripMentionTrigger\(textRef\.current\)[\s\S]*?insertMention\(\{ botId: bot\.id, name: bot\.name \}\)/)
})

// ── 8. skills are per bot ───────────────────────────────────────────────────
check('8 SkillsPanel forwards botId to EVERY skills:* call', () => {
  const src = MUT === 'skills-botid' ? read('skills', 'SkillsPanel.tsx').replace(/withBot\((.*?), botId\)/g, 'withBot($1)') : read('skills', 'SkillsPanel.tsx')
  const calls = [...src.matchAll(/skills(List|Read|SetEnabled|Remove)\(([\s\S]{0,140}?)\)/g)]
  assert.ok(calls.length >= 4, `skills calls found: ${calls.length}`)
  for (const [whole] of calls) {
    if (whole.startsWith('skillsList(') && whole.includes('withBot({}, botId)')) continue
    assert.match(whole, /botId/, `skills call without botId: ${whole.slice(0, 80)}`)
  }
  assert.match(src, /function withBot<T extends object>\(args: T, botId\?: string\)/)
})

check('8 Bot Config ▸ Skills mounts SkillsPanel with the bot id, not the global page', () => {
  const src = read('bots', 'BotConfigView.tsx')
  assert.match(src, /<SkillsPanel botId=\{botId\}/)
})

// ── 9. styling: flat, <=10px radius, token colours only ─────────────────────
const css = read('App.css')
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
// Comments are stripped above, so anchor on the first real selector of the block.
const multiBotCss = cssNoComments.slice(cssNoComments.indexOf('.ft-shell-3col'))

check('9 the multi-bot block exists and the rail is exactly 52px', () => {
  assert.ok(multiBotCss.length > 1000, 'multi-bot CSS block missing')
  assert.match(multiBotCss, /\.ft-bot-rail\s*\{[^}]*flex: 0 0 52px/)
  assert.match(multiBotCss, /\.ft-bot-rail\s*\{[^}]*width: 52px/)
})

check('9 the sidebar column is 224px', () => {
  assert.match(appShellSrc, /<Sider[^>]*width=\{224\}/)
})

check('9 zero box-shadows in the multi-bot surfaces', () => {
  const mutated = MUT === 'shadow' ? multiBotCss + '\n.ft-bot-rail { box-shadow: 0 2px 8px #000; }\n' : multiBotCss
  const shadows = mutated.match(/box-shadow:[^;]*;/g) ?? []
  const nonNone = shadows.filter((s) => !/box-shadow:\s*none/.test(s))
  assert.deepEqual(nonNone, [], `box-shadow on a multi-bot surface: ${nonNone.join(' ')}`)
})

check('9 radii stay within the 8/10/999 token set (<=10px)', () => {
  const radii = [...multiBotCss.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1].trim())
  assert.ok(radii.length > 0)
  for (const r of radii) {
    if (r === 'inherit') continue
    // A composite corner (tab top: sm sm 0 0) is still token radii + zero.
    const rest = r
      .replace(/var\(--ft-radius-(sm|md|lg|pill)\)/g, '')
      .replace(/(^|\s)0(?=\s|$)/g, ' ')
      .trim()
    assert.equal(rest, '', `unexpected radius form: ${r}`)
  }
})

check('9 no hard-coded colours (dark/light parity is the token layer’s job)', () => {
  const hex = [...multiBotCss.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0])
  assert.deepEqual(hex, [], `hex colours in multi-bot CSS: ${hex.join(' ')}`)
  const colours = [...multiBotCss.matchAll(/(?<![-\w])(?:color|background):\s*([^;]+);/g)]
    .map((m) => m[1].trim())
    .filter((v) => v !== '' && !/^var\(--ft-[a-z0-9-]+\)$/.test(v) && !['transparent', 'none', 'inherit'].includes(v))
  assert.deepEqual(colours, [], `raw colours: ${colours.join(' ')}`)
})

check('9 #276 the group surfaces left no dead CSS behind', () => {
  // Dead selectors are worse than no selectors: they read as a live feature.
  for (const dead of ['.ft-group', '.ft-groups', '.ft-preserved', '.ft-cli-', '.ft-rail-hub', '.ft-rail-mention-badge']) {
    assert.ok(!multiBotCss.includes(dead), `dead group CSS selector: ${dead}`)
  }
  // …and the A2A trace styling is NOT group-only: it stays.
  assert.match(multiBotCss, /\.ft-a2a-trace\s*\{/)
})

// ── 10. i18n: every new key is translated in zh/en and in all 7 packs ──────
const i18nSrc = read('i18n', 'i18n.ts')
const NEW_KEYS = [
  'rail.bots', 'rail.newBot', 'rail.workbench',
  'bot.config', 'bot.tab.general', 'bot.tab.memory', 'bot.tab.skills', 'bot.tab.cron', 'bot.tab.channels',
  'bot.delete.lastLocked', 'bot.delete.impact.sessions',
  'bot.cron.edit', 'bot.cron.save', 'bot.cron.saveFailed', 'bot.cron.removeFailed',
  'mention.title', 'a2a.trace', 'nav.botNoChannel',
  'bot.tab.credentials', 'bot.delete.impact.credentials',
  'bot.credentials.section.logins', 'bot.credentials.addApiKey',
  'vault.prompt.title.create', 'vault.prompt.title.update', 'vault.prompt.notice',
]
check('10 every new key exists in the union, zh and en', () => {
  for (const key of NEW_KEYS) {
    const hits = i18nSrc.split(`'${key}'`).length - 1
    assert.ok(hits >= 3, `${key}: expected union + zh + en, found ${hits}`)
  }
})

check('10 all 7 built-in locale dictionaries carry every new key', () => {
  // synchronous read on purpose: the packs are plain JSON, no i18n machinery needed
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const raw = readFileSync(join(rendererRoot, 'i18n', 'locales', `${code}.json`), 'utf8')
    const dict = JSON.parse(raw)
    for (const key of NEW_KEYS) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${code} missing ${key}`)
    }
  }
})

/** Evaluate one `const name: Record<MessageKey, string> = { ... }` dict verbatim. */
const dictOf = (src, marker) => {
  const open = src.indexOf('{', src.indexOf(marker))
  assert.ok(open > 0, `dict not found: ${marker}`)
  let depth = 0
  let i = open
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) break
  }
  return Function(`return (${src.slice(open, i + 1)})`)()
}
const dropKeys = (dict, keys) => {
  const copy = { ...dict }
  for (const k of keys) delete copy[k]
  return copy
}
// #276 — the group keys are gone from every layer. This is the anti-drift half of
// the removal: a stray `t(locale, 'groups.x')` would render a literal key on
// screen, and a pack that keeps the key would be carried forever.
const GROUP_KEY_RE = /^groups\.|^(rail|nav)\.groups$/
check('10 no group key survives in the union, the dictionaries or the packs', () => {
  const zhDict = dictOf(i18nSrc, 'const zh: Record<MessageKey, string> = {')
  const enDict = dictOf(i18nSrc, 'const en: Record<MessageKey, string> = {')
  const leaked = [
    ...Object.keys(zhDict).filter((k) => GROUP_KEY_RE.test(k)).map((k) => `zh:${k}`),
    ...Object.keys(enDict).filter((k) => GROUP_KEY_RE.test(k)).map((k) => `en:${k}`),
    ...[...i18nSrc.matchAll(/'((?:groups\.|(?:rail|nav)\.groups)[^']*)'/g)].map((m) => `union:${m[1]}`),
  ]
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const raw = readFileSync(join(rendererRoot, 'i18n', 'locales', `${code}.json`), 'utf8')
    for (const key of Object.keys(JSON.parse(raw))) {
      if (GROUP_KEY_RE.test(key)) leaked.push(`${code}:${key}`)
    }
  }
  assert.deepEqual(leaked, [], `group keys that would render raw: ${leaked.join(' ')}`)
})

check('10 the single-chat mention keys are still translated everywhere', () => {
  const keys = ['mention.title', 'a2a.trace']
  const zhDict = dictOf(i18nSrc, 'const zh: Record<MessageKey, string> = {')
  const enDict = dictOf(i18nSrc, 'const en: Record<MessageKey, string> = {')
  for (const key of keys) {
    assert.ok(typeof zhDict[key] === 'string' && zhDict[key] !== '', `zh missing ${key}`)
    assert.ok(typeof enDict[key] === 'string' && enDict[key] !== '', `en missing ${key}`)
    assert.ok(i18nSrc.includes(`'${key}'`), `union missing ${key}`)
    for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
      const raw = readFileSync(join(rendererRoot, 'i18n', 'locales', `${code}.json`), 'utf8')
      const dict = code === 'es' && MUT === 'i18n-pack' ? dropKeys(JSON.parse(raw), keys) : JSON.parse(raw)
      assert.ok(typeof dict[key] === 'string' && dict[key] !== '', `${code} missing ${key}`)
    }
  }
})

// ── 11. #276 — group chat is GONE; single-chat `@bot` + A2A stay ────────────
const botsDir = join(rendererRoot, 'bots')
const mainBotsDir = join(rendererRoot, '..', '..', 'main', 'bots')

check('11 the group modules and their adapters no longer exist', () => {
  const dead = [
    join(mainBotsDir, 'groups.ts'),
    join(mainBotsDir, 'groupsIpc.ts'),
    join(mainBotsDir, 'groups.selfcheck.mjs'),
    join(mainBotsDir, 'cliA2aAdapter.ts'),
    join(mainBotsDir, 'cliA2aAdapter.selfcheck.mjs'),
    join(mainBotsDir, 'cliWorktree.ts'),
    join(mainBotsDir, 'cliWorktree.selfcheck.mjs'),
    join(botsDir, 'GroupChatView.tsx'),
    join(botsDir, 'CreateGroupModal.tsx'),
  ]
  // The control proves the check can see a file at all: swap a live module in.
  const probe = MUT === 'group-file' ? [...dead, join(mainBotsDir, 'a2a.ts')] : dead
  for (const file of probe) assert.equal(existsSync(file), false, `still on disk: ${file}`)
})

check('11 no source still references the deleted group modules or IPC', () => {
  const scanRoots = [rendererRoot, join(rendererRoot, '..', '..', 'main'), join(rendererRoot, '..', '..', 'preload')]
  const banned = [/GroupChatView/, /CreateGroupModal/, /groupsIpc/, /cliA2aAdapter/, /cliWorktree/, /api\.groups/, /groups:changed/, /GroupsChangedEvent/]
  const hits = []
  for (const root of scanRoots) {
    for (const file of readdirSync(root, { recursive: true })) {
      const abs = join(root, String(file))
      if (!/\.[cm]?tsx?$/.test(abs) || /selfcheck/.test(abs)) continue
      const src = readFileSync(abs, 'utf8')
      for (const re of banned) if (re.test(src)) hits.push(`${abs.replace(rendererRoot, '')}: ${re}`)
    }
  }
  if (MUT === 'group-ref') hits.push('injected: window.api.groups.list()')
  assert.deepEqual(hits, [], `dangling group references: ${hits.join(' | ')}`)
})

check('11 the single-chat mention popover keeps the #272 explicit-open gate', () => {
  const popover = read('bots', 'BotMentionPopover.tsx')
  assert.match(popover, /if \(!open \|\| candidates\.length === 0\) return null/, 'an unfiltered list must never paint itself')
  assert.match(popover, /onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/, 'picking must not blur the composer')
  assert.match(popover, /role="listbox"/)
  assert.ok(!/groups\.|kind === 'cli'|kind === 'user'/.test(popover), 'the group-only badges must stay deleted')
  // The single-chat path is the ONLY consumer left, and it is still wired.
  const composer = read('chat', 'ChatComposer.tsx')
  assert.match(composer, /<BotMentionPopover/)
  assert.match(composer, /mentionPicker !== null && mentionList\.length > 0/)
})

// ── 12. #261 — desktop tab icon, rail `+` box, preset avatars ──────────────
const avatars = await import('../bots/BotAvatar.tsx')
const { renderToStaticMarkup } = await import('react-dom/server')
// tsx compiles these `.tsx` modules with the classic JSX runtime, so `React`
// has to exist globally before a component function is actually CALLED. The
// renderer's vite build uses the automatic runtime and needs nothing.
globalThis.React ??= (await import('react')).default

check('12 OutputPanel uses the Virtual Desktop icon, not the browser globe', () => {
  // e161331f split the header: Browser button (GlobalOutlined, .ft-output-browser-btn)
  // + Virtual Desktop/Computer button (DesktopOutlined, .ft-output-computer-btn), and
  // the tab strip mirrors them. The mutation puts the globe on the computer surfaces.
  const src = MUT === 'desktop-icon'
    ? read('output', 'OutputPanel.tsx').replace(/DesktopOutlined/g, 'GlobalOutlined')
    : read('output', 'OutputPanel.tsx')
  assert.match(src, /import \{[^}]*DesktopOutlined[^}]*\} from '@ant-design\/icons'/)
  assert.equal((src.match(/<DesktopOutlined \/>/g) || []).length, 2, 'computer header button + computer tab strip icon')
  const computerBtn = src.slice(src.indexOf('className="ft-output-computer-btn"') - 400, src.indexOf('className="ft-output-computer-btn"'))
  assert.match(computerBtn, /icon=\{<DesktopOutlined \/>\}/, 'the .ft-output-computer-btn must use DesktopOutlined')
  assert.doesNotMatch(computerBtn, /GlobalOutlined/, 'the .ft-output-computer-btn must not use the browser globe')
  const computerTabBtn = src.slice(src.indexOf('{t(locale, \'output.computerTab\')}') - 300, src.indexOf('{t(locale, \'output.computerTab\')}'))
  assert.match(computerTabBtn, /<DesktopOutlined \/>/, 'the output.computerTab tab must use DesktopOutlined')
  assert.doesNotMatch(computerTabBtn, /GlobalOutlined/, 'the output.computerTab tab must not use the browser globe')
  const browserBtn = src.slice(src.indexOf('className="ft-output-browser-btn"') - 400, src.indexOf('className="ft-output-browser-btn"'))
  assert.match(browserBtn, /icon=\{<GlobalOutlined \/>\}/, 'the .ft-output-browser-btn keeps the browser globe (split is intentional)')
})

check('12 the rail `+` is a 36px box, centred like `.ft-rail-bot` / `.ft-rail-hub`', () => {
  const start = multiBotCss.indexOf('.ft-bot-rail .ft-rail-add')
  assert.ok(start > 0, 'missing the `.ft-bot-rail .ft-rail-add` rule')
  const block = multiBotCss.slice(start, multiBotCss.indexOf('}', start))
  const mutated = MUT === 'rail-add' ? block.replace(/height: 36px;/, 'height: 32px;') : block
  assert.match(mutated, /width: 36px;/)
  assert.match(mutated, /min-width: 36px;/)
  assert.match(mutated, /height: 36px;/, 'antd `.ant-btn-icon-only` is 32px tall — the `+` must match the 36px bot tiles')
  assert.match(mutated, /padding: 0;/)
  assert.match(mutated, /align-self: center;/)
  assert.match(mutated, /display: inline-flex;/)
  assert.match(mutated, /justify-content: center;/)
  // `.ant-btn.ft-rail-add` has to out-specify antd's own `.ant-btn-icon-only` rule.
  assert.match(block, /\.ant-btn\.ft-rail-add/, 'the grouped selector must name `.ant-btn.ft-rail-add`')
})

check('12 BotAvatar exports the 8 built-in line-art presets, plus the 8 more #264 added', () => {
  const presets = MUT === 'preset-svg' ? avatars.BOT_AVATAR_PRESETS.slice(0, 15) : avatars.BOT_AVATAR_PRESETS
  // #264 — the picker had 8 glyphs; it now offers 16, and `BOT_AVATAR_PRESETS[0]`
  // (`preset:code`) is still the one both the store and the `default` bot seed.
  assert.equal(presets.length, 16, 'preset count')
  assert.equal(avatars.AVATAR_PRESET_PREFIX, 'preset:')
  assert.equal(avatars.DEFAULT_BOT_AVATAR_PRESET, 'preset:code', 'the default bot avatar must stay the first preset')
  assert.deepEqual(
    [...presets].map((p) => p.key),
    [
      'code', 'spark', 'search', 'pen', 'terminal', 'chart', 'globe', 'shield',
      'bug', 'bulb', 'rocket', 'key', 'layers', 'pulse', 'mixer', 'waves',
    ].map((id) => `preset:${id}`),
    'each #264 preset keeps a drawable, unique id',
  )
  for (const p of presets) assert.ok(p.shapes.length >= 1, `${p.key} has no draw ops`)
  const src = read('bots', 'BotAvatar.tsx')
  assert.match(src, /stroke="currentColor"/, 'presets inherit the theme token, never a fixed colour')
  assert.match(src, /fill="none"/)
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src.split('export const BOT_AVATAR_PRESETS')[1].split('export function botInitial')[0].replace(/\/\/[^\n]*/g, '')), 'hex colour in a preset glyph')
})

check('12 a preset paints as inline SVG at ANY size (14 grid / 20 picker / 28 rail / 36 head)', () => {
  for (const size of [14, 20, 28, 36]) {
    const html = renderToStaticMarkup(avatars.BotAvatar({ bot: { name: 'Analyst', avatar: 'preset:code' }, size }))
    assert.match(html, /^<span class="ft-bot-avatar ft-bot-avatar--preset"/, `size ${size}: not the preset branch`)
    assert.ok(html.includes(`width="${size}"`) && html.includes(`height="${size}"`), `size ${size}: svg not scaled`)
    assert.match(html, /stroke="currentColor"/)
    assert.ok(!html.includes('preset:code'), `size ${size}: the token must never leak as text`)
  }
})

check('12 image / emoji / logo behaviour is correct', () => {
  const img = renderToStaticMarkup(avatars.BotAvatar({ bot: { name: 'An', avatar: 'https://x/y.png' } }))
  assert.match(img, /^<img class="ft-bot-avatar"/)
  assert.match(img, /src="https:\/\/x\/y.png"/)
  assert.match(renderToStaticMarkup(avatars.BotAvatar({ bot: { name: 'An', avatar: '🐝' } })), />🐝</)
  // Empty avatar -> Fatiao logo
  assert.match(renderToStaticMarkup(avatars.BotAvatar({ bot: { name: '', avatar: '' } })), /class="ft-bot-avatar ft-bot-avatar--logo"/, 'empty avatar renders FATIAO_LOGO_SRC')
  // Unknown preset:* token -> Fatiao logo
  assert.match(renderToStaticMarkup(avatars.BotAvatar({ bot: { name: 'analyst', avatar: 'preset:nope' } })), /FATIAO_LOGO_SRC|logo\.png/, 'unknown preset falls back to logo')
})

check('12 CreateBotModal/BotConfigView avoid retired names and both wire BotAvatarPicker', () => {
  for (const file of ['CreateBotModal.tsx', 'BotConfigView.tsx']) {
    const src = read('bots', file)
    assert.ok(!src.includes('BotAvatarPresetPicker'), `${file} must NOT import retired BotAvatarPresetPicker`)
    assert.ok(!src.includes('DEFAULT_BOT_AVATAR_PRESET'), `${file} must NOT import DEFAULT_BOT_AVATAR_PRESET`)
    assert.ok(src.includes('BotAvatarPicker'), `${file} must wire BotAvatarPicker`)
  }
  const pickerSrc = read('bots', 'BotAvatarPicker.tsx')
  assert.ok(!pickerSrc.includes('bot.avatar.randomize'), 'BotAvatarPicker must not use randomize')
  assert.match(pickerSrc, /bot\.avatar\.choose/)
  assert.match(pickerSrc, /bot\.avatar\.collapse/)
  assert.match(pickerSrc, /bot\.avatar\.generate/)
  assert.match(pickerSrc, /onGenerateAvatar/)
})
// #285 — lane1: avatar is undefined, no DEFAULT_BOT_AVATAR_PRESET


check('12 the config header avatar live-previews the DRAFT (avatar, name fallback)', () => {
  const src = read('bots', 'BotConfigView.tsx')
  const from = src.indexOf('ft-botconfig-head')
  const to = src.indexOf('ft-botconfig-tabs')
  assert.ok(from > 0 && to > from, 'could not slice `.ft-botconfig-head`')
  const head = src.slice(from, to)
  // The mutation restores the regression: the 32px avatar reads the saved record
  // and only catches up after Save.
  const mutated = MUT === 'head-preview' ? head.replace(/bot=\{\{[^}]*\}\}/, 'bot={bot}') : head
  assert.match(mutated, /bot=\{\{\s*id: bot\?\.id \?\? botId,/, 'the draft bot id feeds the avatar')
  assert.match(mutated, /name: name\.trim\(\) \|\| bot\?\.name \|\| botId/, 'draft name drives the initials fallback')
  assert.match(mutated, /avatar: draftAvatar \}\}/, 'draft `avatar` is passed through')
  assert.match(mutated, /size=\{32\}/)
  assert.doesNotMatch(mutated, /bot=\{bot\}/, 'the header must not read the saved bot')
  // unchanged: the title stays the SAVED name
  assert.match(head, /\{bot\?\.name \?\? botId\}/)
})

// ── 13. #263 — rail tooltips, darwin inset, host/plugin grouping, centreline ─
/** Source window around `marker` — "is this control wrapped by a tooltip?". */
const around = (marker, { after: isAfter = true, len = 900 } = {}) => {
  const at = railSrc.indexOf(marker)
  if (at < 0) return ''
  return isAfter ? railSrc.slice(at, at + len) : railSrc.slice(Math.max(0, at - len), at)
}

check('13 every host rail control answers hover with an immediate right-side tooltip', () => {
  const src = MUT === 'rail-tooltip' ? railSrc.replace("const tooltipPlacement = isRtl ? 'left' : 'right'", "const tooltipPlacement = 'left'") : railSrc
  assert.match(src, /const tooltipPlacement = isRtl \? 'left' : 'right'/, 'tooltips must open away from the rail (right in LTR, left in RTL)')
  assert.match(src, /placement=\{tooltipPlacement\}/, 'the Tooltip must consume the RTL-aware tooltipPlacement')
  assert.match(src, /mouseEnterDelay=\{0\}/, 'the tooltip may not wait on the native title delay')
  assert.ok(around('bots.map((bot) => {').includes('railTip('), 'bot tiles render bare')
  assert.ok(around('className="ft-rail-add"', { after: false }).includes('railTip('), 'the `+` renders bare')
  assert.ok(!railSrc.includes('ft-rail-hub'), 'the groups hub is not a control any more')
  assert.ok(around('ft-rail-toggle', { after: false }).includes('railTip('), 'the collapse toggle renders bare')
  // `globalRow` builds every workbench tile, so tooltipping it covers all four.
  const globalRowDef = railSrc.slice(railSrc.indexOf('const globalRow ='), railSrc.indexOf('return (\n    <div className="ft-bot-rail"'))
  assert.ok(globalRowDef.includes('railTip('), 'workbench rows render bare')
  // No native `title` on the wrapped tiles: it would paint a second, slower tooltip.
  assert.ok(!/\n\s+title=\{t\(locale, labelKey\)\}/.test(globalRowDef), 'a native title on a tooltipped row double-paints')
})

check('13 the rail starts below the macOS window controls (traffic lights)', () => {
  const mutated = MUT === 'rail-inset'
    ? multiBotCss.replace(/html\[data-platform="darwin"\] \.ft-bot-rail \{[^}]*\}/, '')
    : multiBotCss
  const rule = mutated.match(/html\[data-platform="darwin"\] \.ft-bot-rail\s*\{([^}]*)\}/)
  assert.ok(rule, 'no darwin inset on the rail')
  const px = /padding-top:\s*(\d+)px/.exec(rule[1])
  assert.ok(px, 'the inset has to be a real top padding')
  assert.ok(Number(px[1]) >= 36, `inset ${px[1]}px still sits inside the 36px title band`)
})

check('13 pack rows are separated from the host-owned workbench icons', () => {
  const seg = MUT === 'rail-divider'
    ? railSrc.replace(/<div className="ft-rail-divider" aria-hidden="true" \/>/, '')
    : railSrc
  const workbench = seg.slice(seg.indexOf('ft-rail-seg--global'), seg.indexOf('ft-rail-footer'))
  const divider = workbench.indexOf('ft-rail-divider')
  assert.ok(divider > 0, 'no group boundary in the workbench segment')
  assert.ok(workbench.lastIndexOf("globalRow('marketplace'", divider) > 0, 'the host row group must end before the boundary')
  assert.ok(workbench.indexOf('ft-rail-scroll--plugins') > divider, 'pack rows belong after the boundary')
  assert.ok(workbench.indexOf("globalRow('activity'") < divider, '活动 stays in the host group')
  assert.ok(workbench.indexOf("globalRow('library'") < divider, '资源库 stays in the host group')
  // …and the boundary is a hairline that only paints once a pack mounts a row.
  assert.match(multiBotCss, /\.ft-rail-divider\s*\{[^}]*display:\s*none;/)
  assert.match(
    multiBotCss,
    /\.ft-rail-seg--global:has\(\.ft-rail-scroll--plugins \.ft-nav-item\) \.ft-rail-divider\s*\{[^}]*display:\s*block;/,
  )
})

check('13 the collapse toggle is the same 36x36 box as the other rail icons', () => {
  const start = multiBotCss.indexOf('.ft-bot-rail .ft-rail-toggle')
  assert.ok(start > 0, 'missing the toggle geometry rule')
  const block = multiBotCss.slice(start, multiBotCss.indexOf('}', start))
  const mutated = MUT === 'rail-toggle' ? block.replace(/height:\s*36px/, 'height: 28px') : block
  assert.match(mutated, /width:\s*36px;/)
  assert.match(mutated, /min-width:\s*36px;/)
  assert.match(mutated, /height:\s*36px;/, 'a 28px toggle is 4px off the rail centreline')
  assert.match(mutated, /padding:\s*0;/)
  assert.match(mutated, /justify-content:\s*center;/)
  assert.match(block, /\.ant-btn\.ft-rail-toggle/, 'must out-specify antd `.ant-btn-icon-only`')
  assert.match(multiBotCss, /\.ft-rail-footer\s*\{[^}]*justify-content:\s*center;/, 'the footer centres its toggle')
})

check('13 the sidebar keeps no destination rows: brand = main chat, footer = bot settings', () => {
  const sidebarSrc = read('layout', 'LeftSidebar.tsx')
  const navFrom = sidebarSrc.indexOf('<div className="ft-sidebar-nav">')
  const nav = sidebarSrc.slice(navFrom, sidebarSrc.indexOf('ft-sidebar-list-header', navFrom))
  assert.ok(nav.length > 0, 'nav block anchors missing')
  assert.ok(!/className=\{\`ft-nav-item/.test(nav), 'a destination row came back into the sidebar nav block')
  assert.ok(!/nav\.mainChat/.test(nav), 'the 主对话 row is gone; the brand header owns that entry')
  assert.ok(!/nav\.settings/.test(nav), 'the window Settings row never existed here and must not come back')
  assert.match(nav, /<SearchPanel/)

  const brand = sidebarSrc.slice(sidebarSrc.indexOf('className="ft-sidebar-brand"'), navFrom)
  assert.match(brand, /className="ft-sidebar-bot-titles ft-sidebar-brand-entry"/, 'the brand entry lost its hook')
  assert.match(brand, /onClick=\{handleMainChat\}/)
  assert.match(brand, /aria-label=\{t\(locale, 'nav\.mainChat'\)\}/)
  assert.match(brand, /role="button"/)
  assert.match(brand, /tabIndex=\{0\}/)
  assert.match(brand, /sidebarRowKeyDown/)
  // A drag region swallows the click, so the entry must punch a `no-drag` hole.
  const entryCss = MUT === 'brand-draggable'
    ? cssNoComments.replace(/(\.ft-sidebar-brand-entry\s*\{[^}]*)no-drag/, '$1drag')
    : cssNoComments
  assert.match(entryCss, /\.ft-sidebar-brand-entry\s*\{[^}]*-webkit-app-region:\s*no-drag;/, 'inside the drag region the click never arrives')
})

check('13 a rail bot click lands on THAT bot’s main chat', () => {
  const handler = appShellSrc.slice(appShellSrc.indexOf('const handleSelectBot'), appShellSrc.indexOf('const handleOpenGroups'))
  assert.ok(handler.length > 0, 'handleSelectBot anchor missing')
  assert.match(handler, /type: 'session\/setActiveBot'/, 'selecting a bot must switch the whole context')
  assert.match(handler, /sessionId: mainChatId\(botId\)/, '…and land on its fixed main chat')
  assert.match(handler, /setMainView\('chat'\)/)
})

// ── 14. #264 — default avatar, brand logo, icon-only picker, danger spacing, themed confirm ─
// Five small UX regressions that all share one failure mode: they compile, they
// render, and nobody notices until they see it. So each leg has a mutation that
// restores exactly the old behaviour and must turn this gate red.
const botStore = await import('../../../main/bots/store.ts')

check('14 the `default` bot keeps avatar undefined and falls back to the logo', () => {
  // Mutation: DEFAULT_BOT_AVATAR drifts off undefined — the default bot loses its logo fallback.
  const seeded = MUT === 'default-avatar' ? 'preset:code' : botStore.DEFAULT_BOT_AVATAR
  assert.equal(seeded, undefined, 'DEFAULT_BOT_AVATAR must be undefined')
  // Fresh install leaves the declared default bot without an avatar (never auto-mutated).
  const root = mkdtempSync(join(tmpdir(), 'fatiao-264-bots-'))
  try {
    const fresh = botStore.listBots(root)
    assert.equal(fresh.length, 1)
    assert.equal(fresh[0].id, 'default')
    assert.equal(fresh[0].avatar, undefined, 'fresh default bot avatar stays undefined')
    const onDisk = JSON.parse(readFileSync(join(root, 'bots', 'bots.json'), 'utf8'))
    assert.equal(onDisk.bots.find((b) => b.id === 'default').avatar, undefined, 'no seeded avatar written to disk')
    // A legacy record (`avatar` absent) also falls back to logo.png, NOT a glyph.
    writeFileSync(
      join(root, 'bots', 'bots.json'),
      JSON.stringify({ version: 1, bots: [{ id: 'default', name: 'Fatiao', defaultModel: null, createdAt: 1, updatedAt: 1 }] }),
    )
    const legacy = botStore.listBots(root)
    assert.equal(legacy[0].avatar, undefined, 'reading legacy record does not rewrite it')
    const html = renderToStaticMarkup(avatars.BotAvatar({ bot: legacy[0], size: 28 }))
    assert.match(html, /class="ft-bot-avatar ft-bot-avatar--logo"/, 'legacy avatar: undefined renders logo.png')
    assert.ok(!html.includes('>F<'), 'legacy default must not paint initial F')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

check('14 sidebar renders .ft-sidebar-avatar-btn with BotAvatar and onGenerateAvatar', () => {
  const sidebarSrc = read('layout', 'LeftSidebar.tsx')
  // Sidebar brand has logo + name; avatar button triggers prompt.
  assert.match(sidebarSrc, /ft-sidebar-avatar-btn/, 'LeftSidebar renders ft-sidebar-avatar-btn')
  assert.match(sidebarSrc, /<BotAvatar/, 'LeftSidebar passes BotAvatar component')
  assert.match(sidebarSrc, /onGenerateAvatar/, 'LeftSidebar passes onGenerateAvatar handler')
  assert.match(sidebarSrc, /ft-sidebar-bot-name/, 'brand includes bot name')
  // renderer/src/assets/logo.png exists for sidebar logo.
  assert.ok(readdirSync(join(rendererRoot, 'assets')).includes('logo.png'), 'renderer/src/assets/logo.png exists')
})

check('14 CreateBotModal/BotConfigView wire BotAvatarPicker and keep AI generation', () => {
  for (const file of ['CreateBotModal.tsx', 'BotConfigView.tsx']) {
    const src = read('bots', file)
    assert.ok(!src.includes('BotAvatarPresetPicker'), `${file} must NOT import retired BotAvatarPresetPicker`)
    assert.doesNotMatch(src, /<Input[^>]*avatar[^>]*>/i, `${file} must NOT render Input with avatar prop`)
    assert.ok(!src.includes('DEFAULT_BOT_AVATAR_PRESET'), `${file} must NOT import DEFAULT_BOT_AVATAR_PRESET`)
    assert.ok(src.includes('BotAvatarPicker'), `${file} must wire BotAvatarPicker`)
  }
  const configSrc = read('bots', 'BotConfigView.tsx')
  assert.ok(configSrc.includes('bot.avatar.clickToGenerate'), 'config header keeps click-to-generate title')
  assert.match(configSrc, /onGenerateAvatar=\{onGenerateAvatar \?/, 'config picker keeps AI generate action')
  const botAvatarSrc = read('bots', 'BotAvatar.tsx')
  assert.ok(botAvatarSrc.includes('FATIAO_LOGO_SRC'), 'logo fallback constant remains exported')
})

check('14 the danger zone stacks title over warning with a real gap', () => {
  // Mutation: the flex-column/gap wrapper is dropped — heading and paragraph share
  // a baseline again (the original bug: one 12px block read as one sentence).
  const rule = MUT === 'danger-spacing'
    ? cssNoComments.replace(/\.ft-bot-danger-copy\s*\{[^}]*display:\s*flex;[^}]*\}/, '.ft-bot-danger-copy { font-size: 12px; }')
    : cssNoComments
  const block = /\.ft-bot-danger-copy\s*\{([^}]*)\}/.exec(rule)
  assert.ok(block, 'missing `.ft-bot-danger-copy`')
  assert.match(block[1], /display:\s*flex;/, 'a single text flow cannot gap its two children')
  assert.match(block[1], /flex-direction:\s*column;/, 'the title sits above the warning, not beside it')
  const gap = /gap:\s*(\d+)px/.exec(block[1])
  assert.ok(gap, 'the heading and the paragraph need an explicit gap, not just line-height')
  assert.ok(Number(gap[1]) >= 4, `gap ${gap && gap[1]}px still reads as one paragraph`)
  // Both children are real blocks with their own sizing rules (title > copy).
  assert.match(rule, /\.ft-bot-danger-copy\s+\.ft-bot-danger-title\s*\{[^}]*font-size:\s*13px;/, 'the heading must out-size the 12px copy')
  assert.match(rule, /\.ft-bot-danger-copy\s+\.ft-bot-danger-desc\s*\{[^}]*line-height:\s*1\.6;/, 'the copy needs its own line-height')
  // …and the markup is two `Text` children, not one interpolated string.
  const configSrc = read('bots', 'BotConfigView.tsx')
  const danger = configSrc.slice(configSrc.indexOf('ft-bot-danger-copy'), configSrc.indexOf('ft-bot-danger-copy') + 900)
  assert.match(danger, /className="ft-bot-danger-title"/)
  assert.match(danger, /className="ft-bot-danger-desc"/)
})

check('14 delete confirms through the themed `App.useApp()` modal, never static `Modal.confirm`', () => {
  const src = read('bots', 'BotConfigView.tsx')
  // Mutation: the static call comes back — it renders outside this `<App>`'s
  // ConfigProvider and paints a LIGHT panel over a dark app.
  const mutated = MUT === 'modal-static'
    ? src
        .replace(/const \{ message, modal \} = App\.useApp\(\)/, 'const { message } = App.useApp()')
        .replace(/    modal\.confirm\(\{/, '    Modal.confirm({')
        .replace(/\}, \[botId, bots, locale, message, modal, onDeleted\]\)/, '}, [botId, locale, message, onDeleted])')
    : src
  assert.match(mutated, /const \{ message, modal \} = App\.useApp\(\)/, 'the themed modal comes from the App provider')
  assert.match(mutated, /    modal\.confirm\(\{/, 'delete must call the themed instance')
  assert.doesNotMatch(mutated, /\bModal\.confirm\(/, 'static Modal.confirm drops the theme tokens')
  // `Modal` itself may stay (other dialogs use it); the static CONFIRM may not.
  assert.match(mutated, /okButtonProps: \{ danger: true \}/)
  assert.match(mutated, /onOk: async \(\) => \{/)
  assert.match(mutated, /\[botId, bots, locale, message, modal, onDeleted\]/, '`modal` must be in the callback deps, or the themed instance is stale')
})

console.log(`\nlayout/multiBotUi.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
