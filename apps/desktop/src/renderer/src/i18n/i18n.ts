export type AppLocale = 'zh' | 'en'

export type MessageKey =
  | 'nav.newTask'
  | 'nav.emptyTasks'
  | 'nav.automation'
  | 'nav.skills'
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
  | 'output.workflowRun'
  | 'output.workflowStop'
  | 'output.runModeSandbox'
  | 'output.runModeSystem'
  | 'output.runModeSandboxTip'
  | 'output.runModeSystemTip'

  | 'output.logEmpty'
  | 'output.logNodeStart'
  | 'output.logNodeOk'
  | 'output.logNodeFail'
  | 'output.logNodeDry'
  | 'output.logWorkflowDone'
  | 'output.logWorkflowError'
  | 'output.logWorkflowCancelled'
  | 'output.logNoResult'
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
  | 'automation.confirmEnable'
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
  | 'skills.title'
  | 'skills.empty'
  | 'skills.uninstall'
  | 'skills.uninstallConfirm'
  | 'skills.scope.global'
  | 'skills.scope.project'
  | 'skills.loadError'
  | 'skills.uninstallSuccess'
  | 'skills.uninstallError'
  | 'skills.memoryOffHint'
  | 'settings.sandbox'
  | 'settings.sandboxDesc'
  | 'settings.sandboxUnavailable'
  | 'settings.memory'
  | 'settings.memoryDesc'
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
  | 'node.kind.start'
  | 'node.kind.end'
  | 'node.kind.wait'
  | 'node.kind.if'
  | 'node.kind.loop'
  | 'node.kind.switch'
  | 'node.kind.parallel'
  | 'node.kind.tool'
  | 'node.kind.script'
  | 'node.kind.command'
  | 'node.kind.skill'
  | 'output.drawer.title'
  | 'output.drawer.id'
  | 'output.drawer.type'
  | 'output.drawer.kind'
  | 'output.drawer.toolId'
  | 'output.drawer.args'
  | 'output.drawer.lastStatus'
  | 'output.drawer.lastMessage'
  | 'output.drawer.lastResult'
  | 'output.drawer.dry'
  | 'output.drawer.noRun'
  | 'output.drawer.comment'
  | 'output.drawer.waitMs'
  | 'askUser.title'
  | 'askUser.ok'
  | 'askUser.cancel'
  | 'askUser.typeSomething'
  | 'askUser.confirmHint'

export const DEFAULT_LOCALE: AppLocale = 'zh'

const zh: Record<MessageKey, string> = {
  'nav.newTask': '新建任务',
  'nav.emptyTasks': '暂无任务',
  'nav.automation': '自动化',
  'nav.skills': '技能',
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
  'output.showResults': '工作流',
  'output.workflowEmpty': '暂无工作流 — 在对话中让智能体生成',
  'output.workflowLog': '工作流日志',
  'output.panelTitle': '工作流区域',
  'output.workflowRun': '运行',
  'output.workflowStop': '停止',
  'output.runModeSandbox': '沙箱',
  'output.runModeSystem': '系统',
  'output.runModeSandboxTip': '隔离沙箱环境中跑工作流。',
  'output.runModeSystemTip': '真实系统环境中跑工作流。',

  'output.logEmpty': '等待运行…',
  'output.logNodeStart': '开始',
  'output.logNodeOk': '成功',
  'output.logNodeFail': '失败',
  'output.logNodeDry': '试运行',
  'output.logWorkflowDone': '完成',
  'output.logWorkflowError': '错误',
  'output.logWorkflowCancelled': '已取消',
  'output.logNoResult': '无详情',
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
  'automation.confirmEnable': '自动化运行可能调用真实桌面工具，确定启用？',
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
  'skills.title': '技能',
  'skills.empty': '暂无已安装技能',
  'skills.uninstall': '卸载',
  'skills.uninstallConfirm': '确定卸载该技能？',
  'skills.scope.global': '全局',
  'skills.scope.project': '项目',
  'skills.loadError': '加载失败',
  'skills.uninstallSuccess': '已卸载',
  'skills.uninstallError': '卸载失败',
  'skills.memoryOffHint': '记忆已关闭：列表仍可清理，代理下次运行不会读写技能',
  'settings.sandbox': '沙箱模式',
  'settings.sandboxDesc': '让智能体运行在隔离的沙箱环境中，避免触碰真实的操作系统、重要文件。',
  'settings.sandboxUnavailable': '当前系统不支持',
  'settings.memory': '记忆',
  'settings.memoryDesc': '让 Fatiao 记住你的偏好和习惯，记忆仅你本人可见。',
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
  'node.kind.start': '开始',
  'node.kind.end': '结束',
  'node.kind.wait': '等待',
  'node.kind.if': '条件',
  'node.kind.loop': '循环',
  'node.kind.switch': '分支',
  'node.kind.parallel': '并行',
  'node.kind.tool': '工具',
  'node.kind.script': '脚本',
  'node.kind.command': '命令',
  'node.kind.skill': '技能',
  'output.drawer.title': '节点详情',
  'output.drawer.id': 'ID',
  'output.drawer.type': '类型',
  'output.drawer.kind': '种类',
  'output.drawer.toolId': '工具 ID',
  'output.drawer.args': '参数',
  'output.drawer.lastStatus': '最后状态',
  'output.drawer.lastMessage': '消息',
  'output.drawer.lastResult': '结果',
  'output.drawer.dry': '试运行',
  'output.drawer.noRun': '尚未运行',
  'output.drawer.comment': '注释',
  'output.drawer.waitMs': '等待时长',
  'askUser.title': '需要你的选择',
  'askUser.ok': '确定',
  'askUser.cancel': '取消',
  'askUser.typeSomething': '或自行输入…',
  'askUser.confirmHint': '确定 = 是，取消 = 否',
}

const en: Record<MessageKey, string> = {
  'nav.newTask': 'New Task',
  'nav.emptyTasks': 'No tasks',
  'nav.automation': 'Automation',
  'nav.skills': 'Skills',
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
  'output.showResults': 'Workflow',
  'output.workflowEmpty': 'No workflow — ask the agent in chat to create one',
  'output.workflowLog': 'Workflow log',
  'output.panelTitle': 'Workflow',
  'output.workflowRun': 'Run',
  'output.workflowStop': 'Stop',
  'output.runModeSandbox': 'Sandbox',
  'output.runModeSystem': 'System',
  'output.runModeSandboxTip': 'Run the workflow in an isolated sandbox environment.',
  'output.runModeSystemTip': 'Run the workflow in the real system environment.',

  'output.logEmpty': 'Waiting for run…',
  'output.logNodeStart': 'START',
  'output.logNodeOk': 'OK',
  'output.logNodeFail': 'FAIL',
  'output.logNodeDry': 'DRY',
  'output.logWorkflowDone': 'DONE',
  'output.logWorkflowError': 'ERROR',
  'output.logWorkflowCancelled': 'CANCELLED',
  'output.logNoResult': 'No details',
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
  'automation.confirmEnable': 'Automation may invoke real desktop tools. Enable?',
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
  'skills.title': 'Skills',
  'skills.empty': 'No installed skills',
  'skills.uninstall': 'Uninstall',
  'skills.uninstallConfirm': 'Uninstall this skill?',
  'skills.scope.global': 'Global',
  'skills.scope.project': 'Project',
  'skills.loadError': 'Failed to load',
  'skills.uninstallSuccess': 'Uninstalled',
  'skills.uninstallError': 'Uninstall failed',
  'skills.memoryOffHint': 'Memory is off: you can still remove skills; agent will not use them on next run',
  'settings.sandbox': 'Sandbox mode',
  'settings.sandboxDesc': 'Run the agent in an isolated sandbox so it stays away from the real OS and important files.',
  'settings.sandboxUnavailable': 'Not available on this OS',
  'settings.memory': 'Memory',
  'settings.memoryDesc': 'Let Fatiao remember your preferences and habits. Memory is visible only to you.',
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
  'node.kind.start': 'Start',
  'node.kind.end': 'End',
  'node.kind.wait': 'Wait',
  'node.kind.if': 'If',
  'node.kind.loop': 'Loop',
  'node.kind.switch': 'Switch',
  'node.kind.parallel': 'Parallel',
  'node.kind.tool': 'Tool',
  'node.kind.script': 'Script',
  'node.kind.command': 'Command',
  'node.kind.skill': 'Skill',
  'output.drawer.title': 'Node Details',
  'output.drawer.id': 'ID',
  'output.drawer.type': 'Type',
  'output.drawer.kind': 'Kind',
  'output.drawer.toolId': 'Tool ID',
  'output.drawer.args': 'Arguments',
  'output.drawer.lastStatus': 'Last Status',
  'output.drawer.lastMessage': 'Message',
  'output.drawer.lastResult': 'Result',
  'output.drawer.dry': 'Dry Run',
  'output.drawer.noRun': 'Not run yet',
  'output.drawer.comment': 'Comment',
  'output.drawer.waitMs': 'Wait duration',
  'askUser.title': 'Your choice needed',
  'askUser.ok': 'OK',
  'askUser.cancel': 'Cancel',
  'askUser.typeSomething': 'Or type something…',
  'askUser.confirmHint': 'OK = yes, Cancel = no',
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
