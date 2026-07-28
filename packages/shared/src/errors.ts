export const FatiaoErrorCode = {
  UIPI: 'E_UIPI',
  NEED_HELPER: 'E_NEED_HELPER',
  HELPER_DENIED: 'E_HELPER_DENIED',
  HELPER_UNAVAILABLE: 'E_HELPER_UNAVAILABLE',
  ACCESS_DENIED: 'E_ACCESS_DENIED',
  BIND_DX: 'E_BIND_DX',
} as const

export type FatiaoErrorCode = (typeof FatiaoErrorCode)[keyof typeof FatiaoErrorCode]

export const FatiaoErrorMessageZh: Record<FatiaoErrorCode, string> = {
  E_UIPI: '目标窗口权限更高，无法控制。可启动提权助手或关闭目标程序的管理员运行。',
  E_NEED_HELPER: '此操作需要管理员权限。',
  E_HELPER_DENIED: '已取消管理员授权，操作未执行。',
  E_HELPER_UNAVAILABLE: '提权助手不可用。',
  E_ACCESS_DENIED: '权限不足。',
  E_BIND_DX: '不支持 dx 绑窗模式。',
}
