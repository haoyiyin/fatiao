#!/usr/bin/env node
// channelUiConsistency.selfcheck — cross-pack renderer-half contract for the five
// channel packs (wechat / telegram / qq / feishu / signal; feishu serves both
// Feishu and Lark brands since the merge).
//
// Each pack's own ui.selfcheck proves the pack alone. This file is the cross-pack
// gate: the same mistakes that were made by hand once must stay caught when the
// packs are edited in parallel.
//
//   1. every ui/client.js evaluates through `new Function('React','antd', src)`
//      (the host wrapper) and registers plugin.config / shell.main.plugin /
//      shell.nav.item with id === registrant === slug;
//   2. every PORT A name the page calls is host-legal and registered by the
//      pack's own backend.js;
//   3. no antd.Modal / Modal.* / window.confirm anywhere (inline pages only);
//   4. user-facing copy tables carry no internal words;
//   5. one pairing vocabulary app-wide: the wire is qr:{size,rows}, no
//      qrDataUrl/qrcodeDataUrl/qrSvgDataUrl name and no data: URL survives in
//      code, the five qr.js encoders are byte-identical, and every pack that
//      renders a QR draws it with the same run-length QrView.
//
// Fully offline: source + a stub React/antd; nothing renders, nothing connects.
//
// Run: node apps/desktop/src/main/channelUiConsistency.selfcheck.mjs

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKS_DIR = resolve(HERE, '..', '..', 'resources', 'plugins')
const PACKS = ['wechat-channel', 'telegram-channel', 'qq-channel', 'feishu-channel', 'signal-channel']
// The packs with a QR pairing/login flow (telegram pairs via a pasted bot token).
const QR_PACKS = ['qq-channel', 'feishu-channel', 'signal-channel', 'wechat-channel']
const SEATS = ['plugin.config', 'shell.main.plugin', 'shell.nav.item']
// Mirror of the host's PORT A regex (hostBridge.registerService).
const SERVICE_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/

let failed = 0
function check(label, fn) {
  try {
    fn()
    console.log('ok -', label)
  } catch (e) {
    failed++
    console.error('FAIL -', label, ':', e && e.message ? e.message : e)
  }
}

const uiSource = (slug) => readFileSync(join(PACKS_DIR, slug, 'ui', 'client.js'), 'utf8')
const qrSource = (slug) => readFileSync(join(PACKS_DIR, slug, 'qr.js'), 'utf8')

/** Every non-selfcheck .js in the pack (the wire-format scan must see pair.js etc.). */
function packJsFiles(slug) {
  const dir = join(PACKS_DIR, slug)
  return readdirSync(dir)
    .filter((n) => n.endsWith('.js') && !n.endsWith('.selfcheck.mjs'))
    .map((n) => [n, readFileSync(join(dir, n), 'utf8')])
}

// ── 1. the host wrapper + seat ids ───────────────────────────────────────────

/** Runs exactly what the host runs: new Function('React','antd', src) → half(ctx). */
function evaluateSeats(slug) {
  const source = uiSource(slug)
  const registered = []
  const slots = {
    register: (opts) => {
      registered.push(opts)
      return () => {}
    },
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const antdStub = new Proxy({}, { get: () => antdStub })
  const ctx = {
    slots,
    t: (key) => key,
    chrome: { get: () => true },
    settings: { locale: 'en' },
    host: { call: async () => ({ ok: true }) },
    config: {},
    assets: {},
    fatiao: {},
    net: {},
  }
  const half = new Function('React', 'antd', source)(React, antdStub)
  const dispose = half(ctx)
  if (typeof dispose === 'function') dispose()
  return registered
}

check('every ui/client.js evaluates through new Function and registers its three seats with id = slug', () => {
  for (const slug of PACKS) {
    const registered = evaluateSeats(slug)
    const bySeat = new Map(registered.map((e) => [String(e && e.name), e]))
    for (const seat of SEATS) {
      const hit = bySeat.get(seat)
      assert.ok(hit, `${slug}: missing seat '${seat}'`)
      assert.equal(hit.id, slug, `${slug}: ${seat} id must equal the slug`)
      assert.equal(hit.registrant, slug, `${slug}: ${seat} registrant must equal the slug`)
    }
  }
})

// ── 2. PORT A names ──────────────────────────────────────────────────────────

/** Service names the pack hands to the host: literal registerService calls plus
 *  the one `const services = { … }` map qq-channel registers in a loop. */
function registeredPortNames(slug) {
  const names = new Set()
  for (const [, src] of packJsFiles(slug)) {
    for (const m of src.matchAll(/registerService\('([^']+)'/g)) names.add(m[1])
    const i = src.indexOf('const services = {')
    if (i >= 0) {
      const end = src.indexOf('\n}', i)
      const block = src.slice(i, end < 0 ? undefined : end)
      for (const m of block.matchAll(/^\s{2}([a-zA-Z][a-zA-Z0-9_]*)\s*:/gm)) names.add(m[1])
    }
  }
  return names
}

check('every PORT A call is host-legal and registered in the pack backend', () => {
  for (const slug of PACKS) {
    const names = [...new Set([...uiSource(slug).matchAll(/\b(?:call|act)\(\s*'([^']+)'/g)].map((m) => m[1]))]
    assert.ok(names.length >= 4, `${slug}: expected several PORT A calls, found ${names.length}`)
    const registered = registeredPortNames(slug)
    for (const name of names) {
      assert.match(name, SERVICE_RE, `${slug}: host gate rejects PORT A name '${name}'`)
      assert.ok(registered.has(name), `${slug}: ui calls '${name}' but the backend registers [${[...registered].join(', ')}]`)
    }
  }
})

// ── 3. inline pages only ─────────────────────────────────────────────────────

check('no antd.Modal / Modal.* / window.confirm in any channel UI', () => {
  for (const slug of PACKS) {
    const ui = uiSource(slug)
    assert.ok(!/antd\.Modal\b/.test(ui), `${slug}: antd.Modal must not appear`)
    assert.ok(!/\bModal\s*\.\s*(?:confirm|info|success|error|warning|destroyAll)\b/.test(ui), `${slug}: Modal.* must not appear`)
    assert.ok(!/window\.confirm\s*\(/.test(ui), `${slug}: window.confirm must not appear`)
  }
})

// ── 4. copy tables ───────────────────────────────────────────────────────────

/** The zh/en fallback table between `const STRINGS = {` / `const COPY = {` and `const uiLang`. */
function copyTableSource(slug) {
  const src = uiSource(slug)
  const m = src.match(/const (?:STRINGS|COPY) = \{/)
  assert.ok(m, `${slug}: copy table not found`)
  const end = src.indexOf('const uiLang', m.index)
  assert.ok(end > m.index, `${slug}: copy table end not found`)
  return src.slice(m.index, end)
}

check('user-facing copy tables contain no internal words', () => {
  const BAD = /(插件|随包|工坊|打包|plugin|bundled|workshop|seed|packaging)/i
  for (const slug of PACKS) {
    const src = copyTableSource(slug)
    assert.ok(src.length > 200, `${slug}: the copy table looks empty`)
    const hit = src.match(BAD)
    assert.ok(!hit, `${slug}: internal word '${hit && hit[0]}' in user-facing copy`)
  }
})

// ── 5. one QR vocabulary ─────────────────────────────────────────────────────

check('no data: URL QR name survives on any wire path', () => {
  for (const slug of PACKS) {
    for (const [file, src] of packJsFiles(slug)) {
      assert.ok(!/qrDataUrl|qrcodeDataUrl|qrSvgDataUrl/.test(src), `${slug}/${file}: legacy data-URL QR name survives`)
      // `data:image` may only appear in prose (the comment explaining why the
      // data URL did not survive), never in executable code.
      for (const line of src.split('\n')) {
        if (!/data:image/.test(line)) continue
        const t = line.trim()
        const isComment = t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
        assert.ok(isComment, `${slug}/${file}: data: URL in code: ${t}`)
      }
    }
  }
})

check('every QR pack ships qrMatrixText and consumes it on its pairing path', () => {
  for (const slug of QR_PACKS) {
    const files = packJsFiles(slug)
    const consumer = files.find(([, src]) => /import\s*\{[^}]*qrMatrixText[^}]*\}\s*from\s*'\.\/qr\.js'/.test(src))
    assert.ok(consumer, `${slug}: no module imports qrMatrixText from ./qr.js (backend/pair path)`)
    const ui = uiSource(slug)
    assert.ok(ui.includes('const QrView'), `${slug}: ui/client.js has no QrView`)
    assert.ok(ui.includes('QrView({'), `${slug}: QrView is defined but never called`)
  }
})

check('the four qr.js encoders are byte-identical (no drift between packs)', () => {
  const sources = new Set()
  for (const slug of QR_PACKS) {
    const src = qrSource(slug)
    assert.ok(/export function qrMatrixText\(/.test(src), `${slug}: qrMatrixText export missing`)
    assert.ok(/export function qrMatrix\(/.test(src), `${slug}: qrMatrix export missing`)
    assert.ok(!/export function qrSvgDataUrl/.test(src), `${slug}: qrSvgDataUrl must be gone`)
    sources.add(src)
  }
  assert.equal(sources.size, 1, 'the four qr.js copies must not drift')
})

/** The `const QrView = (...) => { … }` block, brace-matched. */
function extractQrView(src, slug) {
  const i = src.indexOf('const QrView')
  assert.ok(i >= 0, `${slug}: QrView not found`)
  const bodyStart = src.indexOf('=> {', i)
  assert.ok(bodyStart > i, `${slug}: QrView body not found`)
  let depth = 0
  for (let k = bodyStart + 3; k < src.length; k++) {
    if (src[k] === '{') depth++
    else if (src[k] === '}') {
      depth--
      if (depth === 0) return src.slice(i, k + 1)
    }
  }
  throw new Error(`${slug}: QrView body never closes`)
}

check('every QR-rendering UI draws it with the same run-length rect QrView', () => {
  const blocks = new Map()
  for (const slug of QR_PACKS) {
    const block = extractQrView(uiSource(slug), slug)
    for (const marker of [
      "if (row[x] !== '1') { x += 1; continue }",
      "while (x + run < size && row[x + run] === '1') run += 1",
      "rects.push(h('rect', { key: y + ':' + x, x, y, width: run, height: 1 }))",
      "viewBox: '0 0 ' + size + ' ' + size",
    ]) {
      assert.ok(block.includes(marker), `${slug}: QrView is missing the run-length rect marker: ${marker}`)
    }
    blocks.set(slug, block)
  }
  assert.equal(new Set(blocks.values()).size, 1, 'the QrView implementations must be byte-identical across packs')
})

console.log(`\nchannelUiConsistency: ${failed === 0 ? 'all passed' : `${failed} failed`}`)
process.exit(failed === 0 ? 0 : 1)
