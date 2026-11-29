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
//   FATIAO_MBOT_MUT=cli-mention      #256 group candidates drop the CLI participants
//   FATIAO_MBOT_MUT=mention-active    groupMentionIds stops excluding the focused group
//   FATIAO_MBOT_MUT=mention-badge     the sidebar/rail lose their `@` badge markup
//   FATIAO_MBOT_MUT=desktop-icon      OutputPanel falls back to the browser globe
//   FATIAO_MBOT_MUT=rail-add          the rail `+` loses its 36px box
//   FATIAO_MBOT_MUT=preset-svg        one preset avatar glyph goes missing
//   FATIAO_MBOT_MUT=head-preview      the config header avatar falls back to the SAVED bot
//   FATIAO_MBOT_MUT=rail-inset        the rail loses its darwin (traffic-light) inset
//   FATIAO_MBOT_MUT=rail-tooltip      the rail tooltips lose their `placement="right"`
//   FATIAO_MBOT_MUT=rail-toggle       the collapse toggle shrinks back to 28px
//   FATIAO_MBOT_MUT=rail-divider      the host/plugin group boundary is dropped
//   FATIAO_MBOT_MUT=brand-draggable   the sidebar brand entry goes back inside the drag region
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
const groupChat = await import('../bots/GroupChatView.tsx')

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

check('2 the bottom-right sidebar button is Bot Settings (pencil), not the window Settings', () => {
  const sidebarSrc = read('layout', 'LeftSidebar.tsx')
  const at = sidebarSrc.indexOf('className="ft-sidebar-settings-btn"')
  assert.ok(at > 0, 'the bottom-right button disappeared')
  const tag = sidebarSrc.slice(sidebarSrc.lastIndexOf('<Button', at), sidebarSrc.indexOf('/>', at))
  assert.match(tag, /icon=\{<EditOutlined \/>\}/, 'the pencil is the affordance')
  assert.match(tag, /onClick=\{onOpenBotConfig\}/, 'it opens Bot Settings')
  assert.match(tag, /aria-label=\{t\(locale, 'bot\.config'\)\}/)
  assert.ok(!/onMainViewChange\('settings'\)/.test(tag), 'the window Settings page does not live here any more')
})

check('2 the window Settings page is still reachable, from the rail', () => {
  assert.match(railSrc, /globalRow\('settings', 'nav\.settings', <SettingOutlined \/>\)/)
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

check('7 groups are live: `groups:changed` re-lists and lights the unfocused `@user` badge', () => {
  assert.match(appShellSrc, /window\.api\.groups\.onChanged\(/)
  const effect = appShellSrc.slice(
    appShellSrc.indexOf('window.api.groups.onChanged'),
    appShellSrc.indexOf('const handleBotDeleted'),
  )
  assert.match(effect, /refreshBots\(\)/, 'a group create/rename/member/delete must re-list')
  assert.match(effect, /payload\??\.mentionedUser/, 'the send push carries the @user signal')
  assert.match(effect, /handleUserMentioned\(payload\.groupId\)/, 'rail + sidebar badges must light while GroupChatView is unmounted')
  // The wire exists on both sides: preload listener + typed renderer surface.
  const preloadSrc = read('..', '..', 'preload', 'index.ts')
  assert.match(preloadSrc, /ipcRenderer\.on\('groups:changed', handler\)/)
  assert.match(read('env.d.ts'), /onChanged: \(cb: \(payload: GroupsChangedEvent\) => void\)/)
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

check('9 the group create form body scrolls so Permission mode is never clipped', () => {
  assert.match(read('bots', 'CreateGroupModal.tsx'), /className="ft-bot-form ft-group-create-form"/)
  assert.match(multiBotCss, /\.ft-group-create-form\s*\{[^}]*max-height:\s*62vh;[^}]*overflow-y:\s*auto;/)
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
  'groups.mentionBadge',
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

// #256 — the keys the group UI actually asks for, harvested from the sources so a
// new `t(locale, '...')` cannot ship as a literal key string on screen. Mutations
// drop the pack copies / the zh copy to prove the scan sees the real call sites.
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
const groupUiKeys = () => {
  const found = new Set()
  for (const file of ['GroupChatView.tsx', 'CreateGroupModal.tsx', 'BotMentionPopover.tsx']) {
    for (const m of read('bots', file).matchAll(/\bt\(locale,\s*'([^']+)'/g)) found.add(m[1])
  }
  // Keys reached through an indirection at the call site but still displayed.
  for (const k of ['groups.cli.progress.status', 'groups.cli.progress.tool',
    'groups.cli.progress.thought', 'groups.cli.progress.delta',
    'groups.cli.preserved.dirty', 'groups.cli.preserved.unmerged',
    'groups.cli.preserved.missing', 'groups.cli.preserved.error',
    'groups.cli.auth.ok', 'groups.cli.auth.missing', 'groups.cli.auth.unknown']) found.add(k)
  return [...found].sort()
}
check('10 every key the group UI asks for exists in zh, en and all 7 packs', () => {
  const keys = groupUiKeys()
  assert.ok(keys.length >= 40, `harvested only ${keys.length} group UI keys`)
  const zhDict = dictOf(i18nSrc, 'const zh: Record<MessageKey, string> = {')
  const enDict = dictOf(i18nSrc, 'const en: Record<MessageKey, string> = {')
  const missing = []
  for (const key of keys) {
    if (typeof zhDict[key] !== 'string' || zhDict[key] === '') missing.push(`zh:${key}`)
    if (typeof enDict[key] !== 'string' || enDict[key] === '') missing.push(`en:${key}`)
    if (!i18nSrc.includes(`'${key}'`)) missing.push(`union:${key}`)
  }
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const raw = readFileSync(join(rendererRoot, '..', '..', '..', 'resources', 'plugins', `locale-${code}`, 'hostLocales.json'), 'utf8')
    // A missing copy must fail here, not silently render the key in the app.
    const dict = code === 'es' && MUT === 'i18n-pack' ? dropKeys(JSON.parse(raw)[code], keys) : JSON.parse(raw)[code]
    for (const key of keys) {
      // placeholders must survive translation ({n} is the only one in this family)
      const want = (zhDict[key].match(/\{[^}]+\}/g) ?? []).sort().join()
      const got = (dict[key] ?? '').match(/\{[^}]+\}/g) ?? []
      if (typeof dict[key] !== 'string' || dict[key] === '' || got.sort().join() !== want) {
        missing.push(`${code}:${key}`)
      }
    }
  }
  assert.deepEqual(missing, [], `keys that would render raw: ${missing.join(' ')}`)
})

check('10 `groups.title` keeps the {n} placeholder the row count needs', () => {
  const values = [...i18nSrc.matchAll(/'groups\.title':\s*'([^']*)'/g)].map((m) => m[1])
  assert.equal(values.length, 2, `groups.title occurrences: ${values.length}`)
  for (const v of values) assert.ok(v.includes('{n}'), `missing {n} in: ${v}`)
})

// ── 11. #256 — unified participants: user seat, CLI agents, @user badges ────
const PARTICIPANTS = [
  { id: 'user:local', name: 'You', kind: 'user' },
  { id: 'bot_a', name: 'Analyst', kind: 'bot' },
  { id: 'cli:codex:ab12', name: 'Codex', kind: 'cli', driver: 'codex' },
  { id: 'cli:pi:cd34', name: 'Pi', kind: 'cli', driver: 'pi' },
]
const cliParticipantsImpl =
  MUT === 'cli-mention'
    ? PARTICIPANTS.filter((p) => p.kind !== 'cli')
    : PARTICIPANTS

check('11 group candidates include the CLI participants, never the human seat', () => {
  const got = mentionCandidatesImpl({ bots: BOTS, groupParticipants: cliParticipantsImpl }, '').map((b) => b.id)
  assert.deepEqual(got, ['bot_a', 'cli:codex:ab12', 'cli:pi:cd34'], 'bots and CLIs share ONE candidate pool')
  assert.ok(!got.includes('user:local'), 'you cannot @ yourself')
  const typed = mentionCandidatesImpl({ bots: BOTS, groupParticipants: cliParticipantsImpl }, 'cod').map((b) => b.id)
  assert.deepEqual(typed, ['cli:codex:ab12'], 'a CLI is addressable by name')
})

check('11 hasUserMention reads the structured list, never the text', () => {
  const user = { id: 'user:local', kind: 'user', displayName: 'You' }
  assert.equal(mentions.hasUserMention({ mentions: [user] }), true)
  assert.equal(mentions.hasUserMention({ mentions: [{ id: 'bot_a', kind: 'bot', displayName: 'Analyst' }] }), false)
  assert.equal(mentions.hasUserMention({ mentions: [] }), false)
  assert.equal(mentions.hasUserMention({}), false)
  assert.equal(mentions.hasUserMention(null), false)
  assert.equal(mentions.hasUserMention(undefined), false)
  assert.equal(mentions.LOCAL_USER_ID, 'user:local', 'the host names the human seat exactly this')
  assert.equal(mentions.isLocalUser('user:local'), true)
  assert.equal(mentions.isLocalUser('bot_a'), false)
})

check('11 splitMentionSegments pills every mention and leaves hostile text inert', () => {
  const list = [
    { id: 'user:local', kind: 'user', displayName: 'You' },
    { id: 'cli:codex:ab12', kind: 'cli', displayName: 'Codex' },
  ]
  const segs = mentions.splitMentionSegments('hi @You, ask @Codex now', list)
  assert.deepEqual(
    segs.map((s) => [s.text, s.mention?.id ?? null]),
    [
      ['hi ', null],
      ['@You', 'user:local'],
      [', ask ', null],
      ['@Codex', 'cli:codex:ab12'],
      [' now', null],
    ],
  )
  // No list ⇒ one plain run: an `@` in prose is not a mention.
  assert.deepEqual(mentions.splitMentionSegments('hi @You', []), [{ text: 'hi @You' }])
  // A word boundary is required, and the id form is addressable too.
  assert.deepEqual(
    mentions.splitMentionSegments('@CodexIV', list).map((s) => s.mention?.id ?? null),
    [null],
  )
  assert.deepEqual(
    mentions.splitMentionSegments('ping @user:local', list).map((s) => s.mention?.id ?? null),
    [null, 'user:local'],
  )
  // Display names are data, not markup: they are never re-interpreted.
  const hostile = [{ id: 'bot_x', kind: 'bot', displayName: '<img onerror=alert(1)>' }]
  const out = mentions.splitMentionSegments('hi @<img onerror=alert(1)>', hostile)
  assert.equal(out.map((s) => s.text).join(''), 'hi @<img onerror=alert(1)>')
})

check('11 groupMentionIds drops the group you are looking at and keeps the rest', () => {
  const impl = MUT === 'mention-active' ? (ids) => new Set(ids) : sidebar.groupMentionIds
  const mentioned = new Set(['g1', 'g2'])
  assert.deepEqual([...impl(mentioned, 'g1')].sort(), ['g2'])
  assert.deepEqual([...impl(mentioned, 'g9')].sort(), ['g1', 'g2'])
  assert.deepEqual([...impl(mentioned, null)].sort(), ['g1', 'g2'])
  assert.deepEqual([...impl(new Set(), 'g1')], [])
  assert.notEqual(impl(mentioned, null), mentioned, 'must return a NEW set, never the caller’s')
  assert.deepEqual([...mentioned].sort(), ['g1', 'g2'], 'the input set must not be mutated')
})

check('11 GroupChatView keeps the human seat and shows the CLI boundary', () => {
  const groupSrc = read('bots', 'GroupChatView.tsx')
  // The panel may never offer "remove" for the human seat.
  const parts = [
    { id: 'user:local', kind: 'user', displayName: 'You' },
    { id: 'bot_a', kind: 'bot', displayName: 'Analyst' },
    { id: 'cli:x', kind: 'cli', displayName: 'X' },
  ]
  assert.equal(groupChat.removableParticipant(parts, 'user:local'), false, 'the human seat is not removable')
  assert.equal(groupChat.removableParticipant(parts, 'bot_a'), true)
  assert.equal(groupChat.removableParticipant(parts, 'cli:x'), true)
  assert.equal(groupChat.removableParticipant(parts, 'nobody'), true, 'an unknown id is not the human')
  assert.match(groupSrc, /const canRemove = removableParticipant\(participants, participant\.id\)/)
  // A record written before #256 has no participants array and must still render.
  assert.deepEqual(groupChat.groupParticipantsOf({ memberBotIds: ['bot_a'] }), [
    { id: 'bot_a', kind: 'bot', displayName: 'bot_a' },
  ])
  assert.deepEqual(groupChat.groupParticipantsOf({ participants: parts, memberBotIds: ['bot_a'] }), parts)
  // permissionMode + the real workdir/worktreePath are on screen.
  assert.match(groupSrc, /data-permission-mode=\{cli\.permissionMode\}/)
  assert.match(groupSrc, /cli\.worktreePath \?\? cli\.workdir/)
  assert.match(groupSrc, /cli\.worktreePath \|\| cli\.workdir/)
  assert.match(groupSrc, /'groups\.cli\.permission\.edit' : 'groups\.cli\.permission\.readonly'/, 'the boundary is labelled, not implied')
  // A dirty/unmerged worktree that survived teardown is surfaced, with its path.
  assert.match(groupSrc, /data-banner="preserved-worktree"/)
  assert.match(groupSrc, /value\?\.preservedWorktree\?\.preserved/)
  assert.match(groupSrc, /<code className="ft-preserved-path">/)
  assert.match(groupSrc, /\.filter\(\(w\) => w\.preserved\)/)
  // Every #256 IPC the stage needs is wired.
  for (const call of [
    'window.api.groups.probeCli(',
    'window.api.groups.addCliMember(',
    'window.api.groups.resetCliSession(',
    'window.api.groups.onCliProgress(',
  ]) {
    assert.ok(groupSrc.includes(call), `GroupChatView must call ${call}`)
  }
  assert.match(groupSrc, /className=\{`ft-mention-pill ft-mention-pill--\$\{seg\.mention\.kind\}`\}/)
  assert.match(groupSrc, /hasUserMention\(m\)/, 'the ask signal is the structured mention list')
  assert.match(groupSrc, /onUserMentioned\?\.\(group\.id\)/)
})

check('11 CLI messages render a monogram avatar, never a missing-bot ?', () => {
  const groupSrc = read('bots', 'GroupChatView.tsx')
  // The helper is the contract: participant initial first, driver initial second.
  assert.equal(groupChat.cliMonogram('codex', 'Codex'), 'C')
  assert.equal(groupChat.cliMonogram('claude-code', '  qa agent'), 'Q')
  assert.equal(groupChat.cliMonogram(undefined, ''), 'C')
  assert.equal(groupChat.cliMonogram(undefined, undefined), 'C')
  assert.match(groupSrc, /const isCli = msg\.senderKind === 'cli' \|\| msg\.senderType === 'cli'/, 'CLI rows must be identified before the bot fallback')
  assert.match(
    groupSrc,
    /isCli \? \([\s\S]*?ft-group-msg-avatar--cli[\s\S]*?cliMonogram\(senderCli\?\.driver, displayNameOf\(msg\.senderId\)\)/,
    'the CLI branch must render the monogram badge before BotAvatar',
  )
  // Still flat + <=10px: the new badge is covered by the global CSS gates above.
  assert.match(
    multiBotCss,
    /\.ft-group-msg-avatar--cli\s*\{[^}]*border-radius:\s*var\(--ft-radius-(sm|md|lg|pill)\)/,
  )
})

check('11 AppShell owns the badge state and clears it on focus', () => {
  assert.match(appShellSrc, /const \[mentionedGroupIds, setMentionedGroupIds\] = useState<Set<string>>/)
  assert.match(appShellSrc, /const visibleMentionIds = groupMentionIds\(mentionedGroupIds, activeGroupId\)/)
  const select = appShellSrc.slice(appShellSrc.indexOf('const handleSelectGroup'), appShellSrc.indexOf('const handleUserMentioned'))
  assert.match(select, /next\.delete\(groupId\)/, 'opening a group clears its badge')
  const handler = appShellSrc.slice(appShellSrc.indexOf('const handleUserMentioned'), appShellSrc.indexOf('const handleBotDeleted'))
  assert.match(handler, /if \(!groupId \|\| groupId === activeGroupId\) return/, 'the group on screen is not a badge')
  assert.match(appShellSrc, /onUserMentioned=\{handleUserMentioned\}/)
  assert.match(appShellSrc, /mentionedGroupIds=\{visibleMentionIds\}/)
  assert.match(appShellSrc, /groupsMentioned=\{visibleMentionIds\.size > 0\}/)
})

check('11 the sidebar and the rail draw the `@` badge for unfocused mentions', () => {
  // The mutation models "the badge markup was never added" — the source must lose it.
  const stripBadge = (src) => (MUT === 'mention-badge' ? src.replace(/ft-(group|rail)-mention-badge/g, 'ft-badge-removed') : src)
  const sidebarSrc = stripBadge(read('layout', 'LeftSidebar.tsx'))
  const railSource = stripBadge(read('layout', 'BotRail.tsx'))
  assert.match(sidebarSrc, /mentionedGroupIds\?: ReadonlySet<string>/)
  assert.ok(sidebarSrc.includes('ft-group-mention-badge'), 'the group row must draw the mention badge')
  assert.match(sidebarSrc, /mentionedGroupIds\?\.has\(group\.id\) && activeGroupId !== group\.id/)
  assert.match(sidebarSrc, /aria-label=\{t\(locale, 'groups\.mentionBadge'\)\}/)
  assert.match(railSource, /groupsMentioned\?: boolean/)
  assert.ok(railSource.includes('ft-rail-mention-badge'), 'the groups hub must draw the mention badge')
  assert.match(railSource, /groupsMentioned \? \(/, 'a mention outranks the plain unread dot')
  assert.match(railSource, /aria-label=\{t\(locale, 'groups\.mentionBadge'\)\}/)
  // …and both classes are actually styled inside the flat multi-bot block.
  assert.match(multiBotCss, /\.ft-group-mention-badge\s*\{/)
  assert.match(multiBotCss, /\.ft-rail-mention-badge\s*\{/)
  for (const cls of ['.ft-mention-pill', '.ft-mention-pill--user', '.ft-mention-badge', '.ft-group-kind-badge', '.ft-group-perm-badge', '.ft-cli-progress', '.ft-preserved-banner', '.ft-group-cli-member']) {
    assert.ok(multiBotCss.includes(cls), `missing #256 style: ${cls}`)
  }
})

// ── 12. #261 — desktop tab icon, rail `+` box, preset avatars ──────────────
const avatars = await import('../bots/BotAvatar.tsx')
const { renderToStaticMarkup } = await import('react-dom/server')
// tsx compiles these `.tsx` modules with the classic JSX runtime, so `React`
// has to exist globally before a component function is actually CALLED. The
// renderer's vite build uses the automatic runtime and needs nothing.
globalThis.React ??= (await import('react')).default

check('12 OutputPanel uses the Virtual Desktop icon, not the browser globe', () => {
  // The mutation puts the globe back, exactly the regression this pins.
  const src = MUT === 'desktop-icon'
    ? read('output', 'OutputPanel.tsx').replace(/DesktopOutlined/g, 'GlobalOutlined')
    : read('output', 'OutputPanel.tsx')
  assert.doesNotMatch(src, /GlobalOutlined/, 'the browser globe is gone from the output panel')
  assert.match(src, /import \{[^}]*DesktopOutlined[^}]*\} from '@ant-design\/icons'/)
  assert.equal((src.match(/<DesktopOutlined \/>/g) || []).length, 2, 'new-tab button + browser/desktop tab strip icon')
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

check('12 BotAvatar exports the 8 built-in line-art presets', () => {
  const presets = MUT === 'preset-svg' ? avatars.BOT_AVATAR_PRESETS.slice(0, 7) : avatars.BOT_AVATAR_PRESETS
  assert.equal(presets.length, 8, 'preset count')
  assert.equal(avatars.AVATAR_PRESET_PREFIX, 'preset:')
  assert.deepEqual(
    [...presets].map((p) => p.key),
    ['code', 'spark', 'search', 'pen', 'terminal', 'chart', 'globe', 'shield'].map((id) => `preset:${id}`),
  )
  for (const p of presets) assert.ok(p.shapes.length >= 1, `${p.key} has no draw ops`)
  const src = read('bots', 'BotAvatar.tsx')
  assert.match(src, /stroke="currentColor"/, 'presets inherit the theme token, never a fixed colour')
  assert.match(src, /fill="none"/)
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src.split('export const BOT_AVATAR_PRESETS')[1].split('export function botInitial')[0]), 'hex colour in a preset glyph')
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

check('12 image / emoji / initial behaviour is untouched, and a bogus preset is not text', () => {
  const img = renderToStaticMarkup(avatars.BotAvatar({ bot: { name: 'An', avatar: 'https://x/y.png' } }))
  assert.match(img, /^<img class="ft-bot-avatar"/)
  assert.match(img, /src="https:\/\/x\/y.png"/)
  assert.match(renderToStaticMarkup(avatars.BotAvatar({ bot: { name: 'An', avatar: '🐝' } })), />🐝</)
  assert.match(renderToStaticMarkup(avatars.BotAvatar({ bot: { name: '', avatar: '' } })), />\?</)
  assert.match(renderToStaticMarkup(avatars.BotAvatar({ bot: { name: 'analyst', avatar: '' } })), />A</)
  assert.match(renderToStaticMarkup(avatars.BotAvatar({ bot: { name: 'analyst', avatar: 'preset:nope' } })), />A</, 'an unknown preset id falls back to the initial')
})

check('12 both avatar fields offer the one-click strip, and re-clicking clears it', () => {
  for (const file of ['CreateBotModal.tsx', 'BotConfigView.tsx']) {
    assert.match(read('bots', file), /<BotAvatarPresetPicker value=\{avatar\} onSelect=\{setAvatar\} \/>/, `${file} must offer the presets`)
  }
  const src = read('bots', 'BotAvatar.tsx')
  assert.match(src, /onSelect\(active \? '' : preset\.key\)/, 're-clicking the active preset clears it')
  assert.match(src, /aria-label=\{preset\.key\}/, 'labels come from the preset id — no new i18n key to drift')
  assert.match(src, /aria-pressed=\{active\}/)
  assert.match(multiBotCss, /\.ft-avatar-preset\s*\{[^}]*border-radius: var\(--ft-radius-sm\)/, 'the picker stays inside the <=10px radius set')
})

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
  assert.match(mutated, /avatar \}\}/, 'draft `avatar` is passed through')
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
  const src = MUT === 'rail-tooltip' ? railSrc.replaceAll('placement="right"', '') : railSrc
  assert.match(src, /placement="right"/, 'tooltips must open away from the rail, to the right')
  assert.match(src, /mouseEnterDelay=\{0\}/, 'the tooltip may not wait on the native title delay')
  assert.ok(around('bots.map((bot) => {').includes('railTip('), 'bot tiles render bare')
  assert.ok(around('className="ft-rail-add"', { after: false }).includes('railTip('), 'the `+` renders bare')
  assert.ok(around('className={`ft-rail-hub', { after: false }).includes('railTip('), 'the groups hub renders bare')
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
  assert.ok(workbench.lastIndexOf("globalRow('plugins'", divider) > 0, 'the host row group must end before the boundary')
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

console.log(`\nlayout/multiBotUi.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
