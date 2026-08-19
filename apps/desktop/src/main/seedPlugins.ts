import { existsSync, mkdirSync, copyFileSync, readFileSync } from 'fs'
import { join, resolve, dirname } from 'path'
import { fileURLToPath } from 'node:url'
import { pluginsRoot } from './pluginsStore'
import { validateClientJs } from './validateClientJs'

const SLOT_DEMO_SLUG = 'slot-demo'

function isSlotDemoBundleDir(p: string): boolean {
  return existsSync(join(p, SLOT_DEMO_SLUG, 'PLUGIN.md')) && existsSync(join(p, SLOT_DEMO_SLUG, 'ui', 'client.js'))
}

function findPluginSeedSource(): string | null {
  const candidates: string[] = []
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'plugins'))
    }
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'plugins'))
      candidates.push(join(appPath, '..', 'resources', 'plugins'))
      candidates.push(join(appPath, '..', '..', 'resources', 'plugins'))
    }
  } catch {
    // electron not available
  }
  if (typeof process.cwd === 'function') {
    const cwd = process.cwd()
    candidates.push(join(cwd, 'resources', 'plugins'))
    candidates.push(join(cwd, 'apps', 'desktop', 'resources', 'plugins'))
  }
  let selfDir: string | null = null
  try {
    selfDir = dirname(fileURLToPath(import.meta.url))
  } catch {
    selfDir = null
  }
  for (const base of [process.cwd(), selfDir ?? null].filter((x): x is string => !!x)) {
    let cur = resolve(base)
    for (let i = 0; i < 12; i++) {
      candidates.push(join(cur, 'resources', 'plugins'))
      candidates.push(join(cur, '..', 'resources', 'plugins'))
      const parent = resolve(cur, '..')
      if (parent === cur) break
      cur = parent
    }
  }
  for (const raw of candidates) {
    const p = resolve(raw)
    if (isSlotDemoBundleDir(p)) return p
  }
  return null
}

/** First-run only: copy slot-demo if user has not already installed that slug. */
export function seedSlotDemoPlugin(dataRoot: string): void {
  const dest = join(pluginsRoot(dataRoot), SLOT_DEMO_SLUG)
  if (existsSync(join(dest, 'PLUGIN.md'))) return
  const sourceRoot = findPluginSeedSource()
  if (!sourceRoot) return
  const src = join(sourceRoot, SLOT_DEMO_SLUG)
  const clientJs = readFileSync(join(src, 'ui', 'client.js'), 'utf-8')
  validateClientJs(clientJs)
  mkdirSync(join(dest, 'ui'), { recursive: true })
  copyFileSync(join(src, 'PLUGIN.md'), join(dest, 'PLUGIN.md'))
  copyFileSync(join(src, 'ui', 'client.js'), join(dest, 'ui', 'client.js'))
}
