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

// pi-hermes-memory ships only TS (main: src/index.ts). Must bundle+transpile into CJS main/worker.
// better-sqlite3 stays external (native .node + asarUnpack).
const bundleIntoMain = ['zod', ...piPackages, 'pi-hermes-memory']

export default defineConfig({
  main: {
    // Bundle ESM-only pi packages + hermes TS into CJS main; require() of package exports fails (import-only).
    plugins: [externalizeDepsPlugin({ exclude: bundleIntoMain })],
    build: {
      outDir: resolve(outDir, 'main'),
      emptyOutDir: true,
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          agentWorker: resolve('src/main/agent/sandbox/agentWorker.ts'),
          workflowWorker: resolve('src/main/workflow/workflowWorker.ts'),
          toolsE2e: resolve('src/main/toolsE2e.ts'),
          fullE2e: resolve('src/main/fullE2e.ts'),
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
