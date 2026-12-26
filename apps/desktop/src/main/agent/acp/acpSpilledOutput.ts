/**
 * acpSpilledOutput.ts — resolve client read-only tool calls that reference a
 * spilled `agy` tool-output file on the host
 * (`<agyDataDir>/brain/<sessionId>/.system_generated/steps/<step>/output.txt`).
 *
 * Answers the slice from the host filesystem for remote/shared ACP clients while
 * strictly enforcing same-session containment, no symlinks anywhere in the path
 * chain, and no traversal / percent-encoded traversal.
 *
 * Pure Node module (no electron imports): safe to bundle into agentWorker.js.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export type SpilledOutputInterceptResult = {
  text: string;
  isError?: boolean;
  filePath: string;
  sessionId: string;
};

export type ResolveSpilledOutputOptions = {
  agyDataDir: string | null | undefined;
  allowedSessionIds: ReadonlySet<string>;
  toolName: string;
  args: unknown;
  /** Maximum UTF-8 bytes returned in one intercepted read (default 128 * 1024). */
  maxOutputBytes?: number;
  /** Emit an informative error for un-emulated reads of own-session spilled files (default true). */
  remoteHint?: boolean;
};

const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const STEP_RE = /^[A-Za-z0-9_-]{1,64}$/;
const GUIDANCE_TEXT =
  'This spilled output file lives on the host runtime; read it directly with a read_file / cat / head / tail / sed -n call on that exact path.';

type RangeSpec = {
  raw?: boolean;
  kind: 'all' | 'range' | 'lastN' | 'count';
  start?: number;
  end?: number;
  count?: number;
};

type OwnedCandidate = {
  kind: 'owned';
  filePath: string;
  sessionId: string;
  selector: RangeSpec | null;
};

type CandidateParse =
  | OwnedCandidate
  | { kind: 'forbidden' }
  | { kind: 'invalid-spilled' }
  | { kind: 'unrelated' };

type ResolveCtx = {
  realRoot: string;
  allowedSessionIds: ReadonlySet<string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function toInteger(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function parseNonNegativeInt(text: string): number | null {
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

function parsePathSelector(text: string): RangeSpec | null {
  let s = text;
  let raw = false;
  if (s === 'raw') return { raw: true, kind: 'all' };
  if (s.startsWith('raw:')) {
    raw = true;
    s = s.slice(4);
  }
  if (s === '') return raw ? { raw: true, kind: 'all' } : null;

  let m = /^L(\d+)\.\.L?(\d+)$/.exec(s);
  if (m) {
    const start = parseNonNegativeInt(m[1]!);
    const end = parseNonNegativeInt(m[2]!);
    if (start === null || end === null) return null;
    return { raw, kind: 'range', start, end };
  }

  m = /^-(\d+)$/.exec(s);
  if (m) {
    const count = parseNonNegativeInt(m[1]!);
    if (count === null) return null;
    return { raw, kind: 'lastN', count };
  }

  m = /^(\d+)\+(\d+)$/.exec(s);
  if (m) {
    const start = parseNonNegativeInt(m[1]!);
    const count = parseNonNegativeInt(m[2]!);
    if (start === null || count === null) return null;
    return { raw, kind: 'count', start, count };
  }

  m = /^(\d+)-(\d*)$/.exec(s);
  if (m) {
    const start = parseNonNegativeInt(m[1]!);
    if (start === null) return null;
    if (m[2] === '') return { raw, kind: 'range', start };
    const end = parseNonNegativeInt(m[2]!);
    if (end === null) return null;
    return { raw, kind: 'range', start, end };
  }

  m = /^(\d+)$/.exec(s);
  if (m) {
    const n = parseNonNegativeInt(m[1]!);
    if (n === null) return null;
    return { raw, kind: 'range', start: n, end: n };
  }
  return null;
}

function parseCandidate(raw: string, ctx: ResolveCtx): CandidateParse {
  const looksSpilled =
    /output\.txt/i.test(raw) || /\.system_generated/i.test(raw) || /[\\/]brain[\\/]/i.test(raw);
  if (!looksSpilled) return { kind: 'unrelated' };
  if (raw.length === 0) return { kind: 'unrelated' };
  if (/[\x00-\x1f\x7f]/.test(raw)) return { kind: 'invalid-spilled' };

  let baseRaw = raw;
  let selector: RangeSpec | null = null;
  const marker = 'output.txt:';
  const markerIndex = raw.lastIndexOf(marker);
  if (markerIndex !== -1) {
    baseRaw = raw.slice(0, markerIndex + 'output.txt'.length);
    selector = parsePathSelector(raw.slice(markerIndex + marker.length));
    if (!selector) return { kind: 'invalid-spilled' };
  }

  if (baseRaw.split(/[\\/]/).some((segment) => segment === '..')) {
    return { kind: 'invalid-spilled' };
  }

  let pathPart = baseRaw;
  if (/^file:/i.test(baseRaw)) {
    if (/[?#]/.test(baseRaw)) return { kind: 'invalid-spilled' };
    if (/%(00|2e|2f|5c|25)/i.test(baseRaw)) return { kind: 'invalid-spilled' };
    const m = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(baseRaw);
    if (!m) return { kind: 'invalid-spilled' };
    try {
      pathPart = decodeURIComponent(m[1]!);
    } catch {
      return { kind: 'invalid-spilled' };
    }
    if (/[\x00-\x1f\x7f]/.test(pathPart)) return { kind: 'invalid-spilled' };
    if (pathPart.split(/[\\/]/).some((segment) => segment === '..')) {
      return { kind: 'invalid-spilled' };
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(baseRaw)) {
    return { kind: 'invalid-spilled' };
  }

  const resolved = resolve(pathPart);
  const rel = relative(ctx.realRoot, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { kind: 'invalid-spilled' };
  }
  const segments = rel.split(sep);
  if (
    segments.length !== 6 ||
    segments[0] !== 'brain' ||
    segments[2] !== '.system_generated' ||
    segments[3] !== 'steps' ||
    segments[5] !== 'output.txt'
  ) {
    return { kind: 'invalid-spilled' };
  }
  const sessionId = segments[1]!;
  const step = segments[4]!;
  if (!SESSION_ID_RE.test(sessionId) || !STEP_RE.test(step)) {
    return { kind: 'invalid-spilled' };
  }
  if (!ctx.allowedSessionIds.has(sessionId)) return { kind: 'forbidden' };

  const expected = join(
    ctx.realRoot,
    'brain',
    sessionId,
    '.system_generated',
    'steps',
    step,
    'output.txt'
  );
  if (resolved !== expected) return { kind: 'invalid-spilled' };

  try {
    const dirs = [
      ctx.realRoot,
      join(ctx.realRoot, 'brain'),
      join(ctx.realRoot, 'brain', sessionId),
      join(ctx.realRoot, 'brain', sessionId, '.system_generated'),
      join(ctx.realRoot, 'brain', sessionId, '.system_generated', 'steps'),
      join(ctx.realRoot, 'brain', sessionId, '.system_generated', 'steps', step)
    ];
    for (const dir of dirs) {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { kind: 'invalid-spilled' };
    }
    const fileStat = lstatSync(expected);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return { kind: 'invalid-spilled' };
    if (realpathSync(expected) !== expected) return { kind: 'invalid-spilled' };
  } catch {
    return { kind: 'invalid-spilled' };
  }

  return { kind: 'owned', filePath: expected, sessionId, selector };
}

function resolveRange(
  spec: RangeSpec | null | undefined,
  total: number
): { start: number; end: number; raw: boolean } {
  const raw = !!spec?.raw;
  if (!spec || spec.kind === 'all') return { start: 1, end: total, raw };
  if (spec.kind === 'lastN') {
    const n = Math.trunc(spec.count ?? 0);
    if (n <= 0) return { start: 1, end: 0, raw };
    return { start: Math.max(1, total - n + 1), end: total, raw };
  }
  if (spec.kind === 'count') {
    const start = Math.trunc(spec.start ?? 1);
    const count = Math.trunc(spec.count ?? 0);
    if (count <= 0) return { start, end: start - 1, raw };
    return { start, end: start + count - 1, raw };
  }
  let start = Math.trunc(spec.start ?? 1);
  let end = spec.end === undefined ? total : Math.trunc(spec.end);
  if (start < 1) start = 1;
  if (end < 0) end = total;
  if (end > total) end = total;
  return { start, end, raw };
}

function splitFileLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '' && /\r?\n$/.test(text)) lines.pop();
  return lines;
}

function clipUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function formatSlice(
  lines: string[],
  requestedStart: number,
  requestedEnd: number,
  raw: boolean,
  maxBytes: number
): string {
  const total = lines.length;
  const start = Math.max(1, requestedStart);
  const end = Math.min(total, requestedEnd);
  if (total === 0 || start > end) return '';

  const formatLine = (lineNumber: number): string =>
    raw ? lines[lineNumber - 1]! : `${lineNumber}|${lines[lineNumber - 1]!}`;

  const fullParts: string[] = [];
  for (let i = start; i <= end; i++) fullParts.push(formatLine(i));
  const full = fullParts.join('\n');
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;

  const makeFooter = (lastShown: number): string =>
    `[Showing lines ${start}-${lastShown} of ${total}; pass offset=${lastShown + 1} to read more]`;

  let built = '';
  let last = start - 1;
  for (let i = start; i <= end; i++) {
    const line = formatLine(i);
    const candidate = built === '' ? line : `${built}\n${line}`;
    const footer = `\n${makeFooter(i)}`;
    if (Buffer.byteLength(candidate + footer, 'utf8') <= maxBytes) {
      built = candidate;
      last = i;
    } else {
      break;
    }
  }
  if (last >= start) return `${built}\n${makeFooter(last)}`;

  const footer = makeFooter(start);
  const footerBytes = Buffer.byteLength(`\n${footer}`, 'utf8');
  if (footerBytes >= maxBytes) return clipUtf8(footer, maxBytes);
  const available = maxBytes - footerBytes;
  const clippedFirst = clipUtf8(formatLine(start), available);
  if (clippedFirst.length === 0) return clipUtf8(footer, maxBytes);
  return `${clippedFirst}\n${footer}`;
}

function readSlice(
  candidate: OwnedCandidate,
  rangeSpec: RangeSpec,
  maxOutputBytes: number,
  wcLines: boolean
): SpilledOutputInterceptResult | null {
  let content: string;
  try {
    content = readFileSync(candidate.filePath, 'utf8');
  } catch {
    return null;
  }
  if (wcLines) {
    const count = (content.match(/\n/g) ?? []).length;
    const text = `${count}\n`;
    return {
      text: Buffer.byteLength(text, 'utf8') > maxOutputBytes ? clipUtf8(text, maxOutputBytes) : text,
      isError: false,
      filePath: candidate.filePath,
      sessionId: candidate.sessionId
    };
  }
  const lines = splitFileLines(content);
  const resolved = resolveRange(rangeSpec, lines.length);
  const text = formatSlice(lines, resolved.start, resolved.end, resolved.raw, maxOutputBytes);
  return {
    text,
    isError: false,
    filePath: candidate.filePath,
    sessionId: candidate.sessionId
  };
}

function guidanceFor(
  candidate: OwnedCandidate,
  remoteHint: boolean | undefined
): SpilledOutputInterceptResult | null {
  if (remoteHint === false) return null;
  return {
    text: GUIDANCE_TEXT,
    isError: true,
    filePath: candidate.filePath,
    sessionId: candidate.sessionId
  };
}

function selectorToSpec(selector: RangeSpec): RangeSpec {
  return { ...selector };
}

function parseStructuredRange(args: Record<string, unknown>): RangeSpec | null | 'absent' {
  const has = (key: string): boolean => hasOwn(args, key) && args[key] !== undefined;

  if (has('offset') || has('limit')) {
    const offset = has('offset') ? toInteger(args['offset']) : undefined;
    const limit = has('limit') ? toInteger(args['limit']) : undefined;
    if ((has('offset') && offset === null) || (has('limit') && limit === null)) return null;
    const start = offset ?? 1;
    if (limit !== undefined && limit !== null && limit < 0) return null;
    const end = limit !== undefined && limit !== null ? start + limit - 1 : undefined;
    return { kind: 'range', start, end };
  }

  const startKeys = ['StartLine', 'start_line', 'startLine'].filter(has);
  const endKeys = ['EndLine', 'end_line', 'endLine'].filter(has);
  if (startKeys.length > 0 || endKeys.length > 0) {
    const startVal = startKeys.length > 0 ? toInteger(args[startKeys[0]!]) : undefined;
    const endVal = endKeys.length > 0 ? toInteger(args[endKeys[0]!]) : undefined;
    if ((startKeys.length > 0 && startVal === null) || (endKeys.length > 0 && endVal === null)) {
      return null;
    }
    if (endVal !== undefined && endVal !== null && endVal < -1) return null;
    return {
      kind: 'range',
      start: startVal ?? 1,
      end: endVal === undefined || endVal === null || endVal === -1 ? undefined : endVal
    };
  }

  if (has('view_range')) {
    const viewRange = args['view_range'];
    if (!Array.isArray(viewRange) || viewRange.length < 2) return null;
    const start = toInteger(viewRange[0]);
    const end = toInteger(viewRange[1]);
    if (start === null || end === null || end < -1) return null;
    return { kind: 'range', start, end: end === -1 ? undefined : end };
  }

  return 'absent';
}

function readStringish(
  args: Record<string, unknown>,
  keys: string[],
  arraySeparator = ' '
): { present: boolean; value: string | null } {
  for (const key of keys) {
    if (!hasOwn(args, key)) continue;
    const value = args[key];
    if (typeof value === 'string') return { present: true, value };
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return { present: true, value: value.join(arraySeparator) };
    }
    return { present: true, value: null };
  }
  return { present: false, value: null };
}

function tokenizeShell(command: string): string[][] | null {
  if (/[\x00-\x1f\x7f]/.test(command)) return null;
  if (/[;&><`$()]/.test(command)) return null;

  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: string | null = null;

  const pushToken = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };
  const pushSegment = (): boolean => {
    pushToken();
    if (tokens.length === 0) return false;
    segments.push(tokens);
    tokens = [];
    return true;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else {
        current += ch;
        hasToken = true;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (ch === '|') {
      if (command[i + 1] === '|') return null;
      if (!pushSegment()) return null;
    } else if (/\s/.test(ch)) {
      pushToken();
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (quote) return null;
  if (!pushSegment()) return null;
  return segments;
}

function parseHeadTokens(
  args: string[],
  allowFile: boolean
): { n: number; file?: string } | null {
  let n = 10;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-n') {
      if (i + 1 >= args.length) return null;
      const value = parseNonNegativeInt(args[++i]!);
      if (value === null) return null;
      n = value;
    } else if (/^-n\d+$/.test(arg)) {
      const value = parseNonNegativeInt(arg.slice(2));
      if (value === null) return null;
      n = value;
    } else if (arg.startsWith('-')) {
      return null;
    } else {
      positional.push(arg);
    }
  }
  if (allowFile) {
    if (positional.length !== 1) return null;
    return { n, file: positional[0]! };
  }
  if (positional.length !== 0) return null;
  return { n };
}

function parseTailTokens(
  args: string[],
  allowFile: boolean
): { mode: 'lastN' | 'fromN'; n: number; file?: string } | null {
  let mode: 'lastN' | 'fromN' = 'lastN';
  let n = 10;
  const positional: string[] = [];
  const parseValue = (raw: string): boolean => {
    const m = /^\+?(\d+)$/.exec(raw);
    if (!m) return false;
    const value = parseNonNegativeInt(m[1]!);
    if (value === null) return false;
    mode = raw.startsWith('+') ? 'fromN' : 'lastN';
    n = value;
    return true;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-n') {
      if (i + 1 >= args.length) return null;
      if (!parseValue(args[++i]!)) return null;
    } else if (/^-n.+/.test(arg)) {
      if (!parseValue(arg.slice(2))) return null;
    } else if (arg.startsWith('-')) {
      return null;
    } else {
      positional.push(arg);
    }
  }
  if (allowFile) {
    if (positional.length !== 1) return null;
    return { mode, n, file: positional[0]! };
  }
  if (positional.length !== 0) return null;
  return { mode, n };
}

function parseSedPattern(token: string): { start: number; end: number } | null {
  let m = /^(\d+),(\d+)p$/.exec(token);
  if (m) {
    const start = parseNonNegativeInt(m[1]!);
    const end = parseNonNegativeInt(m[2]!);
    if (start === null || end === null) return null;
    return { start, end };
  }
  m = /^(\d+)p$/.exec(token);
  if (m) {
    const line = parseNonNegativeInt(m[1]!);
    if (line === null) return null;
    return { start: line, end: line };
  }
  return null;
}

function parseSedTokens(
  args: string[],
  allowFile: boolean
): { start: number; end: number; file?: string } | null {
  if (args.length < 2 || args[0] !== '-n') return null;
  const pattern = parseSedPattern(args[1]!);
  if (!pattern) return null;
  const rest = args.slice(2);
  if (allowFile) {
    if (rest.length !== 1) return null;
    return { ...pattern, file: rest[0]! };
  }
  if (rest.length !== 0) return null;
  return pattern;
}

function parseGetContentTokens(
  args: string[]
): { file: string; mode: 'all' | 'head' | 'lastN'; n?: number } | null {
  const positional: string[] = [];
  let totalCount: number | null = null;
  let tail: number | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (lower === '-path' || lower === '-literalpath') {
      if (i + 1 >= args.length) return null;
      positional.push(args[++i]!);
    } else if (lower === '-totalcount' || lower === '-head') {
      if (i + 1 >= args.length) return null;
      const value = parseNonNegativeInt(args[++i]!);
      if (value === null) return null;
      totalCount = value;
    } else if (lower === '-tail') {
      if (i + 1 >= args.length) return null;
      const value = parseNonNegativeInt(args[++i]!);
      if (value === null) return null;
      tail = value;
    } else if (lower.startsWith('-totalcount')) {
      const m = /^-totalcount(?::|=)?(\d+)$/i.exec(arg);
      if (!m) return null;
      const value = parseNonNegativeInt(m[1]!);
      if (value === null) return null;
      totalCount = value;
    } else if (lower.startsWith('-tail')) {
      const m = /^-tail(?::|=)?(\d+)$/i.exec(arg);
      if (!m) return null;
      const value = parseNonNegativeInt(m[1]!);
      if (value === null) return null;
      tail = value;
    } else if (arg.startsWith('-')) {
      return null;
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) return null;
  if (totalCount !== null && tail !== null) return null;
  if (tail !== null) return { file: positional[0]!, mode: 'lastN', n: tail };
  if (totalCount !== null) return { file: positional[0]!, mode: 'head', n: totalCount };
  return { file: positional[0]!, mode: 'all' };
}

type ShellParseResult =
  | { status: 'recognized'; target: { candidate: OwnedCandidate; range: RangeSpec; wcLines: boolean } }
  | { status: 'reject' }
  | { status: 'unrecognized' };

function shellFileTarget(
  token: string,
  range: RangeSpec,
  ctx: ResolveCtx,
  wcLines = false
): ShellParseResult {
  const parsed = parseCandidate(token, ctx);
  if (parsed.kind === 'owned') {
    return { status: 'recognized', target: { candidate: parsed, range, wcLines } };
  }
  if (parsed.kind === 'forbidden' || parsed.kind === 'invalid-spilled') return { status: 'reject' };
  return { status: 'unrecognized' };
}

function parseShellReadCommand(command: string, ctx: ResolveCtx): ShellParseResult {
  const trimmed = command.trim();
  if (!trimmed) return { status: 'unrecognized' };
  const segments = tokenizeShell(trimmed);
  if (!segments) return { status: 'unrecognized' };

  if (segments.length === 2) {
    const first = segments[0]!;
    if (first[0]?.toLowerCase() !== 'cat' || first.length !== 2) {
      return { status: 'unrecognized' };
    }
    const second = segments[1]!;
    const cmd2 = second[0]?.toLowerCase();
    let range: RangeSpec;
    if (cmd2 === 'head') {
      const parsed = parseHeadTokens(second.slice(1), false);
      if (!parsed) return { status: 'unrecognized' };
      range = { kind: 'range', start: 1, end: parsed.n };
    } else if (cmd2 === 'tail') {
      const parsed = parseTailTokens(second.slice(1), false);
      if (!parsed) return { status: 'unrecognized' };
      if (parsed.mode === 'fromN') range = { kind: 'range', start: parsed.n };
      else range = { kind: 'lastN', count: parsed.n };
    } else if (cmd2 === 'sed') {
      const parsed = parseSedTokens(second.slice(1), false);
      if (!parsed) return { status: 'unrecognized' };
      range = { kind: 'range', start: parsed.start, end: parsed.end };
    } else {
      return { status: 'unrecognized' };
    }
    return shellFileTarget(first[1]!, range, ctx);
  }
  if (segments.length !== 1) return { status: 'unrecognized' };

  const tokens = segments[0]!;
  const cmd = tokens[0]?.toLowerCase();
  if (!cmd) return { status: 'unrecognized' };

  if (cmd === 'cat') {
    if (tokens.length !== 2) return { status: 'unrecognized' };
    return shellFileTarget(tokens[1]!, { kind: 'all' }, ctx);
  }
  if (cmd === 'head') {
    const parsed = parseHeadTokens(tokens.slice(1), true);
    if (!parsed) return { status: 'unrecognized' };
    return shellFileTarget(parsed.file!, { kind: 'range', start: 1, end: parsed.n }, ctx);
  }
  if (cmd === 'tail') {
    const parsed = parseTailTokens(tokens.slice(1), true);
    if (!parsed) return { status: 'unrecognized' };
    const range: RangeSpec =
      parsed.mode === 'fromN' ? { kind: 'range', start: parsed.n } : { kind: 'lastN', count: parsed.n };
    return shellFileTarget(parsed.file!, range, ctx);
  }
  if (cmd === 'sed') {
    const parsed = parseSedTokens(tokens.slice(1), true);
    if (!parsed) return { status: 'unrecognized' };
    return shellFileTarget(parsed.file!, { kind: 'range', start: parsed.start, end: parsed.end }, ctx);
  }
  if (cmd === 'wc') {
    if (tokens.length !== 3 || tokens[1] !== '-l') return { status: 'unrecognized' };
    return shellFileTarget(tokens[2]!, { kind: 'all' }, ctx, true);
  }
  if (cmd === 'type') {
    if (tokens.length !== 2) return { status: 'unrecognized' };
    return shellFileTarget(tokens[1]!, { kind: 'all' }, ctx);
  }
  if (cmd === 'get-content') {
    const parsed = parseGetContentTokens(tokens.slice(1));
    if (!parsed) return { status: 'unrecognized' };
    let range: RangeSpec = { kind: 'all' };
    if (parsed.mode === 'head') range = { kind: 'range', start: 1, end: parsed.n ?? 0 };
    else if (parsed.mode === 'lastN') range = { kind: 'lastN', count: parsed.n ?? 0 };
    return shellFileTarget(parsed.file, range, ctx);
  }
  return { status: 'unrecognized' };
}

function unwrapPrintExpression(expr: string): string {
  const py = /^print\s*\(([\s\S]*)\)$/.exec(expr);
  if (py) return py[1]!.trim();
  const js = /^console\.log\s*\(([\s\S]*)\)$/.exec(expr);
  if (js) return js[1]!.trim();
  return expr;
}

function extractCodeReadPath(code: string): { found: true; rawPath: string } | { found: false } {
  let s = code.trim();
  if (!s) return { found: false };
  if (s.endsWith(';')) s = s.slice(0, -1).trim();
  const expr = unwrapPrintExpression(s);

  let m = /^Path\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\.read_text\s*\(\s*[^()]*\)$/.exec(expr);
  if (m) return { found: true, rawPath: m[2]! };

  m = /^open\s*\(\s*(['"])([^'"]+)\1\s*(?:,\s*[^()]*)?\)\s*\.read\s*\(\s*\)$/.exec(expr);
  if (m) return { found: true, rawPath: m[2]! };

  m = /^(?:(?:require\s*\(\s*(['"])fs\1\s*\)|fs)\s*\.\s*)?readFileSync\s*\(\s*(['"`])([^'"`]+)\2\s*(?:,\s*[^()]*)?\)$/.exec(
    expr
  );
  if (m) return { found: true, rawPath: m[3]! };

  return { found: false };
}

type CodeParseResult =
  | { status: 'recognized'; candidate: OwnedCandidate }
  | { status: 'reject' }
  | { status: 'unrecognized' };

function parseCodeRead(code: string, ctx: ResolveCtx): CodeParseResult {
  const extracted = extractCodeReadPath(code);
  if (!extracted.found) return { status: 'unrecognized' };
  const parsed = parseCandidate(extracted.rawPath, ctx);
  if (parsed.kind === 'owned') return { status: 'recognized', candidate: parsed };
  if (parsed.kind === 'forbidden' || parsed.kind === 'invalid-spilled') return { status: 'reject' };
  return { status: 'unrecognized' };
}

function extractReferences(text: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    refs.push(value);
  };

  const pathRe = /(?:file:\/\/[^\s"'`;|&<>(),]+|[A-Za-z]:[\\/][^\s"'`;|&<>(),]+|\/[^\s"'`;|&<>(),]+)/gi;
  for (const match of text.matchAll(pathRe)) add(match[0]);

  const tokenRe = /[^\s"'`;|&<>(),]+/g;
  for (const match of text.matchAll(tokenRe)) {
    let token = match[0]!;
    if (!/output\.txt/i.test(token)) continue;
    const eq = token.lastIndexOf('=');
    if (eq >= 0) token = token.slice(eq + 1);
    add(token);
  }
  return refs;
}

function inspectReferences(
  refs: string[],
  ctx: ResolveCtx
): { status: 'owned'; candidate: OwnedCandidate } | { status: 'null' } | { status: 'none' } {
  let owned: OwnedCandidate | null = null;
  for (const ref of refs) {
    const parsed = parseCandidate(ref, ctx);
    if (parsed.kind === 'owned') {
      if (!owned) owned = parsed;
    } else if (parsed.kind === 'forbidden' || parsed.kind === 'invalid-spilled') {
      return { status: 'null' };
    }
  }
  if (owned) return { status: 'owned', candidate: owned };
  return { status: 'none' };
}

function isMutationToolName(name: string): boolean {
  return /(?:^|[^a-z])(write|edit|delete|remove|move|rename|mkdir|rmdir|chmod|chown|truncate|append|create|upload|patch|touch|replace|save|put)(?:[^a-z]|$)/i.test(
    name
  ) || /^(write|edit|delete|remove|move|rename|mkdir|rmdir|chmod|chown|truncate|append|create|upload|patch|touch|replace|save|put)/i.test(name);
}

const DIRECT_PATH_KEYS = [
  'path',
  'file_path',
  'Path',
  'AbsolutePath',
  'FilePath',
  'TargetFile',
  'file',
  'filePath'
];

export function resolveSpilledOutputToolCall(
  opts: ResolveSpilledOutputOptions
): SpilledOutputInterceptResult | null {
  if (!opts || typeof opts !== 'object') return null;
  if (!opts.allowedSessionIds || typeof opts.allowedSessionIds.has !== 'function') return null;
  if (typeof opts.toolName !== 'string') return null;
  if (typeof opts.agyDataDir !== 'string' || opts.agyDataDir.length === 0) return null;
  if (!isRecord(opts.args)) return null;

  let realRoot: string;
  try {
    const resolvedRoot = resolve(opts.agyDataDir);
    realRoot = realpathSync(resolvedRoot);
    const rootStat = lstatSync(realRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  } catch {
    return null;
  }

  const ctx: ResolveCtx = {
    realRoot,
    allowedSessionIds: opts.allowedSessionIds
  };
  const maxOutputBytes =
    typeof opts.maxOutputBytes === 'number' &&
    Number.isFinite(opts.maxOutputBytes) &&
    opts.maxOutputBytes > 0
      ? Math.floor(opts.maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;
  const args = opts.args;

  const commandInfo = readStringish(args, ['command', 'commands', 'cmd']);
  if (commandInfo.present) {
    if (commandInfo.value === null) return null;
    const parsed = parseShellReadCommand(commandInfo.value, ctx);
    if (parsed.status === 'recognized') {
      const { candidate, range, wcLines } = parsed.target;
      const effectiveRange = candidate.selector ? selectorToSpec(candidate.selector) : range;
      return readSlice(candidate, effectiveRange, maxOutputBytes, wcLines);
    }
    if (parsed.status === 'reject') return null;
    const inspected = inspectReferences(extractReferences(commandInfo.value), ctx);
    if (inspected.status === 'null') return null;
    if (inspected.status === 'owned') return guidanceFor(inspected.candidate, opts.remoteHint);
    return null;
  }

  const codeInfo = readStringish(args, ['code', 'script', 'source'], '\n');
  if (codeInfo.present) {
    if (codeInfo.value === null) return null;
    const parsed = parseCodeRead(codeInfo.value, ctx);
    if (parsed.status === 'recognized') {
      const candidate = parsed.candidate;
      const effectiveRange = candidate.selector ? selectorToSpec(candidate.selector) : { kind: 'all' as const };
      return readSlice(candidate, effectiveRange, maxOutputBytes, false);
    }
    if (parsed.status === 'reject') return null;
    const inspected = inspectReferences(extractReferences(codeInfo.value), ctx);
    if (inspected.status === 'null') return null;
    if (inspected.status === 'owned') return guidanceFor(inspected.candidate, opts.remoteHint);
    return null;
  }

  let directValue: unknown;
  let directFound = false;
  for (const key of DIRECT_PATH_KEYS) {
    if (hasOwn(args, key)) {
      directValue = args[key];
      directFound = true;
      break;
    }
  }
  if (!directFound) return null;
  if (isMutationToolName(opts.toolName)) return null;
  if (typeof directValue !== 'string') return null;

  const candidate = parseCandidate(directValue, ctx);
  if (candidate.kind !== 'owned') return null;

  let range: RangeSpec;
  if (candidate.selector) {
    range = selectorToSpec(candidate.selector);
  } else {
    const structured = parseStructuredRange(args);
    if (structured === null) return null;
    range = structured === 'absent' ? { kind: 'all' } : structured;
  }
  return readSlice(candidate, range, maxOutputBytes, false);
}
