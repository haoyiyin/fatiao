/**
 * deck/scaffold — assemble the self-contained deck shell from a page plan.
 *
 * Wave B: the shell carries the theme + runtime and a plan comment, but **no page
 * sections**. The agent picks a block per page from the block catalog (`deck.blocks`)
 * and lands it with `deck.addPage` (which calls `loadBlockSection` below) or by
 * copying the `<section>` out of `templates/single-page/<slug>.html` itself.
 *
 * One `<style>` (base.css + theme css + fonts.css) and one `<script>` (runtime.js);
 * the canvas is a single `<div class="deck">`. No external requests.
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

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Pull `<section class="slide …>…</section>` out of a family template; throws when absent. */
export function extractSection(raw: string, slug: string): string {
  const m = raw.match(/<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>[\s\S]*?<\/section>/i)
  if (!m) throw new Error(`family template has no <section class="slide">: ${slug}`)
  return m[0]
}

/** Rewrite only the opening `<section …>` tag: page number, family slug, is-active. */
function stampSectionTag(sec: string, page: number, slug: string, active: boolean): string {
  const m = /<section\b([^>]*)>/i.exec(sec)
  if (!m) throw new Error(`not a <section>: ${slug}`)
  let attrs = m[1] ?? ''
  attrs = attrs
    .replace(/\sdata-page\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\sdata-family\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
  const cm = /\bclass\s*=\s*"([^"]*)"/i.exec(attrs)
  let classes = cm ? (cm[1] ?? '').split(/\s+/).filter(Boolean) : ['slide']
  if (!classes.includes('slide')) classes.unshift('slide')
  classes = classes.filter((c) => c !== 'is-active')
  if (active) classes.push('is-active')
  const classAttr = ` class="${classes.join(' ')}"`
  attrs = cm ? attrs.replace(cm[0], classAttr) : classAttr + attrs
  const famAttr = slug ? ` data-family="${slug}"` : ''
  const tag = `<section data-page="${page}"${famAttr}${attrs}>`
  return sec.slice(0, m.index) + tag + sec.slice(m.index + m[0].length)
}

/**
 * Load one catalog block as a stamped `<section>` for page N. The slug must be a
 * plain slug and its template must exist — callers enforce catalog membership.
 */
export function loadBlockSection(
  skillRoot: string,
  slug: string,
  opts: { page: number; active?: boolean },
): string {
  if (!SLUG_RE.test(slug)) throw new Error(`invalid block slug: ${slug}`)
  const raw = readAsset(skillRoot, 'templates', 'single-page', `${slug}.html`)
  if (raw == null) throw new Error(`no template for block: ${slug}`)
  return stampSectionTag(extractSection(raw, slug), opts.page, slug, opts.active ?? opts.page === 1)
}

/** Re-stamp an existing section (already carrying a data-family) for page N. */
export function restampSection(sec: string, page: number, slug: string, active: boolean): string {
  return stampSectionTag(sec, page, slug, active)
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

  const style = escapeInlineCss(
    [baseCss, themeCss, fontsCss].filter((p): p is string => p != null && p.trim() !== '').join('\n'),
  )
  const script = escapeInlineJs(runtimeJs ?? '')

  const planLines = plan.map((page, i) => {
    const bits = [`${i + 1}`, page.role, `kind=${page.kind ?? ''}`]
    if (page.headline) bits.push(`headline=${page.headline}`)
    if (page.hint) bits.push(`hint=${page.hint}`)
    return `    ${escapeHtml(bits.join(' · '))}`
  })
  const planComment = [
    '  <!-- page plan — choose one block per page from the catalog (deck.blocks),',
    '       land it with deck.addPage { path, slug, index }, then fill the copy:',
    ...planLines,
    '  -->',
  ].join('\n')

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
    planComment,
    '<div class="deck" data-w="1920" data-h="1080">',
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
