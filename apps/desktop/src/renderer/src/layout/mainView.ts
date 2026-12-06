/**
 * #252 — the ONE list of main-stage views.
 *
 * Before the multi-bot rail this union was copy-pasted into `AppShell.tsx` and
 * `LeftSidebar.tsx`; the 3-column layout added `botconfig`, which is where a
 * second copy stops being free. `AppShell` owns the state, `BotRail` +
 * `LeftSidebar` navigate it, `bots/*` views render it.
 *
 * Group chat is deliberately absent (#276 removed it): a chat is ONE bot, and
 * cross-bot work is the A2A bus (`@bot` in a single chat, `a2a.send` in a run).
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
  | 'market'
  | 'automation'
  | 'settings'
  | 'knowledge'
  | 'plugin'
  | 'library'
  | 'botconfig'

/** Every view, in the order the product lists them (used by gates, not by UI). */
export const MAIN_VIEWS: readonly MainView[] = [
  'chat',
  'activity',
  'marketplace',
  'market',
  'automation',
  'settings',
  'knowledge',
  'plugin',
  'library',
  'botconfig',
]
