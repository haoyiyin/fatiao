/**
 * acpErrorBanner.ts — Antigravity (`agy`) warning-banner detection, leading
 * banner holdback for streaming, empty-reply continuation prompts, and model +
 * `thought_level` config selection helpers.
 *
 * No electron imports: this module is transitively bundled into agentWorker.js.
 */

export type AcpBannerError = {
  status: number;
  code:
    | 'E_ACP_UPSTREAM_ERROR'
    | 'E_ACP_UNAVAILABLE'
    | 'E_ACP_RATE_LIMITED'
    | 'E_ACP_AUTH_REQUIRED'
    | 'E_ACP_OVERLOADED'
    | 'E_ACP_CONTENT_FILTER';
  message: string;
  retryable: boolean;
};

export const ACP_EMPTY_REPLY_PROMPT =
  'Your last reply was empty. Continue: make the tool call you were about to make, or give your answer.';

export const ACP_TOOL_OFF_PROMPT =
  'Your last reply was empty. The built-in tool you called is turned off in this session, so that call did not run. This is not the user refusing access to the project, and there is no need to ask for workspace access or permission. Continue with the tools you were given: make the tool call you need with one of them, or give your answer.';

const AGY_NOTICE_LINE_PATTERNS: readonly RegExp[] = [
  /^[A-Z][A-Za-z ]{0,40}: https:\/\/\S+$/,
  /^Error ID: [\w-]+$/
];

function isAgyNoticeMetadataLine(line: string): boolean {
  return AGY_NOTICE_LINE_PATTERNS.some((pattern) => pattern.test(line));
}

export function isAgyRateLimitRetryLogLine(line: string): boolean {
  const text = String(line ?? '');
  if (!/attempt\s+\d+\s+failed\b/i.test(text)) return false;
  if (!/\bretrying\s+in\b/i.test(text)) return false;
  return /\bHTTP\s*429\b|\bcode\s*429\b|\bRESOURCE_EXHAUSTED\b|\bResourceExhausted\b/i.test(text);
}

export function isAgyNoCapacityLogLine(line: string): boolean {
  if (typeof line !== 'string' || line.length === 0) return false;
  if (!/\bno capacity available for model\b/i.test(line)) return false;
  return (
    /\b(?:HTTP\s*503|code\s*503|Unavailable)\b/i.test(line) ||
    /\bretrying\s+in\b/i.test(line) ||
    /\bagent executor error\b/i.test(line)
  );
}

export function isAgyContentSafetyLogLine(line: string): boolean {
  if (typeof line !== 'string' || line.trim().length === 0) return false;
  return /\bA response attempt was blocked by content safety filters\b/i.test(line);
}

export type AcpLogSignal = {
  kind: 'rate_limit_retry' | 'no_capacity_503' | 'content_safety_400' | 'precheck_429' | 'precheck_fallback';
  detail: string;
};

const ACP_GLOG_PREFIX = /^\s*[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\s\]]+:\d+\]\s*/;

export function classifyAcpLogLine(line: string): AcpLogSignal | null {
  if (typeof line !== 'string') return null;
  const message = line.replace(ACP_GLOG_PREFIX, '').trim();
  if (!message) return null;

  if (isAgyContentSafetyLogLine(message)) {
    return { kind: 'content_safety_400', detail: message };
  }
  if (isAgyNoCapacityLogLine(message)) {
    return { kind: 'no_capacity_503', detail: message };
  }
  if (isAgyRateLimitRetryLogLine(message)) {
    return { kind: 'rate_limit_retry', detail: message };
  }

  if (/Monitor\s+sir_flash_lite\s+FINISHED:/i.test(message)) {
    const reasonMatch = /reason="((?:[^"\\]|\\.)*)"/i.exec(message);
    if (reasonMatch) {
      const reason = reasonMatch[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      if (/\bcode\s*429\b|\bRESOURCE_?EXHAUSTED\b/i.test(reason)) {
        return { kind: 'precheck_429', detail: reason };
      }
    }
  }

  if (/(?:^|:\s*)parent sir_flash_lite failed(?:,\s*running it anyway)?\s*$/.test(message)) {
    return { kind: 'precheck_fallback', detail: message.trim() };
  }

  return null;
}

function bannerError(
  status: number,
  code: AcpBannerError['code'],
  message: string,
  retryable: boolean
): AcpBannerError {
  return { status, code, message, retryable };
}

export function detectAgyWarningBanner(text: string): AcpBannerError | null {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized || !normalized.startsWith('⚠')) return null;

  const lines = normalized.split('\n');
  const firstLine = lines[0].trim();
  if (!firstLine.startsWith('⚠')) return null;

  const hasContentSafetyRefusal =
    /\bA response attempt was blocked by content safety filters\b/i.test(normalized);
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      !isAgyNoticeMetadataLine(trimmed) &&
      !/^A response attempt was blocked by content safety filters\b/i.test(trimmed)
    ) {
      return null;
    }
  }

  if (/^⚠\s+failed to construct executor\b/i.test(firstLine)) {
    return bannerError(502, 'E_ACP_UPSTREAM_ERROR', firstLine, true);
  }
  if (/^⚠\s+Agent execution terminated due to error\b/i.test(firstLine)) {
    return bannerError(502, 'E_ACP_UPSTREAM_ERROR', firstLine, true);
  }
  if (/^⚠\s+There was a network issue connecting to the server\b/i.test(firstLine)) {
    return bannerError(503, 'E_ACP_UNAVAILABLE', firstLine, true);
  }
  if (
    /^⚠\s+(?:RESOURCE_EXHAUSTED\b|Your AI credits balance is too low\b|Individual quota reached\b|Third-party quota reached\b|\d+-(?:hour|day|week|month)\s+(?:[A-Za-z-]+\s+){0,3}usage limit reached\b)/i.test(
      firstLine
    )
  ) {
    return bannerError(429, 'E_ACP_RATE_LIMITED', firstLine, true);
  }
  if (/^⚠\s+(?:PERMISSION_DENIED\b|This service has been disabled\b|Verification Required\b)/i.test(firstLine)) {
    return bannerError(403, 'E_ACP_AUTH_REQUIRED', firstLine, false);
  }
  if (/^⚠\s+Our servers are experiencing high traffic right now\b/i.test(firstLine)) {
    return bannerError(503, 'E_ACP_OVERLOADED', firstLine, true);
  }
  if (/^⚠\s+(?:UNAUTHENTICATED\b|Authentication expired\b)/i.test(firstLine)) {
    return bannerError(401, 'E_ACP_AUTH_REQUIRED', firstLine, false);
  }
  if (hasContentSafetyRefusal) {
    return bannerError(400, 'E_ACP_CONTENT_FILTER', firstLine, false);
  }

  const generic = /^⚠\s+([A-Z][A-Z0-9_]*)\s+\(code\s+(\d{3})\):\s*(.*)$/.exec(firstLine);
  if (generic) {
    const statusCode = Number(generic[2]);
    const detail = generic[3] ?? '';
    if (/\bcontent safety filters?\b/i.test(detail)) {
      return bannerError(400, 'E_ACP_CONTENT_FILTER', firstLine, false);
    }
    if (statusCode === 429) {
      return bannerError(429, 'E_ACP_RATE_LIMITED', firstLine, true);
    }
    if (statusCode === 401 || statusCode === 403) {
      return bannerError(statusCode, 'E_ACP_AUTH_REQUIRED', firstLine, false);
    }
    if (statusCode === 503) {
      const overloaded = /\bno capacity available\b/i.test(detail);
      return bannerError(
        503,
        overloaded ? 'E_ACP_OVERLOADED' : 'E_ACP_UNAVAILABLE',
        firstLine,
        true
      );
    }
    if (statusCode === 400) {
      return bannerError(400, 'E_ACP_UPSTREAM_ERROR', firstLine, false);
    }
    if (statusCode >= 500) {
      return bannerError(502, 'E_ACP_UPSTREAM_ERROR', firstLine, true);
    }
  }
  return null;
}

export function mightBeLeadingWarningBanner(buffered: string): boolean {
  const raw = String(buffered ?? '');
  const trimmed = raw.replace(/^[\r\n\s]+/, '');
  if (trimmed.length === 0) return raw.length <= 16;
  if (!trimmed.startsWith('⚠')) return false;
  if (trimmed.length > 400) return false;

  const normalized = trimmed.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  for (const line of lines.slice(1)) {
    const candidate = line.trim();
    if (!candidate) continue;
    if (!isAgyNoticeMetadataLine(candidate)) return false;
  }
  return true;
}

export type AcpConfigSelectOption = {
  value: string;
  name?: string;
};

export type AcpConfigOption = {
  id: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<AcpConfigSelectOption | { options?: AcpConfigSelectOption[] }>;
};

export type AcpModelThoughtSelection = {
  modelConfigId: string;
  modelValue: string;
  thoughtConfigId?: string;
  thoughtValue?: string;
};

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
type EffortLevel = (typeof EFFORT_ORDER)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeReasoningEffort(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  switch (value) {
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
      return value;
    case 'xhigh':
    case 'x-high':
    case 'max':
    case 'ultra':
      return 'xhigh';
    case 'none':
    case 'off':
    case 'disabled':
      return undefined;
    default:
      return undefined;
  }
}

export function extractRequestedReasoningEffort(body: Record<string, unknown> | undefined): string | undefined {
  if (!body || typeof body !== 'object') return undefined;

  const directCandidates: unknown[] = [
    body.reasoning_effort,
    isRecord(body.reasoning) ? body.reasoning.effort : undefined,
    isRecord(body.output_config) ? body.output_config.effort : undefined
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return normalizeReasoningEffort(candidate);
    }
  }

  const thinking = body.thinking;
  if (isRecord(thinking)) {
    const type = thinking.type;
    const budget = thinking.budget_tokens;
    if ((type === 'enabled' || type === 'adaptive') && typeof budget === 'number' && Number.isFinite(budget)) {
      if (budget <= 2048) return 'low';
      if (budget <= 8192) return 'medium';
      return 'high';
    }
  }
  return undefined;
}

function collectSelectOptions(raw: unknown, out: AcpConfigSelectOption[] = []): AcpConfigSelectOption[] {
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.value === 'string') {
      out.push({
        value: item.value,
        ...(typeof item.name === 'string' ? { name: item.name } : {})
      });
    } else if (Array.isArray(item.options)) {
      collectSelectOptions(item.options, out);
    }
  }
  return out;
}

function findConfigOption(
  configOptions: readonly AcpConfigOption[] | undefined,
  category: 'model' | 'thought_level'
): AcpConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.find(
    (option) => option && typeof option === 'object' && (option.category === category || option.id === category)
  );
}

function modelSelectValues(configOptions: unknown): AcpConfigSelectOption[] {
  if (!Array.isArray(configOptions)) return [];
  const modelOption = (configOptions as AcpConfigOption[]).find(
    (option) => option && typeof option === 'object' && (option.category === 'model' || option.id === 'model')
  );
  if (!modelOption) return [];
  return collectSelectOptions(modelOption.options).filter((option) => option.value.length > 0);
}

export function isCatalogDegraded(sessionResult: any): boolean {
  if (!sessionResult || typeof sessionResult !== 'object') return false;

  const configOptions = sessionResult.configOptions;
  const models = isRecord(sessionResult.models) ? sessionResult.models : undefined;
  const modelValues = modelSelectValues(configOptions);
  const hasAvailableModels =
    Array.isArray(models?.availableModels) && (models.availableModels as unknown[]).length > 0;
  const hasCurrentModel =
    typeof models?.currentModelId === 'string' && (models.currentModelId as string).trim().length > 0;

  if (Array.isArray(configOptions) && modelValues.length === 0 && !hasAvailableModels && !hasCurrentModel) {
    return true;
  }
  if (
    Array.isArray(models?.availableModels) &&
    (models.availableModels as unknown[]).length === 0 &&
    modelValues.length === 0 &&
    !hasCurrentModel
  ) {
    return true;
  }
  return false;
}

export function resolveModelConfigSelection(
  configOptions: readonly AcpConfigOption[] | undefined,
  requestedModel: string,
  requestedEffort?: string
): { modelConfigId: string; modelValue: string; desiredEffort?: string } | null {
  const config = findConfigOption(configOptions, 'model');
  if (!config) return null;
  const options = collectSelectOptions(config.options);
  if (options.length === 0) return null;

  const requested = typeof requestedModel === 'string' ? requestedModel : '';
  let target = options.find((option) => option.value === requested);
  let suffixEffort: string | undefined;

  if (!target && requested) {
    let best: AcpConfigSelectOption | undefined;
    let bestEffort: string | undefined;
    for (const option of options) {
      if (!option.value) continue;
      const prefix = `${option.value}-`;
      if (!requested.startsWith(prefix)) continue;
      const suffix = requested.slice(prefix.length);
      if (!(EFFORT_ORDER as readonly string[]).includes(suffix)) continue;
      if (!best || option.value.length > best.value.length) {
        best = option;
        bestEffort = suffix;
      }
    }
    if (best) {
      target = best;
      suffixEffort = bestEffort;
    }
  }

  if (!target) return null;
  const desiredEffort = requestedEffort !== undefined ? requestedEffort : suffixEffort;
  return {
    modelConfigId: config.id,
    modelValue: target.value,
    desiredEffort
  };
}

export function resolveThoughtLevelValue(
  configOptions: readonly AcpConfigOption[] | undefined,
  desiredEffort: string | undefined
): { thoughtConfigId: string; thoughtValue: string } | null {
  if (!desiredEffort) return null;
  const config = findConfigOption(configOptions, 'thought_level');
  if (!config) return null;

  const available: Array<{ value: string; level: EffortLevel; index: number }> = [];
  for (const option of collectSelectOptions(config.options)) {
    const normalized = option.value.trim().toLowerCase();
    const index = (EFFORT_ORDER as readonly string[]).indexOf(normalized);
    if (index >= 0) {
      available.push({ value: option.value, level: normalized as EffortLevel, index });
    }
  }
  if (available.length === 0) return null;

  const wantedRaw = desiredEffort.trim().toLowerCase();
  const wanted = normalizeReasoningEffort(wantedRaw) ?? wantedRaw;
  const exact = available.find(
    (candidate) => candidate.value.trim().toLowerCase() === wantedRaw || candidate.level === wanted
  );
  if (exact) return { thoughtConfigId: config.id, thoughtValue: exact.value };

  const desiredIndex = (EFFORT_ORDER as readonly string[]).indexOf(wanted);
  if (desiredIndex < 0) return null;

  let best = available[0];
  let bestDistance = Math.abs(best.index - desiredIndex);
  for (const candidate of available.slice(1)) {
    const distance = Math.abs(candidate.index - desiredIndex);
    if (distance < bestDistance || (distance === bestDistance && candidate.index > best.index)) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return { thoughtConfigId: config.id, thoughtValue: best.value };
}
