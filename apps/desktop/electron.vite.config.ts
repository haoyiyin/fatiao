import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Keep all outputs under apps/desktop/out (avoid monorepo-root ../../out on UNC/cwd edge cases)
const outDir = resolve('out')

const piPackages = [
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-ai/compat',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-tui'
]

// better-sqlite3 stays external (native .node + asarUnpack).
// steamworks.js MUST stay external too (native .node): it loads steam_api64.dll from
// the app/electron binary dir, which breaks inside a bundle. Do NOT add it to
// bundleIntoMain — externalizeDepsPlugin already externalizes deps not in `exclude`,
// and asarUnpack already covers **/*.node.
// @ff-labs/fff-node stays EXTERNAL (not bundled): its loader locates the native DLL
// relative to its own node_modules path (pkg.name probe + platform bin package), which
// breaks inside a bundle. It is ESM-only, so fileSearch.ts loads it via await import()
// (dynamic ESM import works from CJS main). ffi-rs + @ff-labs/fff-bin-* also stay external + asarUnpack.
// linkedom stays EXTERNAL: vite generates a THROWING stub for its optional peer `canvas`
// in dev mode when bundled ("Could not resolve canvas imported by linkedom"), which breaks
// web.search/web.fetch in dev. External → runtime Node ESM import → linkedom's own
// require('canvas') try/catch falls back to its canvas-shim. webTools/webSearch load it via
// await import() so external is fine.
// Phase 1 peel: piPackages are NO LONGER bundled — they stay external (in-process
// via dynamic import). ESM-only ("type": "module", exports have no require
// condition), so any runtime load from CJS main MUST use await import(); static
// imports would compile to require() and fail at boot.
const bundleIntoMain = ['zod', '@fatiao/shared', 'turndown', '@mozilla/readability', 'docx', 'exceljs', 'pptxgenjs', 'jszip']

// Fix: bundle pi tree into agentWorker only. Main keeps pi external so inproc
// path's runtime import still resolves from unpacked node_modules. Worker
// crashes in packaged builds because pi's transitive deps are missing.
const piTransitiveForWorker = new Set([
  'chalk', 'cross-spawn', 'diff', 'glob', 'highlight.js', 'hosted-git-info', 'ignore', 'jiti', 'minimatch', 'proper-lockfile', 'semver', 'typebox', 'undici', 'yaml', 'grok-mermaid', 'get-east-asian-width', 'marked',
])
function isPiRelatedId(id: string): boolean {
  if (!id) return false
  if (id.startsWith('@earendil-works/')) return true
  if (id.includes('@earendil-works')) return true
  const base = id.startsWith('@') ? id.split('/').slice(0, 2).join('/') : id.split('/')[0]!
  return piTransitiveForWorker.has(base) || piTransitiveForWorker.has(id)
}
function workerPiBundlePlugin() {
  return {
    name: 'worker-pi-bundle',
    configResolved(config: any) {
      const ro = config.build?.rollupOptions
      if (!ro) return
      const inp: any = ro.input
      const isMain = inp && typeof inp === 'object' && 'agentWorker' in inp
      if (!isMain) return
      const orig = ro.external
      const origList: any[] = Array.isArray(orig) ? orig : orig ? [orig] : []
      const isPiOrig = (e: any): boolean => {
        if (typeof e === 'string') {
          if (e.startsWith('@earendil-works/')) return true
          if (e === '@silvia-odwyer/photon-node') return false
          return piTransitiveForWorker.has(e as string)
        }
        if (e instanceof RegExp) {
          return ['@earendil-works/pi-coding-agent', 'chalk', 'undici', 'typebox', 'yaml'].some((id) => {
            try { return (e as RegExp).test(id) || (e as RegExp).test(id + '/foo') } catch { return false }
          })
        }
        return false
      }
      const filtered = origList.filter((e) => !isPiOrig(e))
      ro.external = (id: string, importer: string | undefined, isResolved: boolean): boolean => {
        if (id === 'electron' || id.startsWith('node:')) return true
        if (id === '@silvia-odwyer/photon-node' || id.startsWith('@silvia-odwyer/')) return true
        // native .node keep external — fallback handles them via original list, but be explicit
        if (isPiRelatedId(id)) {
          if (!importer) return false
          const norm = importer.replace(/\\/g, '/')
          if (norm.includes('agentWorker')) return false
          if (isPiRelatedId(norm) || norm.includes('@earendil-works') || norm.includes('pi-coding-agent') || norm.includes('pi-agent-core') || norm.includes('pi-ai') || norm.includes('pi-tui')) return false
          return true
        }
        for (const e of filtered) {
          if (typeof e === 'string') { if (id === e || id.startsWith(e + '/')) return true }
          else if (e instanceof RegExp) { if (e.test(id)) return true }
          else if (typeof e === 'function') { try { if ((e as any)(id, importer, isResolved)) return true } catch { /* ignore */ } }
        }
        return false
      }
    },
  }
}

export default defineConfig({
  main: {
    // pi-hermes-memory removed — native memory tools under agent/memory/*.
    plugins: [externalizeDepsPlugin({ exclude: bundleIntoMain }), workerPiBundlePlugin()],
    build: {
      outDir: resolve(outDir, 'main'),
      emptyOutDir: true,
      rollupOptions: {
        // photon-node ships a .wasm asset next to its CJS entry; bundling it into
        // out/main breaks the wasm read (bundle __dirname ≠ package dir) and read
        // tool image resize silently fails (loadPhoton → null). Keep it external.
        // piPackages: only @earendil-works/pi-coding-agent is a direct dep, so
        // externalizeDepsPlugin would NOT externalize the transitive ones
        // (pi-ai, pi-agent-core, pi-tui). List them explicitly.
        external: ['@silvia-odwyer/photon-node', ...piPackages],
        input: {
          index: resolve('src/main/index.ts'),
          agentWorker: resolve('src/main/agent/sandbox/agentWorker.ts'),
          toolsE2e: resolve('src/main/toolsE2e.ts'),
          agentFaceE2e: resolve('src/main/agentFaceE2e.ts'),
          runAgentE2e: resolve('src/main/runAgentE2e.ts'),
          bashEscapeE2e: resolve('src/main/agent/sandbox/bashEscapeE2e.ts'),
          sandboxQuickE2e: resolve('src/main/sandboxQuickE2e.ts'),
          browserFetchE2e: resolve('src/main/browserFetchE2e.ts'),
          reproEconnE2e: resolve('src/main/reproEconnE2e.ts'),
          steamHelper: resolve('src/main/workshop/steamHelper/steamHelperEntry.ts'),
        },
        output: {
          entryFileNames: '[name].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: ['zod'] })],
    build: {
      outDir: resolve(outDir, 'preload'),
      emptyOutDir: true
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@fatiao/shared': resolve('../../packages/shared/src/index.ts')
      }
    },
    plugins: [react()],
    build: {
      outDir: resolve(outDir, 'renderer'),
      emptyOutDir: true
    }
  }
})
