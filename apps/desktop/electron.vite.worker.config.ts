import { resolve } from 'path'
import { defineConfig } from 'vite'

const electronStub = resolve('src/main/agent/sandbox/electronStub.ts')
const electronStubPlugin = () => ({
  name: 'alias-electron-to-stub',
  resolveId(id: string) {
    if (id === 'electron' || id.startsWith('electron/')) return electronStub
    return null
  },
})
// Dynamic require('electron') is not intercepted by resolveId/alias (ESM import path only).
// Use renderChunk to replace emitted require("electron") with an inline stub object
// (all remaining sites are guarded by try/catch; object shim satisfies destructuring).
const electronRequireStubPlugin = () => ({
  name: 'stub-electron-requires',
  renderChunk(code: string) {
    if (!code.includes('require("electron")') && !code.includes("require('electron')")) return null
    return code.replace(/require\(["']electron["']\)/g, '({ app: void 0 })')
  },
})

function isWorkerExternal(id: string): boolean {
  // AllowList only — everything else bundled. Match bare + absolute paths.
  const has = (frag: string) => id === frag || id.startsWith(frag + '/') || id.includes('/' + frag + '/') || id.includes(frag)
  const bareOk = (frag: string) => id === frag || id.startsWith(frag + '/')
  if (id.startsWith('node:') || has('node_modules/electron')) return true
  if (bareOk('@silvia-odwyer/photon-node') || id.includes('@silvia-odwyer/photon-node')) return true
  if (bareOk('koffi') || id.includes('/koffi/')) return true
  if (bareOk('better-sqlite3') || id.includes('better-sqlite3')) return true
  if (bareOk('ffi-rs') || id.includes('/ffi-rs/') || id.includes('ffi-rs')) {
    if (id.includes('@yuuang')) return true
    // ffi-rs itself external
    if (bareOk('ffi-rs') || id.includes('ffi-rs')) return true
  }
  if (id.includes('@yuuang/ffi-rs')) return true
  if (bareOk('@ff-labs/fff-node') || bareOk('@ff-labs/fff-bin') || id.includes('@ff-labs/')) return true
  if (bareOk('steamworks.js') || id.includes('steamworks.js')) return true
  const builtin = new Set(['fs','path','os','crypto','child_process','stream','util','net','tls','http','https','events','buffer','url','querystring','string_decoder','zlib','worker_threads','tty','constants','module','assert','v8','vm','readline','perf_hooks','diagnostics_channel','async_hooks','sqlite'])
  // bare builtin without node: prefix — keep external (bundled code may require same via node: variant; both external is fine)
  const base = id.startsWith('@') ? id.split('/').slice(0,2).join('/') : id.split('/')[0]!
  if (builtin.has(base) || builtin.has(id)) return true
  return false
}

export default defineConfig({
  resolve: { alias: { electron: electronStub } },
  plugins: [electronStubPlugin() as any, electronRequireStubPlugin() as any],
  ssr: { noExternal: true },
  build: {
    target: 'node20',
    ssr: true,
    ssrEmitAssets: true,
    outDir: resolve('out/main'),
    emptyOutDir: false,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      input: resolve('src/main/agent/sandbox/agentWorker.ts'),
      external: isWorkerExternal as any,
      output: {
        format: 'cjs',
        entryFileNames: 'agentWorker.js',
        inlineDynamicImports: true,
        assetFileNames: 'chunks/[name]-[hash].[ext]',
      },
    },
  },
})
