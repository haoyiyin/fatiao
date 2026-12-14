#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(root, 'MessageBubble.tsx'), 'utf8')
const css = readFileSync(join(root, '..', 'App.css'), 'utf8')
const main = readFileSync(join(root, '..', 'main.tsx'), 'utf8')

const confirm = source.slice(source.indexOf('const confirmEdit'), source.indexOf('const copyContent'))
const cancel = source.slice(source.indexOf('const cancelEdit'), source.indexOf('const confirmEdit'))
const start = source.slice(source.indexOf('export function editWidthAtLeastBody'), source.indexOf('export default function MessageBubble'))
const emptySubmit = confirm.slice(confirm.indexOf("if (!trimmed)"), confirm.indexOf('// Read-only KB pass-through'))
assert.match(emptySubmit, /msg\.error\(t\(locale, 'chat\.editEmpty'\), UPLOAD_TOAST_DURATION_S\)/)
assert.match(emptySubmit, /editChipRef\.current\?\.focus\(\)/)
assert.doesNotMatch(emptySubmit, /setEditing\(false\)/)
assert.match(cancel, /setEditing\(false\)[\s\S]*setDraft\(''\)/)
assert.match(start, /Math\.max\(320, bodyWidth\)/)
assert.match(source, /onEscapeKey=\{\(\) => cancelEdit\(\)\}/)
assert.match(source, /onPointerDown/)
assert.match(source, /editContainerRef\.current\?\.contains\(event\.target as Node\)/)
assert.match(css, /\.ft-bubble-edit\s*\{\s*width:\s*100%;\s*min-width:\s*min\(100%,\s*320px\);/)
assert.match(confirm, /message\.knowledgeBases/)
assert.match(confirm, /message\.kbSegments/)
assert.match(main, /<GlobalErrorBoundary>\s*<SettingsProvider>\s*<ThemedApp\s*\/>\s*<\/SettingsProvider>\s*<\/GlobalErrorBoundary>/)
assert.match(main, /<AntdApp>\s*<App\s*\/>\s*<\/AntdApp>/)
const renderTree = main.slice(main.indexOf('createRoot('))
assert.doesNotMatch(renderTree, /<AntdApp>/)
console.log('PASS  empty submit reports error and retains edit mode')
console.log('PASS  cancel restores original body by leaving message unchanged')
console.log('PASS  edit width helper returns at least measured body width')
console.log('PASS  Escape handler is wired to cancelEdit')
console.log('PASS  outside pointer cancels; clicks inside edit container do not')
console.log('PASS  AntdApp provider wraps MessageBubble tree')
console.log('PASS  KB pass-through remains intact')
