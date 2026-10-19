import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { collectDroppedFiles, DROP_FILE_MAX, DROP_FILE_BYTES_MAX } from './composerDrop.ts'

const png = { name: 'image.png', size: 12, arrayBuffer: async () => new ArrayBuffer(12) }
const pdf = { name: 'paper.pdf', size: 24, arrayBuffer: async () => new ArrayBuffer(24) }
const zip = { name: 'huge.zip', size: DROP_FILE_BYTES_MAX + 1, arrayBuffer: async () => new ArrayBuffer(0) }
let result = collectDroppedFiles({ files: [png, pdf, zip] })
assert.deepEqual(result.accepted, [png, pdf])
assert.deepEqual(result.rejectedOversize, [zip])
assert.equal(result.rejectedCount, 0)
console.log('PASS: png/pdf accepted and oversized zip rejected')

const twelve = Array.from({ length: 12 }, (_, i) => ({ ...png, name: `f${i}.png` }))
result = collectDroppedFiles({ files: twelve })
assert.equal(result.accepted.length, DROP_FILE_MAX)
assert.equal(result.rejectedCount, 2)
console.log('PASS: drop capped at ATTACHMENT_MAX')

result = collectDroppedFiles({ files: [] })
assert.deepEqual(result, { accepted: [], rejectedOversize: [], rejectedCount: 0 })
console.log('PASS: empty drop is no-op')

const source = readFileSync(new URL('./ChatComposer.tsx', import.meta.url), 'utf8')
assert.match(source, /onDragOver=\{\(e\) => \{ e\.preventDefault\(\)/)
assert.match(source, /sessionIngestFiles\(\{ sessionId: sid, files \}\)/)
assert.match(source, /composer\.needTask/)
assert.match(source, /outline: '2px dashed currentColor'/)
console.log('PASS: composer drop wiring, no-session warning, and affordance')
console.log('ChatComposer.drop.selfcheck: all passed')
