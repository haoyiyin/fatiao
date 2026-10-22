// Run: node apps/desktop/src/renderer/src/chat/composerL4.selfcheck.mjs
// ponytail: source-contract checks cover renderer/IPC wiring; upgrade to UI integration test when composer harness exists.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const composer = readFileSync(new URL('./ChatComposer.tsx', import.meta.url), 'utf8')
const ipc = readFileSync(new URL('../../../main/agentIpc.ts', import.meta.url), 'utf8')
const sessionIpc = readFileSync(new URL('../../../main/sessionIpc.ts', import.meta.url), 'utf8')
const i18n = readFileSync(new URL('../i18n/i18n.ts', import.meta.url), 'utf8')

assert.match(composer, /MAX_MESSAGE_CHARS\s*=\s*100_000/)
assert.match(composer, /textRef\.current\.length\s*>\s*MAX_MESSAGE_CHARS/)
assert.match(composer, /t\(locale, 'composer\.tooLong'\)/)
assert.match(ipc, /\(goal \?\? ''\)\.length\s*>\s*100_000/)
assert.match(ipc, /fatiaoCode:\s*'E_MESSAGE_TOO_LONG'/)
assert.match(sessionIpc, /realpathSync\(p\)/)
assert.match(sessionIpc, /const sourceKey = `\$\{basename\(p\)\}\\u0000\$\{sourceSize\}\\u0000\$\{sourcePath\}`/)
assert.match(sessionIpc, /duplicateFileWarning\(basename\(p\)\)/)
// The zh copy moved into the code table; assert it there so the toast text is still pinned.
const uploadErr = readFileSync(new URL('../../../main/session/uploadErrorText.ts', import.meta.url), 'utf8')
assert.match(uploadErr, /已添加，已跳过重复文件/)
assert.match(composer, /Promise\.resolve\([\s\S]*?onSend\([\s\S]*?\)\.then\(\(ok\) => \{[\s\S]*?ok !== false[\s\S]*?setText\(originalDraft\)/)
assert.match(composer, /editRevisionRef\.current !== submittedRevision/)
assert.match(i18n, /'composer\.tooLong': '消息过长（上限 100,000 字符），请拆分后发送。'/)
assert.match(i18n, /'composer\.tooLong': 'Message too long \(limit 100,000 characters\) — please split it\.'/)
for (const slug of ['locale-ar', 'locale-es', 'locale-ja', 'locale-ko', 'locale-ru', 'locale-vi', 'locale-zh-hant']) {
  const pack = JSON.parse(readFileSync(new URL(`../../../../resources/plugins/${slug}/hostLocales.json`, import.meta.url), 'utf8'))
  const code = slug.slice('locale-'.length)
  assert.equal(typeof pack[code]['composer.tooLong'], 'string', `${slug} must define composer.tooLong`)
}
console.log('composerL4.selfcheck: PASS')
