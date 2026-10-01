#!/usr/bin/env node
// docxTheme selfcheck — run: cd apps/desktop && node --import tsx src/main/artifact/docxTheme.selfcheck.mjs
// Inline fixtures only (no disk). Pins the P0-A2 addition: w:rFonts eastAsia/cs (explicit values and
// theme refs) plus the a:ea/a:cs theme slots, without changing the existing latin behaviour.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const dt = await jiti.import('./docxTheme.ts')
const { DOMParser } = await jiti.import('linkedom')

let n = 0
function ok(c, l) { assert.ok(c, l); n++; console.log('PASS', l) }
function eq(a, b, l) { assert.deepEqual(a, b, l); n++; console.log('PASS', l) }

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'

function rPr(attrs) {
  const xml = `<w:rPr xmlns:w="${W}"><w:rFonts ${attrs}/></w:rPr>`
  return new DOMParser().parseFromString(xml, 'text/xml').documentElement
}

const THEME_XML =
  `<a:theme xmlns:a="${A}"><a:themeElements><a:fontScheme name="Office">` +
  '<a:majorFont><a:latin typeface="Cambria"/><a:ea typeface="游明朝"/><a:cs typeface="Arial"/></a:majorFont>' +
  '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="SimSun"/><a:cs typeface="Arial"/></a:minorFont>' +
  '</a:fontScheme></a:themeElements></a:theme>'

// ── 1. theme1.xml now exposes all three script slots ──────────────────────────────────────────
{
  const theme = dt.parseDocTheme(THEME_XML)
  eq(theme.minorFont, 'Calibri', 'theme minor latin')
  eq(theme.minorFontEa, 'SimSun', 'theme minor ea (P0-A2)')
  eq(theme.minorFontCs, 'Arial', 'theme minor cs (P0-A2)')
  eq(theme.majorFont, 'Cambria', 'theme major latin')
  eq(theme.majorFontEa, '游明朝', 'theme major ea (P0-A2)')
  eq(theme.majorFontCs, 'Arial', 'theme major cs (P0-A2)')
  // backward compatibility: a latin-only theme carries no ea/cs fields
  const latinOnly = dt.parseDocTheme(`<a:theme xmlns:a="${A}"><a:themeElements><a:fontScheme name="O"><a:majorFont><a:latin typeface="Cambria"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`)
  eq(latinOnly, { majorFont: 'Cambria', minorFont: 'Calibri' }, 'latin-only theme unchanged (no ea/cs keys)')
}

// ── 2. w:rFonts explicit slots ────────────────────────────────────────────────────────────────
{
  eq(dt.parseRunProperties(rPr('w:ascii="Calibri" w:hAnsi="Calibri"')), { fontFamily: 'Calibri' }, 'legacy latin-only rFonts unchanged (no ea/cs keys)')
  eq(
    dt.parseRunProperties(rPr('w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="SimSun" w:cs="Arial"')),
    { fontFamily: 'Calibri', fontFamilyEa: 'SimSun', fontFamilyCs: 'Arial' },
    'explicit eastAsia + cs are read',
  )
  eq(dt.parseRunProperties(rPr('w:eastAsia="Microsoft YaHei"')), { fontFamilyEa: 'Microsoft YaHei' }, 'ea-only rFonts')
  eq(dt.parseRunProperties(null), {}, 'null rPr → {}')
  eq(dt.parseRunProperties(rPr('')), {}, 'empty rFonts → {}')
}

// ── 3. theme refs for ea/cs (and latin still resolves as before) ──────────────────────────────
{
  const theme = dt.parseDocTheme(THEME_XML)
  eq(
    dt.parseRunProperties(rPr('w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi" w:eastAsiaTheme="minorEastAsia" w:cstheme="minorBidi"'), theme),
    { fontFamily: 'Calibri', fontFamilyEa: 'SimSun', fontFamilyCs: 'Arial' },
    'minor theme refs resolve latin/ea/cs',
  )
  eq(
    dt.parseRunProperties(rPr('w:eastAsiaTheme="majorEastAsia"'), theme),
    { fontFamilyEa: '游明朝' },
    'majorEastAsia ref resolves the major EA face',
  )
  // camel-case variant of the cs theme attribute is accepted too
  eq(
    dt.parseRunProperties(rPr('w:csTheme="majorBidi"'), theme),
    { fontFamilyCs: 'Arial' },
    'camelCase w:csTheme ref resolves',
  )
  // explicit value wins over the theme ref
  eq(
    dt.parseRunProperties(rPr('w:ascii="Foo" w:asciiTheme="minorHAnsi" w:eastAsia="Bar" w:eastAsiaTheme="minorEastAsia"'), theme),
    { fontFamily: 'Foo', fontFamilyEa: 'Bar' },
    'explicit typeface beats the theme ref',
  )
  // an unresolvable theme ref (no theme) contributes nothing
  eq(dt.parseRunProperties(rPr('w:eastAsiaTheme="minorEastAsia"')), {}, 'theme ref without a theme → nothing')
  // existing latin behaviour: minor latin ref
  eq(dt.parseRunProperties(rPr('w:asciiTheme="minorHAnsi"'), theme), { fontFamily: 'Calibri' }, 'latin theme ref unchanged')
}

console.log(`\ndocxTheme.selfcheck: ALL PASS (${n} assertions)`)
