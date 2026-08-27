export type AppLocale = string

export function detectLocale(): string {
  if (typeof navigator === 'undefined' || !navigator.language) return 'en'
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

let currentLocale = 'zh'
export function setCurrentLocale(l: string): void {
  currentLocale = l
}
export function getCurrentLocale(): string {
  return currentLocale
}

export type MessageKey =
  | 'nav.newTask'
  | 'nav.emptyTasks'
  | 'nav.skills'
  | 'nav.automation'
  | 'nav.settings'
  | 'nav.sider.collapse'
  | 'nav.sider.expand'
  | 'nav.err.running'
  | 'task.defaultTitle'
  | 'composer.placeholder'
  | 'composer.needTask'
  | 'composer.upload'
  | 'composer.removeAttachment'
  | 'attachment.label'
  | 'attachment.openPreview'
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
  | 'composer.kbPlaceholder'
  | 'composer.kbEmpty'
  | 'composer.kbLabel'
  | 'composer.kbButton'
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
  | 'output.importOffice'
  | 'output.importOfficeFail'
  | 'output.showResults'
  | 'output.pdfPrevPage'
  | 'output.pdfNextPage'
  | 'output.pdfZoomOut'
  | 'output.pdfZoomIn'
  | 'output.pdfPageOf'
  | 'output.browserTab'
  | 'output.browserTabCap'
  | 'output.browserNewTab'
  | 'output.browserBack'
  | 'output.browserForward'
  | 'output.browserReload'
  | 'output.browserReopen'
  | 'output.browserAddressPlaceholder'
  | 'output.browserClose'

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
  | 'output.showCode'
  | 'output.showPreview'
  | 'output.sheet.addRow'
  | 'output.sheet.addCol'
  | 'output.sheet.delRow'
  | 'output.sheet.delCol'
   | 'output.pptx.findPlaceholder'
  | 'output.pptx.replacePlaceholder'
  | 'output.pptx.replaceBtn'
  | 'output.pptx.replaceSuccess'
  | 'output.pptx.replaceFail'
  | 'output.dropImportHint'
  | 'output.dropImportBad'
  | 'settings.title'
  | 'settings.theme'
  | 'settings.themeDark'
  | 'settings.themeLight'
  | 'settings.language'
  | 'settings.langZh'
  | 'settings.langEn'
  | 'settings.permissionRelaxedNotice'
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
  | 'chat.err.E_SESSION_RUNNING'
  | 'chat.err.E_SANDBOX_DENIED_RO'
  | 'chat.err.E_SANDBOX_DENIED'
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
  | 'chat.copy'
  | 'chat.edit'
  | 'chat.editAndRerun'
  | 'chat.editEmpty'
  | 'chat.copied'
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
  | 'common.confirm'
  | 'common.delete'
  | 'automation.title'
  | 'automation.new'
  | 'automation.empty'
  | 'automation.name'
  | 'automation.goal'
  | 'automation.goalPlaceholder'
  | 'automation.schedule'
  | 'automation.confirmEnable'
  | 'automation.edit'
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
  | 'automation.history'
  | 'automation.historyEmpty'
  | 'automation.historyBack'
  | 'automation.runCount'
  | 'automation.openFail'
  | 'automation.deleteFail'
  | 'automation.deleteSuccess'
  | 'automation.statusOk'
  | 'automation.statusFail'
  | 'automation.statusCancelled'
  | 'automation.statusRunning'
  | 'automation.never'
  | 'automation.saveFail'
  | 'automation.enableFail'
  | 'skills.title'
  | 'skills.empty'
  | 'skills.uninstall'
  | 'skills.uninstallConfirm'
  | 'skills.loadError'
  | 'skills.uninstallSuccess'
  | 'skills.uninstallError'
  | 'skills.toggle'
  | 'skills.toggleError'
  | 'skills.enabled'
  | 'skills.disabled'
  | 'skills.create'
  | 'skills.createTemplate'
  | 'nav.plugins'
  | 'plugins.title'
  | 'plugins.empty'
  | 'plugins.emptyHint'
  | 'plugins.authorHint'
  | 'plugins.uninstall'
  | 'plugins.uninstallConfirm'
  | 'plugins.uninstallSuccess'
  | 'plugins.uninstallError'
  | 'plugins.removeFactory'
  | 'plugins.removeFactoryConfirm'
  | 'plugins.toggle'
  | 'plugins.toggleError'
  | 'plugins.loadError'
  | 'plugins.enabled'
  | 'plugins.disabled'
  | 'plugins.create'
  | 'plugins.paneStealConfirm'
  | 'plugins.factoryGroup'
  | 'common.ok'
  | 'plugins.createTemplate'
  | 'plugins.configTitle'
  | 'plugins.configEmpty'
  | 'plugins.configSave'
  | 'plugins.configSaved'
  | 'plugins.configSaveError'
  | 'plugins.configLoadError'
  | 'plugins.configBack'
  | 'plugins.configRequired'
  | 'plugins.pin.section'
  | 'plugins.pin.nav'
  | 'plugins.pin.settingsTab'
  | 'plugins.pin.at'
  | 'plugins.pin.saveError'
  | 'plugins.manifestInvalid'
  | 'plugins.uiError'
  | 'workshop.tab'
  | 'workshop.installedTab'
  | 'workshop.steamOffline'
  | 'workshop.archUnsupported'
  | 'workshop.uploadArchUnsupported'
  | 'workshop.empty'
  | 'workshop.subscribe'
  | 'workshop.subscribing'
  | 'workshop.subscribed'
  | 'workshop.unsubscribe'
  | 'workshop.unsubscribing'
  | 'workshop.unsubscribed'
  | 'workshop.unsubscribeError'
  | 'workshop.install'
  | 'workshop.installing'
  | 'workshop.installed'
  | 'workshop.reinstall'
  | 'workshop.error'
  | 'workshop.loadError'
  | 'workshop.upload'
  | 'workshop.uploadTitle'
  | 'workshop.uploadTag'
  | 'workshop.tagSkill'
  | 'workshop.tagPlugin'
  | 'workshop.uploading'
  | 'workshop.uploadSuccess'
  | 'workshop.uploadUpdated'
  | 'workshop.updateTitle'
  | 'workshop.notOwner'
  | 'workshop.legalAgreement'
  | 'workshop.uploadError'
  | 'workshop.uploadOffline'
  | 'workshop.pickItem'
  | 'workshop.noItems'
  | 'workshop.titleField'
  | 'workshop.descField'
  | 'workshop.changeNote'
  | 'workshop.changeNoteHint'
  | 'workshop.visibility'
  | 'workshop.visPublic'
  | 'workshop.visFriends'
  | 'workshop.visPrivate'
  | 'workshop.extraTags'
  | 'workshop.extraTagsHint'
  | 'workshop.preview'
  | 'workshop.previewPick'
  | 'workshop.previewInvalid'
  | 'workshop.agreementBanner'
  | 'workshop.agreementAction'
  | 'workshop.agreementHint'
  | 'workshop.agreementOpenFailed'
  | 'nav.knowledge'
  | 'kb.title'
  | 'kb.empty'
  | 'kb.create'
  | 'kb.createPlaceholder'
  | 'kb.nameRequired'
  | 'kb.deleteConfirmTitle'
  | 'kb.deleteConfirmBody'
  | 'kb.deleteFile'
  | 'kb.deleteFileConfirmTitle'
  | 'kb.deleteFileConfirmBody'
  | 'kb.files'
  | 'kb.noFiles'
  | 'kb.statusPending'
  | 'kb.statusDone'
  | 'kb.statusError'
  | 'kb.serviceStatus'
  | 'kb.serviceLoading'
  | 'kb.serviceIdle'
  | 'kb.serviceBooting'
  | 'kb.serviceReady'
  | 'kb.serviceFailed'
  | 'kb.upload'
  | 'kb.uploading'
  | 'kb.parsing'
  | 'kb.uploadDone'
  | 'kb.uploadFailed'
  | 'kb.uploadHint'
  | 'kb.back'
  | 'kb.save'
  | 'kb.saveSuccess'
  | 'kb.rename'
  | 'kb.renamePlaceholder'
  | 'kb.unsavedTitle'
  | 'kb.unsavedBody'
  | 'kb.draftAdded'
  | 'kb.commitFailed'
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
  | 'settings.evolution.desc'
  | 'settings.evolution.selfImprove'
  | 'settings.evolution.empty'
  | 'settings.evolution.loadError'
  | 'settings.evolution.statPrompt'
  | 'settings.evolution.statSkill'
  | 'settings.evolution.statSubagent'

  | 'settings.evolution.statTotalRefinements'
  | 'settings.evolution.tabs.prompt'
  | 'settings.evolution.tabs.skill'
  | 'settings.evolution.tabs.subagent'
  | 'settings.evolution.sectionCurrent'
  | 'settings.evolution.sectionHistory'
  | 'settings.evolution.emptyEntries'
  | 'settings.evolution.remove'
  | 'settings.evolution.removeConfirm'
  | 'settings.evolution.removeSuccess'
  | 'settings.evolution.removeError'
  | 'settings.evolution.rollback'
  | 'settings.evolution.rollbackConfirm'
  | 'settings.evolution.rollbackSuccess'
  | 'settings.evolution.rollbackError'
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
  | 'settings.model.custom.modeDefault'
  | 'settings.model.custom.modeCustom'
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
  | 'settings.model.oauthWaitingTitle'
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
  | 'settings.tabEvolution'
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
  | 'approval.expiresIn'
  | 'approval.expired'
  | 'approval.requestedMode'
  | 'approval.modeReadOnly'
  | 'approval.modeWorkspaceWrite'
  | 'approval.modeDangerFullAccess'
  | 'approval.modeDefault'
  | 'approval.modeFull'
  | 'approval.policyMode'
  | 'approval.policyAsk'
  | 'approval.policyNever'
  | 'todo.heading'
  | 'todo.collapse'
  | 'todo.expand'
  | 'todo.more'
  | 'subagent.heading'
  | 'subagent.collapse'
  | 'subagent.expand'
  | 'subagent.err.stopped'
  | 'subagent.err.sessionDeleted'
  | 'subagent.err.superseded'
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
  'nav.skills': '技能',
  'nav.automation': '自动化',
  'nav.settings': '设置',
  'nav.sider.collapse': '收起侧栏',
  'nav.sider.expand': '展开侧栏',
  'nav.err.running': '会话运行中，请先停止后再删除。',
  'task.defaultTitle': '新任务',
  'composer.placeholder': '一句话描述你想做的事…（可 @ 知识库、上传附件）',
  'composer.needTask': '请先新建或选择任务',
  'composer.upload': '上传文件',
  'composer.removeAttachment': '移除附件',
  'attachment.label': '附件',
  'attachment.openPreview': '在右侧预览',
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
  'composer.kbPlaceholder': '知识库（可选）',
  'composer.kbEmpty': '暂无知识库，可在侧栏创建',
  'composer.kbLabel': '知识库',
  'composer.kbButton': '@ 知识库',
  'hero.noSelection.title': '新建任务',
  'hero.noSelection.sub': '一句话描述你的目标，发条直接动手——生成文档、表格、演示文稿等成果，或读写本地文件',
  'hero.emptyTask.title': '新建任务',
  'hero.emptyTask.sub': '一句话描述你的目标，发条直接动手——生成文档、表格、演示文稿等成果，或读写本地文件',
  'hero.chips.1': '批量处理文件夹里的文件并生成表格',
  'hero.chips.2': '把资料整理成一份带目录的 Word 文档',
  'hero.chips.3': '生成一份图文并茂的演示文稿',
  'hero.chips.4': '写一段脚本处理本地文件并运行验证',
  'output.empty': '暂无结果，执行任务后显示工具输出',
  'output.expand': '展开',
  'output.collapse': '收起',
  'output.restore': '还原',
  'output.importOffice': '导入 Office',
  'output.importOfficeFail': '导入失败',
  'output.showResults': '工作区',
  'output.pdfPrevPage': '上一页',
  'output.pdfNextPage': '下一页',
  'output.pdfZoomOut': '缩小',
  'output.pdfZoomIn': '放大',
  'output.pdfPageOf': '第 {cur} / {total} 页',
  'output.browserTab': '浏览器',
  'output.browserTabCap': '最多 8 个浏览器标签',
  'output.browserNewTab': '新建浏览器标签',
  'output.browserBack': '后退',
  'output.browserForward': '前进',
  'output.browserReload': '刷新',
  'output.browserReopen': '打开浏览器',
  'output.browserAddressPlaceholder': '输入网址或本地文件路径，回车访问',
  'output.browserClose': '关闭浏览器',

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
  'output.showCode': '查看代码',
  'output.showPreview': '查看预览',
  'output.sheet.addRow': '加行',
  'output.sheet.addCol': '加列',
  'output.sheet.delRow': '删行',
  'output.sheet.delCol': '删列',
  'output.pptx.findPlaceholder': '查找文本',
  'output.pptx.replacePlaceholder': '替换为',
  'output.pptx.replaceBtn': '全部替换',
  'output.pptx.replaceSuccess': '替换完成',
  'output.pptx.replaceFail': '替换失败',
  'output.dropImportHint': '可拖入 docx/xlsx/pptx 文件导入',
  'output.dropImportBad': '仅支持 docx/xlsx/pptx 文件',
  'settings.title': '设置',
  'settings.theme': '外观',
  'settings.themeDark': '深色',
  'settings.themeLight': '浅色',
  'settings.language': '语言',
  'settings.langZh': '中文',
  'settings.langEn': 'English',
  'settings.permissionRelaxedNotice': '权限模型已更新：默认（需审批）/ 完全（免审批）两档。',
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
  'chat.err.E_MODEL_ERROR': '模型调用失败。请稍后重试；若持续失败再检查设置中的模型与密钥。',
  'chat.err.E_SESSION_RUNNING': '会话仍在运行。请先停止当前任务，再编辑上一条消息。',
  'chat.err.E_SANDBOX_DENIED_RO': '只读沙箱禁止写入操作。',
  'chat.err.E_SANDBOX_DENIED': '此操作超出当前沙箱权限，已拒绝。',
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
    '完全授权后，fatiao 鼠标/键盘、窗口操作、浏览器点击等敏感操作时将不再逐次询问确认，并可读写本机文件。建议仅对可信任务开启。',
  'chat.permissionFullConfirmOk': '我已了解风险，开启',
  'chat.followUps.label': '追问建议',
  'chat.copy': '复制',
  'chat.edit': '编辑',
  'chat.editAndRerun': '发送',
  'chat.editEmpty': '内容不能为空',
  'chat.copied': '已复制',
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
  'common.confirm': '确认',
  'common.delete': '删除',
  'automation.title': '自动化',
  'automation.new': '新建自动化',
  'automation.empty': '暂无自动化。创建后可定时跑任务。',
  'automation.name': '名称',
  'automation.goal': '任务目标',
  'automation.goalPlaceholder': '用自然语言描述要执行的任务…',
  'automation.schedule': '计划',
  'automation.confirmEnable': '自动化可能调用真实桌面工具，确认启用？',
  'automation.edit': '编辑自动化',
  'automation.scheduleInterval': '每 {n} 分钟',
  'automation.scheduleIntervalSec': '每 {n} 秒',
  'automation.scheduleDaily': '每天 {time}',
  'automation.scheduleDailyShort': '时间',
  'automation.scheduleKindInterval': '间隔',
  'automation.scheduleKindDaily': '每天',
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
  'automation.maxRuns': '最大运行次数（可选）',
  'automation.unlimited': '不限制',
  'automation.notes': '备注（可选）',
  'automation.notesPlaceholder': '备注',
  'automation.history': '历史',
  'automation.historyEmpty': '暂无运行历史',
  'automation.historyBack': '返回列表',
  'automation.runCount': '{n} 次',
  'automation.openFail': '打开会话失败',
  'automation.deleteFail': '删除失败',
  'automation.deleteSuccess': '已删除',
  'automation.statusOk': '成功',
  'automation.statusFail': '失败',
  'automation.statusCancelled': '已取消',
  'automation.statusRunning': '运行中',
  'automation.never': '从未',
  'automation.saveFail': '保存失败',
  'automation.enableFail': '启用失败（需任务目标）',
  'skills.title': '技能',
  'skills.empty': '暂无已安装技能',
  'skills.uninstall': '卸载',
  'skills.uninstallConfirm': '确定卸载该技能？',
  'skills.loadError': '加载失败',
  'skills.uninstallSuccess': '已卸载',
  'skills.uninstallError': '卸载失败',
  'skills.toggle': '启用/禁用',
  'skills.toggleError': '切换失败',
  'skills.enabled': '已启用',
  'skills.disabled': '已禁用',
  'skills.create': '制作技能',
  'skills.createTemplate': '帮我创建一个技能：',
  'nav.plugins': '插件',
  'plugins.title': '插件',
  'plugins.empty': '还没有插件',
  'plugins.emptyHint': '在任务里告诉发条要做什么、放在哪',
  'plugins.authorHint': '在任务里让发条帮你制作插件',
  'plugins.uninstall': '卸载',
  'plugins.uninstallConfirm': '确定卸载此插件？',
  'plugins.uninstallSuccess': '已卸载',
  'plugins.uninstallError': '卸载失败',
  'plugins.removeFactory': '删除出厂插件',
  'plugins.removeFactoryConfirm': '此操作不可逆，将删除该出厂插件及其数据，确定删除？',
  'plugins.toggle': '启用/禁用',
  'plugins.toggleError': '切换失败',
  'plugins.loadError': '加载插件失败',
  'plugins.manifestInvalid': '清单无效',
  'plugins.uiError': '界面错误',
  'plugins.enabled': '已启用',
  'plugins.disabled': '已禁用',
  'plugins.create': '制作插件',
  'plugins.paneStealConfirm': '启用后可能占用已有面板，确定继续？关闭出厂能力不删磁盘数据。',
  'plugins.factoryGroup': '出厂',
  'common.ok': '确定',
  'plugins.createTemplate': '帮我做一个插件：',
  'plugins.configTitle': '插件配置',
  'plugins.configEmpty': '这个插件没有需要填写的配置',
  'plugins.configSave': '保存',
  'plugins.configSaved': '已保存',
  'plugins.configSaveError': '保存失败',
  'plugins.configLoadError': '加载配置失败',
  'plugins.configBack': '返回',
  'plugins.configRequired': '这项是必填的',
  'plugins.pin.section': '显示位置',
  'plugins.pin.nav': '左侧栏',
  'plugins.pin.settingsTab': '设置页签',
  'plugins.pin.at': '输入框左侧',
  'plugins.pin.saveError': '保存失败',
  'workshop.tab': '工坊',
  'workshop.installedTab': '已安装',
  'workshop.steamOffline': 'Steam 未运行，无法浏览工坊',
  'workshop.archUnsupported':
    '当前为 ARM64 原生 Electron，工坊仅支持 x64。请用 pnpm dev:desktop 重启（已自动下载 x64 Electron）',
  'workshop.uploadArchUnsupported': '当前为 ARM64 原生 Electron，无法上传。请用 pnpm dev:desktop 重启',
  'workshop.empty': '暂无工坊内容',
  'workshop.subscribe': '订阅',
  'workshop.subscribing': '订阅中…',
  'workshop.subscribed': '已订阅',
  'workshop.unsubscribe': '退订',
  'workshop.unsubscribing': '退订中…',
  'workshop.unsubscribed': '已退订',
  'workshop.unsubscribeError': '退订失败',
  'workshop.install': '安装',
  'workshop.installing': '安装中…',
  'workshop.installed': '已安装',
  'workshop.reinstall': '重新安装',
  'workshop.error': '安装失败',
  'workshop.loadError': '加载工坊失败',
  'workshop.upload': '上传到工坊',
  'workshop.uploadTitle': '上传到 Steam 工坊',
  'workshop.uploadTag': '工坊标签',
  'workshop.tagSkill': '技能',
  'workshop.tagPlugin': '插件',
  'workshop.uploading': '上传中…',
  'workshop.uploadSuccess': '已上传到工坊',
  'workshop.uploadUpdated': '已更新',
  'workshop.updateTitle': '更新到工坊',
  'workshop.notOwner': '只能更新自己发布的工坊内容',
  'workshop.legalAgreement': '请先在 Steam 接受工坊法律协议',
  'workshop.uploadError': '上传失败',
  'workshop.uploadOffline': 'Steam 未运行，无法上传',
  'workshop.pickItem': '选择要上传的项目',
  'workshop.noItems': '没有可上传的项目',
  'workshop.titleField': '标题',
  'workshop.descField': '简介',
  'workshop.changeNote': '更新说明',
  'workshop.changeNoteHint': '可选，默认自动填写',
  'workshop.visibility': '可见性',
  'workshop.visPublic': '公开',
  'workshop.visFriends': '仅好友',
  'workshop.visPrivate': '私密',
  'workshop.extraTags': '标签',
  'workshop.extraTagsHint': '逗号分隔，可选',
  'workshop.preview': '预览图',
  'workshop.previewPick': '选择图片',
  'workshop.previewInvalid': '预览图须为 jpg / png / gif',
  'workshop.agreementBanner': '需先同意 Steam 工坊法律协议才能上传',
  'workshop.agreementAction': '去同意协议',
  'workshop.agreementHint': '已在内置浏览器打开协议页，请点击 Agree 后返回重试',
  'workshop.agreementOpenFailed': '打开协议页失败，请手动访问',
  'nav.knowledge': '知识库',
  'kb.title': '知识库',
  'kb.empty': '暂无知识库，点击下方创建',
  'kb.create': '新建知识库',
  'kb.createPlaceholder': '知识库名称',
  'kb.nameRequired': '名称不能为空',
  'kb.deleteConfirmTitle': '删除知识库',
  'kb.deleteConfirmBody': '删除后其中已索引的文件将不可检索，确定删除「{name}」？',
  'kb.deleteFile': '删除文件',
  'kb.deleteFileConfirmTitle': '删除文件',
  'kb.deleteFileConfirmBody': '确定从「{name}」删除该文件？删除后其内容将不可检索。',
  'kb.files': '文件',
  'kb.noFiles': '暂无文件',
  'kb.statusPending': '待处理',
  'kb.statusDone': '已索引',
  'kb.statusError': '失败',
  'kb.serviceStatus': '服务状态',
  'kb.serviceLoading': '模型加载中',
  'kb.serviceIdle': '未启动',
  'kb.serviceBooting': '启动中',
  'kb.serviceReady': '就绪',
  'kb.serviceFailed': '失败',
  'kb.upload': '上传文件',
  'kb.uploading': '上传中',
  'kb.parsing': '解析中',
  'kb.uploadDone': '已索引',
  'kb.uploadFailed': '失败',
  'kb.uploadHint':
    '支持 txt/md/pdf/docx/pptx/xlsx/csv/html/json/yaml/epub/rtf/msg/ipynb/图片/音频，单文件 ≤5MB',
  'kb.back': '返回',
  'kb.save': '保存',
  'kb.saveSuccess': '已保存',
  'kb.rename': '重命名',
  'kb.renamePlaceholder': '知识库名称',
  'kb.unsavedTitle': '丢弃未保存的更改？',
  'kb.unsavedBody': '加入或删除的文件尚未入库。离开后草稿丢弃。',
  'kb.draftAdded': '待保存',
  'kb.commitFailed': '保存失败',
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
  'settings.evolution.desc': '让 Fatiao 从每次执行结果中自我进化，自动沉淀提示词、技能与小助理。',
  'settings.evolution.selfImprove': '自我进化',
  'settings.evolution.empty': '暂无进化记录',
  'settings.evolution.loadError': '加载进化记录失败',
  'settings.evolution.statPrompt': '提示词',
  'settings.evolution.statSkill': '技能',
  'settings.evolution.statSubagent': '小助理',
  'settings.evolution.statTotalRefinements': '累计进化',
  'settings.evolution.tabs.prompt': '提示词',
  'settings.evolution.tabs.skill': '技能',
  'settings.evolution.tabs.subagent': '小助理',
  'settings.evolution.sectionCurrent': '当前沉淀',
  'settings.evolution.sectionHistory': '进化历史',
  'settings.evolution.emptyEntries': '暂无沉淀',
  'settings.evolution.remove': '删除',
  'settings.evolution.removeConfirm': '确定删除这条沉淀？',
  'settings.evolution.removeSuccess': '已删除',
  'settings.evolution.removeError': '删除失败',
  'settings.evolution.rollback': '回滚',
  'settings.evolution.rollbackConfirm': '确定回滚这条进化？',
  'settings.evolution.rollbackSuccess': '已回滚',
  'settings.evolution.rollbackError': '回滚失败',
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
  'settings.model.custom.modeDefault': '默认',
  'settings.model.custom.modeCustom': '自定义',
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
  'settings.model.oauthWaitingTitle': '请在浏览器完成登录，或把授权码 / 回调链接粘贴到这里：',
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
  'settings.tabEvolution': '进化',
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
  'approval.expiresIn': '{seconds} 秒后过期',
  'approval.expired': '审批请求已超时。',
  'approval.requestedMode': '请求模式',
  'approval.modeReadOnly': '只读',
  'approval.modeWorkspaceWrite': '工作区可写',
  'approval.modeDangerFullAccess': '完全访问',
  'approval.modeDefault': '默认',
  'approval.modeFull': '完全',
  'approval.policyMode': '审批策略',
  'approval.policyAsk': '需批准',
  'approval.policyNever': '自动拒绝',
  'todo.heading': '待办',
  'todo.collapse': '折叠待办',
  'todo.expand': '展开待办',
  'todo.more': '另有 {n} 项',
  'subagent.heading': '小助理',
  'subagent.collapse': '折叠小助理',
  'subagent.expand': '展开小助理',
  'subagent.err.stopped': '已停止',
  'subagent.err.sessionDeleted': '会话已删除',
  'subagent.err.superseded': '已被新任务取代',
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

// Complete union of chrome message keys, built from the zh dict (the source of
// truth). Used at runtime to whitelist unprefixed host-locale overrides from
// i18n bricks — unknown keys are dropped, never registered.
export const MESSAGE_KEYS: ReadonlySet<string> = new Set(Object.keys(zh))

const en: Record<MessageKey, string> = {
  'nav.newTask': 'New Task',
  'nav.emptyTasks': 'No tasks',
  'nav.skills': 'Skills',
  'nav.automation': 'Automation',
  'nav.settings': 'Settings',
  'nav.sider.collapse': 'Collapse sidebar',
  'nav.sider.expand': 'Expand sidebar',
  'nav.err.running': 'The session is running. Stop it before deleting.',
  'task.defaultTitle': 'New Task',
  'composer.placeholder': 'Describe what you want done… (@ KB, attach files)',
  'composer.needTask': 'Create or select a task first',
  'composer.upload': 'Upload files',
  'composer.removeAttachment': 'Remove attachment',
  'attachment.label': 'Attachment',
  'attachment.openPreview': 'Open in preview',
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
  'composer.kbPlaceholder': 'Knowledge bases (optional)',
  'composer.kbEmpty': 'No KBs yet — create one in the sidebar',
  'composer.kbLabel': 'KB',
  'composer.kbButton': '@ KB',
  'hero.noSelection.title': 'New Task',
  'hero.noSelection.sub': 'Describe your goal — Fatiao gets it done: create documents, spreadsheets, presentations and other deliverables, or work with local files',
  'hero.emptyTask.title': 'New Task',
  'hero.chips.1': 'Batch-process files in a folder into a sheet',
  'hero.chips.2': 'Organize materials into a Word document with a table of contents',
  'hero.chips.3': 'Create an illustrated presentation',
  'hero.chips.4': 'Write a script to process local files and run it',
  'hero.emptyTask.sub': 'Describe your goal — Fatiao gets it done: create documents, spreadsheets, presentations and other deliverables, or work with local files',
  'output.empty': 'No output yet. Run a task to see tool results.',
  'output.expand': 'Expand',
  'output.collapse': 'Collapse',
  'output.restore': 'Restore',
  'output.importOffice': 'Import Office',
  'output.importOfficeFail': 'Import failed',
  'output.showResults': 'Workspace',
  'output.pdfPrevPage': 'Prev page',
  'output.pdfNextPage': 'Next page',
  'output.pdfZoomOut': 'Zoom out',
  'output.pdfZoomIn': 'Zoom in',
  'output.pdfPageOf': 'Page {cur} / {total}',
  'output.browserTab': 'Browser',
  'output.browserTabCap': 'Maximum 8 browser tabs',
  'output.browserNewTab': 'New browser tab',
  'output.browserBack': 'Back',
  'output.browserForward': 'Forward',
  'output.browserReload': 'Reload',
  'output.browserReopen': 'Open browser',
  'output.browserAddressPlaceholder': 'Enter a URL or local file path, then press Enter',
  'output.browserClose': 'Close browser',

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
  'output.showCode': 'View code',
  'output.showPreview': 'View preview',
  'output.sheet.addRow': 'Add row',
  'output.sheet.addCol': 'Add column',
  'output.sheet.delRow': 'Delete row',
  'output.sheet.delCol': 'Delete column',
  'output.pptx.findPlaceholder': 'Find text',
  'output.pptx.replacePlaceholder': 'Replace with',
  'output.pptx.replaceBtn': 'Replace all',
  'output.pptx.replaceSuccess': 'Replaced',
  'output.pptx.replaceFail': 'Replace failed',
  'output.dropImportHint': 'Drop a .docx/.xlsx/.pptx file to import',
  'output.dropImportBad': 'Only .docx/.xlsx/.pptx files are supported',
  'settings.title': 'Settings',
  'settings.theme': 'Appearance',
  'settings.themeDark': 'Dark',
  'settings.themeLight': 'Light',
  'settings.language': 'Language',
  'settings.langZh': '中文',
  'settings.langEn': 'English',
  'settings.permissionRelaxedNotice': 'Permission model updated: Default (asks approval) / Full (no approval).',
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
  'chat.err.E_MODEL_ERROR': 'Model call failed. Retry shortly; if it keeps failing, check model and credentials in Settings.',
  'chat.err.E_SESSION_RUNNING': 'The session is still running. Stop the current task before editing the last message.',
  'chat.err.E_SANDBOX_DENIED_RO': 'Read-only sandbox: write operations are not allowed.',
  'chat.err.E_SANDBOX_DENIED': 'This operation exceeds the current sandbox permissions and was rejected.',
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
    'With full access, fatiao will no longer ask before mouse/keyboard, window actions, browser clicks, and other sensitive operations, and may read/write local files. Only enable for trusted tasks.',
  'chat.permissionFullConfirmOk': 'I understand the risks, enable',
  'chat.followUps.label': 'Follow-ups',
  'chat.copy': 'Copy',
  'chat.edit': 'Edit',
  'chat.editAndRerun': 'Send',
  'chat.editEmpty': 'Content cannot be empty',
  'chat.copied': 'Copied',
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
  'common.confirm': 'Confirm',
  'common.delete': 'Delete',
  'automation.title': 'Automation',
  'automation.new': 'New Automation',
  'automation.empty': 'No automation yet. Create one to schedule tasks.',
  'automation.name': 'Name',
  'automation.goal': 'Goal',
  'automation.goalPlaceholder': 'Describe the task in natural language…',
  'automation.schedule': 'Schedule',
  'automation.confirmEnable': 'Automation may invoke real desktop tools. Enable?',
  'automation.edit': 'Edit Automation',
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
  'automation.history': 'History',
  'automation.historyEmpty': 'No run history yet',
  'automation.historyBack': 'Back to list',
  'automation.runCount': '{n} runs',
  'automation.openFail': 'Failed to open session',
  'automation.deleteFail': 'Delete failed',
  'automation.deleteSuccess': 'Deleted',
  'automation.statusOk': 'OK',
  'automation.statusFail': 'Failed',
  'automation.statusCancelled': 'Cancelled',
  'automation.statusRunning': 'Running',
  'automation.never': 'Never',
  'automation.saveFail': 'Save failed',
  'automation.enableFail': 'Enable failed (goal required)',
  'skills.title': 'Skills',
  'skills.empty': 'No installed skills',
  'skills.uninstall': 'Uninstall',
  'skills.uninstallConfirm': 'Uninstall this skill?',
  'skills.loadError': 'Failed to load',
  'skills.uninstallSuccess': 'Uninstalled',
  'skills.uninstallError': 'Uninstall failed',
  'skills.toggle': 'Enable/disable',
  'skills.toggleError': 'Failed to toggle',
  'skills.enabled': 'Enabled',
  'skills.disabled': 'Disabled',
  'skills.create': 'Create skill',
  'skills.createTemplate': 'Help me create a skill: ',
  'nav.plugins': 'Plugins',
  'plugins.title': 'Plugins',
  'plugins.empty': 'No plugins yet',
  'plugins.emptyHint': 'In a task, tell 发条 what to build and where it should sit',
  'plugins.authorHint': 'Ask 发条 in a task to make a plugin',
  'plugins.uninstall': 'Uninstall',
  'plugins.uninstallConfirm': 'Uninstall this plugin?',
  'plugins.uninstallSuccess': 'Uninstalled',
  'plugins.uninstallError': 'Uninstall failed',
  'plugins.removeFactory': 'Remove built-in plugin',
  'plugins.removeFactoryConfirm': 'This action is irreversible and will delete the built-in plugin and its data. Delete?',
  'plugins.toggle': 'Enable/disable',
  'plugins.toggleError': 'Toggle failed',
  'plugins.loadError': 'Failed to load plugins',
  'plugins.manifestInvalid': 'Bad manifest',
  'plugins.uiError': 'UI error',
  'plugins.enabled': 'Enabled',
  'plugins.disabled': 'Disabled',
  'plugins.create': 'Create plugin',
  'plugins.paneStealConfirm': 'Enabling may take over a pane. Factory disable keeps disk data. Continue?',
  'plugins.factoryGroup': 'Built-in',
  'common.ok': 'OK',
  'plugins.createTemplate': 'Help me make a plugin: ',
  'plugins.configTitle': 'Plugin settings',
  'plugins.configEmpty': 'This plugin has no settings to fill in',
  'plugins.configSave': 'Save',
  'plugins.configSaved': 'Saved',
  'plugins.configSaveError': 'Save failed',
  'plugins.configLoadError': 'Failed to load settings',
  'plugins.configBack': 'Back',
  'plugins.configRequired': 'This field is required',
  'plugins.pin.section': 'Show in',
  'plugins.pin.nav': 'Sidebar',
  'plugins.pin.settingsTab': 'Settings tab',
  'plugins.pin.at': 'Composer left',
  'plugins.pin.saveError': 'Save failed',
  'workshop.tab': 'Workshop',
  'workshop.installedTab': 'Installed',
  'workshop.steamOffline': 'Steam is not running',
  'workshop.archUnsupported':
    'Running native ARM64 Electron — Workshop requires x64. Restart via pnpm dev:desktop (x64 Electron already cached).',
  'workshop.uploadArchUnsupported':
    'Running native ARM64 Electron — Workshop requires x64. Restart via pnpm dev:desktop (x64 Electron already cached).',
  'workshop.empty': 'No workshop items',
  'workshop.subscribe': 'Subscribe',
  'workshop.subscribing': 'Subscribing…',
  'workshop.subscribed': 'Subscribed',
  'workshop.unsubscribe': 'Unsubscribe',
  'workshop.unsubscribing': 'Unsubscribing…',
  'workshop.unsubscribed': 'Unsubscribed',
  'workshop.unsubscribeError': 'Unsubscribe failed',
  'workshop.install': 'Install',
  'workshop.installing': 'Installing…',
  'workshop.installed': 'Installed',
  'workshop.reinstall': 'Reinstall',
  'workshop.error': 'Install failed',
  'workshop.loadError': 'Failed to load workshop',
  'workshop.upload': 'Upload to Workshop',
  'workshop.uploadTitle': 'Upload to Steam Workshop',
  'workshop.uploadTag': 'Workshop tag',
  'workshop.tagSkill': 'Skill',
  'workshop.tagPlugin': 'Plugin',
  'workshop.uploading': 'Uploading…',
  'workshop.uploadSuccess': 'Uploaded to Workshop',
  'workshop.uploadUpdated': 'Updated in Workshop',
  'workshop.updateTitle': 'Update in Workshop',
  'workshop.notOwner': 'You can only update your own Workshop items',
  'workshop.legalAgreement': 'Accept the Steam Workshop legal agreement first',
  'workshop.uploadError': 'Upload failed',
  'workshop.uploadOffline': 'Steam is not running',
  'workshop.pickItem': 'Choose an item to upload',
  'workshop.noItems': 'Nothing to upload',
  'workshop.titleField': 'Title',
  'workshop.descField': 'Description',
  'workshop.changeNote': 'Change note',
  'workshop.changeNoteHint': 'Optional — default is filled automatically',
  'workshop.visibility': 'Visibility',
  'workshop.visPublic': 'Public',
  'workshop.visFriends': 'Friends only',
  'workshop.visPrivate': 'Private',
  'workshop.extraTags': 'Tags',
  'workshop.extraTagsHint': 'Comma-separated, optional',
  'workshop.preview': 'Preview image',
  'workshop.previewPick': 'Choose image',
  'workshop.previewInvalid': 'Preview must be jpg / png / gif',
  'workshop.agreementBanner': 'Accept the Steam Workshop Legal Agreement before uploading',
  'workshop.agreementAction': 'Open Agreement',
  'workshop.agreementHint': 'Opened in the embedded browser — click Agree, then retry',
  'workshop.agreementOpenFailed': 'Failed to open the agreement page',
  'nav.knowledge': 'Knowledge',
  'kb.title': 'Knowledge Bases',
  'kb.empty': 'No knowledge bases yet — create one below',
  'kb.create': 'New KB',
  'kb.createPlaceholder': 'KB name',
  'kb.nameRequired': 'Name required',
  'kb.deleteConfirmTitle': 'Delete KB',
  'kb.deleteConfirmBody': 'Delete KB 「{name}」? Indexed files become unsearchable.',
  'kb.deleteFile': 'Delete file',
  'kb.deleteFileConfirmTitle': 'Delete file',
  'kb.deleteFileConfirmBody': 'Delete file "{name}"? Its content will no longer be searchable.',
  'kb.files': 'Files',
  'kb.noFiles': 'No files',
  'kb.statusPending': 'pending',
  'kb.statusDone': 'indexed',
  'kb.statusError': 'failed',
  'kb.serviceStatus': 'Service',
  'kb.serviceLoading': 'Loading models',
  'kb.serviceIdle': 'idle',
  'kb.serviceBooting': 'starting',
  'kb.serviceReady': 'ready',
  'kb.serviceFailed': 'failed',
  'kb.upload': 'Upload files',
  'kb.uploading': 'uploading',
  'kb.parsing': 'parsing',
  'kb.uploadDone': 'indexed',
  'kb.uploadFailed': 'failed',
  'kb.uploadHint':
    'Supports txt/md/pdf/docx/pptx/xlsx/csv/html/json/yaml/epub/rtf/msg/ipynb/images/audio, ≤5MB each',
  'kb.back': 'Back',
  'kb.save': 'Save',
  'kb.saveSuccess': 'Saved',
  'kb.rename': 'Rename',
  'kb.renamePlaceholder': 'KB name',
  'kb.unsavedTitle': 'Discard unsaved changes?',
  'kb.unsavedBody': 'Added or removed files are not indexed yet. Leaving discards the draft.',
  'kb.draftAdded': 'unsaved',
  'kb.commitFailed': 'Save failed',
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
  'settings.evolution.desc': 'Let Fatiao self-evolve from each run by evolving prompts, skills, and subagents.',
  'settings.evolution.selfImprove': 'Self-evolve',
  'settings.evolution.empty': 'No evolution records yet',
  'settings.evolution.loadError': 'Failed to load evolution records',
  'settings.evolution.statPrompt': 'Prompts',
  'settings.evolution.statSkill': 'Skills',
  'settings.evolution.statSubagent': 'Assistants',
  'settings.evolution.statTotalRefinements': 'Total evolutions',
  'settings.evolution.tabs.prompt': 'Prompts',
  'settings.evolution.tabs.skill': 'Skills',
  'settings.evolution.tabs.subagent': 'Assistants',
  'settings.evolution.sectionCurrent': 'Current distillations',
  'settings.evolution.sectionHistory': 'Evolution history',
  'settings.evolution.emptyEntries': 'No distillations yet',
  'settings.evolution.remove': 'Delete',
  'settings.evolution.removeConfirm': 'Delete this entry?',
  'settings.evolution.removeSuccess': 'Deleted',
  'settings.evolution.removeError': 'Failed to delete',
  'settings.evolution.rollback': 'Rollback',
  'settings.evolution.rollbackConfirm': 'Rollback this evolution?',
  'settings.evolution.rollbackSuccess': 'Rolled back',
  'settings.evolution.rollbackError': 'Rollback failed',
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
  'settings.model.custom.modeDefault': 'Default',
  'settings.model.custom.modeCustom': 'Custom',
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
  'settings.model.oauthWaitingTitle': 'Complete login in your browser, or paste the authorization code / redirect URL here:',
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
  'settings.tabEvolution': 'Evolution',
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
  'approval.expiresIn': 'Expires in {seconds}s',
  'approval.expired': 'Approval request expired.',
  'approval.requestedMode': 'Requested mode',
  'approval.modeReadOnly': 'Read-only',
  'approval.modeWorkspaceWrite': 'Workspace write',
  'approval.modeDangerFullAccess': 'Full access',
  'approval.modeDefault': 'Default',
  'approval.modeFull': 'Full',
  'approval.policyMode': 'Approval policy',
  'approval.policyAsk': 'Ask',
  'approval.policyNever': 'Auto-reject',
  'todo.heading': 'Todos',
  'todo.collapse': 'Collapse todos',
  'todo.expand': 'Expand todos',
  'todo.more': '+{n} more',
  'subagent.heading': 'Assistants',
  'subagent.collapse': 'Collapse assistants',
  'subagent.expand': 'Expand assistants',
  'subagent.err.stopped': 'Stopped',
  'subagent.err.sessionDeleted': 'Session deleted',
  'subagent.err.superseded': 'Replaced by a newer run',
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

const overlay = new Map<string, Map<string, string>>()
let localeVersion = 0
const localeListeners = new Set<() => void>()

function bumpLocales(): void {
  localeVersion++
  for (const cb of localeListeners) cb()
}

export function registerLocaleStrings(locale: string, entries: Record<string, string>): void {
  let m = overlay.get(locale)
  if (!m) {
    m = new Map<string, string>()
    overlay.set(locale, m)
  }
  for (const [k, v] of Object.entries(entries)) m.set(k, v)
  bumpLocales()
}

export function localeDisplayName(code: string): string {
  if (code === 'zh') return zh['settings.langZh']
  if (code === 'en') return en['settings.langEn']
  const o = overlay.get(code)?.get('settings.langZh')
  return typeof o === 'string' && o ? o : code
}

export function resetLocaleOverlays(locales?: string[]): void {
  if (locales && locales.length) {
    for (const l of locales) overlay.delete(l)
  } else {
    overlay.clear()
  }
  bumpLocales()
}

export function listLocales(): string[] {
  const set = new Set<string>(['zh', 'en'])
  for (const l of overlay.keys()) set.add(l)
  return Array.from(set)
}

export function subscribeLocales(cb: () => void): () => void {
  localeListeners.add(cb)
  return () => {
    localeListeners.delete(cb)
  }
}

export function t(
  locale: string,
  key: string,
  vars?: Record<string, string | number>,
): string {
  let str: string | undefined = overlay.get(locale)?.get(key)
  if (str === undefined) str = overlay.get('zh')?.get(key)
  // Locale-matched overlay lookup: consult the requested locale's BASE dict
  // before any cross-locale (en-only plugin) overlay, so an en-only overlay can
  // never beat the built-in zh base dict for zh users.
  const base = (locale === 'zh' ? zh : en) as Record<string, string>
  if (str === undefined && key in base) str = base[key]
  if (str === undefined) str = overlay.get('en')?.get(key)
  if (str === undefined) str = base[key]
  if (str === undefined) return key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      str = str.replace(`{${k}}`, String(v))
    }
  }
  return str
}
