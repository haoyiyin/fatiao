// kb-node/errors.mjs — error taxonomy for the pure-Node knowledge runtime.
//
// Every failure the pack can produce is a KbError with a stable `code`. The code
// travels to the renderer as `errorCode`/`fatiaoCode` and is localized by
// ui/client.js; the message is the Chinese fallback. Codes retired with the
// Python sidecar stay listed so old indexes/UI keys keep working.

/** All knowledge-base error codes (superset of the Python-era set). */
export const KB_ERROR = Object.freeze({
  // store / api
  KB_NOT_FOUND: 'E_KB_NOT_FOUND',
  KB_DUPLICATE_NAME: 'E_KB_DUPLICATE_NAME',
  KB_INVALID_ID: 'E_KB_INVALID_ID',
  KB_INVALID_QUERY: 'E_KB_INVALID_QUERY',
  KB_NOT_INGESTED: 'E_KB_NOT_INGESTED',
  KB_INGEST_FAILED: 'E_KB_INGEST_FAILED',
  // parse
  KB_UNSUPPORTED_FORMAT: 'E_KB_UNSUPPORTED_FORMAT',
  KB_PARSE_FAILED: 'E_KB_PARSE_FAILED',
  KB_TESSERACT_FAILED: 'E_KB_TESSERACT_FAILED',
  KB_OCR_EMPTY: 'E_KB_OCR_EMPTY',
  KB_PDF_NO_TEXT: 'E_KB_PDF_NO_TEXT',
  KB_AUDIO_UNAVAILABLE: 'E_KB_AUDIO_UNAVAILABLE',
  KB_AUDIO_UNSUPPORTED: 'E_KB_AUDIO_UNSUPPORTED',
  // embedding
  KB_EMBED_NOT_READY: 'E_KB_EMBED_NOT_READY',
  KB_EMBED_CLOUD: 'E_KB_EMBED_CLOUD',
  KB_EMBED_SELFTEST: 'E_KB_EMBED_SELFTEST',
  // migration (D4: old vectors cannot be rebuilt without the original file)
  KB_NEEDS_REIMPORT: 'E_KB_NEEDS_REIMPORT',
  // lifecycle
  KB_TIMEOUT: 'E_KB_TIMEOUT',
  PLUGIN_DISABLED: 'E_PLUGIN_DISABLED',
  // retired codes (kept so persisted files / locale keys keep resolving)
  KB_SIDECAR_UNREACHABLE: 'E_KB_SIDECAR_UNREACHABLE',
  KB_BOOTSTRAP_FAILED: 'E_KB_BOOTSTRAP_FAILED',
  KB_PYTHON_NOT_FOUND: 'E_KB_PYTHON_NOT_FOUND',
})

/** Default (zh) message per code — the fallback when a thrower passes none. */
export const KB_ERROR_MESSAGE = Object.freeze({
  E_KB_NOT_FOUND: '知识库不存在',
  E_KB_DUPLICATE_NAME: '已存在同名知识库',
  E_KB_INVALID_ID: '无效的知识库标识',
  E_KB_INVALID_QUERY: '检索内容不能为空',
  E_KB_NOT_INGESTED: '知识库尚未入库文档',
  E_KB_INGEST_FAILED: '文件入库失败',
  E_KB_UNSUPPORTED_FORMAT: '不支持的文件格式',
  E_KB_PARSE_FAILED: '文件解析失败',
  E_KB_TESSERACT_FAILED: '这张图片暂时无法识别',
  E_KB_OCR_EMPTY: '图片中没有识别到文字',
  E_KB_PDF_NO_TEXT: '这份 PDF 是扫描件（没有文字层），当前版本还无法识别其中的文字；请上传可复制的 PDF 或图片',
  E_KB_AUDIO_UNAVAILABLE: '这段音频暂时无法识别',
  E_KB_AUDIO_UNSUPPORTED: '暂不支持该音频编码（AAC/M4A），请转成 WAV/MP3 后再导入。',
  E_KB_EMBED_NOT_READY: '嵌入模型未就绪',
  E_KB_EMBED_CLOUD: '云端入库失败，请检查接口地址和密钥',
  E_KB_EMBED_SELFTEST: '知识库嵌入模型在本机无法运行',
  E_KB_NEEDS_REIMPORT: '该知识库需要重新导入',
  E_KB_TIMEOUT: '知识库服务响应超时',
  E_PLUGIN_DISABLED: '该能力所属出厂插件已关闭。',
  E_KB_SIDECAR_UNREACHABLE: '知识库服务不可用',
  E_KB_BOOTSTRAP_FAILED: '知识库运行环境准备失败',
  E_KB_PYTHON_NOT_FOUND: '未找到可用的 Python 运行环境',
})

/** Error carrying the pack's stable code. `fatiaoCode` mirrors `code` for the host. */
export class KbError extends Error {
  /**
   * @param {string} code one of KB_ERROR values
   * @param {string} [message] zh fallback text; defaults to KB_ERROR_MESSAGE[code]
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options) {
    super(message || KB_ERROR_MESSAGE[code] || String(code))
    this.name = 'KbError'
    this.code = code
    this.fatiaoCode = code
    if (options && 'cause' in options) this.cause = options.cause
  }
}

/** Build a KbError. */
export function kbError(code, message, options) {
  return new KbError(code, message, options)
}

/** True for anything thrown by this runtime. */
export function isKbError(err) {
  return !!err && typeof err === 'object' && typeof err.code === 'string' && err.name === 'KbError'
}

/**
 * Normalize an unknown throw into a KbError. Non-KbError values become
 * `fallbackCode` (default E_KB_INGEST_FAILED) with the original text preserved.
 * @param {unknown} err
 * @param {string} [fallbackCode]
 */
export function asKbError(err, fallbackCode = KB_ERROR.KB_INGEST_FAILED) {
  if (isKbError(err)) return err
  const msg = err instanceof Error ? err.message : err === undefined || err === null ? '' : String(err)
  return new KbError(fallbackCode, msg || undefined, { cause: err })
}
