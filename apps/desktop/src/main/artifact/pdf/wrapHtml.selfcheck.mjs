import { dirname } from 'path'
import { fileURLToPath } from 'url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { wrapHtmlDocument } = await jiti.import('./wrapHtml.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}

const FRAG = '<div class="bp-doc"><p>测试</p></div>'

// 1 bare fragment gets complete document, CJK intact, verbatim inside body
{
  const out = wrapHtmlDocument(FRAG)
  assert(out.includes('<!DOCTYPE html>'), '1 has DOCTYPE')
  assert(out.toLowerCase().includes('<meta charset="utf-8">') || out.toLowerCase().includes('<meta charset=utf-8'), '1 has meta charset')
  // CJK font stack — must match markdown pipeline families
  assert(out.includes('Microsoft YaHei'), '1 has Microsoft YaHei')
  assert(out.includes('PingFang SC'), '1 has PingFang SC')
  assert(out.includes('Noto Sans SC'), '1 has Noto Sans SC')
  // emoji faces were added to the CJK stack (see wrapHtml.ts FRAGMENT_STYLE) so emoji never
  // fall into a CJK font that lacks the glyphs (tofu boxes). Assert the new stack explicitly.
  assert(out.includes('Segoe UI Emoji'), '1 has Segoe UI Emoji')
  assert(out.includes('Apple Color Emoji'), '1 has Apple Color Emoji')
  assert(out.includes('Noto Color Emoji'), '1 has Noto Color Emoji')
  assert(out.includes('max-width:100%'), '1 has img max-width')
  assert(out.includes(FRAG), '1 fragment bytes unchanged inside body (CJK mojibake regression)')
  assert(out.includes('测试'), '1 CJK chars present verbatim')
  // body wrapper
  assert(out.includes('<body>') && out.includes('</body>'), '1 has body')
  // charset before body
  assert(out.indexOf('charset') < out.indexOf('<body>'), '1 charset before body')
}

// 2 complete document injection (replaces old "byte-identical" bypass — that bypass was the bug)
// Complete docs must now receive charset (if missing) + CJK fallback style.
// If a complete doc already has our markers / charset, second wrap is stable.
{
  // with charset — gets our CJK style appended, not returned identical
  const complete = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{color:red}</style></head><body><p>hi</p></body></html>'
  const out = wrapHtmlDocument(complete)
  assert(out.includes('body{color:red}'), '2 author style preserved')
  assert((out.match(/<meta[^>]*charset/gi) || []).length === 1, '2 exactly one charset')
  assert(out.includes('data-fatiao-wrap'), '2 injected marker present')
  assert(out.includes('Microsoft YaHei'), '2 has CJK fallback')
  assert(out.includes('<html') && out.includes('<head'), '2 still one html/head')
  // style injected before </head> so after author style
  assert(out.indexOf('body{color:red}') < out.indexOf('data-fatiao-wrap'), '2 style appended after author style')
  // idempotence: already-injected doc stable
  assert(wrapHtmlDocument(out) === out, '2 injected doc idempotent')

  // uppercase tags
  const completeUpper = '<HTML><HEAD><meta charset="utf-8"></HEAD><BODY><p>x</p></BODY></HTML>'
  const outUpper = wrapHtmlDocument(completeUpper)
  assert(outUpper.includes('Microsoft YaHei'), '2 uppercase injected CJK')
  assert((outUpper.match(/<meta[^>]*charset/gi) || []).length === 1, '2 uppercase exactly one charset')
  assert(wrapHtmlDocument(outUpper) === outUpper, '2 uppercase idempotent')

  // <head without <html still considered complete — gets injection, not fragment wrapping
  const headOnly = '<head><meta charset="utf-8"><title>t</title></head><body><p>x</p></body>'
  const outHeadOnly = wrapHtmlDocument(headOnly)
  assert(outHeadOnly.includes('Microsoft YaHei'), '2 head-only injected CJK')
  assert(outHeadOnly.includes('<title>t</title>'), '2 head-only title preserved')
  assert(wrapHtmlDocument(outHeadOnly) === outHeadOnly, '2 head-only idempotent')
}

// 3 idempotence
{
  const once = wrapHtmlDocument(FRAG)
  const twice = wrapHtmlDocument(once)
  assert(twice === once, '3 idempotence wrap(wrap(x))===wrap(x)')
  assert(wrapHtmlDocument(twice) === once, '3 triple wrap stable')
}

// 4 false positive: text containing "<head" substring must NOT trigger unless real tag
// Accepted trade-off: literal unescaped "<head>" or "<head " tag does count as complete (documented in wrapHtml.ts).
// But escaped text, "<headache>", or missing tag terminator should still be wrapped.
{
  const withHeadache = '<p>take &lt;headache&gt; pill</p><div>测试</div>'
  // contains "<headache" literal unescaped would look like tag, but our regex requires boundary \s|>|/ so "<headache" NOT match
  const headacheRaw = '<p>take <headache> pill</p>'
  const outHeadache = wrapHtmlDocument(headacheRaw)
  assert(outHeadache !== headacheRaw, '4 <headache> not treated as complete (wrapped)')
  assert(outHeadache.includes('<!DOCTYPE html>'), '4 <headache> fragment was wrapped')

  const escapedHead = '<p>example: &lt;head&gt; tag usage</p><p>测试</p>'
  const outEscaped = wrapHtmlDocument(escapedHead)
  assert(outEscaped !== escapedHead, '4 escaped &lt;head&gt; not treated as complete')
  assert(outEscaped.includes(escapedHead), '4 escaped fragment preserved verbatim')

  const plainTextHead = '<p>mention <head inside text without closing</p>'
  // "<head " with space IS a real tag start — our regex treats it as complete (documented accepted false positive for rare code samples with unescaped real tag)
  // So we assert the chosen behavior explicitly:
  const realHeadTag = '<p>code: <head> sample</p>'
  // This now gets head injection rather than being returned identical, but still treated as complete (not fragment-wrapped)
  {
    const outRealHead = wrapHtmlDocument(realHeadTag)
    assert(!outRealHead.includes('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{font-family'), '4 real <head> tag not fragment-wrapped (treated as complete)')
    assert(outRealHead.includes('Microsoft YaHei'), '4 real <head> tag got CJK injection')
  }

  const codeSampleWithHeadString = '<pre><code>&lt;head&gt;</code> 测试</pre>'
  assert(wrapHtmlDocument(codeSampleWithHeadString) !== codeSampleWithHeadString, '4 escaped code sample still wrapped')
}

// 5 empty / whitespace-only does not crash, returns valid empty document
{
  const outEmpty = wrapHtmlDocument('')
  assert(typeof outEmpty === 'string' && outEmpty.length > 0, '5 empty string returns non-empty document')
  assert(outEmpty.includes('<!DOCTYPE html>'), '5 empty has DOCTYPE')
  assert(outEmpty.includes('<meta charset'), '5 empty has meta')
  assert(outEmpty.includes('<body>') && outEmpty.includes('</body>'), '5 empty has body')

  const outWs = wrapHtmlDocument('   \n\t  ')
  assert(typeof outWs === 'string' && outWs.includes('<!DOCTYPE html>'), '5 whitespace-only returns document')
  assert(outWs.includes('<body>'), '5 whitespace has body')
}

// 6 title escaped
{
  const title = 'a <b> & "c" \'d\''
  const out = wrapHtmlDocument('<p>hi</p>', { title })
  assert(out.includes('<title>'), '6 has title tag')
  assert(out.includes('&lt;b&gt;'), '6 title escapes <')
  assert(out.includes('&amp;'), '6 title escapes &')
  assert(out.includes('&quot;'), '6 title escapes double quote')
  assert(out.includes('&#39;'), '6 title escapes single quote')
  assert(!out.includes('<b>') || out.indexOf('&lt;b&gt;') !== -1, '6 no raw <b> in title')
  // fragment still present
  assert(out.includes('<p>hi</p>'), '6 body fragment present with title')
  // no title leaks into body
  const bodyIdx = out.indexOf('<body>')
  const titleIdx = out.indexOf('<title>')
  assert(titleIdx < bodyIdx, '6 title in head before body')
}

// 7 complete document WITHOUT charset: exactly one meta charset injected at start of head, one html/head
{
  const noCharset = '<!DOCTYPE html><html><head><title>t</title><style>body{color:blue}</style></head><body><p>hello 测试</p></body></html>'
  const out = wrapHtmlDocument(noCharset)
  const metas = out.match(/<meta[^>]*charset/gi) || []
  assert(metas.length === 1, '7 exactly one meta charset')
  assert(out.toLowerCase().includes('charset="utf-8"') || out.toLowerCase().includes("charset='utf-8'") || out.toLowerCase().includes('charset=utf-8'), '7 charset is utf-8')
  assert((out.match(/<html/gi) || []).length === 1, '7 one html')
  assert((out.match(/<head/gi) || []).length === 1, '7 one head')
  // charset at very start of head, before content text / title / author style
  const headOpenIdx = out.toLowerCase().indexOf('<head')
  const headTagEnd = out.indexOf('>', headOpenIdx)
  const charsetIdx = out.toLowerCase().indexOf('charset')
  assert(charsetIdx > headTagEnd && charsetIdx < out.indexOf('<title>'), '7 charset first in head before title/style')
  // author content still present, no corruption
  assert(out.includes('<p>hello 测试</p>'), '7 body preserved')
  // CJK fallback also injected
  assert(out.includes('Microsoft YaHei'), '7 has CJK fallback')
}

// 8 charset conflict: document with meta charset="gbk" — we leave author's and skip ours
// Rationale: HTML spec says first charset declaration wins and duplicates after it are ignored
// or cause parser warnings; silently replacing author's explicit gbk could break their
// rendering intent, and adding a second conflicting charset creates mojibake risk.
// Keeping author's single declaration respects author intent and keeps document well-formed.
{
  const gbkDoc = '<!DOCTYPE html><html><head><meta charset="gbk"><style>body{margin:0}</style></head><body><p>hi</p></body></html>'
  const out = wrapHtmlDocument(gbkDoc)
  const metas = out.match(/<meta[^>]*charset/gi) || []
  assert(metas.length === 1, '8 gbk: exactly one charset remains')
  assert(out.toLowerCase().includes('gbk'), '8 gbk preserved')
  // we must not have injected a second utf-8 meta
  const utf8Count = (out.match(/charset\s*=\s*["']?utf-8/gi) || []).length
  assert(utf8Count === 0, '8 no second utf-8 charset injected')
  // still got CJK fallback style
  assert(out.includes('Microsoft YaHei'), '8 still has CJK fallback even when charset conflict skipped')
}

// 9 Latin-only body font: our CJK fallback still present (fallback, not prohibition)
{
  const latinDoc = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, sans-serif}</style></head><body><p>latin 测试</p></body></html>'
  const out = wrapHtmlDocument(latinDoc)
  assert(out.includes('body{font-family:-apple-system, BlinkMacSystemFont'), '9 author Latin stack preserved')
  // our CJK fallback chain appended — check family names
  assert(out.includes('Microsoft YaHei') && out.includes('PingFang SC') && out.includes('Noto Sans SC') && out.includes('SimSun'), '9 CJK fallback families present')
  assert(out.includes('Segoe UI Emoji') && out.includes('Apple Color Emoji') && out.includes('Noto Color Emoji'), '9 emoji fallback families present in complete-doc injection')
  assert(out.includes('data-fatiao-wrap'), '9 marker present with Latin doc')
}

// 10 idempotence for complete docs (fragment already covered in 3)
{
  const variants = [
    '<!DOCTYPE html><html><head><title>a</title></head><body><p>x</p></body></html>',
    '<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{color:red}</style></head><body><p>hi</p></body></html>',
    '<html><body><p>no head at all</p></body></html>',
  ]
  for (let i = 0; i < variants.length; i++) {
    const once = wrapHtmlDocument(variants[i])
    const twice = wrapHtmlDocument(once)
    assert(twice === once, `10 idempotence complete variant ${i}`)
    assert(wrapHtmlDocument(twice) === once, `10 triple stable variant ${i}`)
    // no second meta/style
    const metas = (twice.match(/<meta[^>]*charset/gi) || []).length
    assert(metas === 1, `10 variant ${i} exactly one charset after double wrap`)
    const markers = (twice.match(/data-fatiao-wrap="cjk"/g) || []).length
    assert(markers <= 1, `10 variant ${i} at most one cjk marker after double wrap`)
    const heads = (twice.match(/<head/gi) || []).length
    assert(heads === 1, `10 variant ${i} exactly one head after double wrap`)
  }
}

// 11 <html> with no <head>: synthesize head with meta inside it
{
  const noHead = '<html lang="en"><body><p>hello 测试</p></body></html>'
  const out = wrapHtmlDocument(noHead)
  assert(out.includes('<head>'), '11 synthesized head exists')
  assert((out.match(/<head/gi) || []).length === 1, '11 exactly one head')
  const headOpen = out.toLowerCase().indexOf('<head>')
  const headClose = out.toLowerCase().indexOf('</head>')
  const charsetIdx = out.toLowerCase().indexOf('charset')
  assert(charsetIdx > headOpen && charsetIdx < headClose, '11 charset inside synthesized head')
  // head right after <html …>
  const htmlOpen = out.toLowerCase().indexOf('<html')
  const htmlTagEnd = out.indexOf('>', htmlOpen)
  assert(headOpen === htmlTagEnd + 1 || out.slice(htmlTagEnd + 1, headOpen).trim() === '', '11 head immediately after html open')
  assert(out.includes('Microsoft YaHei'), '11 has CJK fallback')
  assert(wrapHtmlDocument(out) === out, '11 idempotent')
}

// 12 no <script / <link / @import added anywhere
{
  const cases = [
    FRAG,
    '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><p>x</p></body></html>',
    '<!DOCTYPE html><html><head></head><body><p>y</p></body></html>',
    '<html><body><p>no head</p></body></html>',
  ]
  for (let i = 0; i < cases.length; i++) {
    const out = wrapHtmlDocument(cases[i])
    assert(!/<script/i.test(out), `12 case ${i} no script tag`)
    assert(!/<link[\s>]/i.test(out), `12 case ${i} no link tag`)
    assert(!/@import/i.test(out), `12 case ${i} no @import`)
  }
}

// 13 regression: fragment path output byte-identical to previous version
{
  const FRAG_FIXTURE = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC","SimSun","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif;margin:0;padding:0}img{max-width:100%}</style></head><body><div class="bp-doc"><p>测试</p></div></body></html>'
  assert(wrapHtmlDocument(FRAG) === FRAG_FIXTURE, '13 fragment regression fixture identical')
  const EMPTY_FIXTURE = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC","SimSun","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif;margin:0;padding:0}img{max-width:100%}</style></head><body></body></html>'
  assert(wrapHtmlDocument('') === EMPTY_FIXTURE, '13 empty regression identical')
}

// 14 literal </head> inside <script> must not be mistaken for real closing tag
{
  const withScript = '<!DOCTYPE html><html><head><meta charset="utf-8"><script>var s="</head> fake";</script><style>body{color:red}</style></head><body><p>hi 测试</p></body></html>'
  const out = wrapHtmlDocument(withScript)
  assert(out.includes('var s="</head> fake"'), '14 script literal preserved')
  // injection should be before real </head>, after </script>, not inside script string
  const scriptClose = out.indexOf('</script>')
  const injectedIdx = out.indexOf('data-fatiao-wrap="cjk"')
  const realHeadClose = out.toLowerCase().lastIndexOf('</head>')
  assert(injectedIdx > scriptClose && injectedIdx < realHeadClose, '14 injection between script and real head close, not inside script')
  assert((out.match(/<head/gi) || []).length === 1, '14 still one head')
}

// 15 per-format print profiles: distinctive @page rule, no other profile's rule,
// CJK stack intact, page-break rules present; no-format keeps old shape.
{
  const PAGE_BREAK_RULES = [
    'thead{display:table-header-group}',
    'tr,img{break-inside:avoid}',
    'h1,h2,h3,h4,h5,h6{break-after:avoid}',
    'table{break-inside:avoid}',
    'td[colspan],td[rowspan],th[colspan],th[rowspan]{break-inside:avoid}',
  ]
  const PROFILES = {
    doc: {
      own: '@page{size:A4 portrait;margin:2cm 1.5cm}',
      others: ['@page{size:A4 landscape;margin:0.6cm}', '@page{size:1920px 1080px;margin:0}'],
    },
    sheet: {
      own: '@page{size:A4 landscape;margin:0.6cm}',
      others: ['@page{size:A4 portrait;margin:2cm 1.5cm}', '@page{size:1920px 1080px;margin:0}'],
    },
    deck: {
      own: '@page{size:1920px 1080px;margin:0}',
      others: ['@page{size:A4 portrait;margin:2cm 1.5cm}', '@page{size:A4 landscape;margin:0.6cm}'],
    },
  }

  for (const [fmt, p] of Object.entries(PROFILES)) {
    const out = wrapHtmlDocument(FRAG, { format: fmt })
    assert(out.includes(p.own), `15 ${fmt} emits own page-size rule`)
    for (const other of p.others) {
      assert(!out.includes(other), `15 ${fmt} does NOT emit ${other}`)
    }
    // CJK font stack still present in every profile
    assert(out.includes('Microsoft YaHei'), `15 ${fmt} has Microsoft YaHei`)
    assert(out.includes('PingFang SC'), `15 ${fmt} has PingFang SC`)
    assert(out.includes('Noto Sans SC'), `15 ${fmt} has Noto Sans SC`)
    assert(out.includes('Segoe UI Emoji') && out.includes('Apple Color Emoji') && out.includes('Noto Color Emoji'), `15 ${fmt} has emoji fallback families`)
    // page-break rules present for all three
    for (const rule of PAGE_BREAK_RULES) {
      assert(out.includes(rule), `15 ${fmt} has page-break rule ${rule}`)
    }
    // deck additionally pins one slide per page
    if (fmt === 'deck') {
      assert(out.includes('.slide{break-after:page;break-inside:avoid;overflow:visible}.slide:last-child{break-after:auto}'), '15 deck pins slide-per-page')
    }
    // per-format idempotence
    assert(wrapHtmlDocument(out, { format: fmt }) === out, `15 ${fmt} idempotent`)
  }

  // no format → byte-identical to pre-profile captured expectation (old output shape)
  const expectedNoFormat = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC","SimSun","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif;margin:0;padding:0}img{max-width:100%}</style></head><body><div class="bp-doc"><p>测试</p></div></body></html>'
  assert(wrapHtmlDocument(FRAG) === expectedNoFormat, '15 no-format fragment byte-identical to captured expectation')
  assert(!wrapHtmlDocument(FRAG).includes('@page'), '15 no-format injects no @page profile')
  assert(!wrapHtmlDocument(FRAG).includes('data-fatiao-format'), '15 no-format injects no profile marker')

  // complete doc + format: profile injected before </head>, idempotent
  const completeDoc = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{color:red}</style></head><body><table><thead><tr><td>测试</td></tr></thead></table></body></html>'
  const outComplete = wrapHtmlDocument(completeDoc, { format: 'sheet' })
  assert(outComplete.includes('data-fatiao-format="sheet"'), '15 sheet profile marker on complete doc')
  assert(outComplete.includes('@page{size:A4 landscape;margin:0.6cm}'), '15 sheet profile css on complete doc')
  assert(wrapHtmlDocument(outComplete, { format: 'sheet' }) === outComplete, '15 sheet complete idempotent')

  // E3 review: a deck that pins its own @page keeps that size — the profile tag is injected AFTER
  // the author <style>, so without the guard the 1920x1080 default won and the vector fallback
  // (raster refuses >50 slides / capture failure) printed on the wrong sheet.
  const deckWithOwnPage = '<!DOCTYPE html><html><head><style>@page{size:960px 720px;margin:0}.slide{break-after:page}</style></head><body><section class="slide">a</section></body></html>'
  const outDeckOwn = wrapHtmlDocument(deckWithOwnPage, { format: 'deck' })
  assert(outDeckOwn.includes('data-fatiao-format="deck"'), '15 author-@page deck still gets the profile marker')
  assert(!outDeckOwn.includes('@page{size:1920px 1080px;margin:0}'), '15 author @page size suppresses the deck profile @page')
  assert(outDeckOwn.includes('@page{size:960px 720px;margin:0}'), '15 author @page size is kept')
  assert(outDeckOwn.includes('.slide{break-after:page;break-inside:avoid;overflow:visible}.slide:last-child{break-after:auto}'), '15 slide-per-page breaks still injected with author @page')
  assert(outDeckOwn.includes('thead{display:table-header-group}'), '15 page-break rules still injected with author @page')
  assert(wrapHtmlDocument(outDeckOwn, { format: 'deck' }) === outDeckOwn, '15 author-@page deck idempotent')
  // A deck without its own @page still gets the default canvas.
  const deckNoPage = '<!DOCTYPE html><html><head></head><body><section class="slide">a</section></body></html>'
  assert(wrapHtmlDocument(deckNoPage, { format: 'deck' }).includes('@page{size:1920px 1080px;margin:0}'), '15 deck without author @page gets the default profile canvas')
  // A commented-out @page must not count as an author declaration.
  const deckCommented = '<!DOCTYPE html><html><head><!-- @page{size:960px 720px;margin:0} --></head><body><section class="slide">a</section></body></html>'
  assert(wrapHtmlDocument(deckCommented, { format: 'deck' }).includes('@page{size:1920px 1080px;margin:0}'), '15 commented-out @page does not suppress the profile')
}

// 16 author-@page detection is comment-syntax- and media-aware (R2 review: HTML comment syntax
// applied to CSS was backwards in both directions). Comment syntax is context-specific: CDO/CDC
// (`<!--` / `-->`) are ignored tokens — not comments — when they appear inside <style>, so they leave
// an @page in <style> LIVE and it must win; `/* */` inside <style> is the CSS comment and must not
// suppress the profile. Outside <style>, only HTML comments (incl. the spec-legal `--!>` close) are inert.
{
  const deck = (style) => `<!DOCTYPE html><html><head><style>${style}</style></head><body><section class="slide">a</section></body></html>`
  const kept = (html) => wrapHtmlDocument(html, { format: 'deck' })

  // CSS comment inside a stylesheet is inert → profile stays (Chromium: MediaBox = profile).
  const cssCommented = kept(deck('/* @page{size:960px 720px;margin:0} */.slide{break-after:page}'))
  assert(cssCommented.includes('@page{size:1920px 1080px;margin:0}'), '16 CSS-commented @page in <style> does not suppress the profile')
  assert(cssCommented.includes('/* @page{size:960px 720px;margin:0}'), '16 CSS comment left verbatim')

  // Unterminated CSS comment swallows the rest of the sheet → still no live @page.
  assert(kept(deck('/* @page{size:960px 720px;margin:0}')).includes('@page{size:1920px 1080px;margin:0}'), '16 unterminated CSS comment does not suppress the profile')

  // CDO/CDC inside <style> are ignored tokens, NOT comments → the @page stays live and wins.
  const cdoCdc = kept(deck('<!-- @page{size:960px 720px;margin:0} -->.slide{break-after:page}'))
  assert(!cdoCdc.includes('@page{size:1920px 1080px;margin:0}'), '16 CDO/CDC-wrapped @page in <style> suppresses the profile (author wins)')
  assert(cdoCdc.includes('@page{size:960px 720px;margin:0}'), '16 author CDO/CDC @page kept')
  assert(cdoCdc.includes('.slide{break-after:page;break-inside:avoid;overflow:visible}'), '16 slide-per-page breaks still injected for CDO/CDC deck')
  assert(kept(cdoCdc) === cdoCdc, '16 CDO/CDC deck idempotent')

  // Spec-legal HTML comment close `--!>` (Chromium closes the comment) → inert, profile stays.
  const bangClose = '<!DOCTYPE html><html><head><style>body{color:red}</style></head><body><!-- @page{size:960px 720px;margin:0} --!><section class="slide">a</section></body></html>'
  assert(kept(bangClose).includes('@page{size:1920px 1080px;margin:0}'), '16 --!>-closed HTML comment does not suppress the profile')
  // …including when the comment wraps a whole <style> block: the block is never a real element.
  const bangCloseStyle = '<!DOCTYPE html><html><head><style>body{color:red}</style><!-- <style>@page{size:960px 720px;margin:0}</style> --!></head><body><section class="slide">a</section></body></html>'
  assert(kept(bangCloseStyle).includes('@page{size:1920px 1080px;margin:0}'), '16 --!>-closed comment wrapping a <style> block does not suppress the profile')

  // A non-print @media does not gate printToPDF → profile stays. `@media print` / feature-only does.
  assert(kept(deck('@media screen{@page{size:960px 720px;margin:0}}')).includes('@page{size:1920px 1080px;margin:0}'), '16 @media screen @page does not suppress the profile')
  assert(kept(deck('@media not print{@page{size:960px 720px;margin:0}}')).includes('@page{size:1920px 1080px;margin:0}'), '16 @media not print @page does not suppress the profile')
  assert(!kept(deck('@media print{@page{size:960px 720px;margin:0}}')).includes('@page{size:1920px 1080px;margin:0}'), '16 @media print @page suppresses the profile (author wins)')
  assert(!kept(deck('@media (min-width:100px){@page{size:960px 720px;margin:0}}')).includes('@page{size:1920px 1080px;margin:0}'), '16 feature-only @media @page suppresses the profile (author wins)')
  assert(!kept(deck('@media print, screen{@page{size:960px 720px;margin:0}}')).includes('@page{size:1920px 1080px;margin:0}'), '16 mixed @media list containing print suppresses the profile')

  // `@page` text inside a declaration string is not a rule → profile stays.
  assert(kept(deck('body{content:"@page{size:960px 720px;margin:0}"}')).includes('@page{size:1920px 1080px;margin:0}'), '16 @page inside a CSS string does not suppress the profile')
}

// 17 R2 review round 2 — the property NAME test must be exact and case-insensitive, and a
// `<style media="…">` sheet that cannot match print must not suppress the profile. Real Chromium
// printToPDF evidence for the three refuted points:
//  · `@page{margin:2cm;font-size:12px}` printed US Letter 612x792pt instead of the deck's
//    1440x810pt because `\bsize\s*:` also matched `font-size:` (any name ENDING in "size");
//  · `@page{SIZE:960px 720px}` was MISSED by the case-sensitive test → profile injected after it
//    won, printing 1440x810pt instead of the author's 720x540pt;
//  · `<style media="screen">@page{size:960px 720px}` counted although a screen-only sheet is
//    inert for print (the guards only inspected `@media` inside the CSS, never the media ATTRIBUTE).
{
  const deck = (style) => `<!DOCTYPE html><html><head><style>${style}</style></head><body><section class="slide">a</section></body></html>`
  const deckAttrs = (attrs, style) => `<!DOCTYPE html><html><head><style ${attrs}>${style}</style></head><body><section class="slide">a</section></body></html>`
  const kept = (html) => wrapHtmlDocument(html, { format: 'deck' })
  const PROFILE = '@page{size:1920px 1080px;margin:0}'
  const AUTHOR = '@page{size:960px 720px;margin:0}'

  // only a declaration whose property name is exactly `size` is a page-size declaration
  for (const decl of ['margin:2cm;font-size:12px', 'font-size:9pt', 'background-size:cover', 'margin:0;resize:both', 'min-font-size:9pt']) {
    assert(kept(deck(`@page{${decl}}`)).includes(PROFILE), `17 @page{${decl}} does not suppress the profile`)
  }
  // …while a real size declaration is honoured at any casing and with spaces around the colon
  for (const decl of ['SIZE:960px 720px;margin:0', 'Size: 960px 720px', ' size : 960px 720px ']) {
    assert(!kept(deck(`@page{${decl}}`)).includes(PROFILE), `17 @page{${decl}} suppresses the profile (author wins)`)
  }
  // declarations in nested margin at-rules / inside string values are not the page declaration
  assert(kept(deck('@page{margin:0;@top-left{font-size:9pt}}')).includes(PROFILE), '17 @top-left{font-size} inside @page does not suppress the profile')
  assert(kept(deck('@page{content:"size: 9pt"}')).includes(PROFILE), '17 "size:" inside a declaration string does not suppress the profile')
  assert(kept(deck('@page{content:"a;size:b";margin:0}')).includes(PROFILE), '17 "size:" after a semicolon inside a string does not suppress the profile')

  // <style media="…"> gates the whole sheet for print, same semantics as an @media
  for (const attrs of ['media="screen"', 'media="not print"', 'media=screen', 'media="SCREEN"']) {
    assert(kept(deckAttrs(attrs, '@page{size:960px 720px;margin:0}')).includes(PROFILE), `17 <style ${attrs}> @page does not suppress the profile`)
  }
  for (const attrs of ['media="print"', 'media="all"', 'media="screen, print"', 'media="(min-width:100px)"', 'media=""', 'media="PRINT"']) {
    const out = kept(deckAttrs(attrs, '@page{size:960px 720px;margin:0}'))
    assert(!out.includes(PROFILE), `17 <style ${attrs}> @page suppresses the profile (author wins)`)
    assert(out.includes(AUTHOR), `17 <style ${attrs}> author @page kept`)
  }
  // the screen-only sheet is left verbatim and the deck breaks still arrive
  const screenSheet = kept(deckAttrs('media="screen"', '@page{size:960px 720px}'))
  assert(screenSheet.includes('@page{size:960px 720px}'), '17 screen-only author sheet left verbatim')
  // an unknown <stylesheet> element is not a stylesheet — its text is not CSS
  const notAStyle = '<!DOCTYPE html><html><head><stylesheet>@page{size:960px 720px}</stylesheet></head><body><section class="slide">a</section></body></html>'
  assert(kept(notAStyle).includes(PROFILE), '17 <stylesheet> text is not a stylesheet declaration')
  assert(screenSheet.includes('.slide{break-after:page;break-inside:avoid;overflow:visible}'), '17 slide-per-page breaks injected despite screen-only sheet')
  assert(kept(screenSheet) === screenSheet, '17 screen-only-sheet deck idempotent')
  const suffixDecl = kept(deck('@page{margin:2cm;font-size:12px}'))
  assert(suffixDecl.includes('.slide{break-after:page;break-inside:avoid;overflow:visible}'), '17 slide-per-page breaks injected for suffix-property deck')
  assert(kept(suffixDecl) === suffixDecl, '17 suffix-property deck idempotent')
}

// 18 attribute-NAME anchoring: `\bmedia` also matched inside `data-media=` / `x-media=` (a `-` is a
// non-word char, so the `\b` boundary held right before "media"), so an unrelated attribute made the
// sheet look screen-only and suppressed a real author @page. Only a genuine `media` attribute may
// gate the sheet by media type.
{
  const deckAttrs = (attrs, style) => `<!DOCTYPE html><html><head><style ${attrs}>${style}</style></head><body><section class="slide">a</section></body></html>`
  const kept = (html) => wrapHtmlDocument(html, { format: 'deck' })
  const PROFILE = '@page{size:1920px 1080px;margin:0}'
  const AUTHOR = '@page{size:960px 720px;margin:0}'
  // an attribute whose name merely ENDS in "media" is not the media attribute -> the sheet applies
  // for print, so the author @page is real and the profile size must be suppressed.
  for (const attrs of ['data-media="screen"', 'x-media="screen"', 'data-media="print"', 'data-media=screen', 'data-media="not print"']) {
    const out = kept(deckAttrs(attrs, AUTHOR))
    assert(!out.includes(PROFILE), `18 <style ${attrs}> is not the media attribute — author @page wins`)
    assert(out.includes(AUTHOR), `18 <style ${attrs}> author @page kept`)
  }
  // the real media attribute keeps its semantics exactly as before
  assert(kept(deckAttrs('media="screen"', AUTHOR)).includes(PROFILE), '18 media="screen" still gates the sheet (profile applies)')
  assert(!kept(deckAttrs('media="print"', AUTHOR)).includes(PROFILE), '18 media="print" applies in print (author wins)')
  assert(!kept(deckAttrs('', AUTHOR)).includes(PROFILE), '18 no media attribute applies in print (author wins)')
  // both present: the genuine media attribute decides
  assert(kept(deckAttrs('data-media="screen" media="screen"', AUTHOR)).includes(PROFILE), '18 real media="screen" still gates alongside a data-media attribute')
  assert(!kept(deckAttrs('data-media="screen" media="print"', AUTHOR)).includes(PROFILE), '18 real media="print" decides alongside a data-media attribute')
}

console.log('wrapHtml.selfcheck: all passed')
