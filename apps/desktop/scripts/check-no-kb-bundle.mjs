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
  console.error('knowledge 现为工坊专用（#31，不随包）：其运行时载荷是 resources/plugins/knowledge/vendor/（工坊发布时由 stage-kb-node.mjs 生成），宿主 VC++ 运行时另置于 resources/msvc/。')
  console.error('以上目录均属已退休的 Python 侧车，删除即可。')
  process.exit(1)
}
console.log('[check-no-kb-bundle] OK — 未发现 KB 侧车目录。')
