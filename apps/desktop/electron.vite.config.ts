import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Keep all outputs under apps/desktop/out (avoid monorepo-root ../../out on UNC/cwd edge cases)
const outDir = resolve('out')

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['zod'] })],
    build: {
      outDir: resolve(outDir, 'main'),
      emptyOutDir: true,
      // ESM-only packages must stay external; CJS bundle cannot require() them
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          agentWorker: resolve('src/main/agent/sandbox/agentWorker.ts'),
        },
        output: {
          entryFileNames: '[name].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
        },
        external: [
          '@earendil-works/pi-coding-agent',
          '@earendil-works/pi-ai',
          '@earendil-works/pi-ai/compat'
        ]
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
