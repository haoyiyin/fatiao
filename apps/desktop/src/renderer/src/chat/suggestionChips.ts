/** open-webui Suggestions.svelte: shuffle starter prompts on each empty-state show. */

export const SUGGESTION_CHIP_KEYS = [
  'hero.chips.1',
  'hero.chips.2',
  'hero.chips.3',
  'hero.chips.4',
] as const

/** Fisher–Yates shuffle (same idea as open-webui `[...prompts].sort(() => Math.random() - 0.5)`). */
export function shuffleSuggestionKeys(keys: readonly string[] = SUGGESTION_CHIP_KEYS): string[] {
  const arr = [...keys]
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}
