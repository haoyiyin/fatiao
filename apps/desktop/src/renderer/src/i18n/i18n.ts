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
  | 'output.workflowEmpty'
  | 'output.workflowLog'
  | 'output.panelTitle'
  | 'output.runModeDry'
  | 'output.runModeReal'
  | 'output.workflowRun'
  | 'output.workflowStop'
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
  | 'automation.confirmReal'
  | 'automation.confirmUnknown'
  | 'chat.running'
  | 'chat.stop'
  | 'chat.cancelled'
  | 'chat.failed'
  | 'chat.unknownError'
  | 'chat.toolCall'
  | 'chat.toolFail'
  | 'chat.name.assistant'
  | 'chat.name.user'
  | 'common.deleteConfirm'
  | 'common.cancel'
  | 'common.save'
  | 'common.delete'
  | 'settings.sandbox'
  | 'settings.sandboxDesc'
  | 'settings.sandboxUnavailable'
  | 'settings.workflowRunMode'
  | 'settings.workflowRunModeDry'
  | 'settings.workflowRunModeReal'
  | 'settings.workflowRunModeDesc'
  | 'settings.model'
  | 'settings.model.current'
  | 'settings.model.select'
  | 'settings.model.refresh'
  | 'settings.model.configured'
  | 'settings.model.add'
  | 'settings.model.search'
  | 'settings.model.login'
  | 'settings.model.logout'
  | 'settings.model.authType'
  | 'settings.model.apiKey'
  | 'settings.model.oauth'
  | 'settings.model.apiKeyHint'
  | 'settings.model.source.environment'
  | 'settings.model.source.stored'
  | 'settings.model.source.legacy'
  | 'settings.model.envLocked'
  | 'settings.model.oauthOpened'
  | 'settings.model.deviceCode'
  | 'settings.model.openVerify'
  | 'settings.model.loginBusy'
  | 'settings.model.loginOk'
  | 'settings.model.loginFail'
  | 'settings.model.logoutOk'
  | 'settings.model.logoutConfirm'
  | 'settings.model.logoutDenyEnv'
  | 'settings.model.noModels'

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
  'output.workflowEmpty': '暂无工作流 — 在对话中让 agent 生成',
  'output.workflowLog': '运行日志',
  'output.panelTitle': '工作流区域',
  'output.runModeDry': '沙箱',
  'output.runModeReal': '真实',
  'output.workflowRun': '运行',
  'output.workflowStop': '停止',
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
  'automation.confirmReal': '该工作流为「真实系统」模式，启用后将按设定执行真实桌面操作。确定？',
  'automation.confirmUnknown': '无法确认该工作流运行模式，启用可能执行真实操作。确定？',
  'chat.running': '运行中',
  'chat.stop': '停止',
  'chat.cancelled': '已取消',
  'chat.failed': '执行失败',
  'chat.unknownError': '未知错误',
  'chat.toolCall': '调用工具: {name}',
  'chat.toolFail': '失败',
  'chat.name.assistant': 'fatiao',
  'chat.name.user': '你',
  'common.deleteConfirm': '删除后不可恢复',
  'common.cancel': '取消',
  'common.save': '保存',
  'common.delete': '删除',
  'settings.sandbox': '沙箱模式',
  'settings.sandboxDesc': '让智能体运行在隔离的沙箱环境中，避免触碰真实的操作系统、重要文件。',
  'settings.sandboxUnavailable': '当前系统不支持',
  'settings.workflowRunMode': '工作流模式',
  'settings.workflowRunModeDry': '沙箱运行',
  'settings.workflowRunModeReal': '真实系统',
  'settings.workflowRunModeDesc': '沙箱：工作流 runner 跳过真实桌面 tool（不移动键鼠），仅走图并高亮。真实：invoke 真实 mouse/key/vision/app。与「沙箱模式」（规划进程隔离）是不同开关。',
  'settings.model': '模型',
  'settings.model.current': '当前模型',
  'settings.model.select': '选择模型',
  'settings.model.refresh': '刷新',
  'settings.model.configured': '已配置',
  'settings.model.add': '添加提供商',
  'settings.model.search': '搜索提供商…',
  'settings.model.login': '登录',
  'settings.model.logout': '退出',
  'settings.model.authType': '登录方式',
  'settings.model.apiKey': 'API 密钥',
  'settings.model.oauth': 'OAuth',
  'settings.model.apiKeyHint': '密钥只发到本机主进程，保存后不会回显',
  'settings.model.source.environment': '环境变量（只读）',
  'settings.model.source.stored': '已存储',
  'settings.model.source.legacy': '旧配置文件',
  'settings.model.envLocked': '当前使用环境变量中的密钥，无法在此退出',
  'settings.model.oauthOpened': '已在浏览器打开登录页，完成后点刷新',
  'settings.model.deviceCode': '设备码：{code}',
  'settings.model.openVerify': '打开验证页',
  'settings.model.loginBusy': '登录进行中',
  'settings.model.loginOk': '登录成功',
  'settings.model.loginFail': '登录失败：{message}',
  'settings.model.logoutOk': '已退出',
  'settings.model.logoutConfirm': '确定退出该提供商登录？',
  'settings.model.logoutDenyEnv': '环境来源不可退出',
  'settings.model.noModels': '暂无可用模型',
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
  'output.workflowEmpty': 'No workflow — ask the agent in chat to create one',
  'output.workflowLog': 'Run Log',
  'output.panelTitle': 'Workflow',
  'output.runModeDry': 'Sandbox',
  'output.runModeReal': 'Real',
  'output.workflowRun': 'Run',
  'output.workflowStop': 'Stop',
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
  'automation.confirmReal': 'This workflow runs in "Real system" mode. Enabling will execute real desktop operations as configured. Proceed?',
  'automation.confirmUnknown': 'Cannot determine this workflow\'s run mode. Enabling may execute real desktop operations. Proceed?',
  'chat.running': 'Running',
  'chat.stop': 'Stop',
  'chat.cancelled': 'Cancelled',
  'chat.failed': 'Failed',
  'chat.unknownError': 'Unknown error',
  'chat.toolCall': 'Tool: {name}',
  'chat.toolFail': 'Failed',
  'chat.name.assistant': 'fatiao',
  'chat.name.user': 'You',
  'common.deleteConfirm': 'Cannot be recovered after deletion',
  'common.cancel': 'Cancel',
  'common.save': 'Save',
  'common.delete': 'Delete',
  'settings.sandbox': 'Sandbox mode',
  'settings.sandboxDesc': 'Run the agent in an isolated sandbox so it stays away from the real OS and important files.',
  'settings.sandboxUnavailable': 'Not available on this OS',
  'settings.workflowRunMode': 'Workflow mode',
  'settings.workflowRunModeDry': 'Dry run',
  'settings.workflowRunModeReal': 'Real system',
  'settings.workflowRunModeDesc': 'Dry run: workflow runner skips real desktop tools (no mouse/key), still walks the graph and highlights nodes. Real system: invokes real mouse/key/vision/app. Independent of Sandbox mode (planning process isolation) above.',
  'settings.model': 'Model',
  'settings.model.current': 'Current model',
  'settings.model.select': 'Select model',
  'settings.model.refresh': 'Refresh',
  'settings.model.configured': 'Configured',
  'settings.model.add': 'Add provider',
  'settings.model.search': 'Search providers…',
  'settings.model.login': 'Login',
  'settings.model.logout': 'Logout',
  'settings.model.authType': 'Auth method',
  'settings.model.apiKey': 'API key',
  'settings.model.oauth': 'OAuth',
  'settings.model.apiKeyHint': 'Key is sent to the local main process only and is never shown again',
  'settings.model.source.environment': 'Environment (read-only)',
  'settings.model.source.stored': 'Stored',
  'settings.model.source.legacy': 'Legacy file',
  'settings.model.envLocked': 'Using an environment key; logout is unavailable here',
  'settings.model.oauthOpened': 'Browser opened for login. Click Refresh when done.',
  'settings.model.deviceCode': 'Device code: {code}',
  'settings.model.openVerify': 'Open verification page',
  'settings.model.loginBusy': 'Login already in progress',
  'settings.model.loginOk': 'Logged in',
  'settings.model.loginFail': 'Login failed: {message}',
  'settings.model.logoutOk': 'Logged out',
  'settings.model.logoutConfirm': 'Log out of this provider?',
  'settings.model.logoutDenyEnv': 'Cannot logout environment-sourced auth',
  'settings.model.noModels': 'No models available',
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
