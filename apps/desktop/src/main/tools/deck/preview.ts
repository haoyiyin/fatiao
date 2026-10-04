/**
 * deck/preview — theme cover rendering (Lane L3).
 *
 * The picker flow needs a picture per theme BEFORE the user commits: read the
 * shipped `templates/single-page/cover-split.html`, inline `fonts.css` +
 * `base.css` + the theme's own css so the page is a single self-contained file
 * (no `<link>`, no external request — the renderer must not fetch anything),
 * stamp `data-theme` + `data-family="cover-split"`, and capture one 1920x1080
 * PNG per theme with the same offscreen Electron path the deck renderer uses
 * (`render.ts`'s `capturePagePng`).
 *
 * Plain data + node:fs + the render helper. No Electron import at module top
 * level, so this file is importable (and `buildCoverHtml` unit-testable) under
 * plain node.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readAsset } from './catalog'
import { capturePagePng, engineAvailable } from './render'

export interface CoverCanvas {
  w: number
  h: number
}

export const COVER_CANVAS: CoverCanvas = { w: 1920, h: 1080 }

export interface ThemeCover {
  theme: string
  /** Absolute path of the written PNG. */
  png: string
  bytes: number
}

/** The cover family every preview is built from. */
export const COVER_FAMILY = 'cover-split'

/** Path-safe theme slug (also the gate that keeps a slug out of the filesystem). */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function escapeInlineCss(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style')
}

/**
 * Turn the shipped cover template into a self-contained page for one theme.
 *
 * Locked by `preview.selfcheck.mjs`: the result has NO `<link`, carries
 * `data-family="cover-split"`, and carries the theme slug — the three things the
 * picker relies on (offline render, a stable anchor, and a distinguishable
 * preview). The sample copy is the template's own neutral headline, identical
 * across themes, so the only variable between two previews is the theme.
 */
export function buildCoverHtml(theme: string, skillRoot: string): string {
  if (!SLUG_RE.test(theme)) throw new Error(`invalid theme slug: ${theme}`)
  const template = readAsset(skillRoot, 'templates', 'single-page', `${COVER_FAMILY}.html`)
  if (template == null) throw new Error(`no cover template: templates/single-page/${COVER_FAMILY}.html under ${skillRoot}`)
  const themeCss = readAsset(skillRoot, 'assets', 'themes', `${theme}.css`)
  if (themeCss == null) throw new Error(`unknown theme: ${theme}`)
  const fontsCss = readAsset(skillRoot, 'assets', 'fonts.css')
  const baseCss = readAsset(skillRoot, 'assets', 'base.css')

  // Drop every stylesheet link and every external script: the single <style>
  // below carries the css, and the cover is a static page (runtime.js only
  // wires navigation/scale, which a one-slide capture does not use).
  let html = template.replace(/[ \t]*<link\b[^>]*>\s*/gi, '').replace(/[ \t]*<script\b[^>]*>\s*<\/script>\s*/gi, '')
  // `data-theme` on <html> is what every theme file keys off.
  html = /<html\b[^>]*\bdata-theme=/.test(html)
    ? html.replace(/(<html\b[^>]*\bdata-theme=")[^"]*(")/i, `$1${theme}$2`)
    : html.replace(/<html\b/i, `<html data-theme="${theme}"`)
  // The picker selfcheck looks the page up by family; the template is a bare
  // single-page asset, so stamp it here (scaffold.ts does the same per planned page).
  html = html.replace(/<section\b([^>]*)>/, (m, attrs: string) =>
    /\bdata-family=/.test(attrs) ? m : `<section${attrs} data-family="${COVER_FAMILY}">`,
  )
  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>Theme preview · ${theme}</title>`)

  const style = escapeInlineCss(
    [fontsCss, baseCss, themeCss].filter((p): p is string => p != null && p.trim() !== '').join('\n'),
  )
  const block = `<style data-fatiao-theme-preview>${style}</style>`
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${block}</head>`) : `${block}${html}`
}

/** Raised when the offscreen renderer cannot run (no Electron). Never written for a real failure. */
export class PreviewEngineUnavailable extends Error {
  constructor(reason?: string) {
    super(`preview render engine unavailable${reason ? `: ${reason}` : ' (Electron offscreen window not available)'}`)
    this.name = 'PreviewEngineUnavailable'
  }
}

/**
 * Render one 1920x1080 cover PNG per theme into `<outDir>/preview/<theme>.png`.
 *
 * Fail-closed: every theme is validated (known slug + readable css) BEFORE any
 * file is written, so a typo cannot leave half a preview set behind. Returns the
 * written PNG path (absolute) and its byte count per theme.
 */
export async function renderThemeCovers(
  themes: string[],
  opts: { skillRoot: string; outDir: string; canvas?: CoverCanvas },
): Promise<ThemeCover[]> {
  const { skillRoot, outDir } = opts
  const canvas = opts.canvas ?? COVER_CANVAS
  if (!themes.length) throw new Error('renderThemeCovers: no themes given')
  for (const theme of themes) {
    if (!SLUG_RE.test(theme)) throw new Error(`renderThemeCovers: invalid theme slug: ${theme}`)
    if (readAsset(skillRoot, 'assets', 'themes', `${theme}.css`) == null) {
      throw new Error(`renderThemeCovers: unknown theme: ${theme}`)
    }
  }
  const availability = engineAvailable()
  if (!availability.available) throw new PreviewEngineUnavailable(availability.reason)

  const previewDir = join(outDir, 'preview')
  mkdirSync(previewDir, { recursive: true })
  const out: ThemeCover[] = []
  for (const theme of themes) {
    const html = buildCoverHtml(theme, skillRoot)
    const png = await capturePagePng(html, canvas)
    if (!png || png.length === 0) throw new PreviewEngineUnavailable('capture produced no PNG')
    const file = join(previewDir, `${theme}.png`)
    writeFileSync(file, png)
    out.push({ theme, png: file, bytes: png.length })
  }
  return out
}

/** True when `renderThemeCovers` can run at all (Electron present). Never throws. */
export function coverRendererAvailable(): { available: boolean; reason?: string } {
  return engineAvailable()
}
