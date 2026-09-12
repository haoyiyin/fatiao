/**
 * Run: node apps/desktop/src/main/artifact/xmlCharRefs.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { decodeXmlCharRefs } = await jiti.import('./xmlCharRefs.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}

function cp(s) { return Array.from(s).map(c => c.codePointAt(0)) }

// 1. decimal non-BMP + variation selector (the exact Fatiao_Intro bug)
{
  const r = decodeXmlCharRefs('&#128421;&#65039;')
  assert(cp(r).join(',') === '128421,65039', `1 dec astral+VS16 -> 128421,65039 got ${cp(r).join(',')}`)
  assert(r === '🖥️', `1 dec astral renders 🖥️ got ${JSON.stringify(r)}`)
}

// 2. hex non-BMP
{
  const r = decodeXmlCharRefs('&#x1F5A5;')
  assert(r === '🖥', `2 hex astral -> 🖥 got ${JSON.stringify(r)}`)
}

// 3. decimal/hex mixed, all BMP
{
  const r = decodeXmlCharRefs('&#65;&#x42;&#67;&#x64;')
  assert(r === 'ABCd', `3 mixed dec/hex -> ABCd got ${JSON.stringify(r)}`)
}

// 4. lone surrogate (D83D) -> U+FFFD
{
  const r = decodeXmlCharRefs('&#xD83D;')
  assert(cp(r).join(',') === '65533', `4 lone surrogate -> FFFD got ${cp(r).map(c=>c.toString(16)).join(',')}`)
}

// 5. out of range (0x110000 = 1114112) -> U+FFFD
{
  const r = decodeXmlCharRefs('&#1114112;')
  assert(cp(r).join(',') === '65533', `5 out-of-range -> FFFD got ${cp(r).map(c=>c.toString(16)).join(',')}`)
}

// 6. NUL (0x0) -> U+FFFD (dec and hex)
{
  const r = decodeXmlCharRefs('a&#0;b&#x0;c')
  assert(cp(r).join(',') === '97,65533,98,65533,99', `6 NUL -> FFFD got ${cp(r).join(',')}`)
}

// 7. named entities still decode, &amp; LAST (no double-decode)
{
  assert(decodeXmlCharRefs('&lt;&gt;&quot;&apos;&amp;') === '<>"\'&', '7 named entities decode')
  assert(decodeXmlCharRefs('&amp;#128421;') === '&#128421;', '7 escaped amp not double-decoded (literal &#128421;)')
  assert(decodeXmlCharRefs('&amp;lt;') === '&lt;', '7 escaped &amp;lt; stays literal &lt;')
}

// 8. pass-through: no refs, plain text, and named entity &nbsp; left alone (only 5 entities handled)
{
  assert(decodeXmlCharRefs('plain text') === 'plain text', '8 plain passthrough')
  assert(decodeXmlCharRefs('&nbsp;') === '&nbsp;', '8 unknown entity left as-is')
}

console.log('xmlCharRefs.selfcheck: all passed')
