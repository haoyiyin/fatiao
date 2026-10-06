/**
 * HtmlPageEditor.selfcheck.mjs — source-level assertions (no jsdom).
 *
 * Positive: the editor is editable (textarea) + previewable (sandboxed iframe), and the shell
 * routes BOTH html landings (`case 'html'` and `case 'file'` `.html?`) to HtmlPageEditor.
 * Negative control (run manually, see report): reintroducing `data-page` in the editor, or
 * flipping the shell back to WebDeckEditor, must turn this file RED.
 */
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const editor = readFileSync(resolve(dir, 'HtmlPageEditor.tsx'), 'utf8')
const shell = readFileSync(resolve(dir, 'ArtifactEditorShell.tsx'), 'utf8')

let passed = 0
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
  passed++
}

// ── HtmlPageEditor: no slide/pagination semantics ──
assert(!/data-page/.test(editor), 'editor must not contain `data-page`')
assert(!/\.deck/.test(editor), 'editor must not contain `.deck`')
assert(!/isHtmlDeck/.test(editor), 'editor must not contain `isHtmlDeck`')
assert(!/filmstrip/.test(editor), 'editor must not contain `filmstrip`')
assert(!/WebDeckEditor/.test(editor), 'editor must not reference `WebDeckEditor`')

// ── HtmlPageEditor: editable + previewable ──
assert(/<textarea/.test(editor), 'editor must contain an editable <textarea>')
assert(/<iframe/.test(editor), 'editor must contain a preview <iframe>')

// ── HtmlPageEditor: preview cannot execute user scripts ──
assert(/sandbox=""/.test(editor), 'preview iframe must use sandbox="" (no allow-scripts)')
assert(!/allow-scripts/.test(editor), 'preview iframe must NOT include allow-scripts')
assert(!/allow-same-origin/.test(editor), 'preview iframe must NOT include allow-same-origin')

// ── HtmlPageEditor: prop parity with WebDeckEditor (shell contract) ──
assert(/draft:\s*ArtifactContent \| null/.test(editor), 'props: draft')
assert(/setDraft:/.test(editor), 'props: setDraft')
assert(/locale: string/.test(editor), 'props: locale')
assert(/toolbarHost\?/.test(editor), 'props: toolbarHost accepted for parity')

// ── Shell: both html landings route to HtmlPageEditor ──
const htmlCase = /case 'html':([\s\S]*?)(?:case '|default:)/.exec(shell)
assert(htmlCase !== null, "shell must have a `case 'html':` branch")
assert(/HtmlPageEditor/.test(htmlCase[1]), "shell `case 'html'` must render HtmlPageEditor")
assert(!/WebDeckEditor/.test(htmlCase[1]), "shell `case 'html'` must not render WebDeckEditor")

const fileCase = /case 'file':([\s\S]*?)(?:case 'office'|default:)/.exec(shell)
assert(fileCase !== null, "shell must have a `case 'file':` branch")
const fileHtmlLanding = /\.html\?[\s\S]*?return\s*<([A-Za-z]+)/.exec(fileCase[1])
assert(fileHtmlLanding !== null, "shell `case 'file'` must have an `.html?` landing")
assert(fileHtmlLanding[1] === 'HtmlPageEditor', `shell file .html landing must render HtmlPageEditor, got ${fileHtmlLanding[1]}`)

// Shell must no longer import/reference WebDeckEditor at all in this wave.
assert(!/WebDeckEditor/.test(shell), 'shell must not reference WebDeckEditor after L6c')

console.log(`HtmlPageEditor.selfcheck: ${passed} assertions passed`)
