/**
 * deck/scaffold — assemble a single self-contained 1920x1080 deck from a plan.
 *
 * One `<style>` (base.css + theme css + fonts.css) and one `<script>`
 * (runtime.js); every page skeleton is pulled from
 * `templates/single-page/<family>.html`; the canvas is a single `<div class="deck">`.
 * No external requests, no `STARTER_FAMILIES`, no fixed page list.
 */
import { readAsset } from './catalog'
import type { PagePlanEntry } from './plan'

export interface ScaffoldResult {
  html: string
  inlined: { baseCss: boolean; themeCss: boolean; fontsCss: boolean; runtimeJs: boolean }
}

function escapeInlineCss(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style')
}

function escapeInlineJs(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--')
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** First `data-slot` whose name is headline-ish gets the headline text; no slot = leave the skeleton. */
function fillHeadline(section: string, headline: string): string {
  const re = /(<(?:h1|h2|h3|h4|p|div|span)\b[^>]*\bdata-slot="(?:headline|title|heading)"[^>]*>)([\s\S]*?)(<\/(?:h1|h2|h3|h4|p|div|span)>)/
  return section.replace(re, (_m, open: string, _inner: string, close: string) => `${open}${escapeHtml(headline)}${close}`)
}

/** Pull `<section class="slide ...>…</section>` out of one family template and address it as page N. */
function loadSection(skillRoot: string, family: string, page: number, headline: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(family)) throw new Error(`invalid family slug: ${family}`)
  const raw = readAsset(skillRoot, 'templates', 'single-page', `${family}.html`)
  if (raw == null) throw new Error(`no template for family: ${family}`)
  const m = raw.match(/<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>[\s\S]*?<\/section>/i)
  if (!m) throw new Error(`family template has no <section class="slide">: ${family}`)
  let sec = m[0].replace(/\s*data-page="[^"]*"/, '').replace(/\s*data-family="[^"]*"/, '')
  if (page > 1) sec = sec.replace(' is-active', '')
  sec = sec.replace('<section', `<section data-page="${page}" data-family="${family}"`)
  return fillHeadline(sec, headline)
}

/** Eyebrow/kicker budget: the deck-level gate (Q3) allows 2. The starter must obey its own
 *  gates — otherwise every fresh deck opens with a guaranteed failure and the model burns
 *  turns fixing the skeleton instead of writing the talk. Families carry one eyebrow each,
 *  so any plan with 3+ of them over-spends; drop the extras (copy is the model's job anyway). */
const EYEBROW_LIMIT = 2

function clampEyebrows(sections: string): string {
  let seen = 0
  return sections.replace(/[ \t]*<p\b[^>]*\bclass="[^"]*\beyebrow\b[^"]*"[^>]*>[\s\S]*?<\/p>\s*/gi, (m) => {
    seen += 1
    return seen <= EYEBROW_LIMIT ? m : ''
  })
}

export function scaffoldHtml(
  plan: PagePlanEntry[],
  theme: string,
  opts: { skillRoot: string },
): ScaffoldResult {
  const root = opts.skillRoot
  const baseCss = readAsset(root, 'assets', 'base.css')
  const themeCss = readAsset(root, 'assets', 'themes', `${theme}.css`)
  const fontsCss = readAsset(root, 'assets', 'fonts.css')
  const runtimeJs = readAsset(root, 'assets', 'runtime.js')

  const style = escapeInlineCss([baseCss, themeCss, fontsCss].filter((p): p is string => p != null && p.trim() !== '').join('\n'))
  const script = escapeInlineJs(runtimeJs ?? '')
  const sections = clampEyebrows(
    plan.map((page, i) => loadSection(root, page.family, i + 1, page.headline)).join('\n'),
  )

  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>Slides · ${escapeHtml(theme)}</title>`,
    '<style>',
    style,
    '</style>',
    '</head>',
    '<body>',
    '<div class="deck" data-w="1920" data-h="1080">',
    sections,
    '</div>',
    '<script>',
    script,
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n')

  return {
    html,
    inlined: {
      baseCss: baseCss != null,
      themeCss: themeCss != null,
      fontsCss: fontsCss != null,
      runtimeJs: runtimeJs != null,
    },
  }
}
