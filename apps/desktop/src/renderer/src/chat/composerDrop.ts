export const DROP_FILE_MAX = 10
export const DROP_FILE_BYTES_MAX = 50 * 1024 * 1024

export type DroppedFile = { name: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }

export function collectDroppedFiles(
  dataTransferLike: { files?: ArrayLike<DroppedFile> | Iterable<DroppedFile> | null },
  maxCount = DROP_FILE_MAX,
  maxBytes = DROP_FILE_BYTES_MAX,
): { accepted: DroppedFile[]; rejectedOversize: DroppedFile[]; rejectedCount: number } {
  const files = Array.from(dataTransferLike.files ?? [])
  const accepted: DroppedFile[] = []
  const rejectedOversize: DroppedFile[] = []
  for (const file of files) {
    if (file.size > maxBytes) rejectedOversize.push(file)
    else if (accepted.length < maxCount) accepted.push(file)
  }
  return { accepted, rejectedOversize, rejectedCount: files.length - accepted.length - rejectedOversize.length }
}
