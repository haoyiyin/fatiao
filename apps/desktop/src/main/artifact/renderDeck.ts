import type { DeckBlock, DeckModel, DeckSlide } from './officeModel'

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function normHex(v: string, fallback: string): string {
  if (!v || typeof v !== 'string') return fallback
  return v.startsWith('#') ? v : `#${v}`
}

export function renderSlide(slide: DeckSlide, index: number): string {
  const bg = normHex(slide.bg, '#FFFFFF')
  const fg = normHex(slide.fg, '#111')
  const blocks = Array.isArray(slide.blocks) ? slide.blocks : []
  let html =
    `<section class="slide" data-bp-slide="${index}" style="position:relative;width:1280px;height:720px;box-sizing:border-box;overflow:hidden;background:${esc(bg)};color:${esc(fg)}">`
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i] as DeckBlock
    if (!b || typeof b.x !== 'number' || typeof b.y !== 'number' || typeof b.w !== 'number' || typeof b.h !== 'number') continue
    const lines = Array.isArray(b.lines) ? b.lines : []
    let blockStyle = `position:absolute;left:${b.x}%;top:${b.y}%;width:${b.w}%;height:${b.h}%;box-sizing:border-box;overflow:hidden`
    if (b.color) blockStyle += `;color:${esc(b.color)}`
    if (typeof b.size === 'number' && Number.isFinite(b.size)) blockStyle += `;font-size:${b.size}px`
    html += `<div data-bp-slide="${index}" data-bp-block="${i}" style="${blockStyle}">`
    for (const line of lines) {
      html += `<p>${esc(String(line))}</p>`
    }
    html += `</div>`
  }
  html += `</section>`
  return html
}

export function renderDeck(model: DeckModel): string {
  try {
    if (!model || !Array.isArray((model as DeckModel).slides) || (model as DeckModel).slides.length === 0) return ''
    const slides = (model as DeckModel).slides
    let out = ''
    for (let i = 0; i < slides.length; i++) {
      const s = slides[i] as DeckSlide
      if (!s || typeof s.bg !== 'string' || typeof s.fg !== 'string') continue
      out += renderSlide(s, i)
    }
    return out
  } catch {
    return ''
  }
}
