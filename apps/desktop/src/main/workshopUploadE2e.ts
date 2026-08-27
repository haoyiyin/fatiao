/**
 * Headless Steam Workshop upload harness.
 * Run under x64 Electron with the bundled CJS entry (apps/desktop/out/workshopUploadE2e.cjs):
 *   <electron or main> workshopUploadE2e.cjs <payload.json> [slugFilter]
 * Payload: { items: [{ kind: 'skill'|'plugin', slug, title?, description?, extraTags?[] }] }
 * Prints one JSON line per published item to stdout: { slug, ok, itemId?, created?, error? }.
 * For each item publishWorkshopItem runs under app.whenReady() serially (3000ms apart).
 */
import { app } from 'electron'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { publishWorkshopItem } from './workshop/workshopPublish'

type PayloadItem = {
  kind: 'skill' | 'plugin'
  slug: string
  title?: string
  description?: string
  extraTags?: string[]
}

type Payload = { items: PayloadItem[] }

function fail(msg: string): never {
  console.error(`workshopUploadE2e: ${msg}`)
  process.exit(2)
}

function loadPayload(file: string): Payload {
  if (!existsSync(file)) fail(`payload file not found: ${file}`)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf-8'))
  } catch (e) {
    fail(`payload JSON parse error: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('payload must be an object like { items: [...] }')
  }
  const items = (raw as { items?: unknown }).items
  if (!Array.isArray(items)) fail('payload.items must be an array')
  const parsed: PayloadItem[] = []
  for (const it of items) {
    const o = it as { kind?: unknown; slug?: unknown; title?: unknown; description?: unknown; extraTags?: unknown }
    if (!o || typeof o !== 'object') continue
    if (o.kind !== 'skill' && o.kind !== 'plugin') continue
    if (typeof o.slug !== 'string' || o.slug.length === 0) continue
    const item: PayloadItem = { kind: o.kind, slug: o.slug }
    if (typeof o.title === 'string') item.title = o.title
    if (typeof o.description === 'string') item.description = o.description
    if (Array.isArray(o.extraTags) && o.extraTags.every((t) => typeof t === 'string')) {
      item.extraTags = o.extraTags as string[]
    }
    parsed.push(item)
  }
  return { items: parsed }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

app.whenReady().then(async () => {
  const payloadFile = process.argv[2]
  if (!payloadFile) fail('missing payload path (argv[2]), usage: workshopUploadE2e.cjs <payload.json> [slugFilter]')
  const slugFilter = process.argv[3]
  const dataRoot = process.env.FATIAO_DATA_ROOT || join(process.env.APPDATA!, 'Fatiao')

  const items = loadPayload(payloadFile).items.filter((it) => !slugFilter || it.slug === slugFilter)
  let failures = 0
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    let line: Record<string, unknown> = { slug: it.slug, ok: false }
    try {
      const res = await publishWorkshopItem(dataRoot, {
        kind: it.kind,
        slug: it.slug,
        title: it.title,
        description: it.description,
        extraTags: it.extraTags,
      })
      line = { slug: it.slug, ok: true, itemId: res.itemId, created: res.created }
    } catch (e) {
      line = { slug: it.slug, ok: false, error: e instanceof Error ? e.message : String(e) }
      failures++
    }
    console.log(JSON.stringify(line))
    if (i < items.length - 1) await delay(3000)
  }

  app.quit()
  process.exitCode = failures
  setTimeout(() => process.exit(failures ? 1 : 0), 500)
})
