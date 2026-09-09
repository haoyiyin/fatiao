import { readFileSync } from 'fs'
import { pickFg } from './officeModel'
import type { DeckBlock, DeckModel, DeckSlide } from './officeModel'

// ponytail: minimal OOXML deck parser — jszip + regex, no pptx lib. Only p:sp text + p:bg srcClr + EMU layout.
// Upgrade when needing shapes/images/tables/charts/master theme resolution.

async function loadZip(abs: string, signal?: AbortSignal): Promise<import('jszip')> {
  signal?.throwIfAborted?.()
  const buf = readFileSync(abs)
  signal?.throwIfAborted?.()
  const { default: JSZipCtor } = await import('jszip')
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const p = (JSZipCtor as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
  if (!signal) return p as unknown as Promise<import('jszip')>
  return new Promise<import('jszip')>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

function parseRels(xml: string): Map<string, string> {
  const map = new Map<string, string>()
  const re = /<Relationship\b[^>]*\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const tag = m[0]
    const id = /Id="([^"]*)"/.exec(tag)?.[1]
    const target = /Target="([^"]*)"/.exec(tag)?.[1]
    if (id && target) map.set(id, target)
  }
  return map
}

function parseSldIdLst(xml: string): string[] {
  const out: string[] = []
  const re = /<p:sldId\b[^>]*r:id="([^"]*)"[^>]*\/?>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) out.push(m[1])
  // fallback without r: prefix
  if (out.length === 0) {
    const re2 = /<p:sldId\b[^>]*>/g
    while ((m = re2.exec(xml))) {
      const tag = m[0]
      const rid = /(?:r:id|id)="([^"]*)"/.exec(tag)?.[1]
      if (rid) out.push(rid)
    }
  }
  return out
}

function extractBgFromXml(xml: string): string | null {
  // Only inside <p:bg>...</p:bg> — not font fills etc.
  const bgRe = /<p:bg\b[^>]*>([\s\S]*?)<\/p:bg>/g
  let m: RegExpExecArray | null
  while ((m = bgRe.exec(xml))) {
    const inner = m[1]
    const c = /<a:srgbClr[^>]*val="([0-9A-Fa-f]{6})"/.exec(inner)?.[1]
    if (c) return c.toUpperCase()
  }
  return null
}

function normalizeHex6(v: string | null | undefined): string {
  if (!v) return 'FFFFFF'
  const h = v.replace(/^#/, '').toUpperCase()
  if (/^[0-9A-F]{6}$/.test(h)) return h
  return 'FFFFFF'
}

function resolveZipTarget(raw: string, baseDir: string): string {
  // raw like "../slideLayouts/slideLayout1.xml" relative to baseDir e.g. "ppt/slides"
  // normalize: baseDir + "/" + raw, then collapse .. segments
  let p = raw.trim()
  if (p.startsWith('/')) return p.slice(1)
  // if raw already looks absolute like "ppt/slideLayouts/..." return as-is
  if (p.startsWith('ppt/')) return p
  // join
  const joined = baseDir ? `${baseDir}/${p}` : p
  const parts = joined.split('/')
  const stack: string[] = []
  for (const seg of parts) {
    if (seg === '..') stack.pop()
    else if (seg === '.' || seg === '') continue
    else stack.push(seg)
  }
  return stack.join('/')
}

function parseSpBlocks(slideXml: string): { lines: string[]; color?: string; size?: number; x?: number; y?: number; w?: number; h?: number }[] {
  const out: { lines: string[]; color?: string; size?: number; x?: number; y?: number; w?: number; h?: number }[] = []
  const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g
  let m: RegExpExecArray | null
  while ((m = spRe.exec(slideXml))) {
    const spXml = m[1]
    // must have txBody to be a text shape; skip decorative shapes without text container?
    // But spec: keep all p:sp and extract lines; if no a:t skip? We skip empty ones after extraction.
    const off = /<a:off\b[^>]*x="([^"]*)"[^>]*y="([^"]*)"/.exec(spXml) ?? /<a:off\b[^>]*y="([^"]*)"[^>]*x="([^"]*)"/.exec(spXml)
    // The second branch swaps; handle both orders uniformly
    let xEmu: number | null = null
    let yEmu: number | null = null
    const offTag = /<a:off\b[^>]*\/>/.exec(spXml)?.[0]
    if (offTag) {
      const xv = /x="([^"]*)"/.exec(offTag)?.[1]
      const yv = /y="([^"]*)"/.exec(offTag)?.[1]
      if (xv != null) xEmu = parseInt(xv, 10)
      if (yv != null) yEmu = parseInt(yv, 10)
    }
    let cxEmu: number | null = null
    let cyEmu: number | null = null
    const extTag = /<a:ext\b[^>]*\/>/.exec(spXml)?.[0]
    if (extTag) {
      const cxv = /cx="([^"]*)"/.exec(extTag)?.[1]
      const cyv = /cy="([^"]*)"/.exec(extTag)?.[1]
      if (cxv != null) cxEmu = parseInt(cxv, 10)
      if (cyv != null) cyEmu = parseInt(cyv, 10)
    }

    // lines: each <a:p> is a line; inside each p collect <a:t> pieces concatenated
    const lines: string[] = []
    const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g
    let pm: RegExpExecArray | null
    while ((pm = pRe.exec(spXml))) {
      const pInner = pm[1]
      const tRe = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g
      let tm: RegExpExecArray | null
      let line = ''
      while ((tm = tRe.exec(pInner))) line += tm[1]
      // decode xml entities
      line = line
        .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(parseInt(d, 10)))
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&')
      if (line.trim() !== '') lines.push(line)
      else if (line !== '' && pInner.includes('<a:t')) lines.push(line) // keep whitespace-only? skip empty trimmed already
    }
    // fallback: if no <a:p> matched but there are <a:t> directly
    if (lines.length === 0) {
      const tRe = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g
      let tm: RegExpExecArray | null
      while ((tm = tRe.exec(spXml))) {
        const raw = tm[1]
          .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
          .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(parseInt(d, 10)))
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, '&')
        if (raw.trim() !== '') lines.push(raw)
      }
    }
    if (lines.length === 0) continue

    // color: first srgbClr inside a:solidFill within a:rPr or a:defRPr (font color)
    // Scope to spXml but that's fine — font fill is inside txBody; bg already handled separately via p:bg.
    // Use a:defRPr/a:rPr containing solidFill
    let color: string | undefined
    const rPrRe = /<a:(?:rPr|defRPr)\b[^>]*>([\s\S]*?)<\/a:(?:rPr|defRPr)>/g
    // also self-closing <a:rPr .../> with nested? In OOXML rPr can be self-closing with child? Actually rPr contains solidFill as child,
    // so need to capture solidFill inside either self-closing or full. Simpler: search inside sp for <a:solidFill>...<a:srgbClr val=...>
    // but prefer inside rPr/defRPr to avoid shape fill. We try rPr block first.
    // To handle <a:rPr ...><a:solidFill><a:srgbClr val="...">, the rPr is not self-closing.
    // We'll just scan rPr/defRPr blocks for srgbClr.
    let bestColor: string | null = null
    let rm: RegExpExecArray | null
    // Extend to also catch self-closing rPr that immediately followed by solidFill? In practice solidFill is inside rPr open..close.
    // So scan all rPr/defRPr open..close spans; also scan any remaining solidFill inside sp as fallback but only if not from spPr shape fill.
    // For simplicity, collect srgbClr inside any <a:rPr> or <a:defRPr> span.
    // Use a regex that matches both <a:rPr ...>...</a:rPr> and <a:defRPr ...>...</a:defRPr>
    const rPrBlockRe = /<a:(?:rPr|defRPr)\b[^>]*>([\s\S]*?)<\/a:(?:rPr|defRPr)>/g
    while ((rm = rPrBlockRe.exec(spXml))) {
      const inner = rm[1]
      const c = /<a:srgbClr[^>]*val="([0-9A-Fa-f]{6})"/.exec(inner)?.[1]
      if (c) { bestColor = c.toUpperCase(); break }
    }
    if (bestColor) color = `#${bestColor}`

    // size: sz attr in a:rPr or a:defRPr (hundredths of point, e.g. 1800 = 18pt). Take first.
    let size: number | undefined
    const szRe = /<a:(?:rPr|defRPr)\b[^>]*\bsz="(\d+)"/
    const szM = szRe.exec(spXml)
    if (szM) {
      const raw = parseInt(szM[1], 10)
      if (Number.isFinite(raw) && raw > 0) size = raw / 100
    }

    // EMU -> percent: 914400 EMU = 1 inch; 13.333 inch = 1280px @96dpi; 7.5 inch = 720px
    // x% = x_emu / 914400 / 13.333... *100 ; y% = y_emu / 914400 / 7.5 *100 etc.
    const toPctX = (emu: number) => (emu / 914400 / 13.333333333333334) * 100
    const toPctY = (emu: number) => (emu / 914400 / 7.5) * 100
    const toPctW = (emu: number) => (emu / 914400 / 13.333333333333334) * 100
    const toPctH = (emu: number) => (emu / 914400 / 7.5) * 100

    let x: number | undefined
    let y: number | undefined
    let w: number | undefined
    let h: number | undefined
    if (xEmu != null && Number.isFinite(xEmu)) x = toPctX(xEmu)
    if (yEmu != null && Number.isFinite(yEmu)) y = toPctY(yEmu)
    if (cxEmu != null && Number.isFinite(cxEmu)) w = toPctW(cxEmu)
    if (cyEmu != null && Number.isFinite(cyEmu)) h = toPctH(cyEmu)

    // Clamp/normalize percents to reasonable range; if out of bounds leave as-is renderer will clip.
    out.push({ lines, color, size, x, y, w, h })
  }
  return out
}

function toDeckBlocks(
  raws: ReturnType<typeof parseSpBlocks>,
): DeckBlock[] {
  const blocks: DeckBlock[] = []
  for (let i = 0; i < raws.length; i++) {
    const r = raws[i]
    // If EMU sizes missing or nonsensical, use fallback incremental layout
    let x = r.x
    let y = r.y
    let w = r.w
    let h = r.h
    const hasGeom = x != null && y != null && w != null && h != null
      && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)
      && w > 0 && h > 0
    if (!hasGeom) {
      // fallback: stack vertically
      x = 8
      y = 6 + i * 12
      w = 84
      h = 8
      // clamp y
      if (y > 88) y = 88
    } else {
      // normalize to 0..100 and keep small positive sizes
      x = Math.max(0, Math.min(100, x!))
      y = Math.max(0, Math.min(100, y!))
      w = Math.max(1, Math.min(100 - x, w!))
      h = Math.max(1, Math.min(100 - y, h!))
    }
    const b: DeckBlock = { x: x!, y: y!, w: w!, h: h!, lines: r.lines }
    if (r.color) b.color = r.color
    if (r.size != null) b.size = r.size
    blocks.push(b)
  }
  return blocks
}

export async function parseDeck(abs: string, signal?: AbortSignal): Promise<DeckModel | null> {
  try {
    signal?.throwIfAborted?.()
    const zip = await loadZip(abs, signal)
    signal?.throwIfAborted?.()

    const presFile = zip.file('ppt/presentation.xml')
    if (!presFile) return null
    const presXml = await presFile.async('string')
    signal?.throwIfAborted?.()

    const sldIds = parseSldIdLst(presXml)
    // rels
    let relMap = new Map<string, string>()
    const relsFile = zip.file('ppt/_rels/presentation.xml.rels')
    if (relsFile) {
      const relsXml = await relsFile.async('string')
      relMap = parseRels(relsXml)
    }

    // Build ordered slide targets from sldIdLst
    let slideTargets: string[] = []
    if (sldIds.length > 0) {
      for (const rid of sldIds) {
        const tgt = relMap.get(rid)
        if (!tgt) continue
        // Target like "slides/slide1.xml" relative to ppt/
        let full = tgt.startsWith('ppt/') ? tgt : `ppt/${tgt.replace(/^\//, '').replace(/^\.\//, '')}`
        // Normalize any stray leading slash
        full = full.replace(/^\/+/, '')
        // Ensure ppt/ prefix
        if (!full.startsWith('ppt/')) full = `ppt/${full}`
        slideTargets.push(full)
      }
    }
    // fallback: numeric sort
    if (slideTargets.length === 0) {
      slideTargets = Object.keys(zip.files)
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
        .sort((a, b) => {
          const na = Number(/slide(\d+)\.xml/i.exec(a)?.[1] ?? 0)
          const nb = Number(/slide(\d+)\.xml/i.exec(b)?.[1] ?? 0)
          return na - nb
        })
    }
    if (slideTargets.length === 0) return null

    const slides: DeckSlide[] = []
    for (let idx = 0; idx < slideTargets.length; idx++) {
      signal?.throwIfAborted?.()
      const target = slideTargets[idx]
      const file = zip.file(target)
      if (!file) continue
      const slideXml = await file.async('string')
      signal?.throwIfAborted?.()

      // bg: only inside p:bg
      let bg: string | null = extractBgFromXml(slideXml)

      // fallback layout -> master
      if (!bg) {
        // find layout target via slide rels
        // slide file path like ppt/slides/slide1.xml -> rels at ppt/slides/_rels/slide1.xml.rels
        const slideDir = target.slice(0, target.lastIndexOf('/')) // ppt/slides
        const slideBase = target.slice(target.lastIndexOf('/') + 1) // slide1.xml
        const relPath = `${slideDir}/_rels/${slideBase}.rels`
        const relFile = zip.file(relPath)
        if (relFile) {
          try {
            const relXml = await relFile.async('string')
            const rels = parseRels(relXml)
            // find slideLayout rel
            let layoutTarget: string | null = null
            for (const [, tgt] of rels) {
              // layout rel Type contains slideLayout
              // Our parseRels drops Type; need to extract layout by scanning relXml directly
              // Fallback: pick first target that contains slideLayout
            }
            // Re-scan with Type
            const layoutRe = /<Relationship\b[^>]*Type="[^"]*slideLayout[^"]*"[^>]*Target="([^"]*)"/g
            let lm: RegExpExecArray | null
            while ((lm = layoutRe.exec(relXml))) {
              layoutTarget = lm[1]
              break
            }
            if (!layoutTarget) {
              // try without Type filter: first rel that looks like layout
              for (const [, tgt] of rels) {
                if (/slideLayout/i.test(tgt)) { layoutTarget = tgt; break }
              }
            }
            if (layoutTarget) {
              const layoutFull = resolveZipTarget(layoutTarget, slideDir)
              const layoutFile = zip.file(layoutFull)
              if (layoutFile) {
                const layoutXml = await layoutFile.async('string')
                bg = extractBgFromXml(layoutXml)
                if (!bg) {
                  // try master via layout rels
                  const layoutDir = layoutFull.slice(0, layoutFull.lastIndexOf('/'))
                  const layoutBase = layoutFull.slice(layoutFull.lastIndexOf('/') + 1)
                  const layoutRelPath = `${layoutDir}/_rels/${layoutBase}.rels`
                  const masterRelFile = zip.file(layoutRelPath)
                  if (masterRelFile) {
                    const mRelXml = await masterRelFile.async('string')
                    const masterRe = /<Relationship\b[^>]*Type="[^"]*slideMaster[^"]*"[^>]*Target="([^"]*)"/g
                    let mm: RegExpExecArray | null
                    let masterTarget: string | null = null
                    while ((mm = masterRe.exec(mRelXml))) { masterTarget = mm[1]; break }
                    if (masterTarget) {
                      const masterFull = resolveZipTarget(masterTarget, layoutDir)
                      const masterFile = zip.file(masterFull)
                      if (masterFile) {
                        const masterXml = await masterFile.async('string')
                        bg = extractBgFromXml(masterXml)
                      }
                    }
                  }
                }
              }
            }
          } catch {
            // ignore layout/master fallback errors
          }
        }
      }

      const bgHex = normalizeHex6(bg)
      const fg = pickFg(bgHex)

      const raws = parseSpBlocks(slideXml)
      const blocks = toDeckBlocks(raws)
      // Per spec: every slide should have at least some block; if zero, synthesize one from plain a:t fallback
      // parseSpBlocks already skips empty; if still zero but slide had text, try generic a:t extraction as one block
      if (blocks.length === 0) {
        const tRe = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g
        let tm: RegExpExecArray | null
        const lines: string[] = []
        while ((tm = tRe.exec(slideXml))) {
          const raw = tm[1]
            .replace(/&#x([0-9a-fA-F]+);/g, (_: string, h: string) => String.fromCharCode(parseInt(h, 16)))
            .replace(/&#(\d+);/g, (_: string, d: string) => String.fromCharCode(parseInt(d, 10)))
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
          if (raw.trim() !== '') lines.push(raw.trim())
        }
        if (lines.length > 0) {
          blocks.push({ x: 8, y: 6, w: 84, h: 8, lines })
        }
      }

      slides.push({ bg: bgHex, fg, blocks })
    }

    if (slides.length === 0) return null
    return { version: 1, width: 1280, height: 720, slides }
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') throw e
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  }
}
