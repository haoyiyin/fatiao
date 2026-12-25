/**
 * Retired host-integrated Workshop plugins.
 *
 * Official plugin packs folded into the host (#117 / #118 / #119 and earlier
 * RETIRED_BUNDLED_SLUGS) can still be subscribed on Steam from older installs.
 * The Market ▸ Plugins list must omit them while keeping the user's remote
 * Steam subscriptions untouched (multi-machine users on older builds may still
 * rely on them). Skill/bot Workshop rows are never affected.
 */
import { RETIRED_BUNDLED_SLUGS } from '../seedPlugins'
import type { WorkshopKind } from './steamClient'

/** Official publishedFileId → retired plugin slug (verified from catalog git history). */
export const RETIRED_WORKSHOP_PLUGIN_IDS: ReadonlyMap<string, string> = new Map([
  // Pre-catalog retired host/legacy packs
  ['3790848323', 'soul'],
  // #117 host folds
  ['3790847722', 'ask'],
  ['3790847820', 'browser'],
  ['3790847977', 'file'],
  ['3790848413', 'subagent'],
  ['3790848502', 'todo'],
  // #118 host folds
  ['3790847767', 'automation'],
  ['3790848133', 'memory'],
  // #119 host folds (evolution, chime, 7 locales, 15 providers)
  ['3790847926', 'evolution'],
  ['3787333944', 'three-tone-chime'],
  ['3796972427', 'locale-ar'],
  ['3790848680', 'locale-es'],
  ['3790848742', 'locale-ja'],
  ['3790845424', 'locale-ko'],
  ['3790848870', 'locale-ru'],
  ['3790848939', 'locale-vi'],
  ['3790848986', 'locale-zh-hant'],
  ['3829383808', 'provider-anthropic'],
  ['3829384528', 'provider-azure'],
  ['3829385000', 'provider-deepseek'],
  ['3829385611', 'provider-github-copilot'],
  ['3829386276', 'provider-google'],
  ['3829386755', 'provider-groq'],
  ['3829387187', 'provider-minimax'],
  ['3829404979', 'provider-mistral'],
  ['3829405291', 'provider-moonshot'],
  ['3829405469', 'provider-openai'],
  ['3829405752', 'provider-openai-codex'],
  ['3829406049', 'provider-openrouter'],
  ['3829406290', 'provider-qwen'],
  ['3829406442', 'provider-xai'],
  ['3829406621', 'provider-zai'],
])

export function isRetiredWorkshopPlugin(itemId: string, slug?: string): boolean {
  return (
    RETIRED_WORKSHOP_PLUGIN_IDS.has(itemId) ||
    (typeof slug === 'string' && RETIRED_BUNDLED_SLUGS.has(slug))
  )
}

export function buildWorkshopItemSlugMap(opts: {
  tag: WorkshopKind
  subscriptions?: Record<string, { kind: string; slug: string }>
  published?: Record<string, string>
  catalog?: { plugins?: Record<string, string>; skills?: Record<string, string> }
}): Map<string, string> {
  const { tag, subscriptions, published, catalog } = opts
  const map = new Map<string, string>()
  const add = (itemId: unknown, slug: unknown): void => {
    if (typeof itemId !== 'string' || !itemId) return
    if (typeof slug !== 'string' || !slug) return
    if (!map.has(itemId)) map.set(itemId, slug)
  }

  if (tag === 'plugin') {
    for (const [itemId, slug] of RETIRED_WORKSHOP_PLUGIN_IDS) add(itemId, slug)
  }

  if (tag === 'plugin' && catalog?.plugins) {
    for (const [slug, itemId] of Object.entries(catalog.plugins)) add(itemId, slug)
  }
  if (tag === 'skill' && catalog?.skills) {
    for (const [slug, itemId] of Object.entries(catalog.skills)) add(itemId, slug)
  }

  if (published) {
    const prefix = `${tag}:`
    for (const [key, itemId] of Object.entries(published)) {
      if (!key.startsWith(prefix)) continue
      add(itemId, key.slice(prefix.length))
    }
  }

  if (subscriptions) {
    for (const [itemId, entry] of Object.entries(subscriptions)) {
      if (!entry || entry.kind !== tag) continue
      add(itemId, entry.slug)
    }
  }

  return map
}

export function filterAndTagWorkshopItems<T extends { itemId: string; slug?: string }>(
  items: readonly T[],
  tag: WorkshopKind,
  slugByItemId: ReadonlyMap<string, string>,
): T[] {
  const out: T[] = []
  for (const item of items) {
    const slug = item.slug ?? slugByItemId.get(item.itemId)
    if (tag === 'plugin' && isRetiredWorkshopPlugin(item.itemId, slug)) continue
    out.push({ ...item, ...(slug ? { slug } : {}) })
  }
  return out
}
