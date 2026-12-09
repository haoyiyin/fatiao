import { readFileSync } from 'fs'
import { join } from 'path'

/**
 * Worker is a separate process and cannot import tray.ts (electron). TitleBar
 * already pushes locale via tray:setLocale; tray.ts mirrors it to
 * FATIAO_UI_LOCALE and `<FATIAO_DATA_ROOT>/ui-locale`. File wins over a stale
 * spawn-time env so a mid-session language switch reaches a resident worker.
 * Default zh keeps existing asserts green.
 */
export function readUiLocale(): string {
  const dr = process.env.FATIAO_DATA_ROOT
  if (dr) {
    try {
      const fromFile = readFileSync(join(dr, 'ui-locale'), 'utf8').trim()
      if (fromFile) return fromFile
    } catch {
      /* file missing / unreadable → env / default */
    }
  }
  return process.env.FATIAO_UI_LOCALE || 'zh'
}
