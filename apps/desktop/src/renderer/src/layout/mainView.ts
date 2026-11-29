/**
 * #252 — the ONE list of main-stage views.
 *
 * Before the multi-bot rail this union was copy-pasted into `AppShell.tsx` and
 * `LeftSidebar.tsx`; the 3-column layout added three more values (`botconfig`,
 * `groups`, `group`), which is where a second copy stops being free. `AppShell`
 * owns the state, `BotRail` + `LeftSidebar` navigate it, `bots/*` views render it.
 *
 * There is deliberately NO `skills` value: skills are managed inside a bot
 * (Bot Config ▸ Skills) or in the Marketplace, so a standalone skills page is
 * not reachable by design. `marketplace` replaced the global `plugins` page
 * (#265) — the rail's third host destination installs/uninstalls BOTH kinds
 * (skills AND plugins) from the shared catalog; a bot page only switches what
 * the catalog installed on or off.
 */
export type MainView =
  | 'chat'
  | 'activity'
  | 'marketplace'
  | 'automation'
  | 'settings'
  | 'knowledge'
  | 'plugin'
  | 'library'
  | 'botconfig'
  | 'groups'
  | 'group'

/** Every view, in the order the product lists them (used by gates, not by UI). */
export const MAIN_VIEWS: readonly MainView[] = [
  'chat',
  'activity',
  'marketplace',
  'automation',
  'settings',
  'knowledge',
  'plugin',
  'library',
  'botconfig',
  'groups',
  'group',
]

/** Column 2 shows the group list instead of the bot's sessions in these views. */
export function isGroupsView(view: MainView): boolean {
  return view === 'groups' || view === 'group'
}
