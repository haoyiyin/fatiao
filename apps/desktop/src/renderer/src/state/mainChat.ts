/**
 * 主 chat（Fatiao）常量与 id 工具 — spec §2.1 / §3 A1。
 *
 * 产品决定（spec §0）：侧栏第一项就是「主 chat」，它是**一个固定 id 的会话**，
 * 上下文永久累积，开机永远落在它上面，不可删除、也不出现在会话列表里。
 * 所以这里只提供 id / 标题 / 判定，不带任何状态与副作用（本模块必须保持纯）。
 *
 * `MAIN_CHAT_ID` 要能直接进宿主会话面：`assertSafeSessionId`
 * （apps/desktop/src/main/session/paths.ts:52）拒绝 `/`、`\`、`..`、空串与 >128
 * 字符，`state/mainChatBoot.selfcheck.mjs` 用真函数钉住这条前提。
 */
export const MAIN_CHAT_ID = 'main'
export const MAIN_CHAT_TITLE = 'Fatiao'

/** 判定一个会话 id 是否主 chat。null/undefined（hero、未选中）一律 false。 */
export function isMainChat(id: string | null | undefined): boolean {
  return id === MAIN_CHAT_ID
}

/**
 * 新建独立上下文会话用的 id。实现就是原来 `SessionContext.tsx` 里的 `uuid()`
 * （`crypto.randomUUID`，环境不给就退到 `Date.now()+Math.random`）— 搬到这里，
 * `SessionContext` 反过来 import 它，全仓不留第二份。
 */
export function newSessionId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `${Date.now()}-${Math.random()}`
}
