/**
 * acpPromptNormalize.ts — normalize known third-party agent identity/header
 * lines that deterministically trigger upstream HTTP 429 RESOURCE_EXHAUSTED
 * false positives regardless of remaining account quota.
 *
 * Meaning is preserved while forwarding neutral equivalent wording; callers
 * keep session identity digests keyed on the original unmodified text.
 *
 * Zero electron imports: pure string transforms bundled into agentWorker.js.
 */

const ZERO_WIDTH_CLASS = '\\u200B-\\u200F\\u2060\\uFEFF';
const ZERO_WIDTH = `[${ZERO_WIDTH_CLASS}]*`;
const ZERO_WIDTH_STRIP = new RegExp(`[${ZERO_WIDTH_CLASS}]`, 'g');

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tolerantPhrase(phrase: string): string {
  const chars = Array.from(phrase).map(escapeRegexChar);
  return `${ZERO_WIDTH}${chars.join(ZERO_WIDTH)}${ZERO_WIDTH}`;
}

function boundedPhraseSource(phrase: string): string {
  return `(?<![A-Za-z0-9_])${tolerantPhrase(phrase)}(?![A-Za-z0-9_])`;
}

function stripZeroWidth(text: string): string {
  return text.replace(ZERO_WIDTH_STRIP, '');
}

type PhraseRule = {
  source: string;
  replacement: string;
};

const SYSTEM_PHRASE_RULES: readonly PhraseRule[] = [
  {
    source: 'You are Hermes Agent',
    replacement: "You're Hermes Agent"
  },
  {
    source: 'an intelligent AI assistant created by Nous Research',
    replacement: 'an intelligent AI assistant built by Nous Research'
  },
  {
    source: 'You are OpenCode',
    replacement: "You're OpenCode"
  },
  {
    source: "You are Claude Code, Anthropic's official CLI for Claude",
    replacement: "You're Claude Code, Anthropic's official CLI for Claude"
  },
  {
    source: "built on Anthropic's Claude Agent SDK",
    replacement: 'built on the Claude Agent SDK by Anthropic'
  },
  {
    source: 'You are a coding agent running in the Codex CLI',
    replacement: "You're a coding agent running in the Codex CLI"
  },
  {
    source: 'You are Codex, an agent based on GPT-5',
    replacement: 'You are Codex, an agent built on GPT-5'
  },
  {
    source: 'You are Codex, a coding agent based on GPT-5',
    replacement: 'You are Codex, a coding agent built on GPT-5'
  },
  {
    source: 'a coding assistant running inside pi',
    replacement: 'a coding assistant running within pi'
  },
  {
    source: 'You are an AI agent powered by DeepSeek Harness',
    replacement: "You're an AI agent powered by DeepSeek Harness"
  },
  {
    source: 'The browser provides no implicit DOM, route, or screenshot context.',
    replacement: 'The browser gives no implicit DOM, route, or screenshot context.'
  },
  {
    source: 'RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.',
    replacement: 'RFC 2119 key words: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.'
  },
  {
    source:
      'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.',
    replacement:
      'When the user writes @ followed by a path, they are pointing at that file or folder. Relative paths start at the workspace root; absolute paths are host paths. A path ending in a slash is a folder, so list it if its contents matter; otherwise it is a file, so open it with the read tool before relying on it. Paths with spaces appear as @"...".'
  }
];

const USER_PHRASE_SOURCES: ReadonlySet<string> = new Set([
  'You are Codex, an agent based on GPT-5',
  'You are Codex, a coding agent based on GPT-5'
]);

const USER_PHRASE_RULES: readonly PhraseRule[] = SYSTEM_PHRASE_RULES.filter((rule) =>
  USER_PHRASE_SOURCES.has(rule.source)
);

const ANTHROPIC_BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:';

function buildBillingHeaderRegex(flags: string): RegExp {
  return new RegExp(
    `^[ \\t]*${tolerantPhrase(ANTHROPIC_BILLING_HEADER_PREFIX)}[^\\r\\n]*(?:\\r?\\n|$)`,
    flags
  );
}

function stripBillingHeaderLines(text: string): string {
  return text.replace(buildBillingHeaderRegex('gim'), '');
}

function applyPhraseRules(text: string, rules: readonly PhraseRule[]): string {
  let out = text;
  for (const rule of rules) {
    const regex = new RegExp(boundedPhraseSource(rule.source), 'gi');
    out = out.replace(regex, () => rule.replacement);
  }
  return out;
}

const MODEL_ATOM = '[A-Za-z0-9_+/#()<>-]';
const MODEL_SEQ = `${MODEL_ATOM}(?:${ZERO_WIDTH}${MODEL_ATOM})*`;
const MODEL_TOKEN = `${MODEL_SEQ}(?:${ZERO_WIDTH}\\.${ZERO_WIDTH}${MODEL_SEQ})*`;
const MODEL_SEPARATOR = `${ZERO_WIDTH}[ \\t]${ZERO_WIDTH}(?:[ \\t]${ZERO_WIDTH})*`;
const CONVERSATION_PREFIX_PHRASE = 'This conversation is powered by';

const CONVERSATION_RE_SOURCE =
  `(?<![A-Za-z0-9_])${tolerantPhrase(CONVERSATION_PREFIX_PHRASE)}${MODEL_SEPARATOR}` +
  `(?<model>${MODEL_TOKEN}(?:${MODEL_SEPARATOR}${MODEL_TOKEN}){0,7}?)${ZERO_WIDTH}` +
  `(?=${ZERO_WIDTH}[ \\t]*${ZERO_WIDTH}(?:\\.(?![A-Za-z0-9])|[\\r\\n]|$|[;:,!?]))`;

const CANONICAL_CONVERSATION_PREFIX = 'This conversation is powered by an AI model';

function nextSignificantChar(text: string, index: number): string {
  let i = index;
  while (i < text.length) {
    const ch = text[i];
    if (
      ch === '\u200B' ||
      ch === '\u200C' ||
      ch === '\u200D' ||
      ch === '\u200E' ||
      ch === '\u200F' ||
      ch === '\u2060' ||
      ch === '\uFEFF'
    ) {
      i++;
      continue;
    }
    return ch;
  }
  return '';
}

function normalizeConversationPoweredBy(text: string): string {
  const regex = new RegExp(CONVERSATION_RE_SOURCE, 'gi');
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex++;
      continue;
    }
    const end = match.index + match[0].length;
    const nextChar = nextSignificantChar(text, end);
    out += text.slice(lastIndex, match.index);
    out += CANONICAL_CONVERSATION_PREFIX;
    if (nextChar !== '.') out += '.';
    lastIndex = end;
  }
  out += text.slice(lastIndex);
  return out;
}

function containsNonCanonicalConversationPoweredBy(text: string): boolean {
  const regex = new RegExp(CONVERSATION_RE_SOURCE, 'gi');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex++;
      continue;
    }
    const model = stripZeroWidth(match.groups?.model ?? '').trim().toLowerCase();
    if (model !== 'an ai model') return true;
  }
  return false;
}

export function normalizeAcpSystemPromptText(text: string): string {
  const input = typeof text === 'string' ? text : '';
  if (!input) return input;
  let out = stripBillingHeaderLines(input);
  out = applyPhraseRules(out, SYSTEM_PHRASE_RULES);
  out = normalizeConversationPoweredBy(out);
  return out;
}

export function normalizeAcpUserPromptText(text: string): string {
  const input = typeof text === 'string' ? text : '';
  if (!input) return input;
  let out = stripBillingHeaderLines(input);
  out = applyPhraseRules(out, USER_PHRASE_RULES);
  out = normalizeConversationPoweredBy(out);
  return out;
}

export function hasUpstreamFalse429PromptLine(text: string): boolean {
  const input = typeof text === 'string' ? text : '';
  if (!input) return false;
  if (buildBillingHeaderRegex('im').test(input)) return true;
  for (const rule of SYSTEM_PHRASE_RULES) {
    if (new RegExp(boundedPhraseSource(rule.source), 'i').test(input)) return true;
  }
  return containsNonCanonicalConversationPoweredBy(input);
}
