export type KBFileStatus = 'pending' | 'done' | 'error'

export interface KBFile {
  id: string
  name: string
  ext: string
  size: number
  status: KBFileStatus
  error?: string
  chunks?: number
  ingestedAt?: string
}

export interface KB {
  id: string
  name: string
  createdAt: string
  files: KBFile[]
}

export type ApiResult<T> = { ok: true; value: T } | { ok: false; message: string; fatiaoCode?: string }

export function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export const fileStatusColor: Record<KBFileStatus, string> = {
  pending: 'default',
  done: 'success',
  error: 'error',
}
