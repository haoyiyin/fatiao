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
const bundleIntoMain = ['zod', '@fatiao/shared', 'turndown', '@mozilla/readability', 'exceljs', 'jszip']

export default defineConfig(() => ({
  main: {
    // pi-hermes-memory removed — native memory tools under agent/memory/*.
    plugins: [externalizeDepsPlugin({ exclude: bundleIntoMain })],
    build: {
      outDir: resolve(outDir, 'main'),
      emptyOutDir: false,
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
          toolsE2e: resolve('src/main/toolsE2e.ts'),
          pluginStressE2e: resolve('src/main/pluginStressE2e.ts'),
          agentFaceE2e: resolve('src/main/agentFaceE2e.ts'),
          runAgentE2e: resolve('src/main/runAgentE2e.ts'),
          approvalAskGateE2e: resolve('src/main/approvalAskGateE2e.ts'),
          bashEscapeE2e: resolve('src/main/agent/sandbox/bashEscapeE2e.ts'),
          sandboxQuickE2e: resolve('src/main/sandboxQuickE2e.ts'),
          browserFetchE2e: resolve('src/main/browserFetchE2e.ts'),
          reproEconnE2e: resolve('src/main/reproEconnE2e.ts'),
          rendererClicksE2e: resolve('src/main/rendererClicksE2e.ts'),
          packagedExportE2e: resolve('src/main/packagedExportE2e.ts'),
          noticeE2e: resolve('src/main/noticeE2e.ts'),
          stopQueueE2e: resolve('src/main/stopQueueE2e.ts'),
          guiToolsE2e: resolve('src/main/guiToolsE2e.ts'),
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
      emptyOutDir: true,
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          harness: resolve('src/renderer/harness.html')
        }
      }
    }
  }
}))
