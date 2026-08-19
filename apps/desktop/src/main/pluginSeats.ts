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
]

/** Common asks that are NOT open. nearest = open seat names (0 = UI impossible). */
export const UNOPENED_LOCATION_HINTS: readonly { say: string; nearest: readonly string[] }[] = [
  { say: '右栏/产物/工作区顶', nearest: ['conversation.session.header', 'conversation.input.dock'] },
  { say: '消息列表中间/聊天记录里', nearest: ['conversation.chat.assistant-actions', 'conversation.session.header'] },
  { say: '整条侧栏/导航/任务列表', nearest: ['sidebar.footer.action'] },
  { say: '设置页整页', nearest: ['sidebar.footer.action'] },
  { say: '标题栏/窗口最顶', nearest: ['conversation.session.header'] },
  { say: '托盘/桌面/系统通知', nearest: [] },
]

export const V1_PLUGIN_SEATS: readonly string[] = PLUGIN_SEATS.map((s) => s.name)

export const LIST_PLUGIN_SEATS: ReadonlySet<string> = new Set(
  PLUGIN_SEATS.filter((s) => s.kind === 'list').map((s) => s.name),
)

export const PLUGIN_SEAT_FALLBACK =
  'unopened location → ask_user_question once with 2–3 nearest open `where` labels + 「先不做界面」; never silent remap; never position:fixed; never invent a seat name'

function norm(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, '')
}

export function resolvePluginSeat(phrase: string): PluginSeat | undefined {
  const q = norm(phrase)
  if (!q) return undefined
  for (const seat of PLUGIN_SEATS) {
    if (norm(seat.name) === q || norm(seat.where) === q) return seat
    if (seat.aliases.some((a) => q.includes(norm(a)) || norm(a).includes(q))) return seat
  }
  return undefined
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
