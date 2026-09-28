// crypto.js — AES-128-ECB helpers for the WeChat (iLink) channel.
//
// Pure ESM, node:crypto only, no module-level mutable state (the pack is
// loaded twice: main backend and pi-extension worker — both must share nothing).
//
// The single most error-prone detail of this protocol is the key encoding:
//   - getuploadurl request field `aeskey`  = hex STRING (32 chars)
//   - message media field    `aes_key`     = base64 OF THAT HEX STRING
// i.e. base64("0011...ee"), NOT base64 of the 16 raw bytes. Decoding is
// base64decode -> utf8 string -> hex decode -> 16 bytes. Writing raw bytes
// instead makes the peer render a grey block / corrupt file.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const BLOCK = 16

/** Padded (PKCS7, constant-pad) size for a raw payload of n bytes. */
export function pkcs7PaddedSize(n) {
  const raw = Number(n)
  if (!Number.isFinite(raw) || raw < 0) throw new RangeError('pkcs7PaddedSize: n must be >= 0')
  return Math.ceil((Math.floor(raw) + 1) / BLOCK) * BLOCK
}

function assertKey(key) {
  const buf = Buffer.isBuffer(key) ? key : Buffer.from(key)
  if (buf.length !== BLOCK) throw new RangeError(`AES-128 key must be ${BLOCK} bytes, got ${buf.length}`)
  return buf
}

/** AES-128-ECB encrypt with PKCS7 padding. Returns a Buffer. */
export function aesEcbEncrypt(buf, key16) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const cipher = createCipheriv('aes-128-ecb', assertKey(key16), null)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

/** AES-128-ECB decrypt, stripping PKCS7 padding. Returns a Buffer. */
export function aesEcbDecrypt(buf, key16) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const decipher = createDecipheriv('aes-128-ecb', assertKey(key16), null)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(data), decipher.final()])
}

/**
 * hex string (32 chars) -> base64 of that hex STRING (protocol `media.aes_key`).
 */
export function aesKeyToApi(hexKey) {
  const hex = String(hexKey)
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new RangeError('aes key must be 32 hex chars')
  return Buffer.from(hex, 'utf8').toString('base64')
}

/**
 * base64 of the hex string -> 16-byte key Buffer (protocol `media.aes_key`).
 */
export function aesKeyFromApi(b64) {
  const hex = Buffer.from(String(b64), 'base64').toString('utf8')
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new RangeError('decoded aes key is not 32 hex chars')
  return Buffer.from(hex, 'hex')
}

/** Fresh random 16-byte key as a 32-char hex string. */
export function randomAesKeyHex() {
  return randomBytes(BLOCK).toString('hex')
}
