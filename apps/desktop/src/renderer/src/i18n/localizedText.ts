/**
 * Locale resolution for the bilingual plugin/skill metadata (`name`/`nameEn`,
 * `description`/`descriptionEn`).
 *
 * Rule (product decision, 2026-09-29): Chinese — any `zh*`, including
 * `zh-hant` — reads the Chinese field; EVERY other locale reads the English
 * one. A Japanese or Spanish reader must never be shown Chinese text, and a
 * pack whose two fields differ by design (e.g. the channel pack that is
 * 「飞书渠道」 in Chinese and “Lark Channel” everywhere else) gets exactly that.
 * A missing side falls back to the other so a one-language manifest still
 * renders something.
 */
export function isZhLocale(locale: string | undefined | null): boolean {
  return /^zh/i.test(String(locale ?? ''))
}

export function pickLocalizedText(
  locale: string | undefined | null,
  zh: string | undefined | null,
  en: string | undefined | null,
): string | undefined {
  const zhText = typeof zh === 'string' && zh !== '' ? zh : undefined
  const enText = typeof en === 'string' && en !== '' ? en : undefined
  return isZhLocale(locale) ? (zhText ?? enText) : (enText ?? zhText)
}
