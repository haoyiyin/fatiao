// crypto.selfcheck.mjs — AES-128-ECB + key encoding assertions.
// Pure: no network, no fixtures. Exit 1 on any failure.

import {
  aesEcbEncrypt,
  aesEcbDecrypt,
  pkcs7PaddedSize,
  aesKeyToApi,
  aesKeyFromApi,
  randomAesKeyHex,
} from './crypto.js'

let fails = 0
function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function assert(name, got, want) {
  const ok = eq(got, want)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
  if (!ok) fails++
}
function assertTrue(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (!cond) fails++
}

// ── PKCS7 constant-pad sizes ──
assert('pkcs7 0', pkcs7PaddedSize(0), 16)
assert('pkcs7 15', pkcs7PaddedSize(15), 16)
assert('pkcs7 16', pkcs7PaddedSize(16), 32)
assert('pkcs7 17', pkcs7PaddedSize(17), 32)
assert('pkcs7 31', pkcs7PaddedSize(31), 32)
assert('pkcs7 32', pkcs7PaddedSize(32), 48)

// ── AES-128-ECB NIST F.1.1 known-answer vector ──
{
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex')
  const pt = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
  const ct = aesEcbEncrypt(pt, key)
  // Exact 16-byte input -> PKCS7 appends a full block, so 32 bytes out.
  assert('nist ciphertext length', ct.length, 32)
  assert('nist first block', ct.subarray(0, 16).toString('hex'), '69c4e0d86a7b0430d8cdb78070b4c55a')
  assert('nist decrypt', aesEcbDecrypt(ct, key).toString('hex'), pt.toString('hex'))
}

// ── random key round-trips across payload sizes ──
for (const len of [0, 1, 15, 16, 17, 100, 1800]) {
  const key = Buffer.from(randomAesKeyHex(), 'hex')
  const data = Buffer.alloc(len, 7)
  const ct = aesEcbEncrypt(data, key)
  assert(`aes ciphertext size ${len}`, ct.length, pkcs7PaddedSize(len))
  assert(`aes round-trip ${len}`, aesEcbDecrypt(ct, key).equals(data), true)
}

// ── key encoding: base64(hex STRING), not base64(raw bytes) ──
{
  const hex = '000102030405060708090a0b0c0d0e0f'
  const api = aesKeyToApi(hex)
  assert('aesKeyToApi = base64(hex string)', api, Buffer.from(hex, 'utf8').toString('base64'))
  // Guard against the classic bug: base64 of the raw 16 bytes is different.
  assertTrue('aesKeyToApi is not base64(raw bytes)', api !== Buffer.from(hex, 'hex').toString('base64'))
  const back = aesKeyFromApi(api)
  assert('aesKeyFromApi byte length', back.length, 16)
  assert('aesKeyFromApi round-trip', back.toString('hex'), hex)
  assert('aesKeyFromApi from random', aesKeyFromApi(aesKeyToApi(randomAesKeyHex())).length, 16)
  assertTrue('randomAesKeyHex shape', /^[0-9a-f]{32}$/.test(randomAesKeyHex()))
}

// ── invalid inputs fail closed ──
{
  let t1 = false
  try { aesKeyToApi('short') } catch { t1 = true }
  assertTrue('aesKeyToApi rejects short hex', t1)
  let t2 = false
  try { aesKeyFromApi(Buffer.from('nothex', 'utf8').toString('base64')) } catch { t2 = true }
  assertTrue('aesKeyFromApi rejects non-hex payload', t2)
  let t3 = false
  try { aesEcbEncrypt(Buffer.alloc(4), Buffer.alloc(8)) } catch { t3 = true }
  assertTrue('aesEcbEncrypt rejects short key', t3)
}

console.log(`\ncrypto.selfcheck: ${fails === 0 ? 'PASS' : 'FAIL'} (${fails} failed)`)
process.exit(fails === 0 ? 0 : 1)
