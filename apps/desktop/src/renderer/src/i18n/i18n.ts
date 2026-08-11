export type AppLocale = 'zh' | 'en'

export type MessageKey =
  | 'nav.newTask'
  | 'nav.emptyTasks'
  | 'nav.automation'
  | 'nav.skills'
  | 'nav.settings'
  | 'nav.sider.collapse'
  | 'nav.sider.expand'
  | 'nav.workflows'
  | 'task.defaultTitle'
  | 'composer.placeholder'
  | 'composer.needTask'
  | 'composer.running'
  | 'composer.send'
  | 'composer.model'
  | 'composer.model.default'
  | 'composer.model.custom'
  | 'composer.model.required'
  | 'composer.model.noneConfigured'
  | 'composer.model.placeholder'
  | 'composer.model.addCustom'
  | 'composer.model.deleted'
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
  | 'output.pdfPrevPage'
  | 'output.pdfNextPage'
  | 'output.pdfZoomOut'
  | 'output.pdfZoomIn'
  | 'output.pdfPageOf'

  | 'output.logEmpty'
  | 'output.logNodeStart'
  | 'output.logNodeOk'
  | 'output.logNodeFail'
  | 'output.logNodeDry'
  | 'output.logWorkflowDone'
  | 'output.logWorkflowError'
  | 'output.logWorkflowCancelled'
  | 'output.logNoResult'
  | 'output.tabWorkflow'
  | 'output.tabArtifactClose'
  | 'output.artifactEmpty'
  | 'output.artifactLoading'
  | 'output.dirty'
  | 'output.saved'
  | 'output.saving'
  | 'output.download'
  | 'output.exporting'
  | 'output.exportDone'
  | 'output.exportHtml'
  | 'output.exportPdf'
  | 'output.exportPptx'
  | 'output.editingDisabled'
  | 'output.undo'
  | 'output.redo'
  | 'output.sheet.addRow'
  | 'output.sheet.addCol'
  | 'output.sheet.delRow'
  | 'output.sheet.delCol'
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
  | 'automation.edit'
  | 'automation.workflow'
  | 'automation.workflowPlaceholder'
  | 'automation.scheduleInterval'
  | 'automation.scheduleIntervalSec'
  | 'automation.scheduleDaily'
  | 'automation.scheduleDailyShort'
  | 'automation.scheduleKindInterval'
  | 'automation.scheduleKindDaily'
  | 'automation.scheduleKindOnce'
  | 'automation.scheduleKindWeekly'
  | 'automation.scheduleOnce'
  | 'automation.scheduleWeekly'
  | 'automation.onceAt'
  | 'automation.weekDays'
  | 'automation.timeZone'
  | 'automation.timeZoneSystem'
  | 'automation.day0'
  | 'automation.day1'
  | 'automation.day2'
  | 'automation.day3'
  | 'automation.day4'
  | 'automation.day5'
  | 'automation.day6'
  | 'automation.every'
  | 'automation.minutes'
  | 'automation.maxRuns'
  | 'automation.unlimited'
  | 'automation.notes'
  | 'automation.notesPlaceholder'
  | 'automation.deleteSuccess'
  | 'automation.statusOk'
  | 'automation.statusFail'
  | 'automation.statusCancelled'
  | 'chat.thinking.label'
  | 'chat.thinking.expand'
  | 'chat.thinking.collapse'
  | 'chat.running'
  | 'chat.stop'
  | 'chat.cancelled'
  | 'chat.failed'
  | 'chat.unknownError'
  | 'chat.err.E_NO_CREDENTIALS'
  | 'chat.err.E_MODEL_NOT_FOUND'
  | 'chat.err.E_NO_RESPONSE'
  | 'chat.err.E_MODEL_AUTH'
  | 'chat.err.E_MODEL_RATE'
  | 'chat.err.E_MODEL_NETWORK'
  | 'chat.err.E_MODEL_ERROR'
  | 'chat.toolFail'
  | 'chat.name.assistant'
  | 'chat.name.user'
  | 'chat.pending'
  | 'chat.permissionMode'
  | 'chat.permissionDefault'
  | 'chat.permissionFull'
  | 'chat.permissionDefaultShort'
  | 'chat.permissionFullShort'
  | 'chat.permissionFullConfirmTitle'
  | 'chat.permissionFullConfirmDesc'
  | 'chat.permissionFullConfirmOk'
  | 'chat.followUps.label'
  | 'queue.label'
  | 'queue.edit'
  | 'queue.save'
  | 'queue.cancel'
  | 'queue.delete'
  | 'queue.full'
  | 'queue.emptyReject'
  | 'common.deleteConfirm'
  | 'common.cancel'
  | 'common.save'
  | 'common.delete'
  | 'skills.title'
  | 'skills.empty'
  | 'skills.uninstall'
  | 'skills.uninstallConfirm'
  | 'skills.loadError'
  | 'skills.uninstallSuccess'
  | 'skills.uninstallError'
  | 'skills.importFolder'
  | 'skills.installGithub'
  | 'skills.githubModalTitle'
  | 'skills.githubUrlPlaceholder'
  | 'skills.importSuccess'
  | 'skills.importError'
  | 'skills.installSuccess'
  | 'skills.installError'
  | 'skills.githubUrlRequired'
  | 'settings.sandbox'
  | 'settings.sandboxDesc'
  | 'settings.sandboxUnavailable'
  | 'settings.memory'
  | 'settings.memoryDesc'
  | 'settings.memory.userSection'
  | 'settings.memory.globalSection'
  | 'settings.memory.failureSection'
  | 'settings.memory.empty'
  | 'settings.memory.count'
  | 'settings.memory.loadError'
  | 'settings.memory.deleteConfirm'
  | 'settings.memory.deleteSuccess'
  | 'settings.memory.deleteError'
  | 'settings.memory.sqliteSoftWarn'
  | 'settings.memory.edit'
  | 'settings.memory.editTitle'
  | 'settings.memory.save'
  | 'settings.memory.saveSuccess'
  | 'settings.memory.saveError'
  | 'settings.memory.editEmpty'
  | 'settings.model'
  | 'settings.model.current'
  | 'settings.model.select'
  | 'settings.model.refresh'
  | 'settings.model.configured'
  | 'settings.model.add'
  | 'settings.model.addModel'
  | 'settings.model.add.mode.builtin'
  | 'settings.model.add.mode.custom'
  | 'settings.model.custom.contextWindow'
  | 'settings.model.custom.maxTokens'
  | 'settings.model.configuredEmpty'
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
  | 'settings.model.deviceCodePlaceholder'
  | 'settings.model.openVerify'
  | 'settings.model.loginBusy'
  | 'settings.model.loginOk'
  | 'settings.model.loginFail'
  | 'settings.model.logoutOk'
  | 'settings.model.logoutConfirm'
  | 'settings.model.logoutDenyEnv'
  | 'settings.model.noModels'
  | 'settings.model.custom'
  | 'settings.model.custom.add'
  | 'settings.model.custom.edit'
  | 'settings.model.custom.remove'
  | 'settings.model.custom.name'
  | 'settings.model.custom.baseUrl'
  | 'settings.model.custom.modelId'
  | 'settings.model.custom.hasKey'
  | 'settings.model.custom.noKey'
  | 'settings.model.custom.saveOk'
  | 'settings.model.custom.removeOk'
  | 'settings.model.custom.removeConfirm'
  | 'settings.model.custom.invalidUrl'
  | 'settings.model.custom.duplicateName'
  | 'settings.tabGeneral'
  | 'settings.tabModel'
  | 'settings.tabMemory'
  | 'settings.tabAbout'
  | 'settings.about.title'
  | 'settings.about.copyright'
  | 'settings.about.version'
  | 'settings.about.ossTitle'
  | 'settings.about.ossIntro'
  | 'settings.about.apacheNote'
  | 'settings.about.ossMore'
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
  | 'node.kind.code'
  | 'node.kind.action'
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
  | 'approval.title'
  | 'approval.approve'
  | 'approval.reject'
  | 'approval.approveAll'
  | 'approval.rejectAll'
  | 'approval.tool'
  | 'approval.risk'
  | 'approval.args'
  | 'todo.heading'
  | 'todo.collapse'
  | 'todo.expand'
  | 'todo.more'
  | 'workflows.tabWorkflows'
  | 'workflows.tabAutomation'
  | 'workflows.empty'
  | 'workflows.deleteConfirm'
  | 'workflows.deleteSuccess'
  | 'workflows.boundSession'
  | 'workflows.boundSessionMissing'
  | 'workflows.updatedAt'
  | 'workflows.id'
  | 'workflows.nodes'
  | 'workflows.delete'
  | 'workflows.previewEmpty'
  | 'workflows.export'
  | 'workflows.import'
  | 'workflows.exportSuccess'
  | 'workflows.exportFailed'
  | 'workflows.importSuccess'
  | 'workflows.importFailed'
  | 'workflow.codeNodeConfirm.title'
  | 'workflow.codeNodeConfirm.ok'
  | 'workflow.codeNodeConfirm.cancel'
  | 'workflow.codeNodeConfirm.desc'
  | 'workflow.codeNodeNotApproved'
  | 'hooks.trigger.fileWatch'
  | 'hooks.trigger.hotkey'
  | 'hooks.trigger.imap'
  | 'hooks.trigger.webhook'
  | 'artifact.format.doc'
  | 'artifact.format.sheet'
  | 'artifact.format.app'
  | 'artifact.draft'
  | 'artifact.err.notFound'

export const DEFAULT_LOCALE: AppLocale = 'zh'

const zh: Record<MessageKey, string> = {
  'nav.newTask': '新建任务',
  'nav.emptyTasks': '暂无任务',
  'nav.automation': '自动化',
  'nav.skills': '技能',
  'nav.settings': '设置',
  'nav.sider.collapse': '收起侧栏',
  'nav.sider.expand': '展开侧栏',
  'nav.workflows': '工作流',
  'task.defaultTitle': '新任务',
  'composer.placeholder': '描述你想完成的任务…',
  'composer.needTask': '请先新建或选择任务',
  'composer.running': '执行中…',
  'composer.send': '发送',
  'composer.model': '模型',
  'composer.model.default': '默认',
  'composer.model.custom': '{name}',
  'composer.model.required': '请选择模型',
  'composer.model.noneConfigured': '请先在设置中添加模型',
  'composer.model.placeholder': '选择模型',
  'composer.model.addCustom': '添加自定义模型…',
  'composer.model.deleted': '已删除',
  'hero.noSelection.title': '开始自动化任务',
  'hero.noSelection.sub': '新建任务，用自然语言描述你想完成的操作',
  'hero.emptyTask.title': '发条就绪',
  'hero.chips.1': '帮我打开应用并自动完成操作',
  'hero.chips.2': '把刚才的步骤保存为工作流',
  'hero.chips.3': '帮我写一份汇报文档',
  'hero.chips.4': '解释这段代码是什么意思',
  'hero.emptyTask.sub': '描述目标，发条会调用工具完成',
  'output.empty': '暂无结果，执行任务后显示工具输出',
  'output.expand': '展开',
  'output.collapse': '收起',
  'output.restore': '还原',
  'output.showResults': '工作流',
  'output.workflowEmpty': '暂无工作流 — 在对话中让 fatiao 生成',
  'output.workflowLog': '工作流日志',
  'output.panelTitle': '工作流区域',
  'output.workflowRun': '运行',
  'output.workflowStop': '停止',
  'output.runModeSandbox': '沙箱',
  'output.runModeSystem': '系统',
  'output.runModeSandboxTip': '隔离沙箱环境中跑工作流。',
  'output.runModeSystemTip': '真实系统环境中跑工作流。',
  'output.pdfPrevPage': '上一页',
  'output.pdfNextPage': '下一页',
  'output.pdfZoomOut': '缩小',
  'output.pdfZoomIn': '放大',
  'output.pdfPageOf': '第 {cur} / {total} 页',

  'output.logEmpty': '等待运行…',
  'output.logNodeStart': '开始',
  'output.logNodeOk': '成功',
  'output.logNodeFail': '失败',
  'output.logNodeDry': '试运行',
  'output.logWorkflowDone': '完成',
  'output.logWorkflowError': '错误',
  'output.logWorkflowCancelled': '已取消',
  'output.logNoResult': '无详情',
  'output.tabWorkflow': '工作流',
  'output.tabArtifactClose': '关闭工件',
  'output.artifactEmpty': '工件内容为空',
  'output.artifactLoading': '加载中…',
  'output.dirty': '未保存',
  'output.saved': '已保存',
  'output.saving': '保存中…',
  'output.download': '导出',
  'output.exporting': '导出中…',
  'output.exportDone': '已导出',
  'output.exportHtml': '导出 HTML',
  'output.exportPdf': '导出 PDF',
  'output.exportPptx': '导出 PPTX',
  'output.editingDisabled': '只读',
  'output.undo': '撤销',
  'output.redo': '重做',
  'output.sheet.addRow': '加行',
  'output.sheet.addCol': '加列',
  'output.sheet.delRow': '删行',
  'output.sheet.delCol': '删列',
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
  'automation.edit': '编辑自动化',
  'automation.workflow': '工作流',
  'automation.workflowPlaceholder': '选择工作流…',
  'automation.scheduleInterval': '每 {n} 分钟',
  'automation.scheduleIntervalSec': '每 {n} 秒',
  'automation.scheduleDaily': '每天 {time}',
  'automation.scheduleDailyShort': '时间',
  'automation.scheduleKindInterval': '间隔',
  'automation.scheduleKindDaily': '每日',
  'automation.scheduleKindOnce': '一次',
  'automation.scheduleKindWeekly': '每周',
  'automation.scheduleOnce': '{time} 执行一次',
  'automation.scheduleWeekly': '每周 {days} {time}',
  'automation.onceAt': '执行时间',
  'automation.weekDays': '星期',
  'automation.timeZone': '时区',
  'automation.timeZoneSystem': '系统默认',
  'automation.day0': '日',
  'automation.day1': '一',
  'automation.day2': '二',
  'automation.day3': '三',
  'automation.day4': '四',
  'automation.day5': '五',
  'automation.day6': '六',
  'automation.every': '每',
  'automation.minutes': '分钟',
  'automation.maxRuns': '最大运行次数（选填）',
  'automation.unlimited': '不限制',
  'automation.notes': '备注（选填）',
  'automation.notesPlaceholder': '备忘',
  'automation.deleteSuccess': '已删除',
  'automation.statusOk': '成功',
  'automation.statusFail': '失败',
  'automation.statusCancelled': '已取消',
  'chat.thinking.label': '思考过程',
  'chat.thinking.expand': '展开思考',
  'chat.thinking.collapse': '收起思考',
  'chat.running': '运行中',
  'chat.stop': '停止',
  'chat.cancelled': '已取消',
  'chat.failed': '执行失败',
  'chat.unknownError': '未知错误',
  'chat.err.E_NO_CREDENTIALS': '未配置模型密钥。请打开设置 → 模型，登录或添加自定义模型后再试。',
  'chat.err.E_MODEL_NOT_FOUND': '找不到所选模型。请在设置中检查模型配置，或换一个模型。',
  'chat.err.E_NO_RESPONSE': '模型无响应。请检查网络与模型配置后重试。',
  'chat.err.E_MODEL_AUTH': '模型鉴权失败。请检查 API Key 是否有效，或重新登录提供商。',
  'chat.err.E_MODEL_RATE': '模型请求过于频繁。请稍后再试。',
  'chat.err.E_MODEL_NETWORK': '无法连接模型服务。请检查网络后重试。',
  'chat.err.E_MODEL_ERROR': '模型调用失败。请检查设置中的模型与密钥后重试。',
  'chat.toolFail': '失败',
  'chat.name.assistant': 'fatiao',
  'chat.name.user': '你',
  'chat.pending': '正在回复…',
  'chat.permissionMode': '运行权限',
  'chat.permissionDefault': '默认权限',
  'chat.permissionFull': '完全授权',
  'chat.permissionDefaultShort': '默认',
  'chat.permissionFullShort': '完全',
  'chat.permissionFullConfirmTitle': '开启完全授权？',
  'chat.permissionFullConfirmDesc':
    '完全授权后，fatiao 调用鼠标/键盘、窗口操作、邮件等操作时将不再逐次询问确认。建议仅对可信任务开启。',
  'chat.permissionFullConfirmOk': '我已了解风险，开启',
  'chat.followUps.label': '追问建议',
  'queue.label': '消息队列',
  'queue.edit': '编辑',
  'queue.save': '保存',
  'queue.cancel': '取消编辑',
  'queue.delete': '移出队列',
  'queue.full': '队列已满（最多 8 条）',
  'queue.emptyReject': '不能保存空消息',
  'common.deleteConfirm': '删除后不可恢复',
  'common.cancel': '取消',
  'common.save': '保存',
  'common.delete': '删除',
  'skills.title': '技能',
  'skills.empty': '暂无已安装技能',
  'skills.uninstall': '卸载',
  'skills.uninstallConfirm': '确定卸载该技能？',
  'skills.loadError': '加载失败',
  'skills.uninstallSuccess': '已卸载',
  'skills.uninstallError': '卸载失败',
  'skills.importFolder': '从文件夹导入',
  'skills.installGithub': '从 GitHub 安装',
  'skills.githubModalTitle': '安装 GitHub 技能',
  'skills.githubUrlPlaceholder': 'https://github.com/owner/repo/tree/...',
  'skills.importSuccess': '已导入',
  'skills.importError': '导入失败',
  'skills.installSuccess': '已安装',
  'skills.installError': '安装失败',
  'skills.githubUrlRequired': '请输入 GitHub 链接',
  'settings.sandbox': '沙箱模式',
  'settings.sandboxDesc': '让 fatiao 运行在隔离的沙箱环境中，避免触碰真实的操作系统、重要文件。',
  'settings.sandboxUnavailable': '当前系统不支持',
  'settings.memory': '记忆',
  'settings.memoryDesc': '让 Fatiao 记住你的偏好和习惯，记忆仅你本人可见。',
  'settings.memory.userSection': '用户偏好',
  'settings.memory.globalSection': '全局记忆',
  'settings.memory.failureSection': '失败教训',
  'settings.memory.empty': '暂无记忆条目',
  'settings.memory.count': '{n} 条',
  'settings.memory.loadError': '加载记忆失败',
  'settings.memory.deleteConfirm': '确定删除这条记忆？',
  'settings.memory.deleteSuccess': '已删除',
  'settings.memory.deleteError': '删除失败',
  'settings.memory.sqliteSoftWarn': '已从文件删除；搜索索引可能稍后同步',
  'settings.memory.edit': '编辑',
  'settings.memory.editTitle': '编辑记忆',
  'settings.memory.save': '保存',
  'settings.memory.saveSuccess': '已保存',
  'settings.memory.saveError': '保存失败',
  'settings.memory.editEmpty': '内容不能为空',
  'settings.model': '模型',
  'settings.model.current': '当前模型',
  'settings.model.select': '选择模型',
  'settings.model.refresh': '刷新',
  'settings.model.configured': '已配置',
  'settings.model.add': '添加提供商',
  'settings.model.addModel': '添加模型',
  'settings.model.add.mode.builtin': '内置提供商',
  'settings.model.add.mode.custom': '自定义',
  'settings.model.custom.contextWindow': '上下文长度',
  'settings.model.custom.maxTokens': '最大输出 Tokens',
  'settings.model.configuredEmpty': '添加模型后，在对话中选择',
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
  'settings.model.deviceCodePlaceholder': '验证码',
  'settings.model.openVerify': '打开验证页',
  'settings.model.loginBusy': '登录进行中',
  'settings.model.loginOk': '登录成功',
  'settings.model.loginFail': '登录失败：{message}',
  'settings.model.logoutOk': '已退出',
  'settings.model.logoutConfirm': '确定退出该提供商登录？',
  'settings.model.logoutDenyEnv': '环境来源不可退出',
  'settings.model.noModels': '暂无可用模型',
  'settings.model.custom': '自定义模型',
  'settings.model.custom.add': '添加自定义模型',
  'settings.model.custom.edit': '编辑自定义模型',
  'settings.model.custom.remove': '删除',
  'settings.model.custom.name': '名称',
  'settings.model.custom.baseUrl': '接口地址',
  'settings.model.custom.modelId': '模型 ID',
  'settings.model.custom.hasKey': '已配置密钥',
  'settings.model.custom.noKey': '未配置密钥',
  'settings.model.custom.saveOk': '已保存',
  'settings.model.custom.removeOk': '已删除',
  'settings.model.custom.removeConfirm': '确定删除该自定义模型？',
  'settings.model.custom.invalidUrl': '请输入有效的 HTTP(S) 地址',
  'settings.model.custom.duplicateName': '自定义模型名称已存在',
  'settings.tabGeneral': '通用',
  'settings.tabModel': '模型',
  'settings.tabMemory': '记忆',
  'settings.tabAbout': '关于',
  'settings.about.title': '关于发条',
  'settings.about.copyright': '© {year} fatiao. 保留所有权利。',
  'settings.about.version': '版本 {version}',
  'settings.about.ossTitle': '开源软件声明',
  'settings.about.ossIntro': '本产品使用了下列开源软件。相关版权归其各自作者所有。',
  'settings.about.apacheNote': 'Apache-2.0 组件须保留其版权与 NOTICE；完整许可文本见各项目主页。',
  'settings.about.ossMore': '此外还包含其他开源组件及其依赖，均按其各自开源许可使用。',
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
  'node.kind.code': '代码',
  'node.kind.action': '动作',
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
  'approval.title': '批准工具调用',
  'approval.approve': '批准',
  'approval.reject': '拒绝',
  'approval.approveAll': '全部批准',
  'approval.rejectAll': '全部拒绝',
  'approval.tool': '工具',
  'approval.risk': '风险',
  'approval.args': '参数',
  'todo.heading': '待办',
  'todo.collapse': '折叠待办',
  'todo.expand': '展开待办',
  'todo.more': '另有 {n} 项',
  'workflows.tabWorkflows': '工作流',
  'workflows.tabAutomation': '自动化',
  'workflows.empty': '暂无工作流，在任务中生成后自动出现在此',
  'workflows.deleteConfirm': '删除后不可恢复，并将移除 {n} 个关联自动化。确定？',
  'workflows.deleteSuccess': '已删除工作流',
  'workflows.boundSession': '关联任务',
  'workflows.boundSessionMissing': '关联任务已不存在',
  'workflows.updatedAt': '更新于 {time}',
  'workflows.id': 'ID',
  'workflows.nodes': '{n} 个节点',
  'workflows.delete': '删除',
  'workflows.previewEmpty': '选择左侧工作流以在工作区查看节点',
  'workflows.export': '导出工作流',
  'workflows.import': '导入模板',
  'workflows.exportSuccess': '已导出：{path}',
  'workflows.exportFailed': '导出失败：{msg}',
  'workflows.importSuccess': '已导入：{title}',
  'workflows.importFailed': '导入失败：{msg}',
  'workflow.codeNodeConfirm.title': '代码节点确认',
  'workflow.codeNodeConfirm.ok': '确认运行',
  'workflow.codeNodeConfirm.cancel': '取消',
  'workflow.codeNodeConfirm.desc': '该工作流包含代码节点（脚本）。确认运行前请知悉代码将在受限沙箱中执行。',
  'workflow.codeNodeNotApproved': '工作流包含代码节点，需先在「工作流」界面确认后运行。',
  'hooks.trigger.fileWatch': '文件监听',
  'hooks.trigger.hotkey': '热键',
  'hooks.trigger.imap': '邮件',
  'hooks.trigger.webhook': 'Webhook',
  'artifact.format.doc': '文档',
  'artifact.format.sheet': '表格',
  'artifact.format.app': '应用',
  'artifact.draft': '草稿',
  'artifact.err.notFound': '产物不存在',
}

const en: Record<MessageKey, string> = {
  'nav.newTask': 'New Task',
  'nav.emptyTasks': 'No tasks',
  'nav.automation': 'Automation',
  'nav.skills': 'Skills',
  'nav.settings': 'Settings',
  'nav.sider.collapse': 'Collapse sidebar',
  'nav.sider.expand': 'Expand sidebar',
  'nav.workflows': 'Workflows',
  'task.defaultTitle': 'New Task',
  'composer.placeholder': 'Describe your task…',
  'composer.needTask': 'Create or select a task first',
  'composer.running': 'Running…',
  'composer.send': 'Send',
  'composer.model': 'Model',
  'composer.model.default': 'Default',
  'composer.model.custom': '{name}',
  'composer.model.required': 'Select a model',
  'composer.model.noneConfigured': 'Add a model in Settings first',
  'composer.model.placeholder': 'Select model',
  'composer.model.addCustom': 'Add custom model…',
  'composer.model.deleted': 'deleted',
  'hero.noSelection.title': 'Start Automation',
  'hero.noSelection.sub': 'Create a new task and describe what you want to accomplish',
  'hero.emptyTask.title': 'Fatiao Ready',
  'hero.chips.1': 'Open an app and automate tasks for me',
  'hero.chips.2': 'Save these steps as a reusable workflow',
  'hero.chips.3': 'Draft a report document for me',
  'hero.chips.4': 'Explain what this code does',
  'hero.emptyTask.sub': 'Describe your goal, Fatiao will use tools to complete it',
  'output.empty': 'No output yet. Run a task to see tool results.',
  'output.expand': 'Expand',
  'output.collapse': 'Collapse',
  'output.restore': 'Restore',
  'output.showResults': 'Workflow',
  'output.workflowEmpty': 'No workflow — ask fatiao in chat to create one',
  'output.workflowLog': 'Workflow log',
  'output.panelTitle': 'Workflow',
  'output.workflowRun': 'Run',
  'output.workflowStop': 'Stop',
  'output.runModeSandbox': 'Sandbox',
  'output.runModeSystem': 'System',
  'output.runModeSandboxTip': 'Run the workflow in an isolated sandbox environment.',
  'output.runModeSystemTip': 'Run the workflow in the real system environment.',
  'output.pdfPrevPage': 'Prev page',
  'output.pdfNextPage': 'Next page',
  'output.pdfZoomOut': 'Zoom out',
  'output.pdfZoomIn': 'Zoom in',
  'output.pdfPageOf': 'Page {cur} / {total}',

  'output.logEmpty': 'Waiting for run…',
  'output.logNodeStart': 'START',
  'output.logNodeOk': 'OK',
  'output.logNodeFail': 'FAIL',
  'output.logNodeDry': 'DRY',
  'output.logWorkflowDone': 'DONE',
  'output.logWorkflowError': 'ERROR',
  'output.logWorkflowCancelled': 'CANCELLED',
  'output.logNoResult': 'No details',
  'output.tabWorkflow': 'Workflow',
  'output.tabArtifactClose': 'Close artifact',
  'output.artifactEmpty': 'Artifact is empty',
  'output.artifactLoading': 'Loading…',
  'output.dirty': 'Unsaved',
  'output.saved': 'Saved',
  'output.saving': 'Saving…',
  'output.download': 'Export',
  'output.exporting': 'Exporting…',
  'output.exportDone': 'Exported',
  'output.exportHtml': 'Export HTML',
  'output.exportPdf': 'Export PDF',
  'output.exportPptx': 'Export PPTX',
  'output.editingDisabled': 'Read-only',
  'output.undo': 'Undo',
  'output.redo': 'Redo',
  'output.sheet.addRow': 'Add row',
  'output.sheet.addCol': 'Add column',
  'output.sheet.delRow': 'Delete row',
  'output.sheet.delCol': 'Delete column',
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
  'automation.edit': 'Edit Automation',
  'automation.workflow': 'Workflow',
  'automation.workflowPlaceholder': 'Select workflow…',
  'automation.scheduleInterval': 'Every {n} min',
  'automation.scheduleIntervalSec': 'Every {n} s',
  'automation.scheduleDaily': 'Daily at {time}',
  'automation.scheduleDailyShort': 'Time',
  'automation.scheduleKindInterval': 'Interval',
  'automation.scheduleKindDaily': 'Daily',
  'automation.scheduleKindOnce': 'Once',
  'automation.scheduleKindWeekly': 'Weekly',
  'automation.scheduleOnce': 'Once at {time}',
  'automation.scheduleWeekly': '{days} {time}',
  'automation.onceAt': 'Run at',
  'automation.weekDays': 'Weekdays',
  'automation.timeZone': 'Time zone',
  'automation.timeZoneSystem': 'System default',
  'automation.day0': 'Sun',
  'automation.day1': 'Mon',
  'automation.day2': 'Tue',
  'automation.day3': 'Wed',
  'automation.day4': 'Thu',
  'automation.day5': 'Fri',
  'automation.day6': 'Sat',
  'automation.every': 'Every',
  'automation.minutes': 'min',
  'automation.maxRuns': 'Max runs (optional)',
  'automation.unlimited': 'Unlimited',
  'automation.notes': 'Notes (optional)',
  'automation.notesPlaceholder': 'Note',
  'automation.deleteSuccess': 'Deleted',
  'automation.statusOk': 'OK',
  'automation.statusFail': 'Failed',
  'automation.statusCancelled': 'Cancelled',
  'chat.thinking.label': 'Thinking',
  'chat.thinking.expand': 'Expand thinking',
  'chat.thinking.collapse': 'Collapse thinking',
  'chat.running': 'Running',
  'chat.stop': 'Stop',
  'chat.cancelled': 'Cancelled',
  'chat.failed': 'Failed',
  'chat.unknownError': 'Unknown error',
  'chat.err.E_NO_CREDENTIALS': 'Model credentials not configured. Open Settings → Model to sign in or add a custom model.',
  'chat.err.E_MODEL_NOT_FOUND': 'Selected model not found. Check model settings or pick another model.',
  'chat.err.E_NO_RESPONSE': 'No response from the model. Check network and model settings, then retry.',
  'chat.err.E_MODEL_AUTH': 'Model authentication failed. Check your API key or sign in again.',
  'chat.err.E_MODEL_RATE': 'Rate limited by the model provider. Try again later.',
  'chat.err.E_MODEL_NETWORK': 'Cannot reach the model service. Check your network and retry.',
  'chat.err.E_MODEL_ERROR': 'Model call failed. Check model and credentials in Settings, then retry.',
  'chat.toolFail': 'Failed',
  'chat.name.assistant': 'fatiao',
  'chat.name.user': 'You',
  'chat.pending': 'Responding…',
  'chat.permissionMode': 'Permission',
  'chat.permissionDefault': 'Default',
  'chat.permissionFull': 'Full access',
  'chat.permissionDefaultShort': 'Default',
  'chat.permissionFullShort': 'Full',
  'chat.permissionFullConfirmTitle': 'Enable full access?',
  'chat.permissionFullConfirmDesc':
    'With full access, fatiao will no longer ask for confirmation before using sensitive actions such as mouse/keyboard, window operations, and email. Only enable for trusted tasks.',
  'chat.permissionFullConfirmOk': 'I understand the risks, enable',
  'chat.followUps.label': 'Follow-ups',
  'queue.label': 'Message Queue',
  'queue.edit': 'Edit',
  'queue.save': 'Save',
  'queue.cancel': 'Cancel edit',
  'queue.delete': 'Remove from queue',
  'queue.full': 'Queue full (max 8)',
  'queue.emptyReject': 'Cannot save empty message',
  'common.deleteConfirm': 'Cannot be recovered after deletion',
  'common.cancel': 'Cancel',
  'common.save': 'Save',
  'common.delete': 'Delete',
  'skills.title': 'Skills',
  'skills.empty': 'No installed skills',
  'skills.uninstall': 'Uninstall',
  'skills.uninstallConfirm': 'Uninstall this skill?',
  'skills.loadError': 'Failed to load',
  'skills.uninstallSuccess': 'Uninstalled',
  'skills.uninstallError': 'Uninstall failed',
  'skills.importFolder': 'Import folder',
  'skills.installGithub': 'Install from GitHub',
  'skills.githubModalTitle': 'Install GitHub skill',
  'skills.githubUrlPlaceholder': 'https://github.com/owner/repo/tree/...',
  'skills.importSuccess': 'Imported',
  'skills.importError': 'Import failed',
  'skills.installSuccess': 'Installed',
  'skills.installError': 'Install failed',
  'skills.githubUrlRequired': 'Enter a GitHub URL',
  'settings.sandbox': 'Sandbox mode',
  'settings.sandboxDesc': 'Run fatiao in an isolated sandbox so it stays away from the real OS and important files.',
  'settings.sandboxUnavailable': 'Not available on this OS',
  'settings.memory': 'Memory',
  'settings.memoryDesc': 'Let Fatiao remember your preferences and habits. Memory is visible only to you.',
  'settings.memory.userSection': 'User preferences',
  'settings.memory.globalSection': 'Global memory',
  'settings.memory.failureSection': 'Failure lessons',
  'settings.memory.empty': 'No memory entries yet',
  'settings.memory.count': '{n} entries',
  'settings.memory.loadError': 'Failed to load memory',
  'settings.memory.deleteConfirm': 'Delete this memory entry?',
  'settings.memory.deleteSuccess': 'Deleted',
  'settings.memory.deleteError': 'Failed to delete',
  'settings.memory.sqliteSoftWarn': 'Removed from file; search index may sync later',
  'settings.memory.edit': 'Edit',
  'settings.memory.editTitle': 'Edit memory',
  'settings.memory.save': 'Save',
  'settings.memory.saveSuccess': 'Saved',
  'settings.memory.saveError': 'Failed to save',
  'settings.memory.editEmpty': 'Content cannot be empty',
  'settings.model': 'Model',
  'settings.model.current': 'Current model',
  'settings.model.select': 'Select model',
  'settings.model.refresh': 'Refresh',
  'settings.model.configured': 'Configured',
  'settings.model.add': 'Add provider',
  'settings.model.addModel': 'Add model',
  'settings.model.add.mode.builtin': 'Built-in provider',
  'settings.model.add.mode.custom': 'Custom',
  'settings.model.custom.contextWindow': 'Context length',
  'settings.model.custom.maxTokens': 'Max output tokens',
  'settings.model.configuredEmpty': 'Add a model, then pick it in chat',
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
  'settings.model.deviceCodePlaceholder': 'Code',
  'settings.model.openVerify': 'Open verification page',
  'settings.model.loginBusy': 'Login already in progress',
  'settings.model.loginOk': 'Logged in',
  'settings.model.loginFail': 'Login failed: {message}',
  'settings.model.logoutOk': 'Logged out',
  'settings.model.logoutConfirm': 'Log out of this provider?',
  'settings.model.logoutDenyEnv': 'Cannot logout environment-sourced auth',
  'settings.model.noModels': 'No models available',
  'settings.model.custom': 'Custom Models',
  'settings.model.custom.add': 'Add custom model',
  'settings.model.custom.edit': 'Edit custom model',
  'settings.model.custom.remove': 'Delete',
  'settings.model.custom.name': 'Name',
  'settings.model.custom.baseUrl': 'Base URL',
  'settings.model.custom.modelId': 'Model ID',
  'settings.model.custom.hasKey': 'Key configured',
  'settings.model.custom.noKey': 'No key',
  'settings.model.custom.saveOk': 'Saved',
  'settings.model.custom.removeOk': 'Deleted',
  'settings.model.custom.removeConfirm': 'Delete this custom model?',
  'settings.model.custom.invalidUrl': 'Enter a valid HTTP(S) URL',
  'settings.model.custom.duplicateName': 'Custom model name already exists',
  'settings.tabGeneral': 'General',
  'settings.tabModel': 'Model',
  'settings.tabMemory': 'Memory',
  'settings.tabAbout': 'About',
  'settings.about.title': 'About fatiao',
  'settings.about.copyright': '© {year} fatiao. All rights reserved.',
  'settings.about.version': 'Version {version}',
  'settings.about.ossTitle': 'Open-source notices',
  'settings.about.ossIntro': 'This product uses the following open-source software. Copyright remains with the respective authors.',
  'settings.about.apacheNote': 'Apache-2.0 components require retention of copyright and NOTICE files; full license text is on each project homepage.',
  'settings.about.ossMore': 'Other open-source components and transitive dependencies are used under their respective licenses.',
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
  'node.kind.code': 'Code',
  'node.kind.action': 'Action',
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
  'approval.title': 'Approve tool call',
  'approval.approve': 'Approve',
  'approval.reject': 'Reject',
  'approval.approveAll': 'Approve all',
  'approval.rejectAll': 'Reject all',
  'approval.tool': 'Tool',
  'approval.risk': 'Risk',
  'approval.args': 'Args',
  'todo.heading': 'Todos',
  'todo.collapse': 'Collapse todos',
  'todo.expand': 'Expand todos',
  'todo.more': '+{n} more',
  'workflows.tabWorkflows': 'Workflows',
  'workflows.tabAutomation': 'Automation',
  'workflows.empty': 'No workflows yet. Agent-generated graphs appear here.',
  'workflows.deleteConfirm': 'Permanently delete and remove {n} linked automation(s)?',
  'workflows.deleteSuccess': 'Workflow deleted',
  'workflows.boundSession': 'Linked task',
  'workflows.boundSessionMissing': 'Linked task no longer exists',
  'workflows.updatedAt': 'Updated {time}',
  'workflows.id': 'ID',
  'workflows.nodes': '{n} nodes',
  'workflows.delete': 'Delete',
  'workflows.previewEmpty': 'Select a workflow to view its nodes',
  'workflows.export': 'Export workflow',
  'workflows.import': 'Import',
  'workflows.exportSuccess': 'Exported: {path}',
  'workflows.exportFailed': 'Export failed: {msg}',
  'workflows.importSuccess': 'Imported: {title}',
  'workflows.importFailed': 'Import failed: {msg}',
  'workflow.codeNodeConfirm.title': 'Code Node Confirmation',
  'workflow.codeNodeConfirm.ok': 'Run',
  'workflow.codeNodeConfirm.cancel': 'Cancel',
  'workflow.codeNodeConfirm.desc': 'This workflow contains code nodes (scripts). Please be aware that code will execute in a restricted sandbox.',
  'workflow.codeNodeNotApproved': 'Workflow contains code nodes. Please confirm in the Workflow panel before running.',
  'hooks.trigger.fileWatch': 'File Watch',
  'hooks.trigger.hotkey': 'Hotkey',
  'hooks.trigger.imap': 'Email',
  'hooks.trigger.webhook': 'Webhook',
  'artifact.format.doc': 'Doc',
  'artifact.format.sheet': 'Sheet',
  'artifact.format.app': 'App',
  'artifact.draft': 'Draft',
  'artifact.err.notFound': 'Artifact not found',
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
