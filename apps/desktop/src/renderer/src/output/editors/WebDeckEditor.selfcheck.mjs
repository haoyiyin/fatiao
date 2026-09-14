import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const dir = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(resolve(dir, 'WebDeckEditor.tsx'), 'utf8')
function assert(cond, msg){ if(!cond) throw new Error(msg) }
assert(/DESIGN_W\s*=\s*1920\b/.test(src), 'DESIGN_W must be 1920')
assert(/DESIGN_H\s*=\s*1080\b/.test(src), 'DESIGN_H must be 1080')
assert(/THUMB_W\s*=\s*160\b/.test(src) || /THUMB_W\s*=\s*\d+/.test(src), 'THUMB_W present')
assert(src.includes('ft-word-toolbar'), 'ft-word-toolbar present')
assert(!/>插入页</.test(src) && !/>删除页</.test(src), 'no literal 插入页/删除页 button text')
assert(/Math\.min\(/.test(src) && /canvas\.w/.test(src) && /canvas\.h/.test(src) && /clientWidth/.test(src) && /clientHeight/.test(src), 'stageScale uses detected canvas')
assert(/overflow:\s*'hidden'|overflow:\s*"hidden"|overflow.*hidden/.test(src), 'thumb wrapper overflow hidden')
assert(!/zoom:\s*THUMB_SCALE/.test(src), 'thumb does not use CSS zoom on the iframe')
assert(/transform:scale\(/.test(src), 'thumb scales via inner transform')
assert(/width=\{THUMB_W\}/.test(src), 'thumb iframe is THUMB_W wide')
assert(/allow-scripts/.test(src), 'live sandbox includes allow-scripts')
assert(/createObjectURL/.test(src), 'live deck uses blob URL')
assert(/isLiveDeckHtml/.test(src), 'live vs static detector present')
assert(/function isLiveDeckHtml/.test(src) && /stripScripts\(doc\)/.test(src), 'stripScripts still used on static path')
const liveReturn = src.indexOf('if (isLiveRef.current) return')
const stripOnLoad = src.indexOf('stripScripts(doc)')
assert(liveReturn > -1 && stripOnLoad > liveReturn, 'live load path returns before stripScripts')
console.log('WebDeckEditor.selfcheck PASS')
