/**
 * #252 — Bot Config view model. Pure: no React, no IPC, no i18n (labels are the
 * caller's job), so `layout/multiBotUi.selfcheck.mjs` can drive the real rules.
 *
 * The seven tabs are the product contract for a bot's config surface. Two rules
 * live here rather than in JSX because they are the ones that can bite:
 *   · `default` is deletable like any other bot, but the LAST remaining bot is
 *     locked (host side: `E_BOT_LAST_ONE`), so with one bot nothing can be deleted;
 *   · deleting any bot (including `default`) lands on a surviving bot's main chat,
 *     never on a dead id (`state/mainChat.ts#mainChatId`).
 *
 * #265 put `plugins` beside `skills`: both are the SHARED catalog seen through
 * this bot's switches. Nothing is installed or deleted here — that is the
 * Marketplace — so a toggle on bot A must never move bot B's row.
 */
import { DEFAULT_BOT_ID, mainChatId } from '../state/mainChat'

export const BOT_CONFIG_TABS = ['general', 'memory', 'skills', 'plugins', 'cron', 'credentials', 'channels'] as const
export type BotConfigTab = (typeof BOT_CONFIG_TABS)[number]

/** i18n keys, one per tab, in tab order. */
export const BOT_CONFIG_TAB_KEYS: Record<BotConfigTab, string> = {
  general: 'bot.tab.general',
  memory: 'bot.tab.memory',
  skills: 'bot.tab.skills',
  plugins: 'bot.tab.plugins',
  cron: 'bot.tab.cron',
  credentials: 'bot.tab.credentials',
  channels: 'bot.tab.channels',
}

export interface BotConfigTabSpec {
  id: BotConfigTab
  labelKey: string
}

export function botConfigTabs(): BotConfigTabSpec[] {
  return BOT_CONFIG_TABS.map((id) => ({ id, labelKey: BOT_CONFIG_TAB_KEYS[id] }))
}

/** Any bot is deletable while at least 2 exist; the last remaining bot is locked (rendered disabled, never hidden). */
export function canDeleteBot(
  botId: string | null | undefined,
  botsOrCount: readonly Pick<BotRecord, 'id'>[] | number,
): boolean {
  const id = typeof botId === 'string' ? botId.trim() : ''
  if (!id) return false
  const count = Array.isArray(botsOrCount) ? botsOrCount.length : typeof botsOrCount === 'number' ? botsOrCount : 0
  return count > 1
}

/**
 * A bot delete is destructive and irreversible (the cascade removes sessions,
 * artifacts, memory, skills, cron jobs and channel bindings), so it always goes
 * through the confirmation modal. Kept as a function, not a constant, so the rule
 * has a name at the call site and a place to grow.
 */
export function needsDeleteConfirm(
  botId: string | null | undefined,
  botsOrCount: readonly Pick<BotRecord, 'id'>[] | number,
): boolean {
  return canDeleteBot(botId, botsOrCount)
}

/** What the delete confirmation warns about — one row each, mapped to i18n in the modal. */
export const DELETE_IMPACT_KEYS = ['sessions', 'memory', 'skills', 'cron', 'channels', 'credentials'] as const

/** The surviving bot the UI should land on after deleting `deletedBotId`. */
export function nextBotAfterDelete(
  deletedBotId: string | null | undefined,
  bots?: readonly Pick<BotRecord, 'id'>[],
): string {
  const deleted = typeof deletedBotId === 'string' ? deletedBotId.trim() : ''
  if (Array.isArray(bots) && bots.length > 0) {
    const survivor = bots.find((b) => b.id !== deleted)
    if (survivor) return survivor.id
  }
  return deleted !== DEFAULT_BOT_ID ? DEFAULT_BOT_ID : ''
}

/** Where the UI goes after a successful delete: a surviving bot's main chat. */
export function mainChatAfterBotDelete(
  deletedBotId: string | null | undefined,
  bots?: readonly Pick<BotRecord, 'id'>[],
): string {
  const nextBotId = nextBotAfterDelete(deletedBotId, bots)
  return mainChatId(nextBotId || DEFAULT_BOT_ID)
}

/** Cron rows are per bot: the target is this bot's main chat, or a fresh session. */
export type CronTargetSession = 'main' | 'new'
export const CRON_TARGETS: readonly CronTargetSession[] = ['main', 'new']
export function cronTargetSessionKey(target: CronTargetSession): string {
  return target === 'new' ? 'bot.cron.target.new' : 'bot.cron.target.main'
}

/** `HH:MM`, 00:00–23:59. Used by the cron tab before it hands a value to the pack. */
export function isValidDailyAt(value: string): boolean {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof value === 'string' ? value.trim() : '')
  return m !== null
}

/**
 * Rail order: `default` (Fatiao) is pinned first — it is the pre-#248 install and
 * the fixed landing spot — then the custom bots by name. Input untouched.
 */
export function sortBotsForRail(bots: readonly BotRecord[]): BotRecord[] {
  const list = Array.isArray(bots) ? [...bots] : []
  return list.sort((a, b) => {
    if (a.id === DEFAULT_BOT_ID) return -1
    if (b.id === DEFAULT_BOT_ID) return 1
    return a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name)
  })
}
