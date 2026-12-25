import type { Message, Artifact } from '../types/session'
export const DISPLAY_MESSAGE_CAP = 200
// Disk SoR is the transcripts transcript; localStorage is display cache only.
// capForDisplay trims memory view, not disk. See storage.ts.
export interface TranscriptMessage { id: string; role: 'user' | 'assistant'; content: string; createdAt: number; thinking?: string; thinkingCollapsed?: boolean }
/** Content-aware: true when local is missing any transcript chat id, or transcript head/tail absent in local. Count alone not enough (cap trims tail, not content). */
export function needsTranscriptRehydrate(localMessages: Message[] | number, transcriptOrCount: TranscriptMessage[] | Message[] | number): boolean {
  // Back-compat: old call site passed counts (number, number). Keep it working.
  if (typeof localMessages === 'number' && typeof transcriptOrCount === 'number') {
    if (transcriptOrCount === 0) return false
    if (localMessages === 0 && transcriptOrCount > 0) return true
    return transcriptOrCount > localMessages
  }
  const local = Array.isArray(localMessages) ? localMessages : []
  const transcript: TranscriptMessage[] = Array.isArray(transcriptOrCount) ? transcriptOrCount as TranscriptMessage[] : []
  if (!transcript.length) return false
  if (!local.length) return true
  // transcript longer -> definitely missing
  const localChat = local.filter(m=>m&&typeof m==='object'&&(m as any).role==='user'||(m as any).role==='assistant')
  if (transcript.length > localChat.length) return true
  const localIds = new Set(localChat.map(m=>String((m as any).id)))
  // any transcript id absent -> need rehydrate (covers head/tail/both trimmed)
  for (const t of transcript) { const id=String((t as any).id??''); if(id && !localIds.has(id)) return true }
  // Fallback when ids not comparable (transcript used synthetic hist-* ids): check head/tail content divergence at same length
  // If counts equal and all ids overlap but first/last content differs -> cap trimmed different window -> rehydrate
  if (localChat.length === transcript.length) {
    const firstLocal = String((localChat[0] as any).content??'').slice(0,120)
    const firstT = String((transcript[0] as any).content??'').slice(0,120)
    const lastLocal = String((localChat[localChat.length-1] as any).content??'').slice(0,120)
    const lastT = String((transcript[transcript.length-1] as any).content??'').slice(0,120)
    if (firstLocal !== firstT || lastLocal !== lastT) return true
  }
  return false
}
export function transcriptToMessages(transcript: TranscriptMessage[]): Message[] { if (!Array.isArray(transcript) || transcript.length===0) return []; const out: Message[]=[]; for(const t of transcript){ if(!t||typeof t!=="object") continue; const role=(t as any).role; if(role!=="user"&&role!=="assistant") continue; const id=typeof (t as any).id==="string"?(t as any).id:"hist-"+out.length; const content=typeof (t as any).content==="string"?(t as any).content:""; const createdAt=typeof (t as any).createdAt==="number"?(t as any).createdAt:Date.now(); const thinking=typeof (t as any).thinking==="string"?(t as any).thinking:undefined; const thinkingCollapsed=typeof (t as any).thinkingCollapsed==="boolean"?(t as any).thinkingCollapsed: thinking!==undefined?true:undefined; out.push({id, role, content, createdAt, ...(thinking!==undefined?{thinking}:{}), ...(thinkingCollapsed!==undefined?{thinkingCollapsed}:{})}) } return out }
export function capForDisplay<T>(arr: T[], cap=DISPLAY_MESSAGE_CAP): T[] { if(!Array.isArray(arr)) return arr as T[]; return arr.length>cap?arr.slice(-cap):arr }
/** Merge: local fields win (attachments/artifactIds/etc), missing transcript ids inserted, sorted by createdAt. Non-chat rows always kept. */
export function mergeForRehydrate(localMessages: Message[], transcriptMessages: Message[]): Message[] {
  const local = Array.isArray(localMessages)?localMessages:[]
  const hyd = Array.isArray(transcriptMessages)?transcriptMessages:[]
  // index local by id
  const byId = new Map<string, Message>()
  for(const m of local){ if(m&&typeof m==='object'&&typeof (m as any).id==='string') byId.set(String((m as any).id), m as Message) }
  const out: Message[] = []
  const seen = new Set<string>()
  // keep all local rows first (preserves rich fields)
  for(const m of local){ const id=String((m as any)?.id??''); if(id) seen.add(id); out.push(m as Message) }
  // add missing transcript rows (dedup by id, fallback by createdAt+role+content prefix)
  const localSigs = new Set(local.map(m=>`${(m as any).role}:${(m as any).createdAt}:${String((m as any).content??'').slice(0,80)}`))
  for(const h of hyd as Message[]){
    const id=String((h as any).id??'')
    if(id && seen.has(id)) continue
    const sig=`${(h as any).role}:${(h as any).createdAt}:${String((h as any).content??'').slice(0,80)}`
    if(localSigs.has(sig)) continue
    seen.add(id); localSigs.add(sig)
    out.push(h as Message)
  }
  out.sort((a,b)=>(a.createdAt??0)-(b.createdAt??0))
  return out
}
/** Dedup artifact ids: first-occurrence order kept, repeats/blank ids dropped. */
export function uniqueArtifactIds(ids: readonly (string | null | undefined)[] | null | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for(const raw of ids??[]){
    const id = typeof raw==='string' ? raw : ''
    if(!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}
/** Artifact ids this message renders as cards: attachments are the user-bubble cards, artifactIds the assistant ones. Differs by role on purpose; the other field is never a second card. */
export function mergeArtifactIntoSessions<T extends { id: string; artifacts: Artifact[] }>(
  sessions: T[], sessionId: string, artifact: Artifact,
): T[] {
  const index = sessions.findIndex((session) => session.id === sessionId)
  if (index < 0) return sessions
  const session = sessions[index]
  const artifactIndex = session.artifacts.findIndex((item) => item.id === artifact.id)
  const artifacts = session.artifacts.slice()
  if (artifactIndex < 0) artifacts.push(artifact)
  else artifacts[artifactIndex] = artifact
  const next = sessions.slice()
  next[index] = { ...session, artifacts }
  return next
}

export function messageCardIds(m: Message | undefined | null): string[] {
  if((m as any)?.role === 'user'){
    const atts = ((m as any).attachments ?? []) as { artifactId?: string | null }[]
    return uniqueArtifactIds((Array.isArray(atts)?atts:[]).map(a => a?.artifactId))
  }
  if((m as any)?.role === 'assistant') return uniqueArtifactIds((m as any).artifactIds)
  return []
}
/**
 * True when an artifact card was produced by a user upload (channel/desktop
 * attachment staged under `uploads/`). These belong to the user bubble's
 * attachment row, never to an assistant message — even before the matching
 * user attachment row carries the artifactId.
 */
export function isUserUploadArtifact(artifact: unknown): boolean {
  if (!artifact || typeof artifact !== 'object') return false
  const a = artifact as {
    sourcePath?: unknown
    path?: unknown
    content?: { path?: unknown; relPath?: unknown } | null
  }
  const sourcePath = typeof a.sourcePath === 'string' ? a.sourcePath.trim() : ''
  if (/^uploads[\\/]/i.test(sourcePath)) return true
  const candidates = [a.path, a.content?.path, a.content?.relPath]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /(?:^|[\\/])uploads[\\/]/i.test(candidate)) return true
  }
  return false
}
/** Best-effort: attach orphan artifacts to nearest preceding assistant message. Heuristic only — not SoR. */
export function attachArtifactsHeuristic(messages: Message[], artifacts: Artifact[]): Message[] {
  if(!Array.isArray(artifacts)||!artifacts.length) return messages
  const bound = new Set<string>()
  for(const m of messages){
    // User uploads live on attachments[].artifactId; assistant deliverables on
    // artifactIds. Seed both so an already-referenced upload is never orphaned
    // onto a nearby assistant message on rehydrate / bot switch.
    for(const id of messageCardIds(m)) bound.add(String(id))
    for(const id of (m as any).artifactIds??[]) bound.add(String(id))
  }
  // Collect: bound is updated as we go, so the same id listed twice (or already
  // carried by the target message) is attached at most once.
  const orphans: Artifact[] = []
  for(const a of artifacts){
    if(!a || typeof (a as any).id!=='string') continue
    if(isUserUploadArtifact(a)) continue
    const id = String((a as any).id)
    if(bound.has(id)) continue
    bound.add(id)
    orphans.push(a)
  }
  if(!orphans.length) return messages
  // sort assistants by createdAt
  const assistants = messages.filter(m=>m.role==='assistant').sort((a,b)=>(a.createdAt??0)-(b.createdAt??0))
  if(!assistants.length) return messages
  const byId = new Map(messages.map(m=>[String(m.id), m] as const))
  // For each orphan, attach to nearest assistant with createdAt <= artifact.createdAt, else last assistant
  for(const art of orphans){
    const ac = (art as any).createdAt ?? 0
    let target: Message | undefined
    for(let i=assistants.length-1;i>=0;i--){ if((assistants[i].createdAt??0) <= ac){ target=assistants[i]; break } }
    if(!target) target=assistants[assistants.length-1]
    const orig = byId.get(String(target.id))!
    const idx = messages.indexOf(orig)
    const ids = uniqueArtifactIds([...(orig.artifactIds??[]), String((art as any).id)])
    messages[idx] = { ...orig, artifactIds: ids }
    // update assistants ref as well
    const ai = assistants.indexOf(orig); if(ai>=0) assistants[ai]=messages[idx]
    byId.set(String(target.id), messages[idx])
  }
  return messages
}
