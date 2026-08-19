import { existsSync, mkdirSync, copyFileSync, readFileSync, readdirSync, lstatSync } from 'fs'
import { join, resolve, dirname } from 'path'
import { fileURLToPath } from 'node:url'
import { pluginsRoot } from './pluginsStore'
import { validateClientJs } from './validateClientJs'

function isPluginBundleRoot(p: string): boolean {
  try {
    const ents = readdirSync(p, { withFileTypes: true })
    return ents.some((e) => e.isDirectory() && existsSync(join(p, e.name, 'PLUGIN.md')))
  } catch {
    return false
  }
}

function findPluginSeedRoot(): string | null {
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
    if (isPluginBundleRoot(p)) return p
  }
  return null
}

function listBundledSlugs(seedRoot: string): string[] {
  try {
    return readdirSync(seedRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(seedRoot, e.name, 'PLUGIN.md')))
      .map((e) => e.name)
  } catch {
    return []
  }
}

function copyTreeFiltered(srcRoot: string, destRoot: string): void {
  const stack: string[] = ['']
  while (stack.length > 0) {
    const rel = stack.pop()!
    const srcDir = rel ? join(srcRoot, rel) : srcRoot
    let ents: import('fs').Dirent[]
    try {
      ents = readdirSync(srcDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of ents) {
      const childRel = rel ? join(rel, ent.name) : ent.name
      const srcPath = join(srcRoot, childRel)
      const destPath = join(destRoot, childRel)
      // Never overwrite user's config.json
      if (childRel === 'config.json' || childRel.endsWith('/config.json') || childRel.endsWith('\\config.json')) continue
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        mkdirSync(destPath, { recursive: true })
        stack.push(childRel)
      } else if (ent.isFile()) {
        // Validate client.js before copy
        if (childRel === 'ui/client.js' || childRel.endsWith('/ui/client.js')) {
          try {
            validateClientJs(readFileSync(srcPath, 'utf-8'))
          } catch (e) {
            console.warn('[seedPlugins] skip invalid client.js for', srcRoot, e)
            continue
          }
        }
        mkdirSync(dirname(destPath), { recursive: true })
        copyFileSync(srcPath, destPath)
      }
    }
  }
}

/** First-run + upgrade: copy all bundled plugins. New slugs are installed, existing slugs get metadata refresh (config.json preserved). */
export function seedBundledPlugins(dataRoot: string): void {
  const seedRoot = findPluginSeedRoot()
  if (!seedRoot) return
  const slugs = listBundledSlugs(seedRoot)
  for (const slug of slugs) {
    const src = join(seedRoot, slug)
    const dest = join(pluginsRoot(dataRoot), slug)
    const isFirstInstall = !existsSync(join(dest, 'PLUGIN.md'))
    if (isFirstInstall) {
      mkdirSync(dest, { recursive: true })
    }
    // For both first install and upgrades, copy filtered tree (PLUGIN.md, options.json, provider.json, tools.json, ui/** etc.)
    // Preserve config.json; for first install there is none to preserve.
    copyTreeFiltered(src, dest)
    // Ensure ui/client.js etc were validated above; provider/options are plain JSON so no extra gate.
    void isFirstInstall
  }
}

/** Back-compat alias — previously only slot-demo. Now seeds all bundled plugins. */
export function seedSlotDemoPlugin(dataRoot: string): void {
  seedBundledPlugins(dataRoot)
}
