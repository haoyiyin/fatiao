#!/usr/bin/env node
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  PLUGIN_SEATS,
  resolvePluginSeat,
  matchUnopenedHint,
  pluginSeatsForList,
} = await import('./pluginSeats.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

check('12 open seats', PLUGIN_SEATS.length === 12)
check('顶栏 alias', resolvePluginSeat('聊天区顶部')?.name === 'conversation.session.header')
check('输入框上方', resolvePluginSeat('输入框上方')?.name === 'conversation.input.dock')
check('聊天框顶部 → dock not header', resolvePluginSeat('聊天框顶部')?.name === 'conversation.input.dock')
check('左列空白 → input.left', resolvePluginSeat('左列空白')?.name === 'conversation.input.left')
check('@ 按钮旁 alias → input.left', resolvePluginSeat('@ 按钮旁')?.name === 'conversation.input.left')
check('unknown phrase no seat', resolvePluginSeat('系统托盘') === undefined)

const right = matchUnopenedHint('钉在右栏产物顶')
check('右栏 is unopened', !!right)
check('右栏 nearest includes header', !!right?.nearest.includes('conversation.session.header'))

const tray = matchUnopenedHint('系统托盘')
check('托盘 nearest empty', !!tray && tray.nearest.length === 0)

const listed = pluginSeatsForList()
check('list has fallback text', listed.fallback.includes('ask_user_question'))
check('list unopened has 右栏', listed.unopened.some((u) => u.say.includes('右栏')))

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
