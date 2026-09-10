export function mergeDraftAndFiles(draftAdds, files) {
  const claimed = new Set()
  const items = []
  for (const d of draftAdds) {
    let match = null
    for (const f of files) {
      if (!claimed.has(f.id) && f.name === d.name && f.size === d.size) { match = f; break }
    }
    if (match && (d.phase === 'uploading' || match.status === 'pending')) {
      claimed.add(match.id)
      items.push({ kind: 'file', file: match, key: d.pickId })
    } else {
      items.push({ kind: 'draft', draft: d, key: d.pickId })
    }
  }
  for (const f of files) {
    if (!claimed.has(f.id)) items.push({ kind: 'file', file: f, key: f.id })
  }
  return items
}
// ponytail: skip pickId->fileId map in backend; add when two same-name same-size files in one save claim the wrong row. Helper claims first unmatched file.
