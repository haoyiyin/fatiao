#!/usr/bin/env node
// Plain-node selfcheck: m4a/AAC is a permanently unsupported audio format and
// must not be reported as a transient "could not transcribe" failure.
// Run: node apps/desktop/resources/plugins/knowledge/audioUnsupported.selfcheck.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const { decodeContainerToMono } = await import(fileURLToPath(new URL('./kb-node/parse/containers.mjs', import.meta.url)))
const { KB_ERROR } = await import(fileURLToPath(new URL('./kb-node/errors.mjs', import.meta.url)))
const locales = JSON.parse(readFileSync(join(here, 'locales.json'), 'utf8'))

const tmp = mkdtempSync(join(tmpdir(), 'kb-audio-unsupported-'))
try {
  const file = join(tmp, 'clip.m4a')
  writeFileSync(file, Buffer.from([0, 0, 0, 0x18]))
  await assert.rejects(
    () => decodeContainerToMono(file, 'm4a', join(here, 'vendor')),
    (err) => {
      assert.equal(err.code, KB_ERROR.KB_AUDIO_UNSUPPORTED)
      assert.notEqual(err.code, KB_ERROR.KB_AUDIO_UNAVAILABLE)
      assert.match(String(err.message), /\.m4a/)
      assert.match(String(err.message), /AAC/)
      assert.match(String(err.message), /WAV\/MP3/)
      return true
    },
  )
  for (const loc of ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']) {
    const msg = locales[loc]?.['kb.err.E_KB_AUDIO_UNSUPPORTED']
    assert.equal(typeof msg, 'string', `${loc} missing kb.err.E_KB_AUDIO_UNSUPPORTED`)
    assert.match(msg, /AAC\/M4A/, `${loc} must name the unsupported codecs`)
    assert.match(msg, /WAV/, `${loc} must tell the user to use WAV`)
    assert.match(msg, /MP3/, `${loc} must tell the user to use MP3`)
  }
  const backend = readFileSync(join(here, 'backend.js'), 'utf8')
  assert.match(
    backend,
    /KB_PERMANENT_FAILURE_CODES\s*=\s*new Set\(\[[^\]]*E_KB_AUDIO_UNSUPPORTED/,
    'unsupported audio is a permanent failure (no self-heal retry loop)',
  )
  console.log('PASS: m4a/AAC is rejected permanently and every locale says how to recover')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
