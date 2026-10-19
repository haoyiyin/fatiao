#!/usr/bin/env node
// Plain-node selfcheck: an empty pack dir without plugin.json is a seed/install
// husk and must not render as 「清单无效」; a broken manifest still lists as
// invalid; a non-empty leftover stays removable. Warn once per slug.
// Run: node apps/desktop/src/main/listPluginsEmptyHusk.selfcheck.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { listPlugins } = await import(pathToFileURL(join(process.cwd(), 'apps/desktop/src/main/pluginsStore.ts')).href)
const root = mkdtempSync(join(tmpdir(), 'list-empty-husk-'))
const plugins = join(root, 'agent', 'plugins')
try {
  for (const slug of ['crawl4ai', 'ddgs']) mkdirSync(join(plugins, slug), { recursive: true })
  mkdirSync(join(plugins, 'broken-pack'), { recursive: true })
  writeFileSync(join(plugins, 'broken-pack', 'plugin.json'), JSON.stringify({ name: 42 }))
  mkdirSync(join(plugins, 'leftover'), { recursive: true })
  writeFileSync(join(plugins, 'leftover', 'cache.bin'), 'x')

  const warnings = []
  const realWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  let rows
  try {
    rows = listPlugins(root)
    listPlugins(root)
  } finally {
    console.warn = realWarn
  }

  assert.equal(rows.some((r) => r.slug === 'crawl4ai'), false, 'empty crawl4ai husk is not listed')
  assert.equal(rows.some((r) => r.slug === 'ddgs'), false, 'empty ddgs husk is not listed')
  const broken = rows.find((r) => r.slug === 'broken-pack')
  assert.ok(broken && broken.loadError, 'a broken manifest still lists as invalid')
  const leftover = rows.find((r) => r.slug === 'leftover')
  assert.ok(leftover && leftover.loadError, 'a non-empty no-manifest leftover stays removable')
  assert.equal(warnings.length, 2, 'each empty husk is logged exactly once')
  console.log('PASS: empty pack husks are hidden, broken manifests stay invalid, warnings are one-shot')
} finally {
  rmSync(root, { recursive: true, force: true })
}
