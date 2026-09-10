import { parseEmbedConfig } from './backend.js'

function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b) }
let fails = 0
function assert(name, got, want) {
  const ok = eq(got, want)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
  if (!ok) fails++
}
const def = { mode: 'local', baseUrl: 'https://api.openai.com', apiKey: '', model: 'text-embedding-3-small' }
assert('undefined', parseEmbedConfig(undefined), def)
assert('{}', parseEmbedConfig({}), def)
assert('null', parseEmbedConfig(null), def)
assert('cloud defaults', parseEmbedConfig({ embeddingMode: 'cloud' }), { mode: 'cloud', baseUrl: 'https://api.openai.com', apiKey: '', model: 'text-embedding-3-small' })
assert('CLOUD -> local', parseEmbedConfig({ embeddingMode: 'CLOUD' }), def)
assert('banana -> local', parseEmbedConfig({ embeddingMode: 'banana' }), def)
assert('trim slash', parseEmbedConfig({ cloudBaseUrl: 'https://x.example.com///' }), { ...def, baseUrl: 'https://x.example.com' })
assert('blank baseUrl -> default', parseEmbedConfig({ cloudBaseUrl: '   ' }), def)
assert('apiKey+model carried', parseEmbedConfig({ cloudApiKey: 'sk-x', cloudModel: 'custom-embed' }), { ...def, apiKey: 'sk-x', model: 'custom-embed' })
assert('junk string', parseEmbedConfig('junk'), def)
assert('42', parseEmbedConfig(42), def)
if (fails) process.exit(1)
console.log('ALL PASS')
