/**
 * ideasEvidence.ts — 灵感卡证据行 → 可点行（#169，纯函数）。
 *
 * 卡片上的「为什么给你」后面挂一条证据（会话 / 产物 / run / kb / plugin）。点击
 * 语义**由 kind 决定**，而且只有两种 kind 真的能跳：
 *
 *   session  → 回调（AppShell 会 session/select + 切 chat）
 *   artifact → 回调（AppShell 会 ui/selectArtifact + 切 chat）
 *   其它（run / kb / plugin / 未知 kind / 脏数据）→ **不可点**，但仍然渲染成文本行
 *
 * 三条硬约束：
 *  1. **不抛**：evidence 不是数组、元素不是对象、kind/id/label 类型全错、回调本身
 *     抛异常 —— 全部收敛成「不可点」或空数组，绝不把灵感页整页打白。
 *  2. **纯**：不 import electron、不碰 window.api、不读 Date/Math.random。
 *  3. **不猜**：未知 kind 一律不可点。宁可让用户点不动，也不能跳到一个错的上下文。
 *
 * selfcheck 在 `ideasEvidence.selfcheck.mjs`（普通 node 直接跑）。
 */

/** §1 的 evidence 形状（渲染端自带一份：渲染端不 import main）。 */
export type IdeaEvidenceKind = 'session' | 'artifact' | 'run' | 'kb' | 'plugin'

export interface IdeaEvidenceLike {
  kind?: unknown
  id?: unknown
  label?: unknown
}

/** 渲染端真正用到的动作出口。两个都是可选：没接到就只是不可点。 */
export interface IdeasEvidenceHandlers {
  onOpenSession?: (sessionId: string) => void
  onOpenArtifact?: (artifactId: string) => void
}

/** 一行证据（可直接渲染）。 */
export interface IdeaEvidenceRow {
  /** 稳定的 React key（kind + id，且同卡内不重复）。 */
  key: string
  kind: string
  id: string
  /** 展示文字（label 缺失时退到 id，再退到 kind）。 */
  label: string
  /** 能不能点。 */
  clickable: boolean
  /** 点下去做什么（不可点 ⇒ undefined）。 */
  onClick?: () => void
}

const KNOWN_KINDS: ReadonlySet<string> = new Set(['session', 'artifact', 'run', 'kb', 'plugin'])

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * 单条 evidence → 行。
 * `kind` 不在白名单 ⇒ clickable:false（**无论** id 长什么样）。
 */
export function toEvidenceRow(
  evidence: IdeaEvidenceLike | null | undefined,
  handlers: IdeasEvidenceHandlers = {},
): IdeaEvidenceRow | null {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null
  const kind = text((evidence as IdeaEvidenceLike).kind)
  const id = text((evidence as IdeaEvidenceLike).id)
  if (!kind || !id) return null
  const label = text((evidence as IdeaEvidenceLike).label) || id || kind

  const key = `${kind}:${id}`
  if (kind === 'session') {
    const cb = handlers.onOpenSession
    if (typeof cb === 'function') {
      return {
        key,
        kind,
        id,
        label,
        clickable: true,
        // 包一层 try/catch：下游回调（dispatch）抛了也不该炸掉整个列表。
        onClick: () => {
          try {
            cb(id)
          } catch {
            /* 点击失败不算错误：页面还在，用户再点一次就行 */
          }
        },
      }
    }
    return { key, kind, id, label, clickable: false }
  }
  if (kind === 'artifact') {
    const cb = handlers.onOpenArtifact
    if (typeof cb === 'function') {
      return {
        key,
        kind,
        id,
        label,
        clickable: true,
        onClick: () => {
          try {
            cb(id)
          } catch {
            /* 同上 */
          }
        },
      }
    }
    return { key, kind, id, label, clickable: false }
  }
  // run / kb / plugin / 未知 —— 没有对应的跳转目标，不可点。
  return { key, kind, id, label, clickable: false }
}

/**
 * evidence 数组 → 行数组。坏数据一律跳过；**同一 (kind,id) 只保留第一行**
 * （模板规则可能给同一条证据挂到多张卡上，同一张卡里重复只会让 key 撞车）。
 */
export function mapIdeasEvidence(
  evidence: unknown,
  handlers: IdeasEvidenceHandlers = {},
): IdeaEvidenceRow[] {
  if (!Array.isArray(evidence)) return []
  const rows: IdeaEvidenceRow[] = []
  const seen = new Set<string>()
  for (const item of evidence) {
    let row: IdeaEvidenceRow | null = null
    try {
      row = toEvidenceRow(item as IdeaEvidenceLike, handlers)
    } catch {
      row = null
    }
    if (!row) continue
    if (seen.has(row.key)) continue
    seen.add(row.key)
    rows.push(row)
  }
  return rows
}

/** `kind` 是否在白名单内（渲染端偶尔要判断要不要显示小标签）。 */
export function isKnownEvidenceKind(kind: unknown): kind is IdeaEvidenceKind {
  return typeof kind === 'string' && KNOWN_KINDS.has(kind)
}
