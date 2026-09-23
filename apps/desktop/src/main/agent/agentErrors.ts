/** Classify model/agent failures for UI (no secrets). */

export type AgentErrorCode =
  | 'E_NO_CREDENTIALS'
  | 'E_MODEL_NOT_FOUND'
  | 'E_NO_RESPONSE'
  | 'E_MODEL_AUTH'
  | 'E_MODEL_RATE'
  | 'E_MODEL_NETWORK'
  | 'E_MODEL_ERROR'
  | 'E_CANCELLED'

const FRIENDLY_ZH: Record<AgentErrorCode, string> = {
  E_NO_CREDENTIALS:
    '未配置模型密钥。请在「设置 → 模型」登录，或在「自定义模型」插件配置页填写密钥后重试。',
  E_MODEL_NOT_FOUND: '找不到所选模型。请在设置中检查模型配置，或换一个模型。',
  E_NO_RESPONSE: '模型无响应。请检查网络与模型配置后重试。',
  E_MODEL_AUTH: '模型鉴权失败。请检查 API Key 是否有效，或重新登录提供商。',
  E_MODEL_RATE: '模型请求过于频繁。请稍后再试。',
  E_MODEL_NETWORK: '无法连接模型服务。请检查网络后重试。',
  E_MODEL_ERROR: '模型调用失败。请稍后重试；若持续失败再检查设置中的模型与密钥。',
  E_CANCELLED: '已取消',
}

export function classifyAgentError(raw: string | undefined | null): {
  code: AgentErrorCode
  message: string
} {
  const msg = (raw ?? '').trim()
  if (!msg || msg === 'cancelled') {
    return { code: 'E_CANCELLED', message: FRIENDLY_ZH.E_CANCELLED }
  }
  if (/No credentials/i.test(msg) || /未配置.*密钥|无凭据/.test(msg)) {
    return { code: 'E_NO_CREDENTIALS', message: FRIENDLY_ZH.E_NO_CREDENTIALS }
  }
  if (/not found in pi registry/i.test(msg) || /找不到.*模型/.test(msg)) {
    return { code: 'E_MODEL_NOT_FOUND', message: FRIENDLY_ZH.E_MODEL_NOT_FOUND }
  }
  // Host JSONL response timeouts are transport/start misses, never a bad key:
  // probe-* = spawn/handshake miss; prompt/setmodel = slow ACK. Never 密钥 copy.
  if (/pi rpc: no response/i.test(msg)) {
    return { code: 'E_NO_RESPONSE', message: FRIENDLY_ZH.E_NO_RESPONSE }
  }
  if (/模型无响应|no response/i.test(msg)) {
    return { code: 'E_NO_RESPONSE', message: FRIENDLY_ZH.E_NO_RESPONSE }
  }
  // Rate-limit BEFORE auth: gateways often wrap an upstream 429 in an outer 401
  // (e.g. `401: {"message":"[codex/gpt-5.6-luna] [429]: The usage limit has
  // been reached (reset after 18m)"}`), and an inner 402 Insufficient Balance is
  // quota/upstream too — not the user's key. Matching auth first misreported
  // every wrapped limit as 模型鉴权失败.
  if (
    /\b429\b|rate.?limit|too many requests|usage limit|quota|\b402\b|insufficient.{0,20}balance|余额不足|配额/i.test(
      msg,
    )
  ) {
    // Distinguish upstream balance exhaustion from transient rate limiting.
    if (/insufficient.{0,20}balance|\b402\b|余额不足/i.test(msg)) {
      return {
        code: 'E_MODEL_RATE',
        message: '模型服务余额不足（上游返回 402）。请充值或更换模型。',
      }
    }
    return { code: 'E_MODEL_RATE', message: FRIENDLY_ZH.E_MODEL_RATE }
  }
  if (
    /\b401\b|\b403\b|Unauthorized|invalid.?api.?key|Incorrect API key|authentication|鉴权失败/i.test(
      msg,
    )
  ) {
    return { code: 'E_MODEL_AUTH', message: FRIENDLY_ZH.E_MODEL_AUTH }
  }
  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONN|EAI_AGAIN|ETIMEDOUT|fetch failed|getaddr|Connection error|connection (failed|refused|reset|timed|closed)|timed out|DNS|无法连接/i.test(
      msg,
    )
  ) {
    return { code: 'E_MODEL_NETWORK', message: FRIENDLY_ZH.E_MODEL_NETWORK }
  }
  if (/模型调用失败/i.test(msg)) {
    return { code: 'E_MODEL_ERROR', message: FRIENDLY_ZH.E_MODEL_ERROR }
  }
  // Unknown raw — still friendly, never dump stack-looking text to UI path
  return { code: 'E_MODEL_ERROR', message: FRIENDLY_ZH.E_MODEL_ERROR }
}
