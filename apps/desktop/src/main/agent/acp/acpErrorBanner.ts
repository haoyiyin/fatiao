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
  actionUrl?: string;
  retryAfterSeconds?: number;
  quotaScope?: 'individual' | 'third_party' | 'plan';
};

export const ACP_EMPTY_REPLY_PROMPT =
  'Your last reply was empty. Continue: make the tool call you were about to make, or give your answer.';

export const ACP_TOOL_OFF_PROMPT =
  'Your last reply was empty. The built-in tool you called is turned off in this session, so that call did not run. This is not the user refusing access to the project, and there is no need to ask for workspace access or permission. Continue with the tools you were given: make the tool call you need with one of them, or give your answer.';

const AGY_NOTICE_LINE_PATTERNS: readonly RegExp[] = [
  /^[A-Z][A-Za-z0-9 ]{0,40}: https:\/\/\S+$/,
  /^Error ID: [\w-]+$/,
  /^Resets (?:in |at )?[^\n]{1,60}\.?$/i
];

const AGY_NOTICE_LINK_LABELS: readonly string[] = [
  'Add AI credits',
  'Upgrade to AI Ultra',
  'Submit Appeal',
  'Upgrade',
  'Learn more',
  'Manage billing',
  'Get more credits'
];

function isAgyNoticeMetadataLine(line: string): boolean {
  return AGY_NOTICE_LINE_PATTERNS.some((pattern) => pattern.test(line));
}

function isResetContinuationPrefix(line: string): boolean {
  if (line.length === 0) return true;
  const lower = line.toLowerCase();
  const literal = 'resets';
  const compared = Math.min(lower.length, literal.length);
  if (lower.slice(0, compared) !== literal.slice(0, compared)) return false;
  if (lower.length <= literal.length) return true;
  if (lower[literal.length] !== ' ') return false;
  return lower.length - literal.length - 1 <= 61;
}

function isLinkLinePrefix(line: string): boolean {
  if (line.length === 0) return true;
  const colon = line.indexOf(':');
  if (colon >= 0) {
    const label = line.slice(0, colon);
    if (!/^[A-Z][A-Za-z0-9 ]{0,40}$/.test(label)) return false;
    const rest = line.slice(colon + 1);
    if (rest.length === 0) return true;
    if (rest[0] !== ' ') return false;
    const afterSpace = rest.slice(1);
    if (afterSpace.length === 0) return true;
    if ('https://'.startsWith(afterSpace)) return true;
    if (afterSpace.startsWith('https://')) return !/\s/.test(afterSpace);
    return false;
  }
  if (!/^[A-Z][A-Za-z0-9 ]{0,40}$/.test(line)) return false;
  const lower = line.toLowerCase();
  return AGY_NOTICE_LINK_LABELS.some((label) => label.toLowerCase().startsWith(lower));
}

function isAgyNoticeMetadataPrefix(line: string): boolean {
  if (isAgyNoticeMetadataLine(line)) return true;
  if (line.length === 0) return true;
  if ('Error ID: '.startsWith(line)) return true;
  if (/^Error ID: [\w-]*$/.test(line)) return true;
  if (isResetContinuationPrefix(line)) return true;
  if (isLinkLinePrefix(line)) return true;
  return false;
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

export function extractVerificationUrl(text: string): string | undefined {
  const input = typeof text === 'string' ? text : '';
  if (!input) return undefined;
  const candidates: string[] = [];
  const re = /https:\/\/[^\s]+/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const raw = match[0].replace(/[.,;:!?)\]}>"']+$/g, '');
    if (!/^https:\/\//i.test(raw)) continue;
    let hostname: string;
    try {
      hostname = new URL(raw).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (hostname === 'support.google.com' || hostname.endsWith('.support.google.com')) {
      continue;
    }
    candidates.push(raw);
  }
  if (candidates.length === 0) return undefined;
  const priority =
    /accounts\.google\.com|myaccount\.google\.com|one\.google\.com|console\.cloud\.google\.com|validation|verify|appeal|billing|credits/i;
  return candidates.find((url) => priority.test(url)) ?? candidates[0];
}

const AGY_MONTH_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
};

function parseClockTime(
  hourRaw: number,
  minute: number,
  ampm?: string
): { hour: number; minute: number } | undefined {
  if (!Number.isInteger(hourRaw) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return undefined;
  }
  if (ampm) {
    if (hourRaw < 1 || hourRaw > 12) return undefined;
    const upper = ampm.toLowerCase();
    let hour = hourRaw % 12;
    if (upper === 'pm') hour += 12;
    return { hour, minute };
  }
  if (hourRaw < 0 || hourRaw > 23) return undefined;
  return { hour: hourRaw, minute };
}

function secondsUntil(targetMs: number, nowMs: number): number | undefined {
  const diff = targetMs - nowMs;
  if (!Number.isFinite(diff) || diff <= 0) return undefined;
  return Math.max(1, Math.ceil(diff / 1000));
}

export function parseAgyResetSeconds(text: string, nowMs = Date.now()): number | undefined {
  const input = typeof text === 'string' ? text : '';
  if (!input) return undefined;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();

  const durationUnit =
    'milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d';
  const relativeRe = new RegExp(
    `\\bresets?(?:\\s+(?:in|after))?\\s+((?:\\d+(?:\\.\\d+)?\\s*(?:${durationUnit})(?![a-z])\\s*)+)`,
    'i'
  );
  const relativeMatch = relativeRe.exec(input);
  if (relativeMatch) {
    const durationText = relativeMatch[1];
    const tokenRe = new RegExp(
      `(\\d+(?:\\.\\d+)?)\\s*(${durationUnit})(?![a-z])`,
      'gi'
    );
    let totalMs = 0;
    let tokens = 0;
    let token: RegExpExecArray | null;
    while ((token = tokenRe.exec(durationText)) !== null) {
      const value = Number(token[1]);
      const unit = token[2].toLowerCase();
      if (!Number.isFinite(value)) return undefined;
      let multiplier = 0;
      if (unit === 'ms' || unit.startsWith('millisecond')) multiplier = 1;
      else if (unit === 's' || unit.startsWith('sec')) multiplier = 1000;
      else if (unit === 'm' || unit.startsWith('min')) multiplier = 60_000;
      else if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) {
        multiplier = 3_600_000;
      } else if (unit === 'd' || unit.startsWith('day')) multiplier = 86_400_000;
      else return undefined;
      totalMs += value * multiplier;
      tokens++;
    }
    if (tokens > 0 && Number.isFinite(totalMs) && totalMs > 0) {
      return Math.max(1, Math.ceil(totalMs / 1000));
    }
  }

  const dateTimeRe =
    /\bresets?\s+(?:at\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*(?:,|\bat\b)?\s*(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?/i;
  const dateTimeMatch = dateTimeRe.exec(input);
  if (dateTimeMatch) {
    const monthIndex = AGY_MONTH_INDEX[dateTimeMatch[1].toLowerCase()];
    if (monthIndex !== undefined) {
      const day = Number(dateTimeMatch[2]);
      const clock = parseClockTime(
        Number(dateTimeMatch[3]),
        Number(dateTimeMatch[4]),
        dateTimeMatch[5]
      );
      if (clock) {
        const base = new Date(now);
        const year = base.getFullYear();
        let target = new Date(year, monthIndex, day, clock.hour, clock.minute, 0, 0);
        if (
          target.getFullYear() !== year ||
          target.getMonth() !== monthIndex ||
          target.getDate() !== day
        ) {
          return undefined;
        }
        if (target.getTime() <= now) {
          target = new Date(year + 1, monthIndex, day, clock.hour, clock.minute, 0, 0);
          if (
            target.getFullYear() !== year + 1 ||
            target.getMonth() !== monthIndex ||
            target.getDate() !== day
          ) {
            return undefined;
          }
        }
        return secondsUntil(target.getTime(), now);
      }
    }
  }

  const timeOfDayRe = /\bresets?(?:\s+at)?\s+(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?/i;
  const timeOfDayMatch = timeOfDayRe.exec(input);
  if (timeOfDayMatch) {
    const clock = parseClockTime(
      Number(timeOfDayMatch[1]),
      Number(timeOfDayMatch[2]),
      timeOfDayMatch[3]
    );
    if (clock) {
      const base = new Date(now);
      let target = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate(),
        clock.hour,
        clock.minute,
        0,
        0
      );
      if (target.getTime() <= now) {
        target = new Date(
          base.getFullYear(),
          base.getMonth(),
          base.getDate() + 1,
          clock.hour,
          clock.minute,
          0,
          0
        );
      }
      return secondsUntil(target.getTime(), now);
    }
  }

  return undefined;
}

const RENEWAL_CONTEXT_RE =
  /\btoken refresh|\brefresh(?:ing)? (?:the )?(?:access |oauth )?token|keyringAuth|\bsaved token\b|oauth2\.googleapis\.com|\btoken source\b/i;
const RENEWAL_STALL_RE =
  /\bbad gateway\b|\bservice unavailable\b|\bgateway time-?out\b|\binternal server error\b|\b50[0-4]\b|\btimed out\b|\btimeout\b|\bdeadline exceeded\b|\bno such host\b|\bconnection (?:refused|reset)\b|\bnetwork is unreachable\b|\bEOF\b|\bproxyconnect\b|\btls handshake\b|\bskipping keyring auth\b/i;
const RENEWAL_REFUSAL_RE = /\binvalid_grant\b|\b(?:invalid|unauthorized)_client\b|\brevoked\b/i;
const RENEWAL_GLOG_PREFIX =
  /^\s*[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]\s*/;

export function isRenewalStalledDetail(text: string): boolean {
  const input = typeof text === 'string' ? text : '';
  if (!input) return false;
  if (RENEWAL_REFUSAL_RE.test(input)) return false;
  for (const line of input.split(/\r?\n/)) {
    const detail = line.replace(RENEWAL_GLOG_PREFIX, '');
    if (RENEWAL_CONTEXT_RE.test(detail) && RENEWAL_STALL_RE.test(detail)) {
      return true;
    }
  }
  return false;
}

function finalizeBannerMetadata(
  banner: AcpBannerError,
  normalized: string,
  firstLine: string
): AcpBannerError {
  if (banner.status === 429) {
    const resetSeconds = parseAgyResetSeconds(normalized);
    if (typeof resetSeconds === 'number' && resetSeconds > 0) {
      banner.retryAfterSeconds = resetSeconds;
    }
    const url = extractVerificationUrl(normalized);
    if (url) banner.actionUrl = url;
    if (/Individual quota reached/i.test(firstLine)) {
      banner.quotaScope = 'individual';
    } else if (/Third-party quota reached/i.test(firstLine)) {
      banner.quotaScope = 'third_party';
    } else if (
      /(?:AI credits balance is too low|\d+-(?:hour|day|week|month)\s+(?:[A-Za-z-]+\s+){0,3}usage limit reached|reached your (?:[A-Za-z0-9.+_-]+\s+){0,6}(?:quota|usage) limit)/i.test(
        firstLine
      )
    ) {
      banner.quotaScope = 'plan';
    }
  } else if (banner.status === 403 && banner.code === 'E_ACP_AUTH_REQUIRED') {
    const url = extractVerificationUrl(normalized);
    if (url) banner.actionUrl = url;
  }
  return banner;
}

export function inferAcpModelLimits(
  model: string,
  env: NodeJS.ProcessEnv = process.env
): { contextWindow: number; maxTokens: number } {
  let name = typeof model === 'string' ? model.trim() : '';
  const slash = name.lastIndexOf('/');
  if (slash >= 0) name = name.slice(slash + 1);
  name = name.toLowerCase();
  let previous = '';
  while (name && name !== previous) {
    previous = name;
    name = name
      .replace(/\[1m\]$/i, '')
      .replace(/-(?:minimal|low|medium|high|xhigh|max)$/i, '')
      .trim();
  }

  if (name === 'gemini-4-carbon') {
    return { contextWindow: 1_048_576, maxTokens: 262_144 };
  }
  if (name === 'gemini-4-neon') {
    const sourceEnv = env ?? {};
    const key = Object.keys(sourceEnv).find(
      (candidate) => candidate.toLowerCase() === 'agy_cli_auto_compact_override'
    );
    const explicitEmpty = key !== undefined && String(sourceEnv[key] ?? '').trim() === '';
    return explicitEmpty
      ? { contextWindow: 524_288, maxTokens: 65_536 }
      : { contextWindow: 1_048_576, maxTokens: 65_536 };
  }
  if (name === 'gemini-3.1-flash-lite' || name.startsWith('gemini-3.1-flash-lite-')) {
    return { contextWindow: 1_048_576, maxTokens: 65_535 };
  }
  if (
    name.startsWith('gemini-4-argon') ||
    name.startsWith('gemini-4-hydrogen') ||
    name.startsWith('gemini-3.8-flash') ||
    name.startsWith('gemini-3.5-flash') ||
    name.startsWith('gemini-2.5-') ||
    name.startsWith('gemini-3-') ||
    /^orchestrator(?:\b|[-_(\s])/i.test(name)
  ) {
    return { contextWindow: 1_048_576, maxTokens: 65_536 };
  }
  if (/^claude-(?:opus|sonnet)-5[.-]5(?:$|[^0-9])/i.test(name)) {
    return { contextWindow: 1_000_000, maxTokens: 64_000 };
  }
  if (/^claude-(?:opus|sonnet)-4[.-]6(?:$|[^0-9])/i.test(name)) {
    return { contextWindow: 250_000, maxTokens: 64_000 };
  }
  if (/^gpt-oss-120b(?:$|[^a-z0-9])/.test(name)) {
    return { contextWindow: 131_072, maxTokens: 32_768 };
  }
  if (name.startsWith('claude')) {
    return { contextWindow: 200_000, maxTokens: 64_000 };
  }
  return { contextWindow: 1_048_576, maxTokens: 65_536 };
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
    return finalizeBannerMetadata(
      bannerError(429, 'E_ACP_RATE_LIMITED', firstLine, true),
      normalized,
      firstLine
    );
  }
  if (
    /^⚠\s+You(?:'ve| have) reached your (?:[A-Za-z0-9.+_-]+\s+){0,6}(?:quota|usage) limit\b/i.test(
      firstLine
    )
  ) {
    return finalizeBannerMetadata(
      bannerError(429, 'E_ACP_RATE_LIMITED', firstLine, true),
      normalized,
      firstLine
    );
  }
  if (/^⚠\s+(?:PERMISSION_DENIED\b|This service has been disabled\b|Verification Required\b)/i.test(firstLine)) {
    return finalizeBannerMetadata(
      bannerError(403, 'E_ACP_AUTH_REQUIRED', firstLine, false),
      normalized,
      firstLine
    );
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
      return finalizeBannerMetadata(
        bannerError(429, 'E_ACP_RATE_LIMITED', firstLine, true),
        normalized,
        firstLine
      );
    }
    if (statusCode === 401 || statusCode === 403) {
      return finalizeBannerMetadata(
        bannerError(statusCode, 'E_ACP_AUTH_REQUIRED', firstLine, false),
        normalized,
        firstLine
      );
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
  if (trimmed.length > 768) return false;

  const normalized = trimmed.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 1) {
    const completeLines = lines.slice(1, -1);
    for (const line of completeLines) {
      const candidate = line.trim();
      if (!candidate) continue;
      if (!isAgyNoticeMetadataLine(candidate)) return false;
    }
    const tail = lines[lines.length - 1].trim();
    if (tail && !isAgyNoticeMetadataPrefix(tail)) return false;
  }
  return true;
}

export type AcpRetryStripperSignal = {
  attemptDetails: string[];
  invalidOutputSeen: boolean;
  capOrMalformedRetriesSeen: number;
};

export type AcpRetryBannerStripper = {
  push(chunk: string): string;
  flush(): string;
  signals(): AcpRetryStripperSignal;
};

type RetryFirstKind = 'attempt' | 'invalid' | 'yourPrev';

type RetrySegment =
  | { type: 'lit'; text: string }
  | { type: 'ws' }
  | { type: 'digits' }
  | { type: 'wordBoundary' }
  | { type: 'anyRest' };

const RETRY_FIRST_LINE_SPECS: ReadonlyArray<{
  kind: RetryFirstKind;
  segments: readonly RetrySegment[];
}> = [
  {
    kind: 'attempt',
    segments: [
      { type: 'lit', text: '⚠' },
      { type: 'ws' },
      { type: 'lit', text: 'Attempt' },
      { type: 'ws' },
      { type: 'digits' },
      { type: 'ws' },
      { type: 'lit', text: 'failed' },
      { type: 'wordBoundary' },
      { type: 'anyRest' }
    ]
  },
  {
    kind: 'invalid',
    segments: [
      { type: 'lit', text: '⚠' },
      { type: 'ws' },
      { type: 'lit', text: 'Model produced invalid output' },
      { type: 'wordBoundary' },
      { type: 'anyRest' }
    ]
  },
  {
    kind: 'yourPrev',
    segments: [
      { type: 'lit', text: '⚠' },
      { type: 'ws' },
      { type: 'lit', text: 'Your previous response ' },
      { type: 'anyRest' }
    ]
  }
];

function matchRetrySegments(
  line: string,
  segments: readonly RetrySegment[]
): 'no' | 'possible' | 'match' {
  let i = 0;
  for (const segment of segments) {
    if (segment.type === 'lit') {
      for (let k = 0; k < segment.text.length; k++) {
        if (i >= line.length) return 'possible';
        if (line[i] !== segment.text[k]) return 'no';
        i++;
      }
      continue;
    }
    if (segment.type === 'ws') {
      if (i >= line.length) return 'possible';
      if (!/\s/.test(line[i])) return 'no';
      while (i < line.length && /\s/.test(line[i])) i++;
      continue;
    }
    if (segment.type === 'digits') {
      if (i >= line.length) return 'possible';
      if (!/\d/.test(line[i])) return 'no';
      while (i < line.length && /\d/.test(line[i])) i++;
      continue;
    }
    if (segment.type === 'wordBoundary') {
      if (i < line.length && /\w/.test(line[i])) return 'no';
      continue;
    }
    return 'match';
  }
  return i >= line.length ? 'match' : 'no';
}

type RetryFirstLineVerdict =
  | { status: 'no' }
  | { status: 'possible' }
  | { status: 'match'; kind: RetryFirstKind };

function classifyRetryFirstLine(line: string): RetryFirstLineVerdict {
  let possible = false;
  for (const spec of RETRY_FIRST_LINE_SPECS) {
    const result = matchRetrySegments(line, spec.segments);
    if (result === 'match') return { status: 'match', kind: spec.kind };
    if (result === 'possible') possible = true;
  }
  return possible ? { status: 'possible' } : { status: 'no' };
}

function classifyRetriesRemainingLine(line: string): 'no' | 'possible' | 'match' {
  if (line.length === 0) return 'no';
  if (/^Retries remaining:\s*\d+\.?$/.test(line)) return 'match';
  const prefix = 'Retries remaining:';
  const compared = Math.min(line.length, prefix.length);
  if (line.slice(0, compared) !== prefix.slice(0, compared)) return 'no';
  if (line.length <= prefix.length) return 'possible';
  let i = prefix.length;
  while (i < line.length && /\s/.test(line[i])) i++;
  if (i >= line.length) return 'possible';
  if (!/\d/.test(line[i])) return 'no';
  while (i < line.length && /\d/.test(line[i])) i++;
  if (i >= line.length) return 'possible';
  if (line[i] === '.' && i === line.length - 1) return 'match';
  return 'no';
}

function stripTrailingCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

export function createAcpRetryBannerStripper(): AcpRetryBannerStripper {
  const signal: AcpRetryStripperSignal = {
    attemptDetails: [],
    invalidOutputSeen: false,
    capOrMalformedRetriesSeen: 0
  };
  let mode: 'normal' | 'line1' | 'line2' | 'line3' = 'normal';
  let atLineStart = true;
  let lineBuf = '';
  let pendingBlock = '';

  const push = (chunk: string): string => {
    const out: string[] = [];
    const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
    for (let index = 0; index < text.length; index++) {
      const ch = text[index];
      if (mode === 'normal') {
        if (atLineStart && ch === '⚠') {
          mode = 'line1';
          lineBuf = ch;
          atLineStart = false;
        } else {
          out.push(ch);
          atLineStart = ch === '\n';
        }
        continue;
      }

      if (mode === 'line1') {
        if (ch === '\n') {
          const content = stripTrailingCarriageReturn(lineBuf);
          const verdict = classifyRetryFirstLine(content);
          if (verdict.status === 'match') {
            if (verdict.kind === 'attempt') {
              signal.attemptDetails.push(content);
              lineBuf = '';
              mode = 'normal';
              atLineStart = true;
            } else if (verdict.kind === 'invalid') {
              signal.invalidOutputSeen = true;
              lineBuf = '';
              mode = 'normal';
              atLineStart = true;
            } else {
              pendingBlock = lineBuf + '\n';
              lineBuf = '';
              mode = 'line2';
              atLineStart = true;
            }
          } else {
            out.push(lineBuf, '\n');
            lineBuf = '';
            mode = 'normal';
            atLineStart = true;
          }
          continue;
        }
        lineBuf += ch;
        const verdict = classifyRetryFirstLine(stripTrailingCarriageReturn(lineBuf));
        if (verdict.status === 'no') {
          out.push(lineBuf);
          lineBuf = '';
          mode = 'normal';
          atLineStart = false;
        }
        continue;
      }

      if (mode === 'line2') {
        if (ch === '\n') {
          const content = stripTrailingCarriageReturn(lineBuf);
          if (content.startsWith('Please ')) {
            signal.capOrMalformedRetriesSeen++;
            pendingBlock = '';
            lineBuf = '';
            mode = 'line3';
            atLineStart = true;
          } else {
            out.push(pendingBlock, lineBuf, '\n');
            pendingBlock = '';
            lineBuf = '';
            mode = 'normal';
            atLineStart = true;
          }
          continue;
        }
        lineBuf += ch;
        const content = stripTrailingCarriageReturn(lineBuf);
        const plausible =
          'Please '.startsWith(content) || content.startsWith('Please ');
        if (!plausible) {
          out.push(pendingBlock, lineBuf);
          pendingBlock = '';
          lineBuf = '';
          mode = 'normal';
          atLineStart = false;
        }
        continue;
      }

      // mode === 'line3' (optional Retries remaining line after a stripped block)
      if (ch === '\n') {
        const content = stripTrailingCarriageReturn(lineBuf);
        const verdict = classifyRetriesRemainingLine(content);
        if (verdict !== 'match') {
          out.push(lineBuf, '\n');
        }
        lineBuf = '';
        mode = 'normal';
        atLineStart = true;
        continue;
      }
      lineBuf += ch;
      const verdict = classifyRetriesRemainingLine(stripTrailingCarriageReturn(lineBuf));
      if (verdict === 'no') {
        out.push(lineBuf);
        lineBuf = '';
        mode = 'normal';
        atLineStart = false;
      }
    }
    return out.join('');
  };

  const flush = (): string => {
    const out: string[] = [];
    if (mode === 'line1') {
      const content = stripTrailingCarriageReturn(lineBuf);
      const verdict = classifyRetryFirstLine(content);
      if (verdict.status === 'match') {
        if (verdict.kind === 'attempt') {
          signal.attemptDetails.push(content);
        } else if (verdict.kind === 'invalid') {
          signal.invalidOutputSeen = true;
        } else {
          signal.capOrMalformedRetriesSeen++;
        }
      } else {
        out.push(lineBuf);
      }
      lineBuf = '';
      mode = 'normal';
      atLineStart = true;
    } else if (mode === 'line2') {
      const content = stripTrailingCarriageReturn(lineBuf);
      const plausible =
        content.length === 0 ||
        'Please '.startsWith(content) ||
        content.startsWith('Please ');
      if (plausible) {
        signal.capOrMalformedRetriesSeen++;
      } else {
        out.push(pendingBlock, lineBuf);
      }
      pendingBlock = '';
      lineBuf = '';
      mode = 'normal';
      atLineStart = true;
    } else if (mode === 'line3') {
      const content = stripTrailingCarriageReturn(lineBuf);
      const verdict = classifyRetriesRemainingLine(content);
      if (verdict === 'no') {
        out.push(lineBuf);
      }
      lineBuf = '';
      mode = 'normal';
      atLineStart = true;
    }
    return out.join('');
  };

  const signals = (): AcpRetryStripperSignal => ({
    attemptDetails: [...signal.attemptDetails],
    invalidOutputSeen: signal.invalidOutputSeen,
    capOrMalformedRetriesSeen: signal.capOrMalformedRetriesSeen
  });

  return { push, flush, signals };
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
