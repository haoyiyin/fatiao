import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const dir = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(resolve(dir, 'WebDeckEditor.tsx'), 'utf8')
function assert(cond, msg){ if(!cond) throw new Error(msg) }
assert(/DESIGN_W\s*=\s*1280\b/.test(src), 'DESIGN_W must be 1280')
assert(/DESIGN_H\s*=\s*720\b/.test(src), 'DESIGN_H must be 720')
assert(/THUMB_H\s*=\s*Math\.round\(/.test(src) && (src.includes('720') || src.includes('DESIGN_H')), 'THUMB_H must be round(THUMB_W*720/1280) or via DESIGN_H/DESIGN_W')
assert(src.includes('ft-word-toolbar'), 'ft-word-toolbar present')
assert(!src.includes("'插入页'") || src.includes('aria-label'), 'no literal 插入页 button text without icon toolbar - allow only aria-label/title')
 // stricter: no button with literal text 插入页 as children
assert(!/>插入页</.test(src) && !/>删除页</.test(src), 'no literal 插入页/删除页 button text')
 // stage scale must use min(hostW/1280, hostH/720
assert(/Math\.min\(/.test(src) && /(1280|DESIGN_W)/.test(src) && /(720|DESIGN_H)/.test(src) && /host.*clientWidth|clientWidth/.test(src) && /clientHeight/.test(src), 'stageScale must be min(hostW/1280, hostH/720, 1)')
 // thumb wrapper overflow hidden already, iframe DESIGN_W/DESIGN_H
assert(/overflow:\s*'hidden'/.test(src) || /overflow:\s*"hidden"/.test(src) || /overflow.*hidden/.test(src), 'thumb wrapper overflow hidden')
assert(/contentDocument/.test(src) && /execCommand/.test(src), 'formatting via stage contentDocument execCommand')
assert(/onMouseDown.*preventDefault/.test(src), 'toolbar buttons onMouseDown preventDefault')
assert(!/zoom:\s*THUMB_SCALE/.test(src), 'thumb does not use CSS zoom on the iframe')
assert(/transform:scale\(\$\{THUMB_SCALE\}\)/.test(src), 'thumb scales via inner transform')
assert(/width=\{THUMB_W\}/.test(src) && /height=\{THUMB_H\}/.test(src), 'thumb iframe is THUMB_W x THUMB_H')
console.log('WebDeckEditor.selfcheck PASS')
