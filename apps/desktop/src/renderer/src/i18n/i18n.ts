export type AppLocale = 'zh' | 'en'

export type MessageKey =
  | 'nav.newTask'
  | 'nav.emptyTasks'
  | 'nav.automation'
  | 'nav.settings'
  | 'nav.sider.collapse'
  | 'nav.sider.expand'
  | 'task.defaultTitle'
  | 'composer.placeholder'
  | 'composer.needTask'
  | 'composer.running'
  | 'composer.send'
  | 'hero.noSelection.title'
  | 'hero.noSelection.sub'
  | 'hero.emptyTask.title'
  | 'hero.emptyTask.sub'
  | 'hero.chips.1'
  | 'hero.chips.2'
  | 'hero.chips.3'
  | 'hero.chips.4'
  | 'output.empty'
  | 'output.expand'
  | 'output.collapse'
  | 'output.restore'
  | 'output.showResults'
  | 'settings.title'
  | 'settings.theme'
  | 'settings.themeDark'
  | 'settings.themeLight'
  | 'settings.language'
  | 'settings.langZh'
  | 'settings.langEn'
  | 'automation.title'
  | 'automation.new'
  | 'automation.comingSoon'
  | 'automation.empty'
  | 'automation.name'
  | 'automation.goal'
  | 'automation.schedule'
  | 'automation.enabled'
  | 'automation.lastRun'
  | 'automation.never'
  | 'automation.maxReached'
  | 'chat.running'
  | 'chat.stop'
  | 'chat.name.assistant'
  | 'chat.name.user'
  | 'common.deleteConfirm'
  | 'common.cancel'
  | 'common.save'
  | 'common.delete'
  | 'settings.sandbox'
  | 'settings.sandboxDesc'
  | 'settings.sandboxUnavailable'

export const DEFAULT_LOCALE: AppLocale = 'zh'

const zh: Record<MessageKey, string> = {
  'nav.newTask': '新建任务',
  'nav.emptyTasks': '暂无任务',
  'nav.automation': '自动化',
  'nav.settings': '设置',
  'nav.sider.collapse': '收起侧栏',
  'nav.sider.expand': '展开侧栏',
  'task.defaultTitle': '新任务',
  'composer.placeholder': '描述你想完成的任务…',
  'composer.needTask': '请先新建或选择任务',
  'composer.running': '执行中…',
  'composer.send': '发送',
  'hero.noSelection.title': '开始自动化任务',
  'hero.noSelection.sub': '新建任务，用自然语言描述你想完成的操作',
  'hero.emptyTask.title': '发条就绪',
  'hero.chips.1': '打开记事本',
  'hero.chips.2': '截取当前屏幕',
  'hero.chips.3': '整理桌面文件',
  'hero.chips.4': '查看可用工具',
  'hero.emptyTask.sub': '描述目标，发条会调用工具完成',
  'output.empty': '暂无结果，执行任务后显示工具输出',
  'output.expand': '展开',
  'output.collapse': '收起',
  'output.restore': '还原',
  'output.showResults': '显示结果',
  'settings.title': '设置',
  'settings.theme': '外观',
  'settings.themeDark': '深色',
  'settings.themeLight': '浅色',
  'settings.language': '语言',
  'settings.langZh': '中文',
  'settings.langEn': 'English',
  'automation.title': '自动化',
  'automation.new': '新建自动化',
  'automation.comingSoon': '定时执行即将支持',
  'automation.empty': '暂无自动化，创建后可固定任务',
  'automation.name': '名称',
  'automation.goal': '任务目标',
  'automation.schedule': '计划',
  'automation.enabled': '启用',
  'automation.lastRun': '上次运行',
  'automation.never': '从未',
  'automation.maxReached': '已达上限（50个），请先删除旧的自动化',
  'chat.running': '运行中',
  'chat.stop': '停止',
  'chat.name.assistant': '发条',
  'chat.name.user': '你',
  'common.deleteConfirm': '删除后不可恢复',
  'common.cancel': '取消',
  'common.save': '保存',
  'common.delete': '删除',
  'settings.sandbox': '沙箱模式',
  'settings.sandboxDesc': '将 AI 规划进程与键鼠自动化隔离（仅 Windows）。关闭则进程内运行，便于调试。',
  'settings.sandboxUnavailable': '当前系统不支持',
}

const en: Record<MessageKey, string> = {
  'nav.newTask': 'New Task',
  'nav.emptyTasks': 'No tasks',
  'nav.automation': 'Automation',
  'nav.settings': 'Settings',
  'nav.sider.collapse': 'Collapse sidebar',
  'nav.sider.expand': 'Expand sidebar',
  'task.defaultTitle': 'New Task',
  'composer.placeholder': 'Describe your task…',
  'composer.needTask': 'Create or select a task first',
  'composer.running': 'Running…',
  'composer.send': 'Send',
  'hero.noSelection.title': 'Start Automation',
  'hero.noSelection.sub': 'Create a new task and describe what you want to accomplish',
  'hero.emptyTask.title': 'Fatio Ready',
  'hero.chips.1': 'Open Notepad',
  'hero.chips.2': 'Capture screen',
  'hero.chips.3': 'Organize desktop',
  'hero.chips.4': 'List available tools',
  'hero.emptyTask.sub': 'Describe your goal, Fatiao will use tools to complete it',
  'output.empty': 'No output yet. Run a task to see tool results.',
  'output.expand': 'Expand',
  'output.collapse': 'Collapse',
  'output.restore': 'Restore',
  'output.showResults': 'Show Results',
  'settings.title': 'Settings',
  'settings.theme': 'Appearance',
  'settings.themeDark': 'Dark',
  'settings.themeLight': 'Light',
  'settings.language': 'Language',
  'settings.langZh': '中文',
  'settings.langEn': 'English',
  'automation.title': 'Automation',
  'automation.new': 'New Automation',
  'automation.comingSoon': 'Scheduled execution coming soon',
  'automation.empty': 'No automation yet. Create one to pin tasks.',
  'automation.name': 'Name',
  'automation.goal': 'Goal',
  'automation.schedule': 'Schedule',
  'automation.enabled': 'Enabled',
  'automation.lastRun': 'Last Run',
  'automation.never': 'Never',
  'automation.maxReached': 'Maximum reached (50). Please delete old automations first.',
  'chat.running': 'Running',
  'chat.stop': 'Stop',
  'chat.name.assistant': 'Fatiao',
  'chat.name.user': 'You',
  'common.deleteConfirm': 'Cannot be recovered after deletion',
  'common.cancel': 'Cancel',
  'common.save': 'Save',
  'common.delete': 'Delete',
  'settings.sandbox': 'Sandbox mode',
  'settings.sandboxDesc': 'Isolate AI planning from mouse/keyboard automation (Windows only). Off = in-process for debugging.',
  'settings.sandboxUnavailable': 'Not available on this OS',
}

export function t(
  locale: AppLocale,
  key: MessageKey,
  vars?: Record<string, string | number>,
): string {
  const dict = locale === 'zh' ? zh : en
  let str = dict[key]
  if (vars && str) {
    for (const [k, v] of Object.entries(vars)) {
      str = str.replace(`{${k}}`, String(v))
    }
  }
  return str
}
