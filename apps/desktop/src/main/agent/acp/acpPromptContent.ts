/**
 * acpPromptContent.ts — pure conversion of OpenAI-style chat messages into
 * ACP prompt content blocks (text + inline base64 images) and image extraction.
 *
 * No electron imports: this module is transitively bundled into agentWorker.js.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

export type ExtractedMessageImage = {
  mimeType: string;
  data: string;
  sha256: string;
};

export const MAX_ACP_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_ACP_TEXT_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_ACP_STAGED_MEDIA_BYTES = 25 * 1024 * 1024;
export const MAX_ACP_TURN_STAGED_MEDIA_BYTES = 30 * 1024 * 1024;

export type ExtractedStagedMedia = {
  kind: 'pdf' | 'audio' | 'video';
  mediaType: string;
  ext: string;
  title: string;
  base64Data: string;
  byteLength: number;
  sha256: string;
};

export type StageAcpMediaOptions = {
  attachmentsDir: string;
  maxFileBytes?: number;
  remainingTurnBytes?: number;
};

export type StageAcpMediaResult = {
  message: any;
  stagedFiles: string[];
  bytesStaged: number;
  omittedCount: number;
};

export function isGeminiMediaModel(model: string): boolean {
  const trimmed = typeof model === 'string' ? model.trim() : '';
  if (trimmed.length === 0) return false;
  const slash = trimmed.lastIndexOf('/');
  const id = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return /^gemini-/i.test(id);
}

export const DEFAULT_ACP_PROMPT_MEDIA_LIMIT_BYTES = 30 * 1024 * 1024;
export const DEFAULT_ACP_PROMPT_MEDIA_SHARE = 0.8;
export const DEFAULT_ACP_EARLIER_IMAGE_COUNT = 3;
export const DEFAULT_ACP_EARLIER_IMAGE_BYTES = 4 * 1024 * 1024;
export const ACP_EARLIER_IMAGE_OMITTED_NOTE = '[an earlier image, not attached again]';
const ACP_CURRENT_IMAGE_OMITTED_NOTE =
  '[an image was omitted because total inline media exceeded the limit]';

export type FitAcpPromptMediaOptions = {
  /** Decoded byte budget for the full prompt (defaults to floor(30 MiB * 0.8) = 24 MiB). */
  maxTotalBytes?: number;
  /** Number of trailing image blocks treated as current-turn images (always kept if within total budget). */
  currentTurnImageCount?: number;
  /** Max earlier (history) images to retain (default 3). */
  maxEarlierImages?: number;
  /** Max decoded bytes across earlier (history) images (default 4 MiB). */
  maxEarlierImageBytes?: number;
};

export type FitAcpPromptMediaResult = {
  blocks: AcpPromptBlock[];
  totalImageBytes: number;
  droppedEarlierImages: number;
  droppedCurrentImages: number;
};

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

export function decodedBase64ByteLength(base64Data: string): number {
  const trimmed = typeof base64Data === 'string' ? base64Data.trim() : '';
  if (trimmed.length === 0) return 0;
  let pad = 0;
  if (trimmed.endsWith('==')) pad = 2;
  else if (trimmed.endsWith('=')) pad = 1;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - pad);
}

type AcpPromptImageBlock = Extract<AcpPromptBlock, { type: 'image' }>;

export function fitAcpPromptMedia(
  blocks: readonly AcpPromptBlock[],
  opts?: FitAcpPromptMediaOptions
): FitAcpPromptMediaResult {
  const list = Array.isArray(blocks) ? blocks : [];
  const maxTotalBytes = nonNegativeInteger(
    opts?.maxTotalBytes,
    Math.floor(DEFAULT_ACP_PROMPT_MEDIA_LIMIT_BYTES * DEFAULT_ACP_PROMPT_MEDIA_SHARE)
  );
  const currentTurnImageCount = nonNegativeInteger(opts?.currentTurnImageCount, 0);
  const maxEarlierImages = nonNegativeInteger(
    opts?.maxEarlierImages,
    DEFAULT_ACP_EARLIER_IMAGE_COUNT
  );
  const maxEarlierImageBytes = nonNegativeInteger(
    opts?.maxEarlierImageBytes,
    DEFAULT_ACP_EARLIER_IMAGE_BYTES
  );

  const imageIndices: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.type === 'image') imageIndices.push(i);
  }

  const earlierImageTotal = Math.max(0, imageIndices.length - currentTurnImageCount);
  const replacements = new Map<number, AcpPromptBlock>();

  let currentBytes = 0;
  let droppedCurrentImages = 0;
  for (let k = imageIndices.length - 1; k >= earlierImageTotal; k--) {
    const block = list[imageIndices[k]] as AcpPromptImageBlock;
    const bytes = decodedBase64ByteLength(block.data);
    if (currentBytes + bytes <= maxTotalBytes) {
      currentBytes += bytes;
    } else {
      replacements.set(imageIndices[k], { type: 'text', text: ACP_CURRENT_IMAGE_OMITTED_NOTE });
      droppedCurrentImages++;
    }
  }

  let earlierBytes = 0;
  let earlierKeptCount = 0;
  let droppedEarlierImages = 0;
  for (let k = earlierImageTotal - 1; k >= 0; k--) {
    const block = list[imageIndices[k]] as AcpPromptImageBlock;
    const bytes = decodedBase64ByteLength(block.data);
    const keep =
      earlierKeptCount < maxEarlierImages &&
      earlierBytes + bytes <= maxEarlierImageBytes &&
      currentBytes + earlierBytes + bytes <= maxTotalBytes;
    if (keep) {
      earlierBytes += bytes;
      earlierKeptCount++;
    } else {
      replacements.set(imageIndices[k], { type: 'text', text: ACP_EARLIER_IMAGE_OMITTED_NOTE });
      droppedEarlierImages++;
    }
  }

  const outBlocks = list.map((block, idx) => replacements.get(idx) ?? block);
  return {
    blocks: outBlocks,
    totalImageBytes: currentBytes + earlierBytes,
    droppedEarlierImages,
    droppedCurrentImages
  };
}

export function leaveOutUndecodableImages(
  blocks: readonly AcpPromptBlock[],
  undecodableSha256s: ReadonlySet<string>
): { blocks: AcpPromptBlock[]; omittedCount: number } {
  const list = Array.isArray(blocks) ? blocks : [];
  const outBlocks: AcpPromptBlock[] = [];
  let omittedCount = 0;
  for (const block of list) {
    if (block && block.type === 'image') {
      const digest = createHash('sha256')
        .update(Buffer.from(block.data, 'base64'))
        .digest('hex');
      if (undecodableSha256s && undecodableSha256s.has(digest)) {
        omittedCount++;
        outBlocks.push({
          type: 'text',
          text: `[An image (${block.mimeType || 'image'}) was here; it could not be decoded and was omitted]`
        });
        continue;
      }
    }
    outBlocks.push(block);
  }
  return { blocks: outBlocks, omittedCount };
}

export function detectAcpMediaLimitError(errorMessage: string): { limitBytes: number } | null {
  const text = typeof errorMessage === 'string' ? errorMessage : '';
  if (!text) return null;
  const match = /\btotal inline media exceeds (\d+)\s*MB limit\b/i.exec(text);
  if (!match) return null;
  const megabytes = Number(match[1]);
  if (!Number.isFinite(megabytes)) return null;
  return { limitBytes: megabytes * 1024 * 1024 };
}

export function detectAcpUndecodableImageError(
  errorMessage: string
): { promptIndex?: number } | null {
  const text = typeof errorMessage === 'string' ? errorMessage : '';
  if (!text) return null;
  const scrubbed = text.replace(/\binvalid\s+prompt\b/gi, ' ');
  const beforeImage =
    /\b(?:decode|decoding|decoded|corrupt(?:ed)?|invalid|unsupported|undecodable|malformed|unreadable)\b[^\n]{0,80}\bimage(?:s|_url)?\b/i;
  const afterImage =
    /\bimage(?:s|_url)?\b[^\n]{0,80}\b(?:decode|decoding|decoded|could\s+not\s+be\s+decoded|failed\s+to\s+decode|corrupt(?:ed)?|invalid|unsupported|undecodable|malformed|unreadable)\b/i;
  if (!beforeImage.test(scrubbed) && !afterImage.test(scrubbed)) return null;
  const promptMatch = /\bprompt\[(\d+)\]/i.exec(text);
  if (promptMatch) {
    const promptIndex = Number(promptMatch[1]);
    if (Number.isFinite(promptIndex)) return { promptIndex };
  }
  return {};
}

export function sniffImageMime(
  bytes: Uint8Array
): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (!bytes || typeof bytes.length !== 'number') return null;
  const b = bytes;
  if (
    b.length >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    b.length >= 6 &&
    b[0] === 0x47 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x38 &&
    (b[4] === 0x37 || b[4] === 0x39) &&
    b[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

type Base64InputSplit =
  | { ok: true; mediaType: string; payload: string }
  | { ok: false; reason: string };

function splitBase64Input(input: unknown): Base64InputSplit {
  if (typeof input !== 'string') {
    return { ok: false, reason: 'unsupported input type' };
  }
  let trimmed = input.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty data' };

  let mediaType = '';
  let rawPayload = trimmed;

  if (/^data:/i.test(trimmed)) {
    const comma = trimmed.indexOf(',');
    if (comma < 0) return { ok: false, reason: 'malformed data URI' };
    const meta = trimmed.slice(5, comma);
    const pieces = meta.split(';');
    mediaType = (pieces[0] || '').trim().toLowerCase();
    const isBase64 = pieces
      .slice(1)
      .some((piece) => piece.trim().toLowerCase() === 'base64');
    if (!isBase64) return { ok: false, reason: 'data URI is not base64 encoded' };
    rawPayload = trimmed.slice(comma + 1);
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    if (/^https?:\/\//i.test(trimmed)) {
      return { ok: false, reason: 'remote URL cannot be sent inline' };
    }
    return { ok: false, reason: 'unsupported URL scheme' };
  } else if (/^(?:https?|file):/i.test(trimmed)) {
    return { ok: false, reason: 'remote URL cannot be sent inline' };
  }

  const payload = rawPayload.replace(/\s+/g, '');
  if (payload.length === 0) return { ok: false, reason: 'empty base64 data' };
  if (payload.length % 4 !== 0) {
    return { ok: false, reason: 'invalid base64 data' };
  }
  const base64Pattern =
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  if (!base64Pattern.test(payload)) {
    return { ok: false, reason: 'invalid base64 data' };
  }
  return { ok: true, mediaType, payload };
}

type ParsedImage =
  | { ok: true; mimeType: string; data: string; sha256: string }
  | { ok: false; reason: string };

function parseImageInput(input: unknown): ParsedImage {
  const split = splitBase64Input(input);
  if (!split.ok) return split;

  const approxBytes = Math.floor((split.payload.length / 4) * 3) - 2;
  if (approxBytes > MAX_ACP_IMAGE_BYTES) {
    return { ok: false, reason: 'image exceeds size limit' };
  }

  const buffer = Buffer.from(split.payload, 'base64');
  if (buffer.length <= 0) return { ok: false, reason: 'empty image data' };
  if (buffer.length > MAX_ACP_IMAGE_BYTES) {
    return { ok: false, reason: 'image exceeds size limit' };
  }

  const mimeType = sniffImageMime(buffer);
  if (!mimeType) return { ok: false, reason: 'unsupported or invalid image data' };

  return {
    ok: true,
    mimeType,
    data: buffer.toString('base64'),
    sha256: createHash('sha256').update(buffer).digest('hex')
  };
}

type ImagePartInfo = { found: true; input: unknown } | null;

function imageInputFromPart(part: any): ImagePartInfo {
  if (!part || typeof part !== 'object') return null;
  const type = part.type;
  if (type === 'image_url' || type === 'input_image') {
    const value = part.image_url !== undefined ? part.image_url : part.url;
    if (typeof value === 'string') return { found: true, input: value };
    if (value && typeof value === 'object' && typeof value.url === 'string') {
      return { found: true, input: value.url };
    }
    return { found: true, input: undefined };
  }
  if (type === 'image') {
    const source = part.source;
    if (
      source &&
      typeof source === 'object' &&
      source.type === 'base64' &&
      typeof source.data === 'string'
    ) {
      return { found: true, input: source.data };
    }
    return { found: true, input: undefined };
  }
  return null;
}

export function extractMessageImages(msg: any): ExtractedMessageImage[] {
  const out: ExtractedMessageImage[] = [];
  const content = msg?.content;
  if (!Array.isArray(content)) return out;
  for (const part of content) {
    const info = imageInputFromPart(part);
    if (!info) continue;
    const parsed = parseImageInput(info.input);
    if (parsed.ok) {
      out.push({ mimeType: parsed.mimeType, data: parsed.data, sha256: parsed.sha256 });
    }
  }
  return out;
}

function stagedAudioExtension(mediaType: string): string {
  switch (mediaType) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3';
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return 'wav';
    case 'audio/ogg':
      return 'ogg';
    case 'audio/flac':
      return 'flac';
    case 'audio/mp4':
    case 'audio/x-m4a':
    case 'audio/m4a':
      return 'm4a';
    case 'audio/aac':
      return 'aac';
    case 'audio/webm':
      return 'webm';
    default:
      break;
  }
  const match = /^audio\/(?:x-)?([a-z0-9]{1,12})$/.exec(mediaType);
  return match ? match[1] : 'mp3';
}

function stagedVideoExtension(mediaType: string): string {
  switch (mediaType) {
    case 'video/mp4':
      return 'mp4';
    case 'video/webm':
      return 'webm';
    case 'video/quicktime':
      return 'mov';
    case 'video/x-matroska':
      return 'mkv';
    case 'video/x-msvideo':
      return 'avi';
    default:
      break;
  }
  const match = /^video\/(?:x-)?([a-z0-9]{1,12})$/.exec(mediaType);
  return match ? match[1] : 'mp4';
}

function resolveStagedMediaFromMime(
  mediaType: string
): { kind: 'pdf' | 'audio' | 'video'; ext: string } | null {
  const normalized = normalizeMediaType(mediaType);
  if (normalized === 'application/pdf') return { kind: 'pdf', ext: 'pdf' };
  if (normalized.startsWith('audio/')) {
    return { kind: 'audio', ext: stagedAudioExtension(normalized) };
  }
  if (normalized.startsWith('video/')) {
    return { kind: 'video', ext: stagedVideoExtension(normalized) };
  }
  return null;
}

function resolveInputAudioFormat(format: unknown): { mediaType: string; ext: string } {
  let normalized = typeof format === 'string' ? format.trim().toLowerCase() : '';
  if (normalized.startsWith('.')) normalized = normalized.slice(1);
  if (normalized === 'mp3' || normalized === 'mpeg') {
    return { mediaType: 'audio/mpeg', ext: 'mp3' };
  }
  if (normalized === 'wav' || normalized === 'wave' || normalized === 'x-wav') {
    return { mediaType: 'audio/wav', ext: 'wav' };
  }
  if (normalized === 'm4a' || normalized === 'mp4' || normalized === 'x-m4a') {
    return { mediaType: 'audio/mp4', ext: 'm4a' };
  }
  if (normalized === 'ogg' || normalized === 'oga') {
    return { mediaType: 'audio/ogg', ext: 'ogg' };
  }
  if (normalized === 'flac') return { mediaType: 'audio/flac', ext: 'flac' };
  if (normalized === 'aac') return { mediaType: 'audio/aac', ext: 'aac' };
  if (normalized === 'webm') return { mediaType: 'audio/webm', ext: 'webm' };
  if (/^[a-z0-9]{1,12}$/.test(normalized)) {
    return { mediaType: `audio/${normalized}`, ext: normalized };
  }
  return { mediaType: 'audio/mpeg', ext: 'mp3' };
}

function inferStagedMediaTypeFromFilename(filename: unknown): string {
  if (typeof filename !== 'string') return '';
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
  return '';
}

function stagedMediaTitle(part: any): string {
  if (typeof part?.title === 'string' && part.title.length > 0) return part.title;
  if (typeof part?.name === 'string' && part.name.length > 0) return part.name;
  if (typeof part?.filename === 'string' && part.filename.length > 0) return part.filename;
  return '';
}

function makeStagedMediaFromSplit(
  kind: 'pdf' | 'audio' | 'video',
  mediaType: string,
  ext: string,
  title: string,
  split: { ok: true; mediaType: string; payload: string } | { ok: false; reason: string }
): ExtractedStagedMedia | null {
  if (!split.ok) return null;
  const buffer = Buffer.from(split.payload, 'base64');
  if (buffer.length <= 0) return null;
  const normalizedMediaType = normalizeMediaType(mediaType) || normalizeMediaType(split.mediaType);
  return {
    kind,
    mediaType: normalizedMediaType,
    ext,
    title: typeof title === 'string' ? title : '',
    base64Data: buffer.toString('base64'),
    byteLength: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex')
  };
}

function parseStagedMediaPart(part: any): ExtractedStagedMedia | null {
  if (!part || typeof part !== 'object') return null;
  const type = part.type;

  if (type === 'document') {
    const source = part.source && typeof part.source === 'object' ? part.source : null;
    if (!source || source.type !== 'base64' || typeof source.data !== 'string') return null;
    const split = splitBase64Input(source.data);
    if (!split.ok) return null;
    const declared = normalizeMediaType(
      source.media_type ?? source.mime_type ?? part.media_type ?? part.mime_type
    );
    const mediaType = declared || normalizeMediaType(split.mediaType);
    if (mediaType !== 'application/pdf') return null;
    return makeStagedMediaFromSplit('pdf', mediaType, 'pdf', stagedMediaTitle(part), split);
  }

  if (type === 'audio' || type === 'video') {
    const source = part.source && typeof part.source === 'object' ? part.source : null;
    if (!source || source.type !== 'base64' || typeof source.data !== 'string') return null;
    const split = splitBase64Input(source.data);
    if (!split.ok) return null;
    const declared = normalizeMediaType(
      source.media_type ?? source.mime_type ?? part.media_type ?? part.mime_type
    );
    const mediaType = declared || normalizeMediaType(split.mediaType);
    if (!mediaType.startsWith(`${type}/`)) return null;
    const resolved = resolveStagedMediaFromMime(mediaType);
    if (!resolved || resolved.kind !== type) return null;
    return makeStagedMediaFromSplit(
      type,
      mediaType,
      resolved.ext,
      stagedMediaTitle(part),
      split
    );
  }

  if (type === 'input_audio') {
    const audio =
      part.input_audio && typeof part.input_audio === 'object' ? part.input_audio : null;
    if (!audio || typeof audio.data !== 'string') return null;
    const split = splitBase64Input(audio.data);
    if (!split.ok) return null;
    const resolved = resolveInputAudioFormat(audio.format);
    return makeStagedMediaFromSplit(
      'audio',
      resolved.mediaType,
      resolved.ext,
      stagedMediaTitle(part),
      split
    );
  }

  if (type === 'file') {
    const file = part.file && typeof part.file === 'object' ? part.file : part;
    const filename =
      (typeof file.filename === 'string' && file.filename) ||
      (typeof file.name === 'string' && file.name) ||
      (typeof part.filename === 'string' && part.filename) ||
      '';
    const declared =
      normalizeMediaType(file.mime_type ?? file.media_type ?? part.mime_type ?? part.media_type);
    const data = file.file_data ?? file.data ?? part.file_data;
    if (typeof data !== 'string') return null;
    const split = splitBase64Input(data);
    if (!split.ok) return null;
    const mediaType =
      declared ||
      normalizeMediaType(split.mediaType) ||
      inferMediaTypeFromFilename(filename) ||
      inferStagedMediaTypeFromFilename(filename);
    const resolved = resolveStagedMediaFromMime(mediaType);
    if (!resolved) return null;
    const title =
      (typeof file.title === 'string' && file.title) || stagedMediaTitle(part) || filename || '';
    return makeStagedMediaFromSplit(
      resolved.kind,
      mediaType,
      resolved.ext,
      title,
      split
    );
  }

  return null;
}

export function extractMessageStagedMedia(msg: any): ExtractedStagedMedia[] {
  const out: ExtractedStagedMedia[] = [];
  const content = msg?.content;
  if (!Array.isArray(content)) return out;
  for (const part of content) {
    const extracted = parseStagedMediaPart(part);
    if (extracted && extracted.byteLength <= MAX_ACP_STAGED_MEDIA_BYTES) {
      out.push(extracted);
    }
  }
  return out;
}

export function messageHasStageableMedia(msg: any): boolean {
  return extractMessageStagedMedia(msg).length > 0;
}

export function messagesHaveStageableMedia(messages: readonly any[]): boolean {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (messageHasStageableMedia(msg)) return true;
  }
  return false;
}

export function stageAcpMessageMedia(
  msg: any,
  opts: StageAcpMediaOptions
): StageAcpMediaResult {
  const content = msg?.content;
  if (!Array.isArray(content)) {
    return { message: msg, stagedFiles: [], bytesStaged: 0, omittedCount: 0 };
  }
  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes)
      ? Math.max(0, Math.floor(opts.maxFileBytes))
      : MAX_ACP_STAGED_MEDIA_BYTES;
  const remainingTurnBytes =
    typeof opts?.remainingTurnBytes === 'number' && Number.isFinite(opts.remainingTurnBytes)
      ? Math.max(0, Math.floor(opts.remainingTurnBytes))
      : MAX_ACP_TURN_STAGED_MEDIA_BYTES;

  let replacedAny = false;
  let bytesStaged = 0;
  let omittedCount = 0;
  const stagedFiles = new Set<string>();
  const newContent = content.map((part: any) => {
    const item = parseStagedMediaPart(part);
    if (!item) return part;
    replacedAny = true;
    const titleSuffix = item.title ? ` (${item.title})` : '';
    if (
      item.byteLength > maxFileBytes ||
      bytesStaged + item.byteLength > remainingTurnBytes
    ) {
      omittedCount++;
      return {
        type: 'text',
        text: `[Attachment omitted: ${item.kind}${titleSuffix} exceeds media staging size limit]`
      };
    }
    const filePath = join(opts.attachmentsDir, `${item.sha256}.${item.ext}`);
    if (!existsSync(filePath)) {
      mkdirSync(opts.attachmentsDir, { recursive: true, mode: 0o700 });
      const partPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.part`;
      try {
        writeFileSync(partPath, Buffer.from(item.base64Data, 'base64'), { mode: 0o600 });
        renameSync(partPath, filePath);
      } catch (error) {
        try {
          unlinkSync(partPath);
        } catch {
          // Best-effort cleanup of atomic staging temp file.
        }
        throw error;
      }
    }
    stagedFiles.add(filePath);
    bytesStaged += item.byteLength;
    const what = item.kind === 'pdf' ? 'a PDF' : item.kind === 'audio' ? 'an audio file' : 'a video';
    return {
      type: 'text',
      text: `[The user attached ${what}${titleSuffix}: ${filePath}. Read it with your file reading tool before answering.]`
    };
  });

  if (!replacedAny) {
    return { message: msg, stagedFiles: [], bytesStaged: 0, omittedCount: 0 };
  }
  return {
    message: { ...msg, content: newContent },
    stagedFiles: [...stagedFiles],
    bytesStaged,
    omittedCount
  };
}

function messageToText(msg: any): string {
  if (!msg || typeof msg !== 'object') return '';
  const content = msg.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
        }
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

function stringifyToolArgs(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function normalizeMediaType(value: unknown): string {
  if (typeof value !== 'string') return '';
  const semi = value.indexOf(';');
  return (semi >= 0 ? value.slice(0, semi) : value).trim().toLowerCase();
}

function inferMediaTypeFromFilename(filename: unknown): string {
  if (typeof filename !== 'string') return '';
  const lower = filename.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.xml')) return 'application/xml';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.tsv')) return 'text/tab-separated-values';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (
    lower.endsWith('.txt') ||
    lower.endsWith('.log') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.toml') ||
    lower.endsWith('.ini') ||
    lower.endsWith('.cfg')
  ) {
    return 'text/plain';
  }
  return '';
}

function isTextMediaType(mediaType: string): boolean {
  if (!mediaType) return false;
  if (mediaType.startsWith('text/')) return true;
  if (mediaType === 'application/json' || mediaType === 'application/xml') return true;
  if (/^application\/[^/]+\+(?:json|xml)$/.test(mediaType)) return true;
  return false;
}

type InternalToken =
  | { kind: 'text'; text: string; standalone: boolean }
  | { kind: 'image'; mimeType: string; data: string };

type DocumentResult =
  | { ok: true; text: string }
  | { ok: false; text: string };

function documentPlaceholder(
  kindLabel: string,
  name: string,
  mediaType: string,
  detail: string
): string {
  const label = name || (kindLabel === 'File' ? 'attachment' : 'document');
  const mime = mediaType || 'unknown media type';
  return `[${kindLabel} omitted: ${label} (${mime}) ${detail}]`;
}

function renderInlineTextDocument(
  kindLabel: string,
  name: string,
  mediaType: string,
  buffer: Buffer
): DocumentResult {
  if (buffer.length > MAX_ACP_TEXT_DOCUMENT_BYTES) {
    return {
      ok: false,
      text: documentPlaceholder(kindLabel, name, mediaType, 'exceeds inline size limit')
    };
  }
  const label = name || (kindLabel === 'File' ? 'attachment' : 'document');
  const content = buffer.toString('utf8');
  return {
    ok: true,
    text: `[${kindLabel}: ${label} (${mediaType})]\n${content}`
  };
}

function processDocumentPart(part: any): DocumentResult {
  const type = part?.type;
  if (type === 'file') {
    const file = part.file && typeof part.file === 'object' ? part.file : part;
    const filename =
      (typeof file.filename === 'string' && file.filename) ||
      (typeof file.name === 'string' && file.name) ||
      (typeof part.filename === 'string' && part.filename) ||
      '';
    const declaredMedia = normalizeMediaType(
      file.mime_type ?? file.media_type ?? part.mime_type ?? part.media_type
    );
    const data = file.file_data ?? file.data ?? part.file_data;
    if (typeof data !== 'string' || data.trim().length === 0) {
      return {
        ok: false,
        text: documentPlaceholder('File', filename, declaredMedia, 'has no inline base64 data')
      };
    }
    const split = splitBase64Input(data);
    if (!split.ok) {
      return {
        ok: false,
        text: documentPlaceholder('File', filename, declaredMedia, `cannot be included inline (${split.reason})`)
      };
    }
    const mediaType =
      declaredMedia ||
      normalizeMediaType(split.mediaType) ||
      inferMediaTypeFromFilename(filename);
    if (!isTextMediaType(mediaType)) {
      return {
        ok: false,
        text: documentPlaceholder('File', filename, mediaType, 'is not a text document')
      };
    }
    const buffer = Buffer.from(split.payload, 'base64');
    return renderInlineTextDocument('File', filename, mediaType, buffer);
  }

  // type === 'document'
  const source = part.source && typeof part.source === 'object' ? part.source : null;
  const title =
    (typeof part.title === 'string' && part.title) ||
    (typeof part.name === 'string' && part.name) ||
    (typeof part.filename === 'string' && part.filename) ||
    '';
  const declaredMedia = normalizeMediaType(
    source?.media_type ?? source?.mime_type ?? part.media_type ?? part.mime_type
  );

  if (
    source &&
    source.type === 'url' &&
    typeof source.url === 'string' &&
    /^https?:\/\//i.test(source.url.trim())
  ) {
    const trimmedUrl = source.url.trim();
    return {
      ok: true,
      text: `[Document${title ? ': ' + title : ''} at ${trimmedUrl}; its content is not attached here. Fetch the URL with a tool to read it.]`
    };
  }

  if (source && source.type === 'text' && typeof source.data === 'string') {
    const mediaType = declaredMedia || 'text/plain';
    const label = title || 'document';
    return {
      ok: true,
      text: `[Document: ${label} (${mediaType})]\n${source.data}`
    };
  }

  if (
    !source ||
    source.type !== 'base64' ||
    typeof source.data !== 'string' ||
    source.data.trim().length === 0
  ) {
    return {
      ok: false,
      text: documentPlaceholder(
        'Document',
        title,
        declaredMedia,
        'has no inline base64 data'
      )
    };
  }

  const split = splitBase64Input(source.data);
  if (!split.ok) {
    return {
      ok: false,
      text: documentPlaceholder(
        'Document',
        title,
        declaredMedia,
        `cannot be included inline (${split.reason})`
      )
    };
  }
  const mediaType =
    declaredMedia ||
    normalizeMediaType(split.mediaType) ||
    inferMediaTypeFromFilename(title);
  if (!isTextMediaType(mediaType)) {
    return {
      ok: false,
      text: documentPlaceholder('Document', title, mediaType, 'is not a text document')
    };
  }
  const buffer = Buffer.from(split.payload, 'base64');
  return renderInlineTextDocument('Document', title, mediaType, buffer);
}

function tokenizeContent(content: any[], supportsImages: boolean): InternalToken[] {
  const tokens: InternalToken[] = [];
  let textBuffer = '';

  const flushBuffer = () => {
    if (textBuffer.length > 0) {
      tokens.push({ kind: 'text', text: textBuffer, standalone: false });
      textBuffer = '';
    }
  };

  for (const part of content) {
    if (typeof part === 'string') {
      textBuffer += part;
      continue;
    }
    if (!part || typeof part !== 'object') continue;

    const imageInfo = imageInputFromPart(part);
    if (imageInfo) {
      flushBuffer();
      if (!supportsImages) {
        tokens.push({
          kind: 'text',
          text: '[Image omitted: image input is not supported by this model]',
          standalone: true
        });
        continue;
      }
      const parsed = parseImageInput(imageInfo.input);
      if (parsed.ok) {
        tokens.push({ kind: 'image', mimeType: parsed.mimeType, data: parsed.data });
      } else {
        tokens.push({
          kind: 'text',
          text: `[Image omitted: ${parsed.reason}]`,
          standalone: true
        });
      }
      continue;
    }

    if (part.type === 'input_audio' || part.type === 'audio' || part.type === 'video') {
      flushBuffer();
      tokens.push({
        kind: 'text',
        text:
          part.type === 'video'
            ? '[Video omitted: inline video attachments are only supported on Gemini models]'
            : '[Audio omitted: inline audio attachments are only supported on Gemini models]',
        standalone: true
      });
      continue;
    }

    if (part.type === 'file' || part.type === 'document') {
      flushBuffer();
      const doc = processDocumentPart(part);
      tokens.push({ kind: 'text', text: doc.text, standalone: true });
      continue;
    }

    if (typeof part.text === 'string') {
      textBuffer += part.text;
    } else if (typeof part.content === 'string') {
      textBuffer += part.content;
    }
  }

  flushBuffer();
  return tokens;
}

export function buildAcpPromptBlocks(
  messages: any[],
  opts?: {
    supportsImages?: boolean;
    prefixText?: string;
    transformText?: (text: string) => string;
  }
): AcpPromptBlock[] {
  const supportsImages = opts?.supportsImages !== false;
  const transformText = opts?.transformText;
  const blocks: AcpPromptBlock[] = [];
  let pendingTexts: string[] = [];

  const pushTextPart = (text: string): void => {
    pendingTexts.push(text);
  };

  const flushText = (): void => {
    if (pendingTexts.length === 0) return;
    const raw = pendingTexts.join('\n\n');
    pendingTexts = [];
    if (raw.length === 0) return;
    blocks.push({
      type: 'text',
      text: transformText ? transformText(raw) : raw
    });
  };

  const pushImage = (mimeType: string, data: string): void => {
    flushText();
    blocks.push({ type: 'image', mimeType, data });
  };

  if (typeof opts?.prefixText === 'string' && opts.prefixText.length > 0) {
    pushTextPart(opts.prefixText);
  }

  const processUserLike = (msg: any): void => {
    const content = msg?.content;
    if (!Array.isArray(content)) {
      pushTextPart(messageToText(msg));
      return;
    }
    const tokens = tokenizeContent(content, supportsImages);
    if (tokens.length === 0) {
      pushTextPart(messageToText(msg));
      return;
    }
    for (const token of tokens) {
      if (token.kind === 'text') {
        pushTextPart(token.text);
      } else {
        pushImage(token.mimeType, token.data);
      }
    }
  };

  const toolPrefixFor = (msg: any): string => {
    const toolCallId =
      typeof msg?.tool_call_id === 'string' ? msg.tool_call_id.trim() : '';
    const name = typeof msg?.name === 'string' ? msg.name.trim() : '';
    const attrs: string[] = [];
    if (toolCallId) attrs.push(`tool_call_id=${toolCallId}`);
    if (name) attrs.push(`name=${name}`);
    return attrs.length > 0
      ? `Tool result [${attrs.join(' ')}]: `
      : `Tool result: `;
  };

  const processTool = (msg: any): void => {
    const prefix = toolPrefixFor(msg);
    const content = msg?.content;
    if (!Array.isArray(content)) {
      pushTextPart(`${prefix}${messageToText(msg)}`);
      return;
    }
    const tokens = tokenizeContent(content, supportsImages);
    if (tokens.length === 0) {
      pushTextPart(`${prefix}${messageToText(msg)}`);
      return;
    }
    let first = true;
    for (const token of tokens) {
      if (token.kind === 'text') {
        if (first) {
          pushTextPart(`${prefix}${token.text}`);
          first = false;
        } else {
          pushTextPart(token.text);
        }
      } else {
        if (first) {
          pushTextPart(prefix);
          first = false;
        }
        pushImage(token.mimeType, token.data);
      }
    }
  };

  for (const msg of messages) {
    const role = typeof msg?.role === 'string' ? msg.role : 'user';
    if (role === 'system') {
      const text = messageToText(msg);
      if (text) pushTextPart(text);
    } else if (role === 'assistant') {
      const text = messageToText(msg);
      const lines: string[] = [];
      if (text) lines.push(`Assistant: ${text}`);
      const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
      for (const tc of toolCalls) {
        const id = typeof tc?.id === 'string' ? tc.id : '';
        const name = tc?.function?.name ?? tc?.name ?? '';
        const args = stringifyToolArgs(tc?.function?.arguments ?? tc?.arguments);
        lines.push(`Assistant [tool_call${id ? ` id=${id}` : ''}]: ${name}(${args})`);
      }
      // No text and no tool calls: preserve the historical `Assistant: ` line.
      pushTextPart(lines.length > 0 ? lines.join('\n') : `Assistant: ${text}`);
    } else if (role === 'tool') {
      processTool(msg);
    } else {
      processUserLike(msg);
    }
  }

  flushText();
  return blocks;
}
