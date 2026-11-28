/**
 * 主 chat（Fatiao）常量与 id 工具 — spec §2.1 / §3 A1，多 Bot 版（#249）。
 *
 * 产品决定（spec §0）：侧栏第一项就是「主 chat」，每个 Bot 各有一条**固定 id 的
 * 会话**，上下文永久累积、开机落在它上面，不可删除、也不出现在会话列表里。
 * 所以这里只提供 id / 标题 / 判定，不带任何状态与副作用（本模块必须保持纯）。
 *
 * `default` 保持历史 id `main`（`<dataRoot>/sessions/main` 一个字节不动）；自定义
 * Bot 用 `main_<botId>`。这套规则的真身在主进程
 * `apps/desktop/src/main/session/paths.ts`（renderer 不能 import main），本文件是它的
 * 镜像 —— `main/session/multiBotSession.selfcheck.mjs` 拿两个真模块逐条对拍，任何
 * 一边漂移就红。
 *
 * id 要能直接进宿主会话面：`assertSafeSessionId`
 * （apps/desktop/src/main/session/paths.ts）拒绝 `/`、`\`、`..`、空串与 >128
 * 字符；`state/mainChatBoot.selfcheck.mjs` 用真函数钉住这条前提。
 */
/**
 * 与主进程 `main/bots/types.ts#DEFAULT_BOT_ID` 同值。renderer 不 import main，故本地
 * 复制一份；`multiBotSession.selfcheck.mjs` 对拍两个真模块，值漂了会红。
 */
export const DEFAULT_BOT_ID = 'default'

export const MAIN_CHAT_ID = 'main'
export const MAIN_CHAT_TITLE = 'Fatiao'

const MAIN_CHAT_SUFFIX = /^main_([A-Za-z0-9_-]+)$/

/** `<botId>` → 它的主 chat 会话 id（`default` → `main`）。 */
export function mainChatId(botId: string = DEFAULT_BOT_ID): string {
  const safe = typeof botId === 'string' && botId ? botId : DEFAULT_BOT_ID
  return safe === DEFAULT_BOT_ID ? MAIN_CHAT_ID : `main_${safe}`
}

/** 判定一个会话 id 是否主 chat（`main` 或 `main_<botId>`）。null/undefined 一律 false。 */
export function isMainChat(id: string | null | undefined): boolean {
  if (typeof id !== 'string') return false
  return id === MAIN_CHAT_ID || MAIN_CHAT_SUFFIX.test(id)
}

/** `main` → `default`，`main_<botId>` → `<botId>`，其它 → null。 */
export function botIdFromMainChatId(id: string | null | undefined): string | null {
  if (typeof id !== 'string') return null
  if (id === MAIN_CHAT_ID) return DEFAULT_BOT_ID
  return MAIN_CHAT_SUFFIX.exec(id)?.[1] ?? null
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
