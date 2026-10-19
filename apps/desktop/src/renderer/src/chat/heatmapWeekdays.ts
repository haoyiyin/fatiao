const SUNDAY = new Date(2000, 0, 2) // 2000-01-02 was Sunday

export function heatmapWeekdayTicks(locale: string): string[] {
  const tag = locale === 'zh' ? 'zh-CN' : locale === 'zh-hant' ? 'zh-Hant' : locale
  return [0, 1, 2, 3, 4, 5, 6].map((row) => {
    if (row !== 1 && row !== 3 && row !== 5) return ''
    try {
      return new Date(SUNDAY.getFullYear(), SUNDAY.getMonth(), SUNDAY.getDate() + row).toLocaleDateString(tag, { weekday: 'narrow' })
    } catch {
      return ['', 'M', '', 'W', '', 'F', ''][row]
    }
  })
}
