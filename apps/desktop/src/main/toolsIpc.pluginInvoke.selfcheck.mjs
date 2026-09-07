#!/usr/bin/env node
/**
 * toolsIpc plugin invoke selfcheck — run:
 *   node apps/desktop/src/main/toolsIpc.pluginInvoke.selfcheck.mjs
 *
 * Verifies:
 * - isPluginInstanceTool shapes for deepseek-web/doubao-web
 * - HOST_SERVICE_ALLOWLIST includes setPluginConfig/getPluginConfig
 * - toolsIpc branches plugin instance tools (source grep)
 * - host services are slug-bound (provider reads source)
 */
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) return nextResolve(specifier + '.ts', context)
    return nextResolve(specifier, context)
  },
})

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

const { isPluginInstanceTool } = await import('./agent/bridgePolicy.ts')
check(isPluginInstanceTool('plugin.deepseek-web.login') === true, 'isPluginInstanceTool deepseek-web.login → true')
check(isPluginInstanceTool('plugin.doubao-web.qr-start') === true, 'isPluginInstanceTool doubao-web.qr-start → true')
check(isPluginInstanceTool('plugin.list') === false, 'isPluginInstanceTool plugin.list → false')
check(isPluginInstanceTool('plugin.nope.x') === true, 'isPluginInstanceTool plugin.nope.x → true (shape-only)')
check(isPluginInstanceTool('plugin.author') === false, 'isPluginInstanceTool plugin.author → false')
check(isPluginInstanceTool('plugin.setEnabled') === false, 'isPluginInstanceTool plugin.setEnabled → false')

const hb = readFileSync('apps/desktop/src/main/plugins/hostBridge.ts', 'utf8')
check(hb.includes("'setPluginConfig'") && hb.includes("'getPluginConfig'"), 'HOST_SERVICE_ALLOWLIST includes setPluginConfig/getPluginConfig')
check(hb.includes('callerSlug'), 'hostBridge slug-bound plumbing present')

const toolsIpc = readFileSync('apps/desktop/src/main/toolsIpc.ts', 'utf8')
check(toolsIpc.includes('isPluginInstanceTool') && toolsIpc.includes('invokePluginTool'), 'toolsIpc branches plugin instance → invokePluginTool')
check(toolsIpc.includes('FATIAO_DATA_ROOT'), 'toolsIpc checks FATIAO_DATA_ROOT')

const rt = readFileSync('apps/desktop/src/main/pluginRuntime.ts', 'utf8')
check(rt.includes("provideHostService('setPluginConfig'") && rt.includes("provideHostService('getPluginConfig'"), 'pluginRuntime provides both services')
check(rt.includes('callerSlug') && rt.includes('readPluginConfig'), 'getPluginConfig returns unmasked config (readPluginConfig, not masked IPC path)')
check(rt.includes('syncPluginProviders'), 'setPluginConfig syncs providers')

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAIL`)
process.exit(failed === 0 ? 0 : 1)
