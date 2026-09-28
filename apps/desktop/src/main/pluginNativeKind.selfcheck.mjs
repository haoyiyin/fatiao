#!/usr/bin/env node
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
    if ((specifier.startsWith('./')||specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) return nextResolve(specifier+'.ts', context)
    return nextResolve(specifier, context)
  }
})

const { validatePluginToolSpec, PLUGIN_TOOL_KINDS, validParamSchema } = await import('./pluginToolSpec.ts')

let failed=0
function check(cond,label){ if(cond) console.log('PASS:',label); else {failed++; console.error('FAIL:',label)} }

// 1. PLUGIN_TOOL_KINDS includes native
check(PLUGIN_TOOL_KINDS.includes('native'), 'PLUGIN_TOOL_KINDS includes native')
check(PLUGIN_TOOL_KINDS.length===6, `kinds length 6 got ${PLUGIN_TOOL_KINDS.length}`)

// 2. validate kind native passes
const ok = validatePluginToolSpec({name:'my-tool', description:'d', kind:'native', parameters:{type:'object',properties:{q:{type:'string'}}}})
check(ok.ok && ok.tool?.kind==='native', 'native spec validates ok')
check(ok.tool?.name==='my-tool', 'native spec preserves name')

// 3. illegal kind still rejected
const bad = validatePluginToolSpec({name:'x', description:'d', kind:'bogus'})
check(!bad.ok && /tool kind must be/.test(bad.message||''), 'illegal kind rejected')

// 4. kind error message includes native
const msg = validatePluginToolSpec({name:'x', description:'d', kind:'zzz'}).message||''
check(msg.includes('native'), `kind error includes native: "${msg}"`)

// 5. flat gate for native: nested object rejected
const nested = validatePluginToolSpec({name:'x', description:'d', kind:'native', parameters:{type:'object', properties:{ nested:{type:'object'} }}})
check(!nested.ok, 'native nested object rejected by flat gate')
const flatOk = validatePluginToolSpec({name:'x', description:'d', kind:'native', parameters:{type:'object', properties:{a:{type:'string'},b:{type:'number'}}}})
check(flatOk.ok, 'native flat params pass')

// 6. validParamSchema still correct
check(!validParamSchema({type:'object', properties:{a:{type:'object'}}}), 'validParamSchema rejects object type')
check(validParamSchema({type:'object', properties:{a:{type:'string'}}}), 'validParamSchema accepts flat')

// 7. native no extra fields needed - minimal spec passes
const minimal = validatePluginToolSpec({name:'echo', description:'echo tool', kind:'native'})
check(minimal.ok, 'native minimal spec (no parameters) passes')

// 8. source-level checks: retrieval per-pack routing + native invoke + load fail-closed
const rtSrc = readFileSync(join(process.cwd(),'apps/desktop/src/main/pluginRuntime.ts'),'utf8')
check(rtSrc.includes("spec.kind === 'native'") && rtSrc.includes('activePackBackends.get(parsed.slug)'), 'pluginRuntime has native branch with activePackBackends.get')
check(rtSrc.includes("be.tools.get(spec.name)") && rtSrc.includes('h.fn(argObj, toolCtx)') && rtSrc.includes('sessionId: session.id'), 'native branch calls be.tools.get + h.fn(argObj, toolCtx) with a session ctx')
check(rtSrc.includes("own?.retrieval") && rtSrc.includes('own.retrieval(session.id, argObj)'), 'retrieval per-pack routing present (own.retrieval)')
check(rtSrc.includes("runPluginRetrieval") && rtSrc.includes('// fallback'), 'retrieval fallback preserved')
check(rtSrc.includes("native tool") && rtSrc.includes('not registered by backend.js'), 'loadEnabledPackBackends fail-closed for native')

// 9. PLUGIN_TOOL_KINDS error message covered already; also text kind fallthrough still exists
check(rtSrc.includes("native backend not active") || rtSrc.includes('native tool not registered'), 'native fail-closed messages present')

console.log(failed===0?'\nPASSED':`\n${failed} failed`)
if(failed) process.exit(1)
