#!/usr/bin/env node
/**
 * acpPromptNormalize.selfcheck — gate for neutral prompt-line normalization of
 * third-party agent identity/header lines that deterministically trigger
 * upstream HTTP 429 RESOURCE_EXHAUSTED false positives regardless of quota.
 *
 * Why: normalization must rewrite every known trigger pattern (case-insensitively
 * and tolerating inserted zero-width format characters), preserve surrounding
 * prose/newlines, stay idempotent, and keep the user-turn subset scoped so
 * ordinary user prose is untouched.
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpPromptNormalize.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import {
  hasUpstreamFalse429PromptLine,
  normalizeAcpSystemPromptText,
  normalizeAcpUserPromptText
} from './acpPromptNormalize.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}

const ZERO_WIDTH_CHARS = ['\u200B', '\u200C', '\u200D', '\u200E', '\u200F', '\u2060', '\uFEFF'];

function withZeroWidth(text) {
  return Array.from(text)
    .map((ch, index) => `${ZERO_WIDTH_CHARS[index % ZERO_WIDTH_CHARS.length]}${ch}`)
    .join('');
}

const AT_PATH_SOURCE =
  'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.';
const AT_PATH_REPLACEMENT =
  'When the user writes @ followed by a path, they are pointing at that file or folder. Relative paths start at the workspace root; absolute paths are host paths. A path ending in a slash is a folder, so list it if its contents matter; otherwise it is a file, so open it with the read tool before relying on it. Paths with spaces appear as @"...".';

const systemRules = [
  ['You are Hermes Agent', "You're Hermes Agent"],
  [
    'an intelligent AI assistant created by Nous Research',
    'an intelligent AI assistant built by Nous Research'
  ],
  ['You are OpenCode', "You're OpenCode"],
  [
    "You are Claude Code, Anthropic's official CLI for Claude",
    "You're Claude Code, Anthropic's official CLI for Claude"
  ],
  [
    "built on Anthropic's Claude Agent SDK",
    'built on the Claude Agent SDK by Anthropic'
  ],
  [
    'You are a coding agent running in the Codex CLI',
    "You're a coding agent running in the Codex CLI"
  ],
  [
    'You are Codex, an agent based on GPT-5',
    'You are Codex, an agent built on GPT-5'
  ],
  [
    'You are Codex, a coding agent based on GPT-5',
    'You are Codex, a coding agent built on GPT-5'
  ],
  ['a coding assistant running inside pi', 'a coding assistant running within pi'],
  [
    'You are an AI agent powered by DeepSeek Harness',
    "You're an AI agent powered by DeepSeek Harness"
  ],
  [
    'The browser provides no implicit DOM, route, or screenshot context.',
    'The browser gives no implicit DOM, route, or screenshot context.'
  ],
  [
    'RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.',
    'RFC 2119 key words: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.'
  ],
  [AT_PATH_SOURCE, AT_PATH_REPLACEMENT]
];

// ---------------------------------------------------------------------------
// Every system prompt rule: replacement, detection, idempotency, case and
// zero-width tolerance, surrounding text/newline preservation.
// ---------------------------------------------------------------------------
for (const [source, replacement] of systemRules) {
  const normalized = normalizeAcpSystemPromptText(source);
  eq(normalized, replacement, `system rule replacement: ${source}`);
  check(hasUpstreamFalse429PromptLine(source), `detects trigger: ${source}`);
  eq(
    hasUpstreamFalse429PromptLine(normalized),
    false,
    `normalized output is clean: ${source}`
  );
  eq(
    normalizeAcpSystemPromptText(normalized),
    normalized,
    `system rule idempotent: ${source}`
  );

  const contextInput = `alpha\n${source}\nomega`;
  const contextExpected = `alpha\n${replacement}\nomega`;
  eq(
    normalizeAcpSystemPromptText(contextInput),
    contextExpected,
    `preserves surrounding text/newlines: ${source}`
  );
  eq(
    normalizeAcpSystemPromptText(contextExpected),
    contextExpected,
    `context idempotent: ${source}`
  );

  const upper = source.toUpperCase();
  eq(
    normalizeAcpSystemPromptText(upper),
    replacement,
    `case-insensitive replacement: ${source}`
  );
  check(hasUpstreamFalse429PromptLine(upper), `case-insensitive detection: ${source}`);

  const zeroWidth = `pre\n${withZeroWidth(source)}\npost`;
  eq(
    normalizeAcpSystemPromptText(zeroWidth),
    `pre\n${replacement}\npost`,
    `zero-width tolerance: ${source}`
  );
  check(
    hasUpstreamFalse429PromptLine(withZeroWidth(source)),
    `zero-width detection: ${source}`
  );
  eq(
    normalizeAcpSystemPromptText(normalizeAcpSystemPromptText(zeroWidth)),
    normalizeAcpSystemPromptText(zeroWidth),
    `zero-width idempotent: ${source}`
  );
}

// ---------------------------------------------------------------------------
// @-path-prefix instruction paragraph: standalone/sentence context, meaning,
// idempotency, detection, ordinary @ mentions, and user-turn exclusion
// ---------------------------------------------------------------------------
eq(
  normalizeAcpSystemPromptText(AT_PATH_SOURCE),
  AT_PATH_REPLACEMENT,
  '@-path paragraph standalone rewrite'
);
eq(
  normalizeAcpSystemPromptText(`Before sentence. ${AT_PATH_SOURCE} After sentence.`),
  `Before sentence. ${AT_PATH_REPLACEMENT} After sentence.`,
  '@-path paragraph surrounded by sentences'
);
eq(
  normalizeAcpSystemPromptText(`first\n${AT_PATH_SOURCE}\nlast`),
  `first\n${AT_PATH_REPLACEMENT}\nlast`,
  '@-path paragraph surrounded by newlines'
);
eq(
  normalizeAcpSystemPromptText(AT_PATH_SOURCE.toLowerCase()),
  AT_PATH_REPLACEMENT,
  '@-path paragraph case-insensitive rewrite'
);
eq(
  normalizeAcpSystemPromptText(withZeroWidth(AT_PATH_SOURCE)),
  AT_PATH_REPLACEMENT,
  '@-path paragraph zero-width tolerant rewrite'
);
const normalizedAtPath = normalizeAcpSystemPromptText(AT_PATH_SOURCE);
check(normalizedAtPath.includes('workspace root'), 'at-path rewrite preserves workspace root');
check(normalizedAtPath.includes('read tool'), 'at-path rewrite preserves read tool');
check(normalizedAtPath.includes('@"..."'), 'at-path rewrite preserves quoted-space syntax');
eq(
  normalizeAcpSystemPromptText(normalizedAtPath),
  normalizedAtPath,
  '@-path paragraph idempotent'
);
check(
  hasUpstreamFalse429PromptLine(AT_PATH_SOURCE),
  '@-path paragraph original triggers false-429 detection'
);
eq(
  hasUpstreamFalse429PromptLine(normalizedAtPath),
  false,
  '@-path paragraph normalized output is clean'
);
eq(
  normalizeAcpUserPromptText(AT_PATH_SOURCE),
  AT_PATH_SOURCE,
  '@-path paragraph is not rewritten in user prompt'
);
eq(
  normalizeAcpUserPromptText(`user says:\n${AT_PATH_SOURCE}\ndone`),
  `user says:\n${AT_PATH_SOURCE}\ndone`,
  '@-path paragraph user context untouched'
);
const ordinaryAtMentions = [
  'Use @src/index.ts when you mean that file.',
  'Open @"my file.txt" to inspect it.',
  '@ is just a symbol in this sentence.'
];
for (const text of ordinaryAtMentions) {
  eq(
    normalizeAcpSystemPromptText(text),
    text,
    `ordinary @ mention system prose untouched: ${text}`
  );
  eq(
    normalizeAcpUserPromptText(text),
    text,
    `ordinary @ mention user prose untouched: ${text}`
  );
  eq(hasUpstreamFalse429PromptLine(text), false, `ordinary @ mention not flagged: ${text}`);
}

// ---------------------------------------------------------------------------
// Anthropic billing header line stripping
// ---------------------------------------------------------------------------
eq(
  normalizeAcpSystemPromptText(
    'x-anthropic-billing-header: acct-42\nYou are OpenCode\nkeep me'
  ),
  "You're OpenCode\nkeep me"
);
eq(
  normalizeAcpSystemPromptText('X-ANTHROPIC-BILLING-HEADER: abc'),
  ''
);
eq(
  normalizeAcpSystemPromptText(
    `${withZeroWidth('x-anthropic-billing-header: secret')}\nkept`
  ),
  'kept'
);
check(
  hasUpstreamFalse429PromptLine('x-anthropic-billing-header: abc'),
  'detects billing header'
);
check(
  hasUpstreamFalse429PromptLine(withZeroWidth('X-Anthropic-Billing-Header: abc')),
  'detects zero-width/case billing header'
);
eq(
  hasUpstreamFalse429PromptLine(
    normalizeAcpSystemPromptText('x-anthropic-billing-header: abc\nkept')
  ),
  false,
  'stripped header no longer a trigger'
);
eq(
  normalizeAcpSystemPromptText(
    normalizeAcpSystemPromptText('x-anthropic-billing-header: abc\nkept')
  ),
  'kept',
  'billing header idempotent'
);

// ---------------------------------------------------------------------------
// "This conversation is powered by <model name>"
// ---------------------------------------------------------------------------
const conversationCases = [
  [
    'This conversation is powered by Claude 3.5 Sonnet.',
    'This conversation is powered by an AI model.'
  ],
  [
    'This conversation is powered by gpt-4o',
    'This conversation is powered by an AI model.'
  ],
  [
    'This conversation is powered by Gemini 2.5 Pro\nnext line',
    'This conversation is powered by an AI model.\nnext line'
  ],
  [
    'Prefix. This conversation is powered by Claude Opus 4.1. Suffix.',
    'Prefix. This conversation is powered by an AI model. Suffix.'
  ],
  [
    'This conversation is powered by an AI model.',
    'This conversation is powered by an AI model.'
  ],
  [
    'This conversation is powered by an AI model',
    'This conversation is powered by an AI model.'
  ],
  [
    'This conversation is powered by <model name>.',
    'This conversation is powered by an AI model.'
  ],
  [
    'This conversation is powered by Claude 3.5 Sonnet (beta).',
    'This conversation is powered by an AI model.'
  ]
];
for (const [input, expected] of conversationCases) {
  const normalized = normalizeAcpSystemPromptText(input);
  eq(normalized, expected, `conversation normalizes: ${input}`);
  eq(
    normalizeAcpSystemPromptText(normalized),
    normalized,
    `conversation idempotent: ${input}`
  );
  eq(
    hasUpstreamFalse429PromptLine(normalized),
    false,
    `conversation normalized clean: ${input}`
  );
}
check(
  hasUpstreamFalse429PromptLine('This conversation is powered by Claude 3.5 Sonnet.'),
  'detects conversation model line'
);
eq(
  hasUpstreamFalse429PromptLine('This conversation is powered by an AI model.'),
  false,
  'canonical conversation line is not a trigger'
);
eq(
  normalizeAcpSystemPromptText(
    withZeroWidth('This conversation is powered by Claude 3.5 Sonnet.')
  ),
  'This conversation is powered by an AI model.',
  'conversation zero-width tolerance'
);
check(
  hasUpstreamFalse429PromptLine(
    withZeroWidth('This conversation is powered by Claude 3.5 Sonnet.')
  ),
  'conversation zero-width detection'
);
eq(
  hasUpstreamFalse429PromptLine(
    withZeroWidth('This conversation is powered by an AI model.')
  ),
  false,
  'canonical conversation with zero-width is clean'
);

// ---------------------------------------------------------------------------
// User-turn normalization is scoped to the user-turn subset
// ---------------------------------------------------------------------------
const userRules = [
  [
    'You are Codex, an agent based on GPT-5',
    'You are Codex, an agent built on GPT-5'
  ],
  [
    'You are Codex, a coding agent based on GPT-5',
    'You are Codex, a coding agent built on GPT-5'
  ]
];
for (const [source, replacement] of userRules) {
  eq(normalizeAcpUserPromptText(source), replacement, `user rule: ${source}`);
  eq(
    normalizeAcpUserPromptText(replacement),
    replacement,
    `user rule idempotent: ${source}`
  );
  eq(
    normalizeAcpUserPromptText(`before\n${source}\nafter`),
    `before\n${replacement}\nafter`,
    `user rule preserves context: ${source}`
  );
  eq(
    normalizeAcpUserPromptText(source.toUpperCase()),
    replacement,
    `user rule case-insensitive: ${source}`
  );
  eq(
    normalizeAcpUserPromptText(`x ${withZeroWidth(source)} y`),
    `x ${replacement} y`,
    `user rule zero-width: ${source}`
  );
  eq(
    hasUpstreamFalse429PromptLine(normalizeAcpUserPromptText(source)),
    false,
    `user rule normalized clean: ${source}`
  );
}
eq(
  normalizeAcpUserPromptText('This conversation is powered by Claude.'),
  'This conversation is powered by an AI model.',
  'user conversation power line'
);
eq(
  normalizeAcpUserPromptText(
    normalizeAcpUserPromptText('This conversation is powered by Claude.')
  ),
  'This conversation is powered by an AI model.',
  'user conversation idempotent'
);
eq(
  normalizeAcpUserPromptText('x-anthropic-billing-header: abc\nplease help'),
  'please help',
  'user billing header line stripped'
);
eq(
  normalizeAcpUserPromptText(
    normalizeAcpUserPromptText('x-anthropic-billing-header: abc\nplease help')
  ),
  'please help',
  'user billing header idempotent'
);

// User-turn normalization leaves system-only identity lines untouched.
for (const [source] of systemRules) {
  if (
    source === 'You are Codex, an agent based on GPT-5' ||
    source === 'You are Codex, a coding agent based on GPT-5'
  ) {
    continue;
  }
  const prose = `Please remember: ${source} is just quoted text.`;
  eq(
    normalizeAcpUserPromptText(prose),
    prose,
    `user prose untouched: ${source}`
  );
}
const ordinaryProse = [
  '  ordinary   user prose\n\nwith blank lines and spacing  ',
  'Can you explain why RFC 2119 keywords matter?',
  'Write a helper that runs inside pi-like sandboxes.',
  'Use Anthropic\'s Claude Agent SDK docs as reference.'
].join('\n---\n');
eq(
  normalizeAcpUserPromptText(ordinaryProse),
  ordinaryProse,
  'ordinary user prose untouched'
);
eq(
  normalizeAcpSystemPromptText(ordinaryProse),
  ordinaryProse,
  'ordinary system prose untouched'
);
eq(hasUpstreamFalse429PromptLine(ordinaryProse), false, 'ordinary prose has no trigger');

// ---------------------------------------------------------------------------
// Non-matching upstream-looking prose is preserved
// ---------------------------------------------------------------------------
const nearMisses = [
  "You're Hermes Agent",
  'an intelligent AI assistant built by Nous Research',
  "You're OpenCode",
  "You're Claude Code, Anthropic's official CLI for Claude",
  'built on the Claude Agent SDK by Anthropic',
  "You're a coding agent running in the Codex CLI",
  'You are Codex, an agent built on GPT-5',
  'You are Codex, a coding agent built on GPT-5',
  'a coding assistant running within pi',
  "You're an AI agent powered by DeepSeek Harness",
  'The browser gives no implicit DOM, route, or screenshot context.',
  'RFC 2119 key words: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.',
  AT_PATH_REPLACEMENT,
  'This conversation is powered by an AI model.'
];
for (const text of nearMisses) {
  eq(normalizeAcpSystemPromptText(text), text, `already neutral preserved: ${text}`);
  eq(normalizeAcpUserPromptText(text), text, `already neutral user preserved: ${text}`);
  eq(hasUpstreamFalse429PromptLine(text), false, `neutral not flagged: ${text}`);
}

// Empty input handling
eq(normalizeAcpSystemPromptText(''), '', 'empty system input');
eq(normalizeAcpUserPromptText(''), '', 'empty user input');
eq(hasUpstreamFalse429PromptLine(''), false, 'empty input has no trigger');

console.log(`✅ acpPromptNormalize.selfcheck passed (${assertions} assertions)`);
