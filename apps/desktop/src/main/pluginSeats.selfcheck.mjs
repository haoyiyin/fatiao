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

check('23 open seats', PLUGIN_SEATS.length === 23)
// 2026-10-27: `settings.model` retired (custom models are host-owned; the page is
// rendered by the host directly), so the seat count dropped 24 → 23.
// Locked 2026-09-29: several packs ship a full page (agent-bot — which absorbed the
// five channel packs — and tavern).
// As a `single` seat the 2nd registration threw at load time and every later pack's page was
// unreachable — silent, because each pack catches registration errors.
check(
  'shell.main.plugin is a list seat (one page per plugin)',
  PLUGIN_SEATS.find((s) => s.name === 'shell.main.plugin')?.kind === 'list',
)
check('顶栏 alias', resolvePluginSeat('聊天区顶部')?.name === 'conversation.session.header')
check('设置里额外页签 → settings.tab', resolvePluginSeat('设置里额外页签')?.name === 'settings.tab')
check('记忆页 → settings.tab', resolvePluginSeat('记忆页')?.name === 'settings.tab')
check('输入框上方', resolvePluginSeat('输入框上方')?.name === 'conversation.input.dock')
check('聊天框顶部 → dock not header', resolvePluginSeat('聊天框顶部')?.name === 'conversation.input.dock')
check('左列空白 → input.left', resolvePluginSeat('左列空白')?.name === 'conversation.input.left')
check('@ 按钮旁 alias → input.left', resolvePluginSeat('@ 按钮旁')?.name === 'conversation.input.left')
check('配置页 → plugin.config', resolvePluginSeat('配置页')?.name === 'plugin.config')
check('未知 phrase no seat', resolvePluginSeat('系统托盘') === undefined)
check('审批弹窗 alias', resolvePluginSeat('审批弹窗')?.name === 'conversation.approval.dialog')
check('approval.dialog alias', resolvePluginSeat('approval.dialog')?.name === 'conversation.approval.dialog')

check('右栏 → shell.output', resolvePluginSeat('右栏')?.name === 'shell.output')
check('知识库页 → shell.main.knowledge', resolvePluginSeat('知识库页')?.name === 'shell.main.knowledge')
check('插件整页 → shell.main.plugin', resolvePluginSeat('插件整页')?.name === 'shell.main.plugin')
check('详细页 alias → shell.main.plugin', resolvePluginSeat('详细页')?.name === 'shell.main.plugin')
check('工作区顶栏 → shell.output.header', resolvePluginSeat('工作区顶栏')?.name === 'shell.output.header')
const right = matchUnopenedHint('钉在右栏产物顶')
check('右栏 is opened (no unopened hint)', !right)

const tray = matchUnopenedHint('系统托盘')
check('托盘 nearest empty', !!tray && tray.nearest.length === 0)

const listed = pluginSeatsForList()
check('list has fallback text', listed.fallback.includes('plugin_ask_question'))
check('list unopened has no 右栏', !listed.unopened.some((u) => u.say.includes('右栏')))
check('list unopened still has 托盘', listed.unopened.some((u) => u.say.includes('托盘')))

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
