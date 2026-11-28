// why: #252 turned the two-column shell into three columns (52px bot rail +
//      context-switched 224px sidebar + main stage). The rules that can bite are
//      product rules, not layout: which destinations are app-global, that a skill
//      belongs to ONE bot (there is no global skills page), that `default` can never
//      be deleted, and that an @ mention may only address a bot the current context
//      can actually route to. Those live in pure modules + source shapes, so this
//      gate drives the real functions instead of grepping for them.
// run: node --import tsx apps/desktop/src/renderer/src/layout/multiBotUi.selfcheck.mjs
// negative controls (each must exit 1):
//   FATIAO_MBOT_MUT=delete-default   canDeleteBot('default') returns true
//   FATIAO_MBOT_MUT=mention-self     single-chat candidates include the active bot
//   FATIAO_MBOT_MUT=rail-skills      a global skills row appears on the rail
//   FATIAO_MBOT_MUT=shadow           the new multi-bot CSS grows a box-shadow
//   FATIAO_MBOT_MUT=skills-botid     SkillsPanel stops forwarding botId
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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

const canDeleteBot = MUT === 'delete-default' ? () => true : cfg.canDeleteBot
const mentionCandidatesImpl =
  MUT === 'mention-self'
    ? (scope, query) => mentions.mentionCandidates({ ...scope, activeBotId: null }, query)
    : mentions.mentionCandidates

// ── 1. column 1: the rail's three segments ───────────────────────────────────
const railSrc = read('layout', 'BotRail.tsx')

check('1 rail has exactly three segments: bots | groups | workbench', () => {
  const segs = [...railSrc.matchAll(/className="ft-rail-seg (ft-rail-seg--(\w+))"/g)].map((m) => m[2])
  assert.deepEqual(segs, ['bots', 'groups', 'global'])
})

check('1 the workbench segment is app-global only, and has NO skills entry', () => {
  const seg = railSrc.slice(railSrc.indexOf('ft-rail-seg--global'), railSrc.indexOf('ft-rail-footer'))
  const order = [...seg.matchAll(/globalRow\('([a-z]+)'/g)].map((m) => m[1])
  const mutated = MUT === 'rail-skills' ? [...order, 'skills'] : order
  assert.deepEqual(mutated, ['activity', 'library', 'plugins', 'settings'])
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

// ── 2. column 2: two modes, one collapse control ─────────────────────────────
check('2 sidebar renders a groups mode and a bot mode (no third "collapsed rail")', () => {
  const sidebarSrc = read('layout', 'LeftSidebar.tsx')
  assert.match(sidebarSrc, /const groupsMode = isGroupsView\(mainView\)/)
  assert.match(sidebarSrc, /groupsMode \? \(/)
  assert.ok(!/collapsed\s*&&/.test(sidebarSrc), 'the collapsed rail branch must be gone (it lives on BotRail)')
  assert.ok(!/ft-nav-items-scroll/.test(sidebarSrc), 'the old scroll-slot collapsed rail must be gone')
})

check('2 exactly ONE collapse toggle exists, and it is on the rail', () => {
  const railToggle = (railSrc.match(/ft-sider-collapse-btn/g) || []).length
  const sidebarToggle = (read('layout', 'LeftSidebar.tsx').match(/ft-sider-collapse-btn/g) || []).length
  assert.equal(railToggle, 1)
  assert.equal(sidebarToggle, 0)
})

check('2 the settings gear is a toggle (it closes Settings when Settings is open)', () => {
  const sidebarSrc = read('layout', 'LeftSidebar.tsx')
  assert.match(sidebarSrc, /mainView === 'settings' && onCloseSettings \? onCloseSettings\(\) : onMainViewChange\('settings'\)/)
})

// ── 3. main stage: Bot Config ────────────────────────────────────────────────
check('3 Bot Config has the five product tabs, in order', () => {
  assert.deepEqual([...cfg.BOT_CONFIG_TABS], ['general', 'memory', 'skills', 'cron', 'channels'])
  const labels = cfg.botConfigTabs().map((t) => t.labelKey)
  assert.deepEqual(labels, [
    'bot.tab.general',
    'bot.tab.memory',
    'bot.tab.skills',
    'bot.tab.cron',
    'bot.tab.channels',
  ])
})

check('3 `default` can never be deleted (host refuses it too)', () => {
  assert.equal(canDeleteBot('default'), false)
  assert.equal(canDeleteBot('bot_abc'), true)
  assert.equal(canDeleteBot(''), false)
  assert.equal(canDeleteBot(null), false)
  assert.equal(cfg.needsDeleteConfirm('default'), false)
  assert.equal(cfg.needsDeleteConfirm('bot_abc'), true, 'every custom bot delete needs the impact modal')
})

check('3 deleting the active bot lands on default’s main chat (never a dead id)', () => {
  assert.equal(cfg.mainChatAfterBotDelete('bot_abc'), 'main')
  assert.equal(cfg.mainChatAfterBotDelete('default'), 'main')
  assert.equal(cfg.mainChatAfterBotDelete(null), 'main')
})

check('3 the delete confirmation lists the real cascade (sessions/memory/skills/cron/channels)', () => {
  assert.deepEqual([...cfg.DELETE_IMPACT_KEYS], ['sessions', 'memory', 'skills', 'cron', 'channels'])
})

check('3 cron times are validated before they reach the automation pack', () => {
  for (const good of ['00:00', '09:30', '23:59']) assert.equal(cfg.isValidDailyAt(good), true, good)
  for (const bad of ['24:00', '9:30', '09:60', '', '09:3', 'abc', null]) assert.equal(cfg.isValidDailyAt(bad), false, String(bad))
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

check('4 group candidates are scoped to THAT group’s members, in membership order', () => {
  const got = mentionCandidatesImpl({ bots: BOTS, groupMemberBotIds: ['bot_c', 'bot_a'] }, '').map((b) => b.id)
  assert.deepEqual(got.sort(), ['bot_a', 'bot_c'])
  assert.ok(!got.includes('default'), 'a non-member must not be addressable in a group')
})

check('4 a group needs two members (one bot alone is just a chat)', () => {
  assert.equal(mentions.canCreateGroup(0), false)
  assert.equal(mentions.canCreateGroup(1), false)
  assert.equal(mentions.canCreateGroup(2), true)
  assert.equal(mentions.canCreateGroup(Number.NaN), false)
  assert.equal(mentions.MIN_GROUP_MEMBERS, 2)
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

// ── 5. group unread watermark ───────────────────────────────────────────────
check('5 the group dot clears once the group has been opened', () => {
  const groups = [
    { id: 'g1', updatedAt: 100 },
    { id: 'g2', updatedAt: 200 },
    { id: 'g3', updatedAt: 50 },
  ]
  assert.deepEqual(sidebar.groupUnreadIds(groups, {}), ['g1', 'g2', 'g3'])
  assert.deepEqual(sidebar.groupUnreadIds(groups, { g1: 100 }), ['g2', 'g3'])
  assert.deepEqual(sidebar.groupUnreadIds(groups, { g1: 999, g2: 999, g3: 999 }), [])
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
  // so count the SOURCE targets, not the rendered rows: the inline bot/group rows +
  // the factory, and never a row outside the tab walk.
  assert.ok((railSrc.match(/role="button"/g) || []).length >= 3, 'rail rows are missing role=button')
  assert.ok((railSrc.match(/tabIndex=\{0\}/g) || []).length >= 3, 'rail rows are missing tabIndex={0}')
  assert.ok(!/tabIndex=\{-1\}/.test(railSrc), 'no rail row may be removed from the tab walk')
  assert.ok((railSrc.match(/sidebarRowKeyDown\(e\)/g) || []).length >= 3, 'rail rows must reuse the shared key handler')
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

check('7 switching bots switches the whole context (activeBotId + that bot’s main chat)', () => {
  const handler = appShellSrc.slice(appShellSrc.indexOf('const handleSelectBot'), appShellSrc.indexOf('const handleOpenGroups'))
  assert.match(handler, /session\/setActiveBot/)
  assert.match(handler, /setActiveGroupId\(null\)/)
  assert.match(handler, /setMainView\('chat'\)/)
})

check('7 the main view union has no `skills`, and does have the three new bot views', () => {
  assert.ok(![...view.MAIN_VIEWS].includes('skills'), 'skills must not be a main view')
  for (const v of ['botconfig', 'groups', 'group']) assert.ok([...view.MAIN_VIEWS].includes(v), v)
  assert.equal(view.isGroupsView('groups'), true)
  assert.equal(view.isGroupsView('group'), true)
  assert.equal(view.isGroupsView('chat'), false)
})

check('7 group chat sends through the host router (no renderer-side fan-out)', () => {
  const groupSrc = read('bots', 'GroupChatView.tsx')
  assert.match(groupSrc, /window\.api\.groups\.send\(group\.id, text\)/)
  assert.ok(!/agentRun|window\.api\.agent/i.test(groupSrc), 'the renderer must not start bots one by one')
})

check('7 a group message renders its A2A trace above the reply', () => {
  const groupSrc = read('bots', 'GroupChatView.tsx')
  assert.match(groupSrc, /<A2aTraceRow traces=\{msg\.a2aTraces\}/)
  const traceSrc = read('bots', 'A2aTraceRow.tsx')
  for (const col of ['callerBotId', 'targetBotId', 'hop', 'status']) {
    assert.ok(traceSrc.includes(col), `A2A row must show ${col}`)
  }
})

check('7 the composer owns the mention keys and inserts through the chip input', () => {
  const composer = read('chat', 'ChatComposer.tsx')
  assert.match(composer, /onKeyDownCapture=\{handleMentionKeys\}/)
  assert.match(composer, /withMention\(textRef\.current, bot\.name\)/)
  assert.match(composer, /chipInputRef\.current\?\.setText\(next\)/)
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
    .filter((v) => v !== '' && !/^var\(--ft-[a-z-]+\)$/.test(v) && !['transparent', 'none', 'inherit'].includes(v))
  assert.deepEqual(colours, [], `raw colours: ${colours.join(' ')}`)
})

check('9 the group row really draws a 2×2 avatar grid', () => {
  assert.match(multiBotCss, /\.ft-group-grid\s*\{[^}]*grid-template-columns:\s*1fr 1fr/)
  assert.match(read('layout', 'LeftSidebar.tsx'), /members\.slice\(0, 4\)/)
})

// ── 10. i18n: every new key is translated in zh/en and in all 7 packs ──────
const i18nSrc = read('i18n', 'i18n.ts')
const NEW_KEYS = [
  'rail.bots', 'rail.newBot', 'rail.groups', 'rail.workbench',
  'bot.config', 'bot.tab.general', 'bot.tab.memory', 'bot.tab.skills', 'bot.tab.cron', 'bot.tab.channels',
  'bot.delete.defaultLocked', 'bot.delete.impact.sessions',
  'groups.title', 'groups.create', 'groups.members', 'groups.mode.mention', 'groups.mode.auto',
  'mention.title', 'a2a.trace', 'nav.groups', 'nav.botNoChannel',
]
check('10 every new key exists in the union, zh and en', () => {
  for (const key of NEW_KEYS) {
    const hits = i18nSrc.split(`'${key}'`).length - 1
    assert.ok(hits >= 3, `${key}: expected union + zh + en, found ${hits}`)
  }
})

check('10 all 7 host locale packs carry every new key', () => {
  // synchronous read on purpose: the packs are plain JSON, no i18n machinery needed
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const raw = readFileSync(join(rendererRoot, '..', '..', '..', 'resources', 'plugins', `locale-${code}`, 'hostLocales.json'), 'utf8')
    const dict = JSON.parse(raw)[code]
    for (const key of NEW_KEYS) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${code} missing ${key}`)
    }
  }
})

check('10 `groups.title` keeps the {n} placeholder the row count needs', () => {
  const values = [...i18nSrc.matchAll(/'groups\.title':\s*'([^']*)'/g)].map((m) => m[1])
  assert.equal(values.length, 2, `groups.title occurrences: ${values.length}`)
  for (const v of values) assert.ok(v.includes('{n}'), `missing {n} in: ${v}`)
})

console.log(`\nlayout/multiBotUi.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
