// kb-node/parse/ocr.mjs — PP-OCRv4 (det + cls + rec) on the pack-vendored ORT.
//
// Port of the S2 spike (docs/plans/kb-ocr-spike.md) into shipped code:
//   - the spike's @napi-rs/canvas image I/O is replaced by image.mjs (PNG/BMP)
//     plus own bilinear resize/crop/rotate;
//   - sessions are opened lazily, once per vendor dir, and every Run is
//     serialized (same reasoning as the embedding batcher: the intra-op pool is
//     shared, overlapping Runs only steal each other's threads).
// A missing/short payload throws E_KB_TESSERACT_FAILED, never an empty string.

import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodeImageBuffer, resizeRgba, cropRgba, rotate180Rgba } from './image.mjs'
import { kbError, KB_ERROR, asKbError } from '../errors.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK_ROOT = dirname(dirname(HERE))
const DEFAULT_VENDOR_DIR = join(PACK_ROOT, 'vendor')
const require = createRequire(import.meta.url)

const DET_LIMIT = 960
const DET_THRESH = 0.3
const DET_BOX_THRESH = 0.6
const DET_UNCLIP = 1.5
const REC_H = 48
const REC_W = 320
const CLS_THRESH = 0.9
const IMAGENET_MEAN = [0.485, 0.456, 0.406]
const IMAGENET_STD = [0.229, 0.224, 0.225]
const OCR_FILES = {
  det: 'ch_PP-OCRv4_det_infer.onnx',
  rec: 'ch_PP-OCRv4_rec_infer.onnx',
  cls: 'ch_ppocr_mobile_v2.0_cls_infer.onnx',
  dict: 'ppocr_keys_v1.txt',
}

const sessionCache = new Map()
const locks = new WeakMap()

function serialize(session, fn) {
  const prev = locks.get(session) || Promise.resolve()
  const next = prev.then(fn, fn)
  locks.set(session, next.catch(() => {}))
  return next
}

function loadDict(path) {
  const raw = readFileSync(path, 'utf8')
  const lines = raw.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return ['blank', ...lines.map((l) => l.replace(/[\r\n]+$/, '')), ' ']
}

function ctcDecode(logits, T, C, character) {
  let out = ''
  let prev = -1
  for (let t = 0; t < T; t++) {
    let best = 0
    let bestP = -Infinity
    const base = t * C
    for (let c = 0; c < C; c++) {
      const v = logits[base + c]
      if (v > bestP) { bestP = v; best = c }
    }
    if (best !== 0 && best !== prev) out += character[best] ?? ''
    prev = best
  }
  return out
}

function rgbaToCHW(rgba, w, h, mean, std, order) {
  const out = new Float32Array(3 * w * h)
  const n = w * h
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4] / 255
    const g = rgba[i * 4 + 1] / 255
    const b = rgba[i * 4 + 2] / 255
    const c0 = order === 'bgr' ? b : r
    const c2 = order === 'bgr' ? r : b
    out[i] = (c0 - mean[0]) / std[0]
    out[n + i] = (g - mean[1]) / std[1]
    out[2 * n + i] = (c2 - mean[2]) / std[2]
  }
  return out
}

function connectedBoxes(prob, w, h, thresh) {
  const bin = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i++) if (prob[i] > thresh) bin[i] = 1
  const seen = new Uint8Array(w * h)
  const boxes = []
  const stack = new Int32Array(w * h)
  for (let start = 0; start < w * h; start++) {
    if (!bin[start] || seen[start]) continue
    let sp = 0
    stack[sp++] = start
    seen[start] = 1
    let minX = w, minY = h, maxX = -1, maxY = -1, sum = 0, area = 0
    while (sp > 0) {
      const p = stack[--sp]
      const x = p % w
      const y = (p - x) / w
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      sum += prob[p]; area++
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy
        if (ny < 0 || ny >= h) continue
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue
          const nx = x + dx
          if (nx < 0 || nx >= w) continue
          const np = ny * w + nx
          if (bin[np] && !seen[np]) { seen[np] = 1; stack[sp++] = np }
        }
      }
    }
    if (area < 4) continue
    const bw = maxX - minX + 1
    const bh = maxY - minY + 1
    if (bw < 3 || bh < 3) continue
    const perim = 2 * (bw + bh)
    const dist = perim > 0 ? (bw * bh * DET_UNCLIP) / perim : 0
    const score = sum / area
    if (score < DET_BOX_THRESH) continue
    const x0 = Math.max(0, Math.floor(minX - dist))
    const y0 = Math.max(0, Math.floor(minY - dist))
    const x1 = Math.min(w - 1, Math.ceil(maxX + dist))
    const y1 = Math.min(h - 1, Math.ceil(maxY + dist))
    if (Math.min(x1 - x0 + 1, y1 - y0 + 1) < 3) continue
    boxes.push({ x0, y0, x1, y1, score })
  }
  boxes.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0))
  return boxes
}

function ensurePayload(vendorDir) {
  const dir = join(vendorDir, 'ocr')
  for (const f of Object.values(OCR_FILES)) {
    if (!existsSync(join(dir, f))) {
      throw kbError(KB_ERROR.KB_TESSERACT_FAILED, `OCR payload missing: ${join(dir, f)}`)
    }
  }
  return dir
}

async function getSessions(vendorDir, onLog) {
  const dir = ensurePayload(vendorDir)
  if (sessionCache.has(dir)) return sessionCache.get(dir)
  const promise = (async () => {
    let ort
    try {
      ort = require(join(PACK_ROOT, 'kb-node', 'vendor.cjs')).loadOrt()
    } catch (err) {
      throw kbError(KB_ERROR.KB_TESSERACT_FAILED, `OCR runtime unavailable: ${err && err.message ? err.message : err}`)
    }
    const opts = { graphOptimizationLevel: 'all', executionProviders: ['cpu'] }
    const [det, rec, cls] = await Promise.all([
      ort.InferenceSession.create(join(dir, OCR_FILES.det), opts),
      ort.InferenceSession.create(join(dir, OCR_FILES.rec), opts),
      ort.InferenceSession.create(join(dir, OCR_FILES.cls), opts),
    ])
    const character = loadDict(join(dir, OCR_FILES.dict))
    if (onLog) onLog(`ocr sessions ready (dict ${character.length})`)
    return { ort, det, rec, cls, character }
  })()
  sessionCache.set(dir, promise)
  return promise
}

function detInput(img) {
  const ratio = Math.min(1, DET_LIMIT / Math.max(img.height, img.width))
  const rh = Math.max(32, Math.round((img.height * ratio) / 32) * 32)
  const rw = Math.max(32, Math.round((img.width * ratio) / 32) * 32)
  const resized = resizeRgba(img, rw, rh)
  return { data: rgbaToCHW(resized.data, rw, rh, IMAGENET_MEAN, IMAGENET_STD, 'bgr'), rw, rh }
}

function recInput(crop) {
  const whRatio = crop.width / crop.height
  const recW = Math.max(REC_W, Math.ceil(REC_H * whRatio))
  const rsn = Math.min(recW, Math.max(8, Math.ceil((REC_H * crop.width) / crop.height)))
  const resized = resizeRgba(crop, rsn, REC_H)
  const npx = REC_H * recW
  const buf = new Float32Array(3 * npx)
  for (let y = 0; y < REC_H; y++) {
    for (let x = 0; x < rsn; x++) {
      const i = y * rsn + x
      const r = resized.data[i * 4] / 255
      const g = resized.data[i * 4 + 1] / 255
      const b = resized.data[i * 4 + 2] / 255
      buf[y * recW + x] = (b - 0.5) / 0.5
      buf[npx + y * recW + x] = (g - 0.5) / 0.5
      buf[2 * npx + y * recW + x] = (r - 0.5) / 0.5
    }
  }
  return { data: buf, dims: [1, 3, REC_H, recW] }
}

function clsInput(crop) {
  const resized = resizeRgba(crop, 192, REC_H)
  const npx = REC_H * 192
  const buf = new Float32Array(3 * npx)
  for (let y = 0; y < REC_H; y++) {
    for (let x = 0; x < 192; x++) {
      const i = y * 192 + x
      const r = resized.data[i * 4] / 255
      const g = resized.data[i * 4 + 1] / 255
      const b = resized.data[i * 4 + 2] / 255
      buf[y * 192 + x] = (b - 0.5) / 0.5
      buf[npx + y * 192 + x] = (g - 0.5) / 0.5
      buf[2 * npx + y * 192 + x] = (r - 0.5) / 0.5
    }
  }
  return buf
}

/**
 * OCR a PNG/BMP image file to text.
 * @param {string} absPath
 * @param {{ vendorDir?: string, onLog?: (m: string) => void }} [opts]
 * @returns {Promise<string>}
 */
export async function imageToText(absPath, opts = {}) {
  const vendorDir = opts.vendorDir || DEFAULT_VENDOR_DIR
  const onLog = opts.onLog
  const ext = extname(absPath).toLowerCase().slice(1)
  let img
  try {
    img = await decodeImageBuffer(readFileSync(absPath), ext)
  } catch (err) {
    throw kbError(KB_ERROR.KB_TESSERACT_FAILED, `image decode failed (.${ext}): ${err && err.message ? err.message : err}`)
  }
  const sessions = await getSessions(vendorDir, onLog)
  const { ort, det, rec, cls, character } = sessions
  const di = detInput(img)
  const detOut = await serialize(det, () => det.run({ x: new ort.Tensor('float32', di.data, [1, 3, di.rh, di.rw]) }))
  const detTensor = detOut[det.outputNames[0]] || Object.values(detOut)[0]
  const dw = detTensor.dims[detTensor.dims.length - 1]
  const dh = detTensor.dims[detTensor.dims.length - 2]
  const boxes = connectedBoxes(detTensor.data, dw, dh, DET_THRESH)
  const sx = img.width / dw
  const sy = img.height / dh
  const lines = []
  for (const b of boxes) {
    const px = Math.max(0, Math.floor(b.x0 * sx) - 2)
    const py = Math.max(0, Math.floor(b.y0 * sy) - 2)
    const pw = Math.min(img.width - px, Math.ceil((b.x1 - b.x0 + 1) * sx) + 4)
    const ph = Math.min(img.height - py, Math.ceil((b.y1 - b.y0 + 1) * sy) + 4)
    if (pw < 4 || ph < 4) continue
    let crop = cropRgba(img, px, py, pw, ph)
    if (crop.width / crop.height >= 1.5) {
      const clsOut = await serialize(cls, () => cls.run({ x: new ort.Tensor('float32', clsInput(crop), [1, 3, REC_H, 192]) }))
      const ct = clsOut[cls.outputNames[0]] || Object.values(clsOut)[0]
      if (ct.data.length >= 2 && ct.data[1] > CLS_THRESH) crop = rotate180Rgba(crop)
    }
    const ri = recInput(crop)
    const recOut = await serialize(rec, () => rec.run({ x: new ort.Tensor('float32', ri.data, ri.dims) }))
    const rt = recOut[rec.outputNames[0]] || Object.values(recOut)[0]
    const [, T, C] = rt.dims
    const text = ctcDecode(rt.data, T, C, character)
    if (text) lines.push(text)
  }
  return lines.join('\n')
}

/** Whether the OCR payload looks present (status only, never throws). */
export function ocrStatus(vendorDir = DEFAULT_VENDOR_DIR) {
  const dir = join(vendorDir, 'ocr')
  const missing = Object.values(OCR_FILES).filter((f) => !existsSync(join(dir, f)))
  return { dir, ready: missing.length === 0, missing }
}

export { DEFAULT_VENDOR_DIR, asKbError }
