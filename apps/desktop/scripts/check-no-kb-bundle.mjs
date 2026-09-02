import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
// Guard: installer must NOT bundle KB sidecar. Fail if stale bundle dirs exist.
const offenders = ['kb-runtime', 'resources/kb-runtime', 'kb-models-bundle', 'resources/kb-service']
  .map(p => join(desktop, p))
  .filter(p => existsSync(p))

if (offenders.length) {
  console.error('打包失败：检测到 KB 侧车残留目录，禁止随安装包发布。请先删除以下目录后再打包：')
  for (const p of offenders) console.error('  - ' + p)
  console.error('如需手动构建侧车 ZIP，请单独运行 scripts/build-kb-runtime.mjs 与 scripts/sync-kb-models.mjs。')
  process.exit(1)
}
console.log('[check-no-kb-bundle] OK — 未发现 KB 侧车目录。')
