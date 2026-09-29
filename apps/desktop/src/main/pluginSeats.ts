/**
 * Open plugin UI seats. Single source for dry-run, plugin.list, prompt, PluginsPanel.
 * Keep in sync with SlotHost V1_CHILDREN (mounted holes only).
 */

export type PluginSeatKind = 'list' | 'single' | 'chain'

export type PluginSeat = {
  name: string
  kind: PluginSeatKind
  /** Short Chinese label for people + agent routing. */
  where: string
  /** Extra human phrases that mean this seat. */
  aliases: readonly string[]
}

export const PLUGIN_SEATS: readonly PluginSeat[] = [
  {
    name: 'conversation.session.header',
    kind: 'list',
    where: '聊天区顶栏',
    aliases: ['聊天区顶部', '聊天区顶', '窗口上面', '任务顶栏'],
  },
  {
    name: 'conversation.chat.assistant-actions',
    kind: 'list',
    where: '助手气泡旁',
    aliases: ['助手消息旁', '回复下面', '气泡旁', '每条回复'],
  },
  {
    name: 'sidebar.footer.action',
    kind: 'list',
    where: '左侧栏设置按钮上方',
    aliases: ['设置上方', '左栏底', '侧栏底'],
  },
  {
    name: 'conversation.input.dock',
    kind: 'list',
    where: '输入框上方',
    aliases: ['聊天框顶部', '输入框上面', '输入区上方'],
  },
  {
    name: 'conversation.input.plan',
    kind: 'single',
    where: '输入框上计划条',
    aliases: ['计划条', '待办条'],
  },
  {
    name: 'conversation.input.overlay',
    kind: 'list',
    where: '输入框右上角标',
    aliases: ['输入框角标', '输入框右上'],
  },
  {
    name: 'conversation.composer.bar',
    kind: 'list',
    where: '输入框细工具条',
    aliases: ['输入框工具条', '细工具条'],
  },
  {
    name: 'conversation.input.left',
    kind: 'list',
    where: '输入框左列上部（仅插件）',
    aliases: ['左列空白', '输入框左侧', '左上空白', '左列上', '艾特旁', '附件旁', '@ 按钮旁'],
  },
  {
    name: 'conversation.input.model',
    kind: 'single',
    where: '换掉模型下拉',
    aliases: ['模型下拉', '换模型框'],
  },
  {
    name: 'conversation.input.right',
    kind: 'list',
    where: '模型与发送之间',
    aliases: ['发送键旁', '发送左边'],
  },
  {
    name: 'conversation.composer',
    kind: 'chain',
    where: '包一层整块输入框（须 select，勿整块替换）',
    aliases: ['包一层输入框', '整块输入框'],
  },
  {
    name: 'conversation.composer.dock',
    kind: 'list',
    where: '输入框下方',
    aliases: ['输入框下面', '输入区下方'],
  },
  {
    name: 'shell.nav.item',
    kind: 'list',
    where: '左侧栏导航项',
    aliases: ['侧栏导航', '左栏按钮', '导航项'],
  },
  {
    name: 'shell.main.knowledge',
    kind: 'single',
    where: '知识库整页',
    aliases: ['知识库页', '知识库面板'],
  },
  {
    name: 'shell.main.automation',
    kind: 'single',
    where: '自动化整页',
    aliases: ['自动化页', '定时任务页'],
  },
  {
    name: 'shell.main.evolution',
    kind: 'single',
    where: '设置里进化页',
    aliases: ['进化页', '自改进页'],
  },
  {
    name: 'shell.main.plugin',
    kind: 'list',
    where: '插件整页（每个插件一页；左栏 nav item 或页签选择）',
    aliases: ['插件整页', '插件主页', '插件自己的页面', '详细页'],
  },
  {
    name: 'shell.output',
    kind: 'single',
    where: '右栏工作区整页',
    aliases: ['右栏', '产物区', '工作区'],
  },
  {
    name: 'shell.output.header',
    kind: 'list',
    where: '工作区顶栏',
    aliases: ['产物顶栏', '右栏顶'],
  },
  {
    name: 'shell.output.body',
    kind: 'single',
    where: '工作区内容',
    aliases: ['产物内容', '预览区'],
  },
  {
    name: 'settings.model',
    kind: 'single',
    where: '设置模型页',
    aliases: ['模型设置', '自定义模型页'],
  },
  {
    name: 'settings.tab',
    kind: 'list',
    where: '设置里额外页签',
    aliases: ['设置页签', '记忆页', '进化页签'],
  },
  {
    name: 'plugin.config',
    kind: 'list',
    where: '插件自己的配置页',
    aliases: ['插件配置页', '配置页', '插件设置页'],
  },
  {
    name: 'conversation.approval.dialog',
    kind: 'single',
    where: '审批弹窗',
    aliases: ['approval.dialog'],
  },
]

/** Common asks that are NOT open. nearest = open seat names (0 = UI impossible). */
export const UNOPENED_LOCATION_HINTS: readonly { say: string; nearest: readonly string[] }[] = [
  { say: '消息列表中间/聊天记录里', nearest: ['conversation.chat.assistant-actions', 'conversation.session.header'] },
  { say: '设置页整页', nearest: ['sidebar.footer.action', 'settings.model', 'settings.tab'] },
  { say: '标题栏/窗口最顶', nearest: ['conversation.session.header'] },
  { say: '托盘/桌面/系统通知', nearest: [] },
]

export const V1_PLUGIN_SEATS: readonly string[] = PLUGIN_SEATS.map((s) => s.name)

export const LIST_PLUGIN_SEATS: ReadonlySet<string> = new Set(
  PLUGIN_SEATS.filter((s) => s.kind === 'list').map((s) => s.name),
)

export const PLUGIN_SEAT_FALLBACK =
  'unopened location → plugin_ask_question once with 2–3 nearest open `where` labels + 「先不做界面」; never silent remap; never position:fixed; never invent a seat name'

function norm(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, '')
}

export function resolvePluginSeat(phrase: string): PluginSeat | undefined {
  const q = norm(phrase)
  if (!q) return undefined
  for (const seat of PLUGIN_SEATS) {
    if (norm(seat.name) === q || norm(seat.where) === q) return seat
    if (seat.aliases.some((a) => norm(a) === q)) return seat
  }
  let best: PluginSeat | undefined
  let bestLen = -1
  for (const seat of PLUGIN_SEATS) {
    for (const label of [seat.where, ...seat.aliases]) {
      const an = norm(label)
      if (an && q.includes(an) && an.length > bestLen) {
        best = seat
        bestLen = an.length
      }
    }
  }
  return best
}

export function seatsByName(names: readonly string[]): PluginSeat[] {
  return names
    .map((n) => PLUGIN_SEATS.find((s) => s.name === n))
    .filter((s): s is PluginSeat => !!s)
}

export function matchUnopenedHint(phrase: string): (typeof UNOPENED_LOCATION_HINTS)[number] | undefined {
  const q = norm(phrase)
  if (!q) return undefined
  for (const hint of UNOPENED_LOCATION_HINTS) {
    const parts = hint.say.split('/').map((p) => norm(p))
    if (parts.some((p) => p && (q.includes(p) || p.includes(q)))) return hint
  }
  return undefined
}

export function pluginSeatsForList(): {
  seats: readonly PluginSeat[]
  unopened: readonly { say: string; nearest: { name: string; where: string }[] }[]
  fallback: string
} {
  return {
    seats: PLUGIN_SEATS,
    unopened: UNOPENED_LOCATION_HINTS.map((h) => ({
      say: h.say,
      nearest: seatsByName(h.nearest).map((s) => ({ name: s.name, where: s.where })),
    })),
    fallback: PLUGIN_SEAT_FALLBACK,
  }
}

export function pluginSeatsForPrompt(): string {
  return PLUGIN_SEATS.map((s) => `${s.name}（${s.where}）`).join('；')
}
