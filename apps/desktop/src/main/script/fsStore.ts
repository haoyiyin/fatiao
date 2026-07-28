import { join, basename } from 'path'
import { mkdirSync, readdirSync, readFileSync, writeFileSync, statSync, existsSync } from 'fs'

// Inlined from @fatiao/shared — avoids cross-project rootDir issue
const RUNTIME_DIRS = {
  generate: 'Generate',
  command: 'Command',
  assets: '素材库'
} as const

let dataRoot = ''

export function setDataRoot(root: string): void {
  dataRoot = root
}

function getDataRoot(): string {
  if (!dataRoot) throw new Error('dataRoot not set')
  return dataRoot
}

function resolvePath(kind: 'generate' | 'command', name: string): string {
  const dir = kind === 'generate' ? RUNTIME_DIRS.generate : RUNTIME_DIRS.command
  return join(getDataRoot(), dir, name)
}

function validateName(name: string): void {
  if (
    !name ||
    name !== basename(name) ||
    name.includes('..') ||
    name.includes('/') ||
    name.includes('\\')
  ) {
    throw new Error(`Invalid script name: ${name}`)
  }
}

const SMOKE_SCRIPT = [
  '输出日志("smoke start")',
  '点击位置(100,100)',
  '输出日志("smoke done")',
  '停止运行()',
].join('\r\n') + '\r\n'

export function ensureRuntimeDirs(): void {
  const root = getDataRoot()
  mkdirSync(join(root, RUNTIME_DIRS.generate), { recursive: true })
  mkdirSync(join(root, RUNTIME_DIRS.command), { recursive: true })
  mkdirSync(join(root, RUNTIME_DIRS.assets), { recursive: true })

  // Seed minimal smoke script on first launch if missing
  const smokePath = join(root, RUNTIME_DIRS.generate, 'smoke-mvp.txt')
  if (!existsSync(smokePath)) {
    writeFileSync(smokePath, SMOKE_SCRIPT, 'utf-8')
  }
}

export function listScripts(kind: 'generate' | 'command'): string[] {
  const dir = kind === 'generate' ? RUNTIME_DIRS.generate : RUNTIME_DIRS.command
  const fullPath = join(getDataRoot(), dir)
  try {
    return readdirSync(fullPath)
      .filter((f) => statSync(join(fullPath, f)).isFile())
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

export function readScript(kind: 'generate' | 'command', name: string): string {
  validateName(name)
  return readFileSync(resolvePath(kind, name), 'utf-8')
}

export function writeScript(kind: 'generate' | 'command', name: string, content: string): void {
  validateName(name)
  writeFileSync(resolvePath(kind, name), content, 'utf-8')
}

export function getGenerateDir(): string {
  return join(getDataRoot(), RUNTIME_DIRS.generate)
}

export function getAssetsDir(): string {
  return join(getDataRoot(), RUNTIME_DIRS.assets)
}
