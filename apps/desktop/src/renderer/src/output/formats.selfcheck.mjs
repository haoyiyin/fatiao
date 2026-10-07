import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { displayArtifactTitle } from './formats.ts'

function eq(got, want, msg) {
  assert.equal(got, want, `${msg}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}

// Required behaviour
eq(displayArtifactTitle('fatiao-intro.html'), 'fatiao-intro', 'strip html')
eq(displayArtifactTitle('Q3 报告.xlsx'), 'Q3 报告', 'strip xlsx unicode name')
eq(displayArtifactTitle('notes'), 'notes', 'no ext unchanged')
eq(displayArtifactTitle('archive.tar.gz'), 'archive.tar', 'only last ext')
eq(displayArtifactTitle('a.b.c.docx'), 'a.b.c', 'strip last ext in dotted title')

// sourcePath fallback: title has no ext, sourcePath does -> basename stripped
eq(displayArtifactTitle('untitled', 'C:\\Users\\example\\Docs/report.html'), 'report', 'sourcePath basename strip (windows)')
eq(displayArtifactTitle('untitled', 'a/b/fatiao-intro.html'), 'fatiao-intro', 'sourcePath basename strip (posix)')
eq(displayArtifactTitle('untitled', 'fatiao-intro.html'), 'fatiao-intro', 'sourcePath only file')

// Title already has ext -> used directly (stripped), sourcePath ignored
eq(displayArtifactTitle('report.docx', 'other.html'), 'report', 'title wins, stripped')

// Guard: last ext = 1-8 chars after dot, no separator/dot
eq(displayArtifactTitle('photo.jpeg'), 'photo', 'jpeg ext')
eq(displayArtifactTitle('file.12345678'), 'file', '8-char ext stripped')
eq(displayArtifactTitle('file.123456789'), 'file.123456789', '9-char not ext')
eq(displayArtifactTitle('noext.'), 'noext.', 'trailing dot not ext (0 chars)')
eq(displayArtifactTitle('a/b'), 'a/b', 'slash in string not confused')

// Dot-file guards: must not become empty string
eq(displayArtifactTitle('.gitignore'), '.gitignore', 'dotfile unchanged')
eq(displayArtifactTitle('.html'), '.html', 'only-ext unchanged')
eq(displayArtifactTitle('.a'), '.a', 'short dotfile unchanged')

// Extension with separators not matched: basename logic still
eq(displayArtifactTitle('untitled', '.gitignore'), 'untitled', 'dotfile sourcePath fallback -> title')

// Title with no ext and no sourcePath -> unchanged
eq(displayArtifactTitle('hello world'), 'hello world', 'plain title unchanged')
eq(displayArtifactTitle(''), '', 'empty title')

// Path source with no ext
eq(displayArtifactTitle('untitled', 'a/b/noext'), 'untitled', 'sourcePath no ext fallback to title')

// A1: a real stored title is never clobbered by sourcePath basename (index.tsx → INDEX).
const SLIDE_ENTRY = 'coffee-shop/slides/coffee/index.tsx'
eq(
  displayArtifactTitle('coffee-shop', SLIDE_ENTRY),
  'coffee-shop',
  'do not clobber a real title (coffee-shop)',
)
eq(displayArtifactTitle('咖啡店', SLIDE_ENTRY), '咖啡店', 'do not clobber a real unicode title')
eq(
  displayArtifactTitle('index', SLIDE_ENTRY),
  'index',
  'placeholder index still may strip source (index.tsx → index)',
)
eq(displayArtifactTitle('INDEX', 'a/b/report.html'), 'report', 'INDEX placeholder is case-insensitive')
eq(displayArtifactTitle('Untitled', 'a/b/report.html'), 'report', 'Untitled placeholder is case-insensitive')

// Mutation twin: source must keep the no-clobber guard; neutering it must red.
const formatsSrc = readFileSync(fileURLToPath(new URL('./formats.ts', import.meta.url)), 'utf8')
function noClobberGuard(s) {
  return /function isPlaceholderTitle/.test(s) && /if \(!isPlaceholderTitle\(title\)\)/.test(s)
}
assert.equal(noClobberGuard(formatsSrc), true, 'no-clobber guard present in formats.ts')
const formatsMut = formatsSrc.replace(
  'if (!isPlaceholderTitle(title))',
  'if (false)',
)
assert.notEqual(formatsMut, formatsSrc, 'mutation twin edited the no-clobber guard')
assert.equal(noClobberGuard(formatsMut), false, 'reverting no-clobber guard must red')

console.log('formats.selfcheck: ok')
