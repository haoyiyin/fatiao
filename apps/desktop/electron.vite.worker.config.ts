import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'path'
import { defineConfig } from 'vite'

function resolvePiCoreEntry(file: string): string {
  const candidates = [
    resolve(`node_modules/@earendil-works/pi-coding-agent/dist/core/${file}`),
    resolve(`../../node_modules/@earendil-works/pi-coding-agent/dist/core/${file}`),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  const req = createRequire(resolve('package.json'))
  return join(dirname(req.resolve('@earendil-works/pi-coding-agent')), 'core', file)
}

const modelRuntimeBundlePlugin = () => ({
  name: 'bundle-model-runtime',
  async closeBundle() {
    const req = createRequire(resolve('package.json'))
    const esbuild = req('esbuild') as typeof import('esbuild')
    const common = {
      bundle: true,
      platform: 'node' as const,
      target: 'node20',
      format: 'esm' as const,
      minify: true,
      external: ['electron'],
      banner: {
        js: 'import { createRequire as __mrCreateRequire } from "node:module"; const require = __mrCreateRequire(import.meta.url);',
      },
    }
    const mrPath = resolvePiCoreEntry('model-runtime.js').replace(/\\/g, '/')
    const smPath = resolvePiCoreEntry('session-manager.js').replace(/\\/g, '/')
    await esbuild.build({
      ...common,
      stdin: {
        contents: [
          `export { ModelRuntime } from "${mrPath}";`,
          `export { SessionManager, buildContextEntries, sessionEntryToContextMessages } from "${smPath}";`,
        ].join("\n"),
        resolveDir: resolve('.'),
        loader: 'js',
      },
      outfile: resolve('out/main/modelRuntime.mjs'),
    })
  },
})

const dominoEntry = createRequire(import.meta.url).resolve('@mixmark-io/domino')
const dominoPlugin = () => ({
  name: 'alias-domino-to-bundled',
  enforce: 'pre' as const,
  resolveId(id: string) {
    if (id === '@mixmark-io/domino' || id.startsWith('@mixmark-io/domino/')) return dominoEntry
    return null
  },
  transform(code: string, id: string) {
    if (!id.includes('turndown')) return null
    if (!code.includes('@mixmark-io/domino')) return null
    const absPosix = dominoEntry.replace(/\\/g, '/')
    // Replace dynamic require('@mixmark-io/domino') with a static ESM import
    // so rollup bundles domino instead of leaving a runtime require.
    // Hoist import to top and replace the require call with the imported binding.
    let out = code
    if (out.includes("require('@mixmark-io/domino')")) {
      out = `import * as __domino from "${absPosix}";\n` + out.replace(/require\('@mixmark-io\/domino'\)/g, '__domino')
    } else if (out.includes('require("@mixmark-io/domino")')) {
      out = `import * as __domino from "${absPosix}";\n` + out.replace(/require\("@mixmark-io\/domino"\)/g, '__domino')
    } else if (out.includes('@mixmark-io/domino')) {
      out = out.replace(/require\('@mixmark-io\/domino'\)/g, '__domino').replace(/require\("@mixmark-io\/domino"\)/g, '__domino')
      if (!out.startsWith('import')) out = `import * as __domino from "${absPosix}";\n` + out
    }
    return out
  },
})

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
    let out = code
    let changed = false
    if (out.includes('require("electron")') || out.includes("require('electron')")) {
      out = out.replace(/require\(["']electron["']\)/g, '({ app: void 0 })')
      changed = true
    }
    // normalize trailing-slash core requires (e.g. readable-stream emits require("string_decoder/"))
    // generic safe regex: only bare single-word core names with trailing slash, no @scoped or relative paths
    if (/require\("[a-z_][a-z0-9_]*\/"\)/.test(out) || /require\('[a-z_][a-z0-9_]*\/'\)/.test(out)) {
      out = out.replace(/require\("([a-z_][a-z0-9_]*)\/"\)/g, 'require("$1")')
      out = out.replace(/require\('([a-z_][a-z0-9_]*)\/'\)/g, 'require("$1")')
      changed = true
    }
    return changed ? out : null
  },
  generateBundle(_opts: unknown, bundle: Record<string, { type: string; code?: string }>) {
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== 'chunk' || !chunk.code) continue
      let out = chunk.code
      let changed = false
      if (out.includes('require("electron")') || out.includes("require('electron')")) {
        out = out.replace(/require\(["']electron["']\)/g, '({ app: void 0 })')
        changed = true
      }
      if (/require\("[a-z_][a-z0-9_]*\/"\)/.test(out) || /require\('[a-z_][a-z0-9_]*\/'\)/.test(out)) {
        out = out.replace(/require\("([a-z_][a-z0-9_]*)\/"\)/g, 'require("$1")')
        out = out.replace(/require\('([a-z_][a-z0-9_]*)\/'\)/g, 'require("$1")')
        changed = true
      }
      if (changed) chunk.code = out
    }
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
  resolve: { alias: { electron: electronStub, '@mixmark-io/domino': dominoEntry } },
  plugins: [dominoPlugin() as any, electronStubPlugin() as any, electronRequireStubPlugin() as any, modelRuntimeBundlePlugin() as any],
  ssr: { noExternal: true },
  build: {
    target: 'node20',
    ssr: true,
    ssrEmitAssets: true,
    outDir: resolve('out/main'),
    emptyOutDir: false,
    minify: "esbuild",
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
