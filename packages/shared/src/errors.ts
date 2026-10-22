export const FatiaoErrorCode = {
  UIPI: 'E_UIPI',
  NEED_HELPER: 'E_NEED_HELPER',
  HELPER_DENIED: 'E_HELPER_DENIED',
  HELPER_UNAVAILABLE: 'E_HELPER_UNAVAILABLE',
  ACCESS_DENIED: 'E_ACCESS_DENIED',
  BIND_DX: 'E_BIND_DX',
  FETCH_NETWORK: 'E_FETCH_NETWORK',
  FETCH_SSRF: 'E_FETCH_SSRF',
  FETCH_TIMEOUT: 'E_FETCH_TIMEOUT',
  FETCH_TOO_LARGE: 'E_FETCH_TOO_LARGE',
  FETCH_BAD_URL: 'E_FETCH_BAD_URL',
  FETCH_EMPTY: 'E_FETCH_EMPTY',
  SEARCH_PROVIDER: 'E_SEARCH_PROVIDER',
  SEARCH_RATE_LIMIT: 'E_SEARCH_RATE_LIMIT',
  ARTIFACT_NOT_FOUND: 'E_ARTIFACT_NOT_FOUND',
  ARTIFACT_EXPORT_FAILED: 'E_ARTIFACT_EXPORT_FAILED',
  ARTIFACT_INVALID_CONTENT: 'E_ARTIFACT_INVALID_CONTENT',
  ARTIFACT_UNSUPPORTED_FORMAT: 'E_ARTIFACT_UNSUPPORTED_FORMAT',
  ARTIFACT_OUTPUT_TOO_LARGE: 'E_ARTIFACT_OUTPUT_TOO_LARGE',
  ARTIFACT_TIMEOUT: 'E_ARTIFACT_TIMEOUT',
  ARTIFACT_UNAVAILABLE: 'E_ARTIFACT_UNAVAILABLE',
  ARTIFACT_SHEET_SELECTION_REQUIRED: 'E_ARTIFACT_SHEET_SELECTION_REQUIRED',
  ARTIFACT_EXPORT_BUSY: 'E_ARTIFACT_EXPORT_BUSY',
  // 死码：当前无引用，下一批 Office 引擎会真正发出，勿删。
  OFFICE_ENGINE: 'E_OFFICE_ENGINE',
  OFFICE_BINARY_MISSING: 'E_OFFICE_BINARY_MISSING',
  OFFICE_UNSUPPORTED: 'E_OFFICE_UNSUPPORTED',
  SANDBOX_DENIED: 'E_SANDBOX_DENIED',
  SANDBOX_DENIED_RO: 'E_SANDBOX_DENIED_RO',
  AGENT_WORKER_NOT_READY: 'E_AGENT_WORKER_NOT_READY',
  IPC_SENDER: 'E_IPC_SENDER',
  KB_SIDECAR_UNREACHABLE: 'E_KB_SIDECAR_UNREACHABLE',
  KB_TIMEOUT: 'E_KB_TIMEOUT',
  KB_BOOTSTRAP_FAILED: 'E_KB_BOOTSTRAP_FAILED',
  KB_PYTHON_NOT_FOUND: 'E_KB_PYTHON_NOT_FOUND',
  KB_PARSE_FAILED: 'E_KB_PARSE_FAILED',
  KB_UNSUPPORTED_FORMAT: 'E_KB_UNSUPPORTED_FORMAT',
  KB_TESSERACT_FAILED: 'E_KB_TESSERACT_FAILED',
  KB_AUDIO_UNAVAILABLE: 'E_KB_AUDIO_UNAVAILABLE',
  KB_EMBED_NOT_READY: 'E_KB_EMBED_NOT_READY',
  KB_NOT_FOUND: 'E_KB_NOT_FOUND',
  KB_DUPLICATE_NAME: 'E_KB_DUPLICATE_NAME',
  KB_NOT_INGESTED: 'E_KB_NOT_INGESTED',
  PLUGIN_NEEDS_MANIFEST: 'E_PLUGIN_NEEDS_MANIFEST',
  PLUGIN_DISABLED: 'E_PLUGIN_DISABLED',
  PLUGIN_PANE_TAKEN: 'E_PLUGIN_PANE_TAKEN',
  PLUGIN_RESERVED_SLUG: 'E_PLUGIN_RESERVED_SLUG',
  PLUGIN_ASSET_NOT_FOUND: 'E_PLUGIN_ASSET_NOT_FOUND',
  PLUGIN_ASSET_DENIED: 'E_PLUGIN_ASSET_DENIED',
  PLUGIN_ASSET_BAD_NAME: 'E_PLUGIN_ASSET_BAD_NAME',
  PLUGIN_ASSET_TOO_LARGE: 'E_PLUGIN_ASSET_TOO_LARGE',
  MOUNT_UNKNOWN: 'E_MOUNT_UNKNOWN',
  SCHEDULE_DENIED: 'E_SCHEDULE_DENIED',
  STEAM_HELPER_MISSING: 'E_STEAM_HELPER_MISSING',
  STEAM_HELPER_CRASHED: 'E_STEAM_HELPER_CRASHED',
  STEAM_HELPER_TIMEOUT: 'E_STEAM_HELPER_TIMEOUT',
  STEAM_X64_DOWNLOAD_FAILED: 'E_STEAM_X64_DOWNLOAD_FAILED',
} as const

export type FatiaoErrorCode = (typeof FatiaoErrorCode)[keyof typeof FatiaoErrorCode]

export const FatiaoErrorMessageZh: Record<FatiaoErrorCode, string> = {
  E_UIPI: '目标窗口权限更高，无法控制。可启动提权助手或关闭目标程序的管理员运行。',
  E_NEED_HELPER: '此操作需要管理员权限。',
  E_HELPER_DENIED: '已取消管理员授权，操作未执行。',
  E_HELPER_UNAVAILABLE: '提权助手不可用。',
  E_ACCESS_DENIED: '权限不足。',
  E_BIND_DX: '不支持 dx 绑窗模式。',
  E_FETCH_NETWORK: '网络请求失败。',
  E_FETCH_SSRF: '禁止访问内网地址。',
  E_FETCH_TIMEOUT: '请求超时。',
  E_FETCH_TOO_LARGE: '响应内容过大。',
  E_FETCH_BAD_URL: 'URL 格式错误或不允许。',
  E_FETCH_EMPTY: '抓取成功但正文为空（反爬 / 登录墙 / 纯 JS 页面）。',
  E_SEARCH_PROVIDER: '搜索服务暂时不可用。',
  E_SEARCH_RATE_LIMIT: '搜索请求过于频繁，请稍后再试。',
  E_ARTIFACT_NOT_FOUND: '产物不存在或已被删除。',
  E_ARTIFACT_EXPORT_FAILED: '导出失败。',
  E_ARTIFACT_INVALID_CONTENT: '产物内容无效。',
  E_ARTIFACT_UNSUPPORTED_FORMAT: '不支持该导出格式。',
  E_ARTIFACT_OUTPUT_TOO_LARGE: '内容过大，无法完成。',
  E_ARTIFACT_TIMEOUT: '导出超时，请重试或改用其他格式。',
  E_ARTIFACT_UNAVAILABLE: '产物功能暂不可用。',
  E_ARTIFACT_SHEET_SELECTION_REQUIRED: '该表格含多张工作表，请先选择要导出的一张。',
  // 忙 = 本次导出根本没开始（另一个导出对话框还开着），所以这句里**不能**出现「取消」：
  // 旧文案「导出已取消：该窗口已有导出对话框。」把拒绝说成了取消，正是 issue #154 报的 bug。
  E_ARTIFACT_EXPORT_BUSY: '该窗口已有导出对话框，请先完成或关闭它。',
  E_OFFICE_ENGINE: 'Office 引擎执行失败。',
  E_OFFICE_BINARY_MISSING: 'Office 引擎未安装。',
  E_OFFICE_UNSUPPORTED: '不支持的 Office 文件。',
  E_SANDBOX_DENIED: '此操作超出当前沙箱权限，已拒绝。',
  E_SANDBOX_DENIED_RO: '只读沙箱禁止写入操作。',
  E_AGENT_WORKER_NOT_READY: '后台执行器未在硬上限内就绪，本次运行已中止。',
  E_IPC_SENDER: '拒绝：IPC 发送方不是主窗口',
  E_KB_SIDECAR_UNREACHABLE: '知识库服务不可用',
  E_KB_TIMEOUT: '知识库服务响应超时',
  E_KB_BOOTSTRAP_FAILED: '知识库服务启动失败',
  E_KB_PYTHON_NOT_FOUND: '未找到 Python 3.12，无法启动知识库服务',
  E_KB_PARSE_FAILED: '文件解析失败',
  E_KB_UNSUPPORTED_FORMAT: '不支持的文件格式',
  E_KB_TESSERACT_FAILED: 'OCR 组件不可用',
  E_KB_AUDIO_UNAVAILABLE: '音频转写不可用',
  E_KB_EMBED_NOT_READY: '向量模型未就绪',
  E_KB_NOT_INGESTED: '知识库尚未入库文档',
  E_KB_NOT_FOUND: '知识库不存在',
  E_KB_DUPLICATE_NAME: '知识库名称已存在',
  E_PLUGIN_NEEDS_MANIFEST: '插件缺少 plugin.json（api:2）。旧版仅 PLUGIN.md 的包无法加载，请补清单后重新上传。',
  E_PLUGIN_DISABLED: '该能力所属出厂插件已关闭。',
  E_PLUGIN_PANE_TAKEN: '该面板已被其他插件占用。',
  E_PLUGIN_RESERVED_SLUG: '出厂插件 id 不可被市场/导入覆盖。',
  E_PLUGIN_ASSET_NOT_FOUND: '资源不存在',
  E_PLUGIN_ASSET_DENIED: '插件未启用或禁止访问该资源',
  E_PLUGIN_ASSET_BAD_NAME: '缓存文件名非法',
  E_PLUGIN_ASSET_TOO_LARGE: '资源/缓存超出大小限制',
  E_MOUNT_UNKNOWN: '未知的挂载类型',
  E_SCHEDULE_DENIED: '计划能力未启用或插件未授权',
  E_STEAM_HELPER_MISSING: 'Steam 辅助进程缺失（helper 二进制或脚本未找到）',
  E_STEAM_HELPER_CRASHED: 'Steam 辅助进程崩溃或超时',
  E_STEAM_HELPER_TIMEOUT: 'Steam 辅助进程响应超时',
  E_STEAM_X64_DOWNLOAD_FAILED: 'x64 Electron 下载失败',
}

/**
 * 带错误码的 Error。错误码要能穿过「导出/导入链路里 catch 后重新包装」的边界：
 * 直接 Object.assign 到 Error 上会散落在每个 throw 站点（重复且易漏），这里收成一个构造函数。
 */
export function fatiaoCodedError(message: string, code: FatiaoErrorCode): Error {
  const err = new Error(message) as Error & { fatiaoCode?: FatiaoErrorCode }
  err.fatiaoCode = code
  return err
}

/**
 * 读取错误自带的 fatiaoCode，**只接受闭集内的码**（不盲目信任 throw 站点的字符串）。
 * 拿不到合法码时返回 undefined，调用方再退回默认码。
 */
export function fatiaoCodeOf(err: unknown): FatiaoErrorCode | undefined {
  const code = (err as { fatiaoCode?: unknown } | null | undefined)?.fatiaoCode
  return typeof code === 'string' && code in FatiaoErrorMessageZh ? (code as FatiaoErrorCode) : undefined
}
