#!/usr/bin/env node
/**
 * Gift card image IPC selfcheck — run from the repo root:
 *   node --import tsx apps/desktop/src/main/agent/oauth/giftCardImageIpc.selfcheck.mjs
 *
 * Why this gate exists: the renderer can ask main to save or copy a generated
 * gift card PNG. Main must validate the PNG magic header and byte bounds before
 * touching disk or the clipboard, strip path traversal from the suggested file
 * name, never echo payloads or FTGC redemption codes on error paths, and keep
 * the helper module free of top-level Electron imports so worker bundles stay
 * bootable under plain Node. This selfcheck covers the pure helper end-to-end
 * with injected dialog/write/clipboard adapters plus static contract checks on
 * the IPC registration and preload surface.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  GIFT_CARD_PNG_MAX_BYTES,
  GIFT_CARD_PNG_MIN_BYTES,
  PNG_MAGIC,
  parseGiftCardPngBase64,
  sanitizeGiftCardFileName,
  scrubGiftCardError,
  saveGiftCardPngImage,
  copyGiftCardPngImage,
} from './giftCardImageIpc.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
let passed = 0
let failed = 0

function check(name, cond, extra) {
  if (cond) {
    passed += 1
    console.log(`PASS  ${name}`)
  } else {
    failed += 1
    console.error(`FAIL  ${name}${extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`)
  }
}

function eq(actual, expected, name) {
  check(name, Object.is(actual, expected), { actual, expected })
}

const samplePng = Buffer.concat([PNG_MAGIC, Buffer.alloc(64, 0xab)])
const sampleBase64 = samplePng.toString('base64')

try {
  // ── constants ──
  eq(GIFT_CARD_PNG_MAX_BYTES, 4 * 1024 * 1024, 'max PNG bytes is 4 MiB')
  eq(GIFT_CARD_PNG_MIN_BYTES, 64, 'min PNG bytes is 64')
  check(
    PNG_MAGIC.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'PNG magic constant is the 8-byte signature',
  )

  // ── parseGiftCardPngBase64 ──
  {
    const raw = parseGiftCardPngBase64(sampleBase64)
    check(raw.equals(samplePng), 'accepts raw base64 PNG and decodes exact bytes')

    const dataUri = parseGiftCardPngBase64(`data:image/png;base64,${sampleBase64}`)
    check(dataUri.equals(samplePng), 'accepts data:image/png;base64 prefix')

    const upperUri = parseGiftCardPngBase64(`DATA:IMAGE/PNG;BASE64,${sampleBase64}`)
    check(upperUri.equals(samplePng), 'accepts case-insensitive data URI prefix')

    const withWhitespace = parseGiftCardPngBase64(`  data:image/png;base64,\n${sampleBase64.slice(0, 20)} ${sampleBase64.slice(20)}\n`)
    check(withWhitespace.equals(samplePng), 'strips whitespace inside base64 payload')

    const badMagic = Buffer.concat([Buffer.alloc(8, 0x00), Buffer.alloc(64, 0x11)])
    checkThrows('rejects PNG-sized payload with wrong magic header', () => parseGiftCardPngBase64(badMagic.toString('base64')))
    checkThrows('rejects tiny payload below 64 bytes', () => parseGiftCardPngBase64(Buffer.concat([PNG_MAGIC, Buffer.alloc(16)]).toString('base64')))
    checkThrows('rejects exactly 8 bytes (magic only)', () => parseGiftCardPngBase64(PNG_MAGIC.toString('base64')))
    checkThrows('rejects empty string', () => parseGiftCardPngBase64(''))
    checkThrows('rejects whitespace-only string', () => parseGiftCardPngBase64('   \n\t '))
    checkThrows('rejects empty data URI', () => parseGiftCardPngBase64('data:image/png;base64,'))
    checkThrows('rejects non-base64 junk', () => parseGiftCardPngBase64('!!!!not-base64-junk****'))
    checkThrows('rejects JPEG data URI wrapper', () => parseGiftCardPngBase64(`data:image/jpeg;base64,${sampleBase64}`))
    checkThrows('rejects non-string input', () => parseGiftCardPngBase64(null))

    const oversized = Buffer.alloc(GIFT_CARD_PNG_MAX_BYTES + 1, 0x22)
    PNG_MAGIC.copy(oversized, 0)
    checkThrows('rejects payload larger than 4 MiB', () => parseGiftCardPngBase64(oversized.toString('base64')))

    const exactMax = Buffer.alloc(GIFT_CARD_PNG_MAX_BYTES, 0x33)
    PNG_MAGIC.copy(exactMax, 0)
    const decodedMax = parseGiftCardPngBase64(exactMax.toString('base64'))
    eq(decodedMax.length, GIFT_CARD_PNG_MAX_BYTES, 'accepts payload exactly at 4 MiB bound')

    const exactMin = Buffer.concat([PNG_MAGIC, Buffer.alloc(GIFT_CARD_PNG_MIN_BYTES - PNG_MAGIC.length, 0x44)])
    eq(parseGiftCardPngBase64(exactMin.toString('base64')).length, GIFT_CARD_PNG_MIN_BYTES, 'accepts payload exactly at 64-byte bound')

    let errorMessage = ''
    try {
      parseGiftCardPngBase64('SECRET-PAYLOAD-MARKER!!!!')
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err)
    }
    check(!errorMessage.includes('SECRET-PAYLOAD-MARKER'), 'parse errors do not echo payload')
  }

  // ── sanitizeGiftCardFileName ──
  {
    const traversal = sanitizeGiftCardFileName('../../evil.png')
    eq(traversal, 'evil.png', 'strips POSIX path traversal from file name')
    check(!traversal.includes('/') && !traversal.includes('..'), 'sanitized name has no separators or dot-dot')

    eq(sanitizeGiftCardFileName('..\\..\\evil.PNG'), 'evil.png', 'strips Windows traversal and normalizes extension case')
    eq(sanitizeGiftCardFileName('giftcard'), 'giftcard.png', 'appends .png when extension is missing')
    eq(sanitizeGiftCardFileName('my card!@#$.png'), 'mycard.png', 'keeps only safe ASCII filename characters')
    eq(sanitizeGiftCardFileName('a..b.png'), 'a.b.png', 'collapses repeated dots')
    eq(sanitizeGiftCardFileName(''), 'fatiaoai-giftcard.png', 'empty input falls back to default name')
    eq(sanitizeGiftCardFileName(undefined), 'fatiaoai-giftcard.png', 'undefined input falls back to default name')
    eq(sanitizeGiftCardFileName('...'), 'fatiaoai-giftcard.png', 'dots-only input falls back to default name')
    eq(sanitizeGiftCardFileName('///'), 'fatiaoai-giftcard.png', 'separators-only input falls back to default name')
    eq(sanitizeGiftCardFileName('../../'), 'fatiaoai-giftcard.png', 'traversal-only input falls back to default name')
    eq(sanitizeGiftCardFileName('.hidden.png'), 'hidden.png', 'strips leading dot to avoid hidden file')
    check(/^[A-Za-z0-9._-]+$/.test(sanitizeGiftCardFileName('报告name\u0000<script>.png')), 'output is safe ASCII basename only')
  }

  // ── scrubGiftCardError ──
  {
    const scrubbed = scrubGiftCardError('save failed for FTGC-AAAA-BBBB-CCCC-DDDD on disk')
    check(!/FTGC-/i.test(scrubbed), 'scrubs FTGC-* gift card codes')
    check(scrubbed.includes('[REDACTED]'), 'replaces gift card code with [REDACTED]')
    check(scrubGiftCardError('ftgc-lower-case-code').includes('[REDACTED]'), 'scrubs gift card codes case-insensitively')
    eq(scrubGiftCardError('plain error'), 'plain error', 'leaves non-code errors untouched')
  }

  // ── saveGiftCardPngImage ──
  {
    let dialogOptions = null
    let written = null
    const saved = await saveGiftCardPngImage(
      { pngBase64: `data:image/png;base64,${sampleBase64}`, defaultFileName: '../../Gift Card?.png' },
      {
        showSaveDialog: async (options) => {
          dialogOptions = options
          return { canceled: false, filePath: '/tmp/fatiao-selfcheck-out.png' }
        },
        writeFile: async (filePath, data) => {
          written = { filePath, data: Buffer.from(data) }
        },
      },
    )
    eq(saved.saved, true, 'save resolves saved:true on confirm')
    check(saved.canceled === undefined, 'save success has no canceled flag')
    check(dialogOptions !== null, 'showSaveDialog was called')
    eq(dialogOptions.defaultPath, 'GiftCard.png', 'dialog defaultPath is sanitized basename')
    eq(dialogOptions.filters[0].extensions[0], 'png', 'dialog filter requests png')
    check(written !== null, 'writeFile was called on confirm')
    eq(written.filePath, '/tmp/fatiao-selfcheck-out.png', 'writeFile receives dialog-chosen path')
    check(written.data.equals(samplePng), 'writeFile receives exact decoded PNG bytes')
  }
  {
    let writeCalled = false
    const canceled = await saveGiftCardPngImage(
      { pngBase64: sampleBase64, defaultFileName: 'card' },
      {
        showSaveDialog: async () => ({ canceled: true, filePath: '/tmp/ignored.png' }),
        writeFile: async () => { writeCalled = true },
      },
    )
    eq(canceled.saved, false, 'cancel returns saved:false')
    eq(canceled.canceled, true, 'cancel returns canceled:true')
    check(!writeCalled, 'cancel never writes a file')

    let writeCalledNoPath = false
    const noPath = await saveGiftCardPngImage(
      { pngBase64: sampleBase64 },
      {
        showSaveDialog: async () => ({ canceled: false }),
        writeFile: async () => { writeCalledNoPath = true },
      },
    )
    eq(noPath.saved, false, 'missing filePath returns saved:false')
    eq(noPath.canceled, true, 'missing filePath returns canceled:true')
    check(!writeCalledNoPath, 'missing filePath never writes a file')
  }
  {
    await assert.rejects(
      () =>
        saveGiftCardPngImage(
          { pngBase64: sampleBase64 },
          {
            showSaveDialog: async () => ({ canceled: false, filePath: '/tmp/fail.png' }),
            writeFile: async () => {
              throw new Error('disk write failed for FTGC-AAAA-BBBB-CCCC-DDDD')
            },
          },
        ),
      (err) => err instanceof Error && err.message.includes('FTGC-'),
      'write failure propagates gift-card-coded error to the IPC boundary',
    )
    const scrubbed = scrubGiftCardError('disk write failed for FTGC-AAAA-BBBB-CCCC-DDDD')
    check(!scrubbed.includes('FTGC-AAAA-BBBB-CCCC-DDDD'), 'error path scrub removes FTGC code from save failure')

    await assert.rejects(
      () =>
        saveGiftCardPngImage(
          { pngBase64: 'not-base64!!!' },
          {
            showSaveDialog: async () => {
              throw new Error('dialog must not be called for invalid PNG')
            },
            writeFile: async () => {},
          },
        ),
      /Invalid gift card image encoding/,
      'save validates PNG before opening the save dialog',
    )
  }

  // ── copyGiftCardPngImage ──
  {
    let clipboardBuffer = null
    const copied = await copyGiftCardPngImage(
      { pngBase64: sampleBase64 },
      {
        writeClipboardPng: (pngBuffer) => {
          clipboardBuffer = Buffer.from(pngBuffer)
        },
      },
    )
    eq(copied.copied, true, 'copy resolves copied:true')
    check(clipboardBuffer !== null, 'clipboard writer was called')
    check(clipboardBuffer.equals(samplePng), 'clipboard writer receives exact decoded PNG bytes')
  }
  {
    let clipboardCalled = false
    await assert.rejects(
      () =>
        copyGiftCardPngImage(
          { pngBase64: Buffer.alloc(96, 0x55).toString('base64') },
          {
            writeClipboardPng: () => { clipboardCalled = true },
          },
        ),
      /not a PNG/,
      'copy rejects invalid PNG bytes before touching clipboard',
    )
    check(!clipboardCalled, 'clipboard writer is not called for invalid PNG')

    let emptyImageError = ''
    try {
      await copyGiftCardPngImage(
        { pngBase64: sampleBase64 },
        {
          writeClipboardPng: () => {
            throw new Error('Could not decode gift card PNG image FTGC-AAAA-BBBB-CCCC-DDDD')
          },
        },
      )
    } catch (err) {
      emptyImageError = err instanceof Error ? err.message : String(err)
    }
    check(emptyImageError.includes('Could not decode gift card PNG image'), 'copy propagates native image failure')
    check(!scrubGiftCardError(emptyImageError).includes('FTGC-AAAA-BBBB-CCCC-DDDD'), 'copy failure scrub removes FTGC code')
  }

  // ── static contract checks: ipc.ts ──
  {
    const ipcSrc = readFileSync(join(__dirname, 'ipc.ts'), 'utf8')
    const helperSrc = readFileSync(join(__dirname, 'giftCardImageIpc.ts'), 'utf8')
    const preloadSrc = readFileSync(join(__dirname, '../../../preload/index.ts'), 'utf8')

    check(!/from\s+['"]electron['"]/.test(helperSrc), 'helper module has no top-level electron import')
    check(!/import\s*\(\s*['"]electron['"]\s*\)/.test(helperSrc), 'helper module performs no electron dynamic import')
    check(!/\bsetTimeout\b|\bPromise\.race\b/.test(helperSrc), 'helper module applies no timeout to native save dialog')

    const electronImports = ipcSrc.match(/^import[^\n]*from\s+['"]electron['"][^\n]*$/gm) ?? []
    check(electronImports.length > 0, 'ipc.ts imports electron for ipcMain')
    check(
      electronImports.every((line) => !/\b(dialog|clipboard|nativeImage)\b/.test(line)),
      'ipc.ts has no top-level dialog/clipboard/nativeImage import',
    )

    const extractHandler = (channel) => {
      const marker = `ipcMain.handle('${channel}'`
      const start = ipcSrc.indexOf(marker)
      assert.notEqual(start, -1, `${channel} handler not found`)
      const rest = ipcSrc.slice(start + marker.length)
      const next = rest.indexOf('ipcMain.handle(')
      return next === -1 ? rest : rest.slice(0, next)
    }

    const redeemIdx = ipcSrc.indexOf("ipcMain.handle('modelAuth:fatiaoaiRedeemGiftCard'")
    const saveIdx = ipcSrc.indexOf("ipcMain.handle('modelAuth:sharingSaveGiftCardImage'")
    const copyIdx = ipcSrc.indexOf("ipcMain.handle('modelAuth:sharingCopyGiftCardImage'")
    check(redeemIdx !== -1 && saveIdx > redeemIdx, 'save handler registered after fatiaoaiRedeemGiftCard')
    check(copyIdx > saveIdx, 'copy handler registered after save handler')

    const saveBlock = extractHandler('modelAuth:sharingSaveGiftCardImage')
    check(
      saveBlock.includes("if (!checkSender(e)) return failure('Untrusted sender')"),
      'save handler is sender-gated with checkSender',
    )
    check(saveBlock.includes('z.object({'), 'save handler validates params with zod')
    check(saveBlock.includes('pngBase64: z.string().min(1).max(6_000_000)'), 'save handler bounds pngBase64 input length')
    check(saveBlock.includes('defaultFileName: z.string().max(128).optional()'), 'save handler bounds defaultFileName length')
    check(saveBlock.includes("await import('electron')"), 'save handler lazily imports electron')
    check(saveBlock.includes('dialog.showSaveDialog'), 'save handler uses dialog.showSaveDialog')
    check(saveBlock.includes('saveGiftCardPngImage'), 'save handler delegates to saveGiftCardPngImage')
    check(saveBlock.includes('scrubGiftCardCodes'), 'save handler scrubs gift card codes in errors')
    check(saveBlock.includes('sanitizeOAuthError'), 'save handler sanitizes errors')

    const copyBlock = extractHandler('modelAuth:sharingCopyGiftCardImage')
    check(
      copyBlock.includes("if (!checkSender(e)) return failure('Untrusted sender')"),
      'copy handler is sender-gated with checkSender',
    )
    check(copyBlock.includes('z.object({'), 'copy handler validates params with zod')
    check(copyBlock.includes('pngBase64: z.string().min(1).max(6_000_000)'), 'copy handler bounds pngBase64 input length')
    check(copyBlock.includes("await import('electron')"), 'copy handler lazily imports electron')
    check(copyBlock.includes('clipboard.writeImage'), 'copy handler writes image to clipboard')
    check(copyBlock.includes('nativeImage.createFromBuffer'), 'copy handler decodes PNG with nativeImage')
    check(copyBlock.includes('image.isEmpty()'), 'copy handler fails on empty native image')
    check(copyBlock.includes('copyGiftCardPngImage'), 'copy handler delegates to copyGiftCardPngImage')
    check(copyBlock.includes('scrubGiftCardCodes'), 'copy handler scrubs gift card codes in errors')
    check(copyBlock.includes('sanitizeOAuthError'), 'copy handler sanitizes errors')

    const saveMethodRe =
      /modelAuthSharingSaveGiftCardImage\s*:\s*\(params:\s*\{\s*pngBase64:\s*string;\s*defaultFileName\?:\s*string\s*\}\)\s*:\s*Promise<unknown>\s*=>\s*ipcRenderer\.invoke\('modelAuth:sharingSaveGiftCardImage',\s*params\)/
    check(saveMethodRe.test(preloadSrc), 'preload exposes modelAuthSharingSaveGiftCardImage with frozen contract')
    const copyMethodRe =
      /modelAuthSharingCopyGiftCardImage\s*:\s*\(params:\s*\{\s*pngBase64:\s*string\s*\}\)\s*:\s*Promise<unknown>\s*=>\s*ipcRenderer\.invoke\('modelAuth:sharingCopyGiftCardImage',\s*params\)/
    check(copyMethodRe.test(preloadSrc), 'preload exposes modelAuthSharingCopyGiftCardImage with frozen contract')
    check(
      preloadSrc.indexOf('modelAuthSharingSaveGiftCardImage') > preloadSrc.indexOf('modelAuthSharingDeleteGiftCard') &&
        preloadSrc.indexOf('modelAuthSharingCopyGiftCardImage') > preloadSrc.indexOf('modelAuthSharingSaveGiftCardImage'),
      'preload methods sit right after modelAuthSharingDeleteGiftCard in contract order',
    )
  }
} catch (err) {
  failed += 1
  console.error('UNEXPECTED ERROR:', err)
}

function checkThrows(label, fn) {
  let threw = false
  try {
    fn()
  } catch {
    threw = true
  }
  check(label, threw)
}

console.log(`\nRESULT: ${failed === 0 ? 'ok' : 'FAILED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exitCode = 1
