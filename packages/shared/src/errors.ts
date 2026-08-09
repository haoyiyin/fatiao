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
  SEARCH_PROVIDER: 'E_SEARCH_PROVIDER',
  SEARCH_RATE_LIMIT: 'E_SEARCH_RATE_LIMIT',
  ARTIFACT_NOT_FOUND: 'E_ARTIFACT_NOT_FOUND',
  ARTIFACT_EXPORT_FAILED: 'E_ARTIFACT_EXPORT_FAILED',
  ARTIFACT_INVALID_CONTENT: 'E_ARTIFACT_INVALID_CONTENT',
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
  E_SEARCH_PROVIDER: '搜索服务暂时不可用。',
  E_SEARCH_RATE_LIMIT: '搜索请求过于频繁，请稍后再试。',
  E_ARTIFACT_NOT_FOUND: '产物不存在或已被删除。',
  E_ARTIFACT_EXPORT_FAILED: '导出失败。',
  E_ARTIFACT_INVALID_CONTENT: '产物内容无效。',
}
