#!/usr/bin/env node
/**
 * acpHelpers.selfcheck — unit gate for the ACP support helpers
 * (`acpErrorBanner`, `acpWorkspace`, `acpHistoryGc`).
 *
 * Why: these modules are bundled into agentWorker.js with zero electron imports;
 * a regression in banner detection, streaming holdback, model/thought selection,
 * workspace seeding, or history GC could either leak user-owned agy history or
 * break every ACP turn.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/acp/acpHelpers.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import { access, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACP_EMPTY_REPLY_PROMPT,
  ACP_TOOL_OFF_PROMPT,
  classifyAcpLogLine,
  createAcpRetryBannerStripper,
  detectAgyWarningBanner,
  extractRequestedReasoningEffort,
  extractVerificationUrl,
  inferAcpModelLimits,
  isAgyContentSafetyLogLine,
  isRenewalStalledDetail,
  isAgyNoCapacityLogLine,
  isAgyRateLimitRetryLogLine,
  isCatalogDegraded,
  mightBeLeadingWarningBanner,
  parseAgyResetSeconds,
  resolveModelConfigSelection,
  resolveThoughtLevelValue
} from './acpErrorBanner.ts';
import {
  ACP_BUNDLED_SKILLS,
  resolveAgyDataDir,
  writeAcpWorkspaceFiles
} from './acpWorkspace.ts';
import {
  ACP_MADE_SESSIONS_FILE,
  DEFAULT_ACP_HISTORY_MIN_GAP_MS,
  DEFAULT_ACP_HISTORY_TTL_MS,
  pruneMadeAcpSessions,
  recordMadeAcpSession
} from './acpHistoryGc.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}

const root = await mkdtemp(join(tmpdir(), 'fatiao-acp-helpers-'));

try {
  // -------------------------------------------------------------------------
  // acpErrorBanner: prompts and warning banner detection
  // -------------------------------------------------------------------------
  eq(
    ACP_EMPTY_REPLY_PROMPT,
    'Your last reply was empty. Continue: make the tool call you were about to make, or give your answer.'
  );
  eq(
    ACP_TOOL_OFF_PROMPT,
    'Your last reply was empty. The built-in tool you called is turned off in this session, so that call did not run. This is not the user refusing access to the project, and there is no need to ask for workspace access or permission. Continue with the tools you were given: make the tool call you need with one of them, or give your answer.'
  );

  const bannerCases = [
    ['⚠ Failed to construct executor: bad upstream', 502, 'E_ACP_UPSTREAM_ERROR', true],
    ['⚠ Agent execution terminated due to error. Try again', 502, 'E_ACP_UPSTREAM_ERROR', true],
    ['⚠ There was a network issue connecting to the server', 503, 'E_ACP_UNAVAILABLE', true],
    ['⚠ RESOURCE_EXHAUSTED: quota', 429, 'E_ACP_RATE_LIMITED', true],
    ['⚠ Your AI credits balance is too low', 429, 'E_ACP_RATE_LIMITED', true],
    ['⚠ Individual quota reached', 429, 'E_ACP_RATE_LIMITED', true],
    ['⚠ Third-party quota reached', 429, 'E_ACP_RATE_LIMITED', true],
    ['⚠ 5-hour Gemini usage limit reached', 429, 'E_ACP_RATE_LIMITED', true],
    ['⚠ 1-day usage limit reached', 429, 'E_ACP_RATE_LIMITED', true],
    ['⚠ PERMISSION_DENIED', 403, 'E_ACP_AUTH_REQUIRED', false],
    ['⚠ This service has been disabled', 403, 'E_ACP_AUTH_REQUIRED', false],
    ['⚠ Verification Required', 403, 'E_ACP_AUTH_REQUIRED', false]
  ];
  for (const [text, status, code, retryable] of bannerCases) {
    const detected = detectAgyWarningBanner(text);
    check(detected, `expected banner for ${text}`);
    eq(detected.status, status, `status for ${text}`);
    eq(detected.code, code, `code for ${text}`);
    eq(detected.retryable, retryable, `retryable for ${text}`);
    eq(detected.message, text, `message for ${text}`);
  }

  const withMetadata = detectAgyWarningBanner(
    '  ⚠ RESOURCE_EXHAUSTED: quota\r\nError ID: abc-123\r\nSubmit Appeal: https://example.com/appeal\r\n'
  );
  check(withMetadata, 'banner with notice metadata should parse');
  eq(withMetadata.status, 429);
  eq(withMetadata.message, '⚠ RESOURCE_EXHAUSTED: quota');

  const extendedBannerCases = [
    [
      '⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-pro)',
      503,
      'E_ACP_OVERLOADED',
      true
    ],
    ['⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials', 401, 'E_ACP_AUTH_REQUIRED', false],
    ['⚠ Authentication expired. Please log back in.', 401, 'E_ACP_AUTH_REQUIRED', false],
    [
      '⚠ Response blocked: A response attempt was blocked by content safety filters.',
      400,
      'E_ACP_CONTENT_FILTER',
      false
    ],
    [
      '⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      400,
      'E_ACP_UPSTREAM_ERROR',
      false
    ],
    ['⚠ UNAVAILABLE (code 503): Temporary backend outage', 503, 'E_ACP_UNAVAILABLE', true],
    ['⚠ TOO_MANY_REQUESTS (code 429): quota exceeded', 429, 'E_ACP_RATE_LIMITED', true],
    ['⚠ FORBIDDEN (code 403): access denied', 403, 'E_ACP_AUTH_REQUIRED', false],
    ['⚠ INTERNAL (code 500): internal failure', 502, 'E_ACP_UPSTREAM_ERROR', true],
    [
      '⚠ REQUEST_REJECTED (code 400): A response attempt was blocked by content safety filters.',
      400,
      'E_ACP_CONTENT_FILTER',
      false
    ]
  ];
  for (const [text, status, code, retryable] of extendedBannerCases) {
    const detected = detectAgyWarningBanner(text);
    check(detected, `expected banner for ${text}`);
    eq(detected.status, status, `status for ${text}`);
    eq(detected.code, code, `code for ${text}`);
    eq(detected.retryable, retryable, `retryable for ${text}`);
    eq(detected.message, text, `message for ${text}`);
  }

  const contentSafetyMultiLine = detectAgyWarningBanner(
    '⚠ Request blocked\nA response attempt was blocked by content safety filters\nError ID: cs-42'
  );
  check(contentSafetyMultiLine, 'content-safety banner with follow-up line should parse');
  eq(contentSafetyMultiLine.status, 400);
  eq(contentSafetyMultiLine.code, 'E_ACP_CONTENT_FILTER');
  eq(contentSafetyMultiLine.retryable, false);
  eq(contentSafetyMultiLine.message, '⚠ Request blocked');

  eq(detectAgyWarningBanner('Here is a note: ⚠ Failed to construct executor'), null);
  eq(detectAgyWarningBanner('⚠ Failed to construct executor\nThis is normal model prose.'), null);
  // Multi-line assistant prose starting with ⚠ that quotes the content-safety
  // phrase later must not be misclassified as a 400 banner.
  eq(
    detectAgyWarningBanner(
      '⚠ Here is my analysis of the issue.\nThe service can return: A response attempt was blocked by content safety filters.\nThat is all I have for now.'
    ),
    null
  );
  eq(detectAgyWarningBanner('⚠ Something surprising happened'), null);
  eq(detectAgyWarningBanner(''), null);

  // -------------------------------------------------------------------------
  // isAgyRateLimitRetryLogLine: only upstream 429 retry attempts signal
  // -------------------------------------------------------------------------
  const rateLimitRetryLine =
    'I1226 03:19:39.354574     395 machine_generate.go:599] Run: attempt 1 failed (transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).), retrying in 4s';
  eq(isAgyRateLimitRetryLogLine(rateLimitRetryLine), true);
  eq(
    isAgyRateLimitRetryLogLine(
      'I1226 03:19:40.000000     395 machine_generate.go:599] Run: attempt 12 failed (transport error (HTTP 429)), retrying in 48s'
    ),
    true
  );
  eq(
    isAgyRateLimitRetryLogLine(
      'attempt 2 failed (ResourceExhausted code 429), retrying in 8s'
    ),
    true
  );
  eq(
    isAgyRateLimitRetryLogLine(
      'I1226 03:19:39.354574     395 server.go:12] request completed normally'
    ),
    false
  );
  eq(
    isAgyRateLimitRetryLogLine(
      'I1226 03:12:33.429977     395 machine_generate.go:599] Run: normal output'
    ),
    false
  );
  eq(
    isAgyRateLimitRetryLogLine(
      'E1226 03:19:39.354574     395 machine_generate.go:599] transport error (ResourceExhausted, HTTP 429): Resource has been exhausted'
    ),
    false
  );
  eq(
    isAgyRateLimitRetryLogLine(
      'I1226 03:19:39.354574     395 machine_generate.go:599] Run: attempt 1 failed (transport error (HTTP 500): server error), retrying in 4s'
    ),
    false
  );
  eq(
    isAgyRateLimitRetryLogLine(
      'I1226 03:19:39.354574     395 machine_generate.go:599] Run: attempt 3 failed (transport error (EOF)), retrying in 16s'
    ),
    false
  );

  // -------------------------------------------------------------------------
  // isAgyNoCapacityLogLine / isAgyContentSafetyLogLine: upstream 503 and
  // content-safety signals only
  // -------------------------------------------------------------------------
  const noCapacityRetryLine =
    'I1226 03:19:39.354574     395 machine_generate.go:599] Run: attempt 1 failed (transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-pro), retrying in 4s';
  const noCapacityBannerLogLine =
    'E1226 03:19:39.354574     395 machine_generate.go:599] UNAVAILABLE (code 503): No capacity available for model gemini-4-pro';
  eq(isAgyNoCapacityLogLine(noCapacityRetryLine), true);
  eq(isAgyNoCapacityLogLine(noCapacityBannerLogLine), true);
  eq(
    isAgyNoCapacityLogLine(
      'E1226 03:19:39.354574     395 executor.go:77] agent executor error: No capacity available for model gemini-4-pro'
    ),
    true
  );
  eq(isAgyNoCapacityLogLine('No capacity available for model gemini-4-pro'), false);
  eq(
    isAgyNoCapacityLogLine(
      'E1226 03:19:39.354574     395 machine_generate.go:599] UNAVAILABLE (code 503): Temporary backend outage'
    ),
    false
  );
  eq(
    isAgyNoCapacityLogLine(
      'I1226 03:19:39.354574     395 server.go:12] request completed normally'
    ),
    false
  );
  eq(isAgyNoCapacityLogLine(''), false);

  const contentSafetyLogLine =
    'E1226 03:19:39.354574     395 executor.go:77] agent executor error: generating and executing: A response attempt was blocked by content safety filters: request ref ab12';
  eq(isAgyContentSafetyLogLine(contentSafetyLogLine), true);
  eq(
    isAgyContentSafetyLogLine('a response attempt was blocked by content safety FILTERS'),
    true
  );
  eq(isAgyContentSafetyLogLine(''), false);
  eq(isAgyContentSafetyLogLine('   '), false);
  eq(isAgyContentSafetyLogLine(null), false);
  eq(
    isAgyContentSafetyLogLine(
      'I1226 03:19:39.354574     395 server.go:12] request completed normally'
    ),
    false
  );

  // -------------------------------------------------------------------------
  // classifyAcpLogLine: priority, glog prefix stripping, monitor and fallback
  // -------------------------------------------------------------------------
  const contentSafetySignal = classifyAcpLogLine(contentSafetyLogLine);
  check(contentSafetySignal, 'expected content-safety signal');
  eq(contentSafetySignal.kind, 'content_safety_400');
  check(
    contentSafetySignal.detail.startsWith('agent executor error: generating and executing:'),
    'glog prefix stripped from content-safety detail'
  );

  const noCapacitySignal = classifyAcpLogLine(noCapacityRetryLine);
  check(noCapacitySignal, 'expected no-capacity signal');
  eq(noCapacitySignal.kind, 'no_capacity_503');
  check(
    noCapacitySignal.detail.startsWith('Run: attempt 1 failed'),
    'glog prefix stripped from no-capacity detail'
  );
  eq(classifyAcpLogLine(noCapacityBannerLogLine)?.kind, 'no_capacity_503');

  const runRateLimitSignal = classifyAcpLogLine(rateLimitRetryLine);
  check(runRateLimitSignal, 'expected rate-limit signal for Run line');
  eq(runRateLimitSignal.kind, 'rate_limit_retry');
  check(runRateLimitSignal.detail.startsWith('Run: attempt 1 failed'), 'Run detail stripped');

  const callWithRetryLine =
    'I1226 03:19:42.100000     395 machine_generate.go:612] CallWithRetry: attempt 2 failed (transport error (ResourceExhausted, HTTP 429): RESOURCE_EXHAUSTED (code 429)), retrying in 8s';
  const callWithRetrySignal = classifyAcpLogLine(callWithRetryLine);
  check(callWithRetrySignal, 'expected rate-limit signal for CallWithRetry line');
  eq(callWithRetrySignal.kind, 'rate_limit_retry');
  check(
    callWithRetrySignal.detail.startsWith('CallWithRetry: attempt 2 failed'),
    'CallWithRetry detail stripped'
  );

  const monitor429Line =
    'I1226 03:19:43.000000     395 safety_precheck.go:210] Monitor sir_flash_lite FINISHED: requestId=abc reason="Failed: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted" status=error';
  const monitor429Signal = classifyAcpLogLine(monitor429Line);
  check(monitor429Signal, 'expected precheck 429 signal');
  eq(monitor429Signal.kind, 'precheck_429');
  eq(monitor429Signal.detail, 'Failed: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted');

  const monitorResourceExhaustedLine =
    'I1226 03:19:44.000000     395 safety_precheck.go:210] Monitor sir_flash_lite FINISHED: reason="Failed: ResourceExhausted upstream"';
  eq(classifyAcpLogLine(monitorResourceExhaustedLine)?.kind, 'precheck_429');

  const monitorNon429Line =
    'I1226 03:19:45.000000     395 safety_precheck.go:210] Monitor sir_flash_lite FINISHED: reason="Failed: DEADLINE_EXCEEDED (code 504): timed out"';
  eq(classifyAcpLogLine(monitorNon429Line), null);
  eq(
    classifyAcpLogLine(
      'I1226 03:19:46.000000     395 safety_precheck.go:210] Monitor sir_flash_lite FINISHED: reason="Completed"'
    ),
    null
  );

  const fallbackLine =
    'I1226 03:19:47.000000     395 safety_precheck.go:300] parent sir_flash_lite failed, running it anyway';
  const fallbackSignal = classifyAcpLogLine(fallbackLine);
  check(fallbackSignal, 'expected precheck fallback signal');
  eq(fallbackSignal.kind, 'precheck_fallback');
  eq(fallbackSignal.detail, 'parent sir_flash_lite failed, running it anyway');
  const embeddedFallbackSignal = classifyAcpLogLine(
    'I1226 03:19:48.000000     395 safety_precheck.go:300] agent executor error: parent sir_flash_lite failed'
  );
  check(embeddedFallbackSignal, 'expected embedded precheck fallback signal');
  eq(embeddedFallbackSignal.kind, 'precheck_fallback');
  eq(embeddedFallbackSignal.detail, 'agent executor error: parent sir_flash_lite failed');

  // False positives: timestamps, normal lines and unrelated transient errors.
  eq(
    classifyAcpLogLine(
      'I1226 03:19:33.503429     395 server.go:12] request completed normally'
    ),
    null
  );
  eq(
    classifyAcpLogLine(
      'I1226 03:19:33.429503     395 server.go:12] ResponseID: abc-123 status=ok'
    ),
    null
  );
  eq(
    classifyAcpLogLine(
      'I1226 03:19:33.429503     395 server.go:12] ResponseID: req-429-503 status=ok'
    ),
    null
  );
  eq(
    classifyAcpLogLine(
      'I1226 03:19:39.354574     395 machine_generate.go:599] Run: attempt 3 failed (transport error (EOF)), retrying in 16s'
    ),
    null
  );
  eq(
    classifyAcpLogLine(
      'E1226 03:19:39.354574     395 machine_generate.go:599] UNAVAILABLE (code 503): Temporary backend outage'
    ),
    null
  );
  eq(classifyAcpLogLine(''), null);
  eq(classifyAcpLogLine(null), null);

  // -------------------------------------------------------------------------
  // mightBeLeadingWarningBanner: zero-latency normal streaming + holdback
  // -------------------------------------------------------------------------
  eq(mightBeLeadingWarningBanner('Hello world'), false);
  eq(mightBeLeadingWarningBanner('  \nHello world'), false);
  eq(mightBeLeadingWarningBanner(''), true);
  eq(mightBeLeadingWarningBanner('   '), true);
  eq(mightBeLeadingWarningBanner(' '.repeat(17)), false);
  eq(mightBeLeadingWarningBanner('⚠'), true);
  eq(mightBeLeadingWarningBanner('⚠ Failed to con'), true);
  eq(mightBeLeadingWarningBanner('⚠ RESOURCE_EXHAUSTED\nSubmit Appeal: https://example.com'), true);
  eq(
    mightBeLeadingWarningBanner('⚠ Our servers are experiencing high traffic right now, please try'),
    true
  );
  eq(mightBeLeadingWarningBanner('⚠ UNAUTHENTICATED (code 401): Request had invalid'), true);
  eq(
    mightBeLeadingWarningBanner('⚠ A response attempt was blocked by content safety filters'),
    true
  );
  eq(
    mightBeLeadingWarningBanner(
      '⚠ UNAVAILABLE (code 503): No capacity available\nError ID: cap-503'
    ),
    true
  );
  eq(mightBeLeadingWarningBanner('⚠ Failed to construct executor\nThis is normal prose.'), false);
  eq(mightBeLeadingWarningBanner(`⚠ ${'x'.repeat(410)}`), true);
  eq(mightBeLeadingWarningBanner(`⚠ ${'x'.repeat(780)}`), false);
  eq(mightBeLeadingWarningBanner("⚠ You've reached your Google AI Ultra"), true);
  eq(mightBeLeadingWarningBanner('⚠ 5-hour Gemini usage limit reached'), true);
  eq(
    mightBeLeadingWarningBanner(
      "⚠ You've reached your Google AI Ultra quota limit\nAdd AI credits: https://exa"
    ),
    true
  );
  eq(
    mightBeLeadingWarningBanner(
      "⚠ You've reached your Google AI Ultra quota limit\nAdd AI credits: "
    ),
    true
  );
  eq(
    mightBeLeadingWarningBanner(
      "⚠ You've reached your Google AI Ultra quota limit\nError ID: abc-"
    ),
    true
  );
  eq(
    mightBeLeadingWarningBanner(
      "⚠ You've reached your Google AI Ultra quota limit\nError ID: abc-123\nResets in 3 hou"
    ),
    true
  );
  eq(
    mightBeLeadingWarningBanner(
      "⚠ 5-hour Gemini usage limit reached\nUpgrade to AI Ultra: https://"
    ),
    true
  );
  eq(
    mightBeLeadingWarningBanner(
      "⚠ You've reached your Google AI Ultra quota limit\nThis is normal prose."
    ),
    false
  );
  eq(
    mightBeLeadingWarningBanner(
      "⚠ You've reached your Google AI Ultra quota limit\nAdd AI credits: hello"
    ),
    false
  );

  // -------------------------------------------------------------------------
  // Plan quota banners: agy >= 1.6.0 warning endings + metadata tails
  // -------------------------------------------------------------------------
  const planQuotaCases = [
    "⚠ You've reached your Google AI Ultra quota limit",
    '⚠ You have reached your 5-hour Gemini usage limit',
    "⚠ You've reached your Pro plan quota limit",
    '⚠ You have reached your Google AI Ultra usage limit. Upgrade to AI Ultra'
  ];
  for (const text of planQuotaCases) {
    const detected = detectAgyWarningBanner(text);
    check(detected, `expected plan quota banner for ${text}`);
    eq(detected.status, 429, `plan quota status for ${text}`);
    eq(detected.code, 'E_ACP_RATE_LIMITED', `plan quota code for ${text}`);
    eq(detected.retryable, true, `plan quota retryable for ${text}`);
    eq(detected.message, text, `plan quota message for ${text}`);
  }
  const planWithTail = detectAgyWarningBanner(
    "⚠ You've reached your Google AI Ultra quota limit.\nAdd AI credits: https://example.com/credits\nUpgrade to AI Ultra: https://example.com/upgrade\nError ID: 7f3c-92ab\nResets in 3 hours."
  );
  check(planWithTail, 'plan quota banner with link/Error ID/Resets tail should parse');
  eq(planWithTail.status, 429);
  eq(planWithTail.code, 'E_ACP_RATE_LIMITED');
  eq(planWithTail.message, "⚠ You've reached your Google AI Ultra quota limit.");
  eq(
    detectAgyWarningBanner(
      "⚠ You've reached your Google AI Ultra quota limit\nThis is normal model prose."
    ),
    null
  );
  eq(detectAgyWarningBanner("⚠ You've reached your quota"), null);
  eq(detectAgyWarningBanner("⚠ You reached your quota limit"), null);

  // -------------------------------------------------------------------------
  // extractVerificationUrl: prioritize account/verification URLs, ignore
  // generic support.google.com help links, strip trailing punctuation
  // -------------------------------------------------------------------------
  eq(
    extractVerificationUrl(
      'Learn more: https://support.google.com/faq\nVerify: https://accounts.google.com/verify?x=1.'
    ),
    'https://accounts.google.com/verify?x=1',
    'prioritizes account URL and strips trailing punctuation'
  );
  eq(
    extractVerificationUrl(
      'See https://example.com/help then https://example.com/appeal.'
    ),
    'https://example.com/appeal',
    'prioritizes appeal URL over earlier generic URL'
  );
  eq(
    extractVerificationUrl('See https://example.com/help.'),
    'https://example.com/help',
    'returns first non-support URL'
  );
  eq(
    extractVerificationUrl('Only help: https://support.google.com/accounts/answer/123'),
    undefined,
    'ignores support.google.com URLs'
  );
  eq(extractVerificationUrl('no links here'), undefined, 'no URL returns undefined');
  eq(extractVerificationUrl(''), undefined, 'empty text returns undefined');
  eq(
    extractVerificationUrl("(https://example.com/path)"),
    'https://example.com/path',
    'strips trailing closing bracket'
  );
  eq(
    extractVerificationUrl('"https://example.com/billing"'),
    'https://example.com/billing',
    'strips trailing quote'
  );
  eq(
    extractVerificationUrl(
      'https://example.com/a; https://console.cloud.google.com/validation'
    ),
    'https://console.cloud.google.com/validation',
    'prioritizes console validation URL'
  );
  eq(
    extractVerificationUrl('https://myaccount.google.com/security'),
    'https://myaccount.google.com/security',
    'matches myaccount priority'
  );
  eq(
    extractVerificationUrl('https://one.google.com/storage'),
    'https://one.google.com/storage',
    'matches one.google.com priority'
  );
  eq(
    extractVerificationUrl('https://example.com/credits'),
    'https://example.com/credits',
    'matches credits priority'
  );

  // -------------------------------------------------------------------------
  // parseAgyResetSeconds: relative durations, time-of-day rollover,
  // date+time rollover, and invalid inputs
  // -------------------------------------------------------------------------
  const resetNow = new Date(2025, 0, 15, 12, 0, 0, 0).getTime();
  const diffSeconds = (target) =>
    Math.max(1, Math.ceil((target.getTime() - resetNow) / 1000));
  eq(parseAgyResetSeconds('Resets in 1h18m40s', resetNow), 4720, 'relative h/m/s');
  eq(
    parseAgyResetSeconds('Resets in 2d 3h 5m', resetNow),
    2 * 86400 + 3 * 3600 + 5 * 60,
    'relative d/h/m'
  );
  eq(parseAgyResetSeconds('Resets in 45s', resetNow), 45, 'relative seconds');
  eq(
    parseAgyResetSeconds('quota will reset after 45s', resetNow),
    45,
    'reset after seconds'
  );
  eq(parseAgyResetSeconds('reset in 12m30s', resetNow), 750, 'relative m/s');
  eq(parseAgyResetSeconds('resets in 500ms', resetNow), 1, 'milliseconds clamp to 1s');
  eq(
    parseAgyResetSeconds('Resets 4:26 AM', resetNow),
    diffSeconds(new Date(2025, 0, 16, 4, 26, 0, 0)),
    'time-of-day already passed rolls to next day'
  );
  eq(
    parseAgyResetSeconds('Resets at 11:30 PM', resetNow),
    diffSeconds(new Date(2025, 0, 15, 23, 30, 0, 0)),
    'time-of-day later today'
  );
  eq(
    parseAgyResetSeconds('Resets at 14:15', resetNow),
    diffSeconds(new Date(2025, 0, 15, 14, 15, 0, 0)),
    '24-hour time-of-day'
  );
  eq(
    parseAgyResetSeconds('Resets 12:00 PM', resetNow),
    diffSeconds(new Date(2025, 0, 16, 12, 0, 0, 0)),
    'time-of-day equal to now rolls forward a day'
  );
  eq(
    parseAgyResetSeconds('Resets at 12:00 AM', resetNow),
    diffSeconds(new Date(2025, 0, 16, 0, 0, 0, 0)),
    'midnight handling'
  );
  eq(
    parseAgyResetSeconds('Resets Dec 20 at 4:34 AM', resetNow),
    diffSeconds(new Date(2025, 11, 20, 4, 34, 0, 0)),
    'date+time later this year'
  );
  eq(
    parseAgyResetSeconds('Resets Jan 5, 2:00 PM', resetNow),
    diffSeconds(new Date(2026, 0, 5, 14, 0, 0, 0)),
    'date+time already passed rolls to next year'
  );
  eq(parseAgyResetSeconds('', resetNow), undefined, 'empty reset text');
  eq(parseAgyResetSeconds('Resets in soon', resetNow), undefined, 'unparseable duration');
  eq(parseAgyResetSeconds('Resets in', resetNow), undefined, 'missing duration');
  eq(parseAgyResetSeconds('Resets at 25:00', resetNow), undefined, 'invalid hour');
  eq(parseAgyResetSeconds('Resets at 0:60', resetNow), undefined, 'invalid minute');
  eq(
    parseAgyResetSeconds('Resets Dec 20 at 13:00 PM', resetNow),
    undefined,
    'invalid 12-hour clock'
  );
  eq(
    parseAgyResetSeconds('Resets Feb 30 at 4:00 AM', resetNow),
    undefined,
    'invalid calendar date'
  );
  eq(parseAgyResetSeconds('Nothing about latency', resetNow), undefined, 'no reset time');
  eq(parseAgyResetSeconds('Resets in 1h', resetNow), 3600, 'single hour unit');

  // -------------------------------------------------------------------------
  // isRenewalStalledDetail: transient renewal stalls vs credential refusals
  // -------------------------------------------------------------------------
  eq(
    isRenewalStalledDetail(
      'token refresh failed: Post "https://oauth2.googleapis.com/token": Bad Gateway'
    ),
    true,
    'token refresh bad gateway is a stall'
  );
  eq(
    isRenewalStalledDetail(
      'W1226 10:00:00.123 99 auth.go:42] keyringAuth: timed out after 10s, skipping keyring auth'
    ),
    true,
    'glog-prefixed keyring timeout is a stall'
  );
  eq(
    isRenewalStalledDetail(
      'refreshing access token: dial tcp: lookup oauth2.googleapis.com: no such host'
    ),
    true,
    'refreshing access token DNS failure is a stall'
  );
  eq(
    isRenewalStalledDetail(
      'token refresh failed: invalid_grant (Token has been expired or revoked)'
    ),
    false,
    'invalid_grant is a credential refusal'
  );
  eq(
    isRenewalStalledDetail('token refresh failed: invalid_client'),
    false,
    'invalid_client is a credential refusal'
  );
  eq(
    isRenewalStalledDetail('token refresh failed: unauthorized_client'),
    false,
    'unauthorized_client is a credential refusal'
  );
  eq(
    isRenewalStalledDetail('saved token revoked while refreshing'),
    false,
    'revoked token is a credential refusal'
  );
  eq(isRenewalStalledDetail('HTTP 502 Bad Gateway'), false, 'no renewal context is not a stall');
  eq(isRenewalStalledDetail(''), false, 'empty detail is not a stall');
  eq(
    isRenewalStalledDetail('token refresh started\nBad Gateway on upstream'),
    false,
    'renewal and stall must be on the same line'
  );
  eq(
    isRenewalStalledDetail('token refresh failed: connection refused'),
    true,
    'connection refused with renewal context'
  );
  eq(
    isRenewalStalledDetail('saved token refresh: connection reset by peer'),
    true,
    'saved token connection reset'
  );
  eq(
    isRenewalStalledDetail('token source: proxyconnect tcp: tls handshake timeout'),
    true,
    'proxy/tls failure with renewal context'
  );
  eq(
    isRenewalStalledDetail('I1226 10:00:00.123 99 auth.go:42] keyringAuth: unexpected EOF'),
    true,
    'keyring EOF is a stall'
  );
  eq(
    isRenewalStalledDetail('keyringAuth: skipping keyring auth after deadline exceeded'),
    true,
    'skipping keyring auth is a stall'
  );
  eq(
    isRenewalStalledDetail('token refresh failed: gateway timeout'),
    true,
    'gateway timeout with renewal context'
  );
  eq(
    isRenewalStalledDetail('service unavailable during token refresh'),
    true,
    'service unavailable with renewal context'
  );

  // -------------------------------------------------------------------------
  // detectAgyWarningBanner metadata: retryAfterSeconds, actionUrl, quotaScope,
  // and strict absence when no optional metadata applies
  // -------------------------------------------------------------------------
  eq(
    detectAgyWarningBanner('⚠ RESOURCE_EXHAUSTED: quota'),
    {
      status: 429,
      code: 'E_ACP_RATE_LIMITED',
      message: '⚠ RESOURCE_EXHAUSTED: quota',
      retryable: true
    },
    'no optional metadata attached when absent'
  );
  eq(
    detectAgyWarningBanner('⚠ PERMISSION_DENIED'),
    {
      status: 403,
      code: 'E_ACP_AUTH_REQUIRED',
      message: '⚠ PERMISSION_DENIED',
      retryable: false
    },
    '403 banner without action URL has no optional metadata'
  );
  const individualBanner = detectAgyWarningBanner(
    '⚠ Individual quota reached\nResets in 45s\nSubmit Appeal: https://example.com/appeal'
  );
  check(individualBanner, 'individual quota banner parses');
  eq(individualBanner.status, 429);
  eq(individualBanner.retryAfterSeconds, 45);
  eq(individualBanner.actionUrl, 'https://example.com/appeal');
  eq(individualBanner.quotaScope, 'individual');

  const thirdPartyBanner = detectAgyWarningBanner(
    '⚠ Third-party quota reached\nResets in 2d 3h 5m'
  );
  check(thirdPartyBanner, 'third-party quota banner parses');
  eq(thirdPartyBanner.retryAfterSeconds, 2 * 86400 + 3 * 3600 + 5 * 60);
  eq(thirdPartyBanner.quotaScope, 'third_party');
  check(!('actionUrl' in thirdPartyBanner), 'third-party banner has no actionUrl');

  const creditsBanner = detectAgyWarningBanner(
    '⚠ Your AI credits balance is too low\nAdd AI credits: https://example.com/credits'
  );
  check(creditsBanner, 'credits banner parses');
  eq(creditsBanner.actionUrl, 'https://example.com/credits');
  eq(creditsBanner.quotaScope, 'plan');
  check(!('retryAfterSeconds' in creditsBanner), 'credits banner has no retryAfterSeconds');

  const usageLimitBanner = detectAgyWarningBanner('⚠ 5-hour Gemini usage limit reached');
  check(usageLimitBanner, 'usage limit banner parses');
  eq(usageLimitBanner.quotaScope, 'plan');
  check(!('actionUrl' in usageLimitBanner), 'usage limit banner has no actionUrl');

  const verificationBanner = detectAgyWarningBanner(
    '⚠ Verification Required\nVerify your account: https://accounts.google.com/verify'
  );
  check(verificationBanner, 'verification banner parses');
  eq(verificationBanner.status, 403);
  eq(verificationBanner.actionUrl, 'https://accounts.google.com/verify');
  check(!('quotaScope' in verificationBanner), '403 banner has no quotaScope');

  const supportOnlyBanner = detectAgyWarningBanner(
    '⚠ Individual quota reached\nLearn more: https://support.google.com/faq'
  );
  check(supportOnlyBanner, 'support-only banner parses');
  check(!('actionUrl' in supportOnlyBanner), 'support.google.com URL is not an actionUrl');
  eq(supportOnlyBanner.quotaScope, 'individual');

  // -------------------------------------------------------------------------
  // inferAcpModelLimits: per-family context/token limits and neon override
  // -------------------------------------------------------------------------
  const limitsDefault = { contextWindow: 1_048_576, maxTokens: 65_536 };
  eq(
    inferAcpModelLimits('gemini-4-carbon', {}),
    { contextWindow: 1_048_576, maxTokens: 262_144 },
    'carbon limits'
  );
  eq(
    inferAcpModelLimits('provider/gemini-4-carbon[1m]-high', {}),
    { contextWindow: 1_048_576, maxTokens: 262_144 },
    'provider prefix, [1m], and effort suffix stripped'
  );
  eq(inferAcpModelLimits('gemini-4-neon', {}), limitsDefault, 'neon unset override');
  eq(
    inferAcpModelLimits('gemini-4-neon', { AGY_CLI_AUTO_COMPACT_OVERRIDE: '100%' }),
    limitsDefault,
    'neon non-empty override keeps full context'
  );
  eq(
    inferAcpModelLimits('gemini-4-neon', {
      agy_cli_auto_compact_override: '100%'
    }),
    limitsDefault,
    'neon override key is case-insensitive'
  );
  eq(
    inferAcpModelLimits('gemini-4-neon', { AGY_CLI_AUTO_COMPACT_OVERRIDE: '' }),
    { contextWindow: 524_288, maxTokens: 65_536 },
    'neon explicit empty override halves context'
  );
  eq(
    inferAcpModelLimits('gemini-4-neon-medium', { agy_cli_auto_compact_override: '   ' }),
    { contextWindow: 524_288, maxTokens: 65_536 },
    'neon whitespace-only override is explicit empty'
  );
  eq(
    inferAcpModelLimits('gemini-4-neon', { AGY_CLI_AUTO_COMPACT_OVERRIDE: '50%' }),
    limitsDefault,
    'neon other override keeps full context'
  );

  for (const model of [
    'gemini-4-argon',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-3-pro',
    'gemini-3-flash',
    'orchestrator',
    'orchestrator-fast',
    'orchestrator(x)',
    'orchestrator_alpha',
    'Orchestrator-high'
  ]) {
    eq(inferAcpModelLimits(model, {}), limitsDefault, `full-context family: ${model}`);
  }
  eq(
    inferAcpModelLimits('gemini-3.1-flash-lite', {}),
    { contextWindow: 1_048_576, maxTokens: 65_535 },
    'flash-lite max tokens'
  );
  eq(
    inferAcpModelLimits('gemini-3.1-flash-lite-high', {}),
    { contextWindow: 1_048_576, maxTokens: 65_535 },
    'flash-lite effort suffix stripped'
  );
  for (const model of [
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-opus-5.5',
    'claude-sonnet-5.5',
    'claude-opus-5-5-max',
    'claude-sonnet-5.5[1m]'
  ]) {
    eq(
      inferAcpModelLimits(model, {}),
      { contextWindow: 1_000_000, maxTokens: 64_000 },
      `claude 5.5 family: ${model}`
    );
  }
  for (const model of [
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-opus-4.6',
    'claude-sonnet-4.6',
    'claude-opus-4-6-thinking',
    'claude-sonnet-4.6-thinking',
    'claude-opus-4-6-low'
  ]) {
    eq(
      inferAcpModelLimits(model, {}),
      { contextWindow: 250_000, maxTokens: 64_000 },
      `claude 4.6 family: ${model}`
    );
  }
  eq(
    inferAcpModelLimits('gpt-oss-120b', {}),
    { contextWindow: 131_072, maxTokens: 32_768 },
    'gpt-oss-120b limits'
  );
  eq(
    inferAcpModelLimits('claude-3-7-sonnet', {}),
    { contextWindow: 200_000, maxTokens: 64_000 },
    'other claude limits'
  );
  eq(
    inferAcpModelLimits('claude-sonnet-4-5-high', {}),
    { contextWindow: 200_000, maxTokens: 64_000 },
    'other claude with suffix limits'
  );
  eq(
    inferAcpModelLimits('gpt-4o', {}),
    limitsDefault,
    'fallback default limits'
  );
  eq(
    inferAcpModelLimits('some-provider/unknown-model[1m]-max', {}),
    limitsDefault,
    'fallback default strips wrappers'
  );

  // -------------------------------------------------------------------------
  // createAcpRetryBannerStripper: stream retry-noise stripping
  // -------------------------------------------------------------------------
  {
    const stripper = createAcpRetryBannerStripper();
    const input =
      '⚠ Attempt 1 failed: upstream timeout\nvisible reply';
    eq(stripper.push(input), 'visible reply');
    eq(stripper.flush(), '');
    const signal = stripper.signals();
    eq(signal.attemptDetails, ['⚠ Attempt 1 failed: upstream timeout']);
    eq(signal.invalidOutputSeen, false);
    eq(signal.capOrMalformedRetriesSeen, 0);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    eq(stripper.push('first line\n⚠ Attempt 2 failed: bad\nnext'), 'first line\nnext');
    eq(stripper.flush(), '');
    eq(stripper.signals().attemptDetails.length, 1);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const prose = 'The warning says ⚠ Attempt 1 failed: not at line start';
    eq(stripper.push(prose), prose);
    eq(stripper.flush(), '');
    eq(stripper.signals().attemptDetails.length, 0);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    eq(
      stripper.push('⚠ Model produced invalid output (truncated)\nHello'),
      'Hello'
    );
    eq(stripper.flush(), '');
    check(stripper.signals().invalidOutputSeen, 'invalid output signal set');
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const prose = 'note ⚠ Model produced invalid output';
    eq(stripper.push(prose), prose);
    eq(stripper.flush(), '');
    eq(stripper.signals().invalidOutputSeen, false);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const input = [
      '⚠ Your previous response was cut off due to token limit.',
      'Please continue from where you left off.',
      'Retries remaining: 2.',
      'Here is the answer.'
    ].join('\n');
    eq(stripper.push(input), 'Here is the answer.');
    eq(stripper.flush(), '');
    eq(stripper.signals().capOrMalformedRetriesSeen, 1);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const input = [
      '⚠ Your previous response contained an improperly formatted function call.',
      'Please retry with a valid call.',
      'Visible text'
    ].join('\n');
    eq(stripper.push(input), 'Visible text');
    eq(stripper.flush(), '');
    eq(stripper.signals().capOrMalformedRetriesSeen, 1);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const input = [
      '⚠ Your previous response contained an improperly formatted function call.',
      'Please try again.',
      'Retries remaining: 3',
      'OK'
    ].join('\n');
    eq(stripper.push(input), 'OK');
    eq(stripper.flush(), '');
    eq(stripper.signals().capOrMalformedRetriesSeen, 1);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const input = [
      '⚠ Attempt 1 failed: transient',
      '⚠ Attempt 2 failed: transient',
      '⚠ Model produced invalid output due to schema',
      '⚠ Your previous response was cut off.',
      'Please continue.',
      'Retries remaining: 1.',
      'final answer'
    ].join('\n');
    eq(stripper.push(input), 'final answer');
    eq(stripper.flush(), '');
    const signal = stripper.signals();
    eq(signal.attemptDetails.length, 2);
    eq(signal.invalidOutputSeen, true);
    eq(signal.capOrMalformedRetriesSeen, 1);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const fatal =
      "⚠ You've reached your Google AI Ultra quota limit\nAdd AI credits: https://example.com/credits\nError ID: abc-123";
    let output = '';
    for (let i = 0; i < fatal.length; i++) {
      output += stripper.push(fatal[i]);
    }
    output += stripper.flush();
    eq(output, fatal);
    const detected = detectAgyWarningBanner(output);
    check(detected, 'fatal banner still detectable after stripper pass-through');
    eq(detected.status, 429);
    eq(detected.code, 'E_ACP_RATE_LIMITED');
    eq(stripper.signals().attemptDetails.length, 0);
    eq(stripper.signals().invalidOutputSeen, false);
    eq(stripper.signals().capOrMalformedRetriesSeen, 0);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const input = [
      'first normal text',
      '⚠ Attempt 1 failed: x',
      "⚠ You've reached your Google AI Ultra quota limit",
      'Add AI credits: https://example.com/credits',
      'Error ID: id-1',
      'After'
    ].join('\n');
    const expected = [
      'first normal text',
      "⚠ You've reached your Google AI Ultra quota limit",
      'Add AI credits: https://example.com/credits',
      'Error ID: id-1',
      'After'
    ].join('\n');
    let output = '';
    for (let i = 0; i < input.length; i++) {
      output += stripper.push(input[i]);
    }
    output += stripper.flush();
    eq(output, expected);
    eq(stripper.signals().attemptDetails.length, 1);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const input = [
      '⚠ Attempt 1 failed: transient',
      'hello',
      '⚠ Your previous response was cut off.',
      'Please continue.',
      'Retries remaining: 2.',
      'tail'
    ].join('\n');
    let output = '';
    for (let i = 0; i < input.length; i++) {
      output += stripper.push(input[i]);
    }
    output += stripper.flush();
    eq(output, 'hello\ntail');
    eq(stripper.signals().attemptDetails.length, 1);
    eq(stripper.signals().capOrMalformedRetriesSeen, 1);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const prose = 'I saw ⚠ Attempt 1 failed: thing here';
    let output = '';
    for (let i = 0; i < prose.length; i++) {
      output += stripper.push(prose[i]);
    }
    output += stripper.flush();
    eq(output, prose);
    eq(stripper.signals().attemptDetails.length, 0);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    eq(stripper.push('⚠ Attempt 1 failed: no newline'), '');
    eq(stripper.flush(), '');
    eq(stripper.signals().attemptDetails.length, 1);
  }
  {
    const stripper = createAcpRetryBannerStripper();
    const input = "hello\n⚠ You've reached your Google";
    eq(stripper.push(input), input);
    eq(stripper.flush(), '');
  }
  {
    const stripper = createAcpRetryBannerStripper();
    eq(stripper.push('⚠ Att'), '');
    eq(stripper.flush(), '⚠ Att');
    eq(stripper.signals().attemptDetails.length, 0);
  }

  // -------------------------------------------------------------------------
  // extractRequestedReasoningEffort
  // -------------------------------------------------------------------------
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'ultra' }), 'xhigh');
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'max' }), 'xhigh');
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'xhigh' }), 'xhigh');
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'high' }), 'high');
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'medium' }), 'medium');
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'low' }), 'low');
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'minimal' }), 'minimal');
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'none' }), undefined);
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'off' }), undefined);
  eq(extractRequestedReasoningEffort({ reasoning_effort: 'disabled' }), undefined);
  eq(extractRequestedReasoningEffort({ reasoning: { effort: 'high' } }), 'high');
  eq(extractRequestedReasoningEffort({ output_config: { effort: 'low' } }), 'low');
  eq(extractRequestedReasoningEffort({ thinking: { type: 'enabled', budget_tokens: 1024 } }), 'low');
  eq(extractRequestedReasoningEffort({ thinking: { type: 'adaptive', budget_tokens: 2048 } }), 'low');
  eq(extractRequestedReasoningEffort({ thinking: { type: 'enabled', budget_tokens: 4096 } }), 'medium');
  eq(extractRequestedReasoningEffort({ thinking: { type: 'enabled', budget_tokens: 8192 } }), 'medium');
  eq(extractRequestedReasoningEffort({ thinking: { type: 'enabled', budget_tokens: 8193 } }), 'high');
  eq(extractRequestedReasoningEffort({ thinking: { type: 'disabled', budget_tokens: 16384 } }), undefined);
  eq(extractRequestedReasoningEffort(undefined), undefined);

  // -------------------------------------------------------------------------
  // isCatalogDegraded
  // -------------------------------------------------------------------------
  eq(isCatalogDegraded({ sessionId: 'acp-sess-1' }), false);
  eq(isCatalogDegraded({ sessionId: 'x', configOptions: [] }), true);
  eq(
    isCatalogDegraded({
      sessionId: 'x',
      configOptions: [{ id: 'model', category: 'model', options: [] }]
    }),
    true
  );
  eq(isCatalogDegraded({ sessionId: 'x', models: { availableModels: [] } }), true);
  eq(
    isCatalogDegraded({
      sessionId: 'x',
      models: { availableModels: [], currentModelId: 'gemini-4-neon' }
    }),
    false
  );
  eq(
    isCatalogDegraded({
      sessionId: 'x',
      models: { availableModels: [{ modelId: 'gemini-4-neon' }] }
    }),
    false
  );
  eq(
    isCatalogDegraded({
      sessionId: 'x',
      configOptions: [
        { id: 'model', category: 'model', options: [{ value: 'gemini-4-neon', name: 'Neon' }] }
      ]
    }),
    false
  );
  eq(
    isCatalogDegraded({
      sessionId: 'x',
      configOptions: [
        { id: 'model', category: 'model', options: [{ options: [{ value: 'gemini-4-neon' }] }] }
      ],
      models: { availableModels: [] }
    }),
    false
  );

  // -------------------------------------------------------------------------
  // resolveModelConfigSelection & resolveThoughtLevelValue
  // -------------------------------------------------------------------------
  const configOptions = [
    {
      id: 'model',
      category: 'model',
      currentValue: 'gemini-4-neon-medium',
      options: [
        { value: 'gemini-4-neon', name: 'Neon' },
        { value: 'gemini-4-pro', name: 'Pro' }
      ]
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }]
    }
  ];

  eq(resolveModelConfigSelection(configOptions, 'gemini-4-neon-medium', 'xhigh'), {
    modelConfigId: 'model',
    modelValue: 'gemini-4-neon',
    desiredEffort: 'xhigh'
  });
  eq(resolveModelConfigSelection(configOptions, 'gemini-4-neon-medium'), {
    modelConfigId: 'model',
    modelValue: 'gemini-4-neon',
    desiredEffort: 'medium'
  });
  eq(resolveModelConfigSelection(configOptions, 'gemini-4-pro'), {
    modelConfigId: 'model',
    modelValue: 'gemini-4-pro',
    desiredEffort: undefined
  });
  eq(resolveModelConfigSelection(configOptions, 'missing-model'), null);
  eq(resolveModelConfigSelection([], 'gemini-4-neon'), null);

  const nestedModelOptions = [
    {
      id: 'model',
      options: [{ options: [{ value: 'gemini-4' }, { value: 'gemini-4-neon' }] }]
    }
  ];
  eq(resolveModelConfigSelection(nestedModelOptions, 'gemini-4-neon-high'), {
    modelConfigId: 'model',
    modelValue: 'gemini-4-neon',
    desiredEffort: 'high'
  });

  eq(resolveThoughtLevelValue(configOptions, 'xhigh'), {
    thoughtConfigId: 'thought_level',
    thoughtValue: 'xhigh'
  });
  eq(resolveThoughtLevelValue(configOptions, 'medium'), {
    thoughtConfigId: 'thought_level',
    thoughtValue: 'medium'
  });
  eq(resolveThoughtLevelValue(configOptions, undefined), null);
  eq(resolveThoughtLevelValue([], 'high'), null);
  eq(
    resolveThoughtLevelValue(
      [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] }],
      'medium'
    ),
    { thoughtConfigId: 'thought_level', thoughtValue: 'high' }
  );
  eq(
    resolveThoughtLevelValue(
      [{ id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }] }],
      'minimal'
    ),
    { thoughtConfigId: 'thought_level', thoughtValue: 'low' }
  );

  // -------------------------------------------------------------------------
  // acpWorkspace
  // -------------------------------------------------------------------------
  const expectedSkills = [
    'agy-customizations',
    'antigravity-guide',
    'antigravity_guide',
    'automation',
    'conversations',
    'generative_ui',
    'mcp-app-development',
    'migrate-agent-settings',
    'migrate-workflows',
    'native_swarm',
    'permissioned-github',
    'plugin',
    'run-workflow',
    'swarm',
    'swarm_monitor',
    'swarm_narrator',
    'swarm_pane',
    'ui-plugin-navigation'
  ];
  for (const slug of expectedSkills) {
    check(ACP_BUNDLED_SKILLS.includes(slug), `bundled skill ${slug}`);
  }

  const fakeGem = join(root, 'gemini-env');
  eq(
    resolveAgyDataDir({ AGY_GEMINI_DIR: fakeGem, GEMINI_DIR: join(root, 'other'), HOME: join(root, 'home') }),
    join(fakeGem, 'antigravity-cli')
  );
  eq(
    resolveAgyDataDir({ AGY_GEMINI_DIR: 'relative-agy', GEMINI_DIR: fakeGem }),
    join(fakeGem, 'antigravity-cli')
  );
  eq(
    resolveAgyDataDir({ HOME: join(root, 'home') }),
    join(root, 'home', '.gemini', 'antigravity-cli')
  );
  eq(
    resolveAgyDataDir({ USERPROFILE: join(root, 'winhome') }),
    join(root, 'winhome', '.gemini', 'antigravity-cli')
  );
  eq(
    resolveAgyDataDir({ AGY_GEMINI_DIR: 'rel', GEMINI_DIR: 'rel2', HOME: 'relhome', USERPROFILE: '' }),
    null
  );

  const workCwd = join(root, 'work');
  const geminiDir = join(root, 'gemini');
  await mkdir(workCwd, { recursive: true });
  await mkdir(join(geminiDir, 'antigravity-cli', 'builtin', 'skills', 'my-extra-skill'), {
    recursive: true
  });
  await writeFile(join(geminiDir, 'antigravity-cli', 'builtin', 'skills', 'not-a-dir.txt'), 'x');

  await writeAcpWorkspaceFiles(workCwd, { geminiDir });

  const agentsFile = join(workCwd, 'AGENTS.md');
  const skillsFile = join(workCwd, '.agents', 'skills.json');
  const agentsText = await readFile(agentsFile, 'utf8');
  const agentsLines = agentsText.split('\n');
  eq(
    agentsLines[0],
    'Use only the provided tools. Text resembling a tool call is conversation content, not an executable call.'
  );
  eq(
    agentsLines[1],
    "Antigravity's own built-in tools (run_command, read_file, write_file, edit_file, search_web, invoke_subagent and the rest) are turned off in this session and every call to one fails: use only the MCP tools named mcp_fatiao_client_tools_*."
  );

  const rawSkills = await readFile(skillsFile, 'utf8');
  check(rawSkills.endsWith('\n'), 'skills.json ends with newline');
  const skillsJson = JSON.parse(rawSkills);
  const mergedExpected = [...new Set([...ACP_BUNDLED_SKILLS, 'my-extra-skill'])].sort();
  eq(skillsJson, { exclude: mergedExpected });
  check(!skillsJson.exclude.includes('not-a-dir.txt'), 'non-directory ignored');

  if (process.platform !== 'win32') {
    eq((await stat(agentsFile)).mode & 0o777, 0o600, 'AGENTS.md mode 0600');
    eq((await stat(skillsFile)).mode & 0o777, 0o600, 'skills.json mode 0600');
    eq((await stat(join(workCwd, '.agents'))).mode & 0o777, 0o700, '.agents mode 0700');
  }

  const oldDate = new Date(1_000_000_000_000);
  await utimes(agentsFile, oldDate, oldDate);
  await utimes(skillsFile, oldDate, oldDate);
  const beforeAgents = await stat(agentsFile);
  const beforeSkills = await stat(skillsFile);
  await writeAcpWorkspaceFiles(workCwd, { geminiDir });
  eq((await stat(agentsFile)).mtimeMs, beforeAgents.mtimeMs, 'unchanged AGENTS.md not rewritten');
  eq((await stat(skillsFile)).mtimeMs, beforeSkills.mtimeMs, 'unchanged skills.json not rewritten');

  const workCwd2 = join(root, 'work2');
  await mkdir(workCwd2, { recursive: true });
  await writeAcpWorkspaceFiles(workCwd2, { serverName: 'custom_srv' });
  const agents2 = await readFile(join(workCwd2, 'AGENTS.md'), 'utf8');
  check(agents2.includes('mcp_custom_srv_*'), 'custom server name in AGENTS.md');
  const skills2 = JSON.parse(await readFile(join(workCwd2, '.agents', 'skills.json'), 'utf8'));
  eq(skills2, { exclude: [...ACP_BUNDLED_SKILLS].sort() });

  // -------------------------------------------------------------------------
  // acpHistoryGc
  // -------------------------------------------------------------------------
  const DAY = 24 * 60 * 60 * 1000;
  eq(ACP_MADE_SESSIONS_FILE, 'acp-made-sessions.json');
  eq(DEFAULT_ACP_HISTORY_TTL_MS, DAY);
  eq(DEFAULT_ACP_HISTORY_MIN_GAP_MS, 60 * 60 * 1000);

  const gcRoot = join(root, 'gc');
  const agyDir = join(gcRoot, 'agy');
  const convDir = join(agyDir, 'conversations');
  const brainDir = join(agyDir, 'brain');
  await mkdir(convDir, { recursive: true });
  await mkdir(brainDir, { recursive: true });

  const now = Date.now();
  const oldDate2 = new Date(now - 3 * DAY);
  const recentDate = new Date(now - 60 * 1000);
  const entryAt = now - 2 * DAY;

  // Expired tracked session (conversations/<id> + <id>.* + brain/<id>).
  await writeFile(join(convDir, 'expired'), 'old');
  await writeFile(join(convDir, 'expired.pb'), 'old');
  await utimes(join(convDir, 'expired'), oldDate2, oldDate2);
  await utimes(join(convDir, 'expired.pb'), oldDate2, oldDate2);
  await mkdir(join(brainDir, 'expired'), { recursive: true });
  await writeFile(join(brainDir, 'expired', 'state.bin'), 'old');
  await utimes(join(brainDir, 'expired'), oldDate2, oldDate2);

  // Held tracked session (old files but pool still holds it).
  await writeFile(join(convDir, 'held.pb'), 'held');
  await utimes(join(convDir, 'held.pb'), oldDate2, oldDate2);
  await mkdir(join(brainDir, 'held'), { recursive: true });
  await utimes(join(brainDir, 'held'), oldDate2, oldDate2);

  // Expired entry but recently touched file -> kept.
  await writeFile(join(convDir, 'recent.pb'), 'recent');
  await utimes(join(convDir, 'recent.pb'), recentDate, recentDate);

  // Untracked user-owned session -> never touched.
  await writeFile(join(convDir, 'user-untracked.pb'), 'user');
  await utimes(join(convDir, 'user-untracked.pb'), oldDate2, oldDate2);

  const stateFile = join(gcRoot, 'state', 'acp-made-sessions.json');
  await recordMadeAcpSession(stateFile, 'expired', agyDir, entryAt);
  await recordMadeAcpSession(stateFile, 'held', agyDir, entryAt);
  await recordMadeAcpSession(stateFile, 'recent', agyDir, entryAt);

  const prune1 = await pruneMadeAcpSessions({
    stateFile,
    heldSessionIds: async () => new Set(['held']),
    nowMs: now,
    minGapMs: 0
  });
  eq(prune1.ran, true);
  eq(prune1.removed, ['expired']);
  check(prune1.kept.includes('held'), 'held session kept');
  check(prune1.kept.includes('recent'), 'recently-modified session kept');

  await assert.rejects(
    () => access(join(convDir, 'expired')),
    (err) => err.code === 'ENOENT'
  );
  assertions++;
  await assert.rejects(
    () => access(join(convDir, 'expired.pb')),
    (err) => err.code === 'ENOENT'
  );
  assertions++;
  await assert.rejects(
    () => access(join(brainDir, 'expired')),
    (err) => err.code === 'ENOENT'
  );
  assertions++;
  eq(await readFile(join(convDir, 'held.pb'), 'utf8'), 'held');
  check((await stat(join(brainDir, 'held'))).isDirectory(), 'held brain dir kept');
  eq((await readFile(join(convDir, 'recent.pb'), 'utf8')).length, 6);
  eq(await readFile(join(convDir, 'user-untracked.pb'), 'utf8'), 'user');

  const stateData = JSON.parse(await readFile(stateFile, 'utf8'));
  eq(stateData.version, 1);
  eq(stateData.prunedAt, now);
  eq(Object.keys(stateData.sessions).sort(), ['held', 'recent']);

  // Invalid records are ignored, concurrent records are serialized safely.
  const invalidState = join(gcRoot, 'invalid-state.json');
  await recordMadeAcpSession(invalidState, '../bad', agyDir, now);
  await recordMadeAcpSession(invalidState, 'valid-id', 'relative/dir', now);
  await assert.rejects(
    () => access(invalidState),
    (err) => err.code === 'ENOENT'
  );
  assertions++;

  const concurrentState = join(gcRoot, 'concurrent.json');
  await Promise.all([
    recordMadeAcpSession(concurrentState, 's-one', agyDir, now),
    recordMadeAcpSession(concurrentState, 's-two', agyDir, now)
  ]);
  const concurrentData = JSON.parse(await readFile(concurrentState, 'utf8'));
  eq(Object.keys(concurrentData.sessions).sort(), ['s-one', 's-two']);

  // Prune guard reasons.
  const missing = await pruneMadeAcpSessions({
    stateFile: join(gcRoot, 'missing.json'),
    heldSessionIds: () => new Set(),
    nowMs: now,
    minGapMs: 0
  });
  eq(missing, { ran: false, reason: 'none', removed: [], kept: [] });

  const off = await pruneMadeAcpSessions({
    stateFile: join(gcRoot, 'missing.json'),
    ttlMs: 0,
    heldSessionIds: () => new Set(),
    nowMs: now,
    minGapMs: 0
  });
  eq(off, { ran: false, reason: 'off', removed: [], kept: [] });

  const corruptState = join(gcRoot, 'corrupt.json');
  await writeFile(corruptState, '{not-json');
  const unreadable = await pruneMadeAcpSessions({
    stateFile: corruptState,
    heldSessionIds: () => new Set(),
    nowMs: now,
    minGapMs: 0
  });
  eq(unreadable, { ran: false, reason: 'unreadable', removed: [], kept: [] });

  const recentState = join(gcRoot, 'recent-state.json');
  await writeFile(
    recentState,
    JSON.stringify({ version: 1, prunedAt: now - 1000, sessions: {} })
  );
  const recentPrune = await pruneMadeAcpSessions({
    stateFile: recentState,
    heldSessionIds: () => {
      throw new Error('held check must not run when recent');
    },
    nowMs: now,
    minGapMs: 5000
  });
  eq(recentPrune, { ran: false, reason: 'recent', removed: [], kept: [] });

  const emptyState = join(gcRoot, 'empty-state.json');
  await writeFile(emptyState, JSON.stringify({ version: 1, prunedAt: 0, sessions: {} }));
  const unknownHeld = await pruneMadeAcpSessions({
    stateFile: emptyState,
    heldSessionIds: () => [],
    nowMs: now,
    minGapMs: 0
  });
  eq(unknownHeld, { ran: false, reason: 'held_unknown', removed: [], kept: [] });
  const throwingHeld = await pruneMadeAcpSessions({
    stateFile: emptyState,
    heldSessionIds: () => {
      throw new Error('boom');
    },
    nowMs: now,
    minGapMs: 0
  });
  eq(throwingHeld, { ran: false, reason: 'held_unknown', removed: [], kept: [] });

  // Concurrently refreshed entry: files may be removed, but the refreshed
  // state entry must survive the final state rewrite.
  const raceAgy = join(gcRoot, 'race-agy');
  await mkdir(join(raceAgy, 'conversations'), { recursive: true });
  const raceFile = join(raceAgy, 'conversations', 'race.pb');
  await writeFile(raceFile, 'race');
  await utimes(raceFile, oldDate2, oldDate2);
  const raceState = join(gcRoot, 'race-state.json');
  await recordMadeAcpSession(raceState, 'race', raceAgy, entryAt);
  const racePrune = await pruneMadeAcpSessions({
    stateFile: raceState,
    heldSessionIds: async () => {
      await recordMadeAcpSession(raceState, 'race', raceAgy, now);
      return new Set();
    },
    nowMs: now,
    minGapMs: 0
  });
  eq(racePrune.ran, true);
  const raceData = JSON.parse(await readFile(raceState, 'utf8'));
  eq(raceData.sessions.race?.at, now);

  // Symlink refusal: never follow/remove a symlink and never scan through a
  // symlinked conversations directory.
  const symRoot = join(gcRoot, 'sym');
  const symOutside = join(symRoot, 'outside');
  await mkdir(symOutside, { recursive: true });
  const userTarget = join(symOutside, 'user.txt');
  await writeFile(userTarget, 'keep-me');

  let symlinkSupported = true;
  let symLinkPath = '';
  try {
    const symAgy = join(symRoot, 'agy');
    await mkdir(join(symAgy, 'conversations'), { recursive: true });
    await mkdir(join(symAgy, 'brain'), { recursive: true });
    symLinkPath = join(symAgy, 'conversations', 'sym.pb');
    await symlink(userTarget, symLinkPath);
  } catch (error) {
    if (process.platform === 'win32') symlinkSupported = false;
    else throw error;
  }

  if (symlinkSupported) {
    const symAgy = join(symRoot, 'agy');
    const symState = join(symRoot, 'sym-state.json');
    const futureNow = Date.now() + 5 * DAY;
    await recordMadeAcpSession(symState, 'sym', symAgy, futureNow - 2 * DAY);
    const symPrune = await pruneMadeAcpSessions({
      stateFile: symState,
      heldSessionIds: () => new Set(),
      nowMs: futureNow,
      minGapMs: 0
    });
    eq(symPrune.ran, true);
    check(symPrune.kept.includes('sym'), 'symlink session kept');
    check(!symPrune.removed.includes('sym'), 'symlink session not removed');
    check((await lstat(symLinkPath)).isSymbolicLink(), 'symlink itself untouched');
    eq(await readFile(userTarget, 'utf8'), 'keep-me');
    const symStateData = JSON.parse(await readFile(symState, 'utf8'));
    check(!!symStateData.sessions.sym, 'symlink session still tracked');

    // Symlinked conversations directory must not be followed.
    const parentSymAgy = join(symRoot, 'agy-parent');
    const parentOutsideConv = join(symRoot, 'outside-conv');
    await mkdir(parentSymAgy, { recursive: true });
    await mkdir(parentOutsideConv, { recursive: true });
    const outsideSessionFile = join(parentOutsideConv, 'parent-sym.pb');
    await writeFile(outsideSessionFile, 'outside-session');
    await symlink(parentOutsideConv, join(parentSymAgy, 'conversations'));
    const parentSymState = join(symRoot, 'parent-sym-state.json');
    await recordMadeAcpSession(parentSymState, 'parent-sym', parentSymAgy, futureNow - 2 * DAY);
    const parentSymPrune = await pruneMadeAcpSessions({
      stateFile: parentSymState,
      heldSessionIds: () => new Set(),
      nowMs: futureNow,
      minGapMs: 0
    });
    check(parentSymPrune.kept.includes('parent-sym'), 'symlinked conversations dir kept');
    eq(await readFile(outsideSessionFile, 'utf8'), 'outside-session');
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`✅ acpHelpers.selfcheck passed (${assertions} assertions)`);
