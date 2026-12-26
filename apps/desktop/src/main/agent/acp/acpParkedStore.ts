/**
 * acpParkedStore.ts — crash-safe disk persistence for parked/in-progress ACP
 * session resume metadata (`acp-parked-sessions.json`).
 *
 * Pure Node module (no electron imports). Uses a short-lived lockfile plus
 * atomic tmp+rename so concurrent writers merge instead of clobbering each
 * other, and corrupt/expired/invalid entries never break load.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { dirname } from 'node:path';

export const ACP_PARKED_SESSIONS_FILENAME = 'acp-parked-sessions.json';

const DEFAULT_PARKED_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MAX_PARKED_ENTRIES = 128;
const LOCK_STALE_MS = 5_000;
const LOCK_MAX_ATTEMPTS = 40;
const LOCK_RETRY_WAIT_MS = 5;
const FILE_VERSION = 1;

export type PersistedParkedSession = {
  key: string;
  baseKey: string;
  acpSessionId: string;
  cwd: string;
  origin: 'local' | 'sharing';
  sentMessageDigests: string[];
  currentSystemDigest: string;
  currentToolsDigest: string;
  parkedAt: number;
  /** True when parked mid-turn (e.g. awaiting tool results) for crash/restart resume. */
  inProgress?: boolean;
  /** PID of the agy process that last owned this session (for holder-alive check before session/resume). */
  holderPid?: number;
  /** True when parked via tail-incremental parkRebase (only matching rebased request may claim it). */
  rebase?: boolean;
  /** True when the ACP session holds steps after sentMessageDigests that the client dropped/rewrote. */
  rebaseBeyond?: boolean;
  /** Digest of the full incoming request message prefix that triggered parkRebase. */
  rebaseRequestDigest?: string;
  /** Message count of the incoming request prefix that triggered parkRebase. */
  rebaseRequestCount?: number;
  /** Whether the parked session was opened in Orchestrator plan-mode. */
  orchestratorMode?: boolean;
  /** Whether the parked session was opened with scoped Gemini media attachment reads enabled. */
  mediaMode?: boolean;
};

export type LoadParkedSessionsOptions = {
  now?: number;
  ttlMs?: number; // default 6 * 60 * 60 * 1000
  maxEntries?: number; // default 128
};

export type PersistParkedSessionsPatch = {
  upserts?: ReadonlyMap<string, PersistedParkedSession>;
  deletes?: ReadonlySet<string>;
};

type ResolvedOptions = {
  now: number;
  ttlMs: number;
  maxEntries: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function resolveOptions(opts?: LoadParkedSessionsOptions): ResolvedOptions {
  const now =
    typeof opts?.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const ttlMs =
    opts?.ttlMs === undefined
      ? DEFAULT_PARKED_TTL_MS
      : typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs)
        ? opts.ttlMs
        : 0;
  const maxEntries =
    opts?.maxEntries === undefined
      ? DEFAULT_MAX_PARKED_ENTRIES
      : typeof opts.maxEntries === 'number' && Number.isFinite(opts.maxEntries)
        ? Math.max(0, Math.floor(opts.maxEntries))
        : DEFAULT_MAX_PARKED_ENTRIES;
  return { now, ttlMs, maxEntries };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidEntry(
  value: unknown,
  now: number,
  ttlMs: number
): value is PersistedParkedSession {
  if (!isRecord(value)) return false;
  if (
    !isNonEmptyString(value.key) ||
    !isNonEmptyString(value.baseKey) ||
    !isNonEmptyString(value.acpSessionId) ||
    !isNonEmptyString(value.cwd)
  ) {
    return false;
  }
  if (value.origin !== 'local' && value.origin !== 'sharing') return false;
  if (
    !Array.isArray(value.sentMessageDigests) ||
    !value.sentMessageDigests.every((d) => typeof d === 'string')
  ) {
    return false;
  }
  if (
    typeof value.currentSystemDigest !== 'string' ||
    typeof value.currentToolsDigest !== 'string'
  ) {
    return false;
  }
  if (typeof value.parkedAt !== 'number' || !Number.isFinite(value.parkedAt)) return false;
  if (
    'inProgress' in value &&
    value.inProgress !== undefined &&
    typeof value.inProgress !== 'boolean'
  ) {
    return false;
  }
  if (
    value.holderPid !== undefined &&
    (typeof value.holderPid !== 'number' ||
      !Number.isSafeInteger(value.holderPid) ||
      value.holderPid <= 0)
  ) {
    return false;
  }
  for (const flagKey of ['rebase', 'rebaseBeyond', 'orchestratorMode', 'mediaMode'] as const) {
    if (value[flagKey] !== undefined && typeof value[flagKey] !== 'boolean') {
      return false;
    }
  }
  if (
    value.rebaseRequestDigest !== undefined &&
    (typeof value.rebaseRequestDigest !== 'string' ||
      value.rebaseRequestDigest.trim().length === 0)
  ) {
    return false;
  }
  if (
    value.rebaseRequestCount !== undefined &&
    (typeof value.rebaseRequestCount !== 'number' ||
      !Number.isSafeInteger(value.rebaseRequestCount) ||
      value.rebaseRequestCount < value.sentMessageDigests.length)
  ) {
    return false;
  }
  if (ttlMs <= 0) return false;
  if (now - value.parkedAt > ttlMs) return false;
  return true;
}

function normalizeEntry(record: Record<string, unknown>): PersistedParkedSession {
  const entry: PersistedParkedSession = {
    key: record.key as string,
    baseKey: record.baseKey as string,
    acpSessionId: record.acpSessionId as string,
    cwd: record.cwd as string,
    origin: record.origin as 'local' | 'sharing',
    sentMessageDigests: [...(record.sentMessageDigests as string[])],
    currentSystemDigest: record.currentSystemDigest as string,
    currentToolsDigest: record.currentToolsDigest as string,
    parkedAt: record.parkedAt as number
  };
  if (typeof record.inProgress === 'boolean') entry.inProgress = record.inProgress;
  if (typeof record.holderPid === 'number') entry.holderPid = record.holderPid;
  if (typeof record.rebase === 'boolean') entry.rebase = record.rebase;
  if (typeof record.rebaseBeyond === 'boolean') entry.rebaseBeyond = record.rebaseBeyond;
  if (typeof record.rebaseRequestDigest === 'string') {
    entry.rebaseRequestDigest = record.rebaseRequestDigest;
  }
  if (typeof record.rebaseRequestCount === 'number') {
    entry.rebaseRequestCount = record.rebaseRequestCount;
  }
  if (typeof record.orchestratorMode === 'boolean') {
    entry.orchestratorMode = record.orchestratorMode;
  }
  if (typeof record.mediaMode === 'boolean') entry.mediaMode = record.mediaMode;
  return entry;
}

function entriesFromContainer(value: unknown, allowKeyInjection: boolean): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return null;

  if (
    typeof value.key === 'string' &&
    typeof value.baseKey === 'string' &&
    typeof value.acpSessionId === 'string'
  ) {
    return [value];
  }

  for (const containerKey of ['sessions', 'entries', 'items', 'parked']) {
    if (!(containerKey in value)) continue;
    const container = value[containerKey];
    if (Array.isArray(container)) return container;
    if (isRecord(container)) {
      const out: unknown[] = [];
      for (const [key, item] of Object.entries(container)) {
        if (!isRecord(item)) {
          out.push(item);
          continue;
        }
        out.push(
          allowKeyInjection && typeof item.key !== 'string' ? { ...item, key } : item
        );
      }
      return out;
    }
  }

  // Plain object map: `{ "<key>": { ...entry } }`.
  const out: unknown[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (key === 'version' || key === 'v' || key === 'updatedAt' || key === 'savedAt') {
      continue;
    }
    if (!isRecord(item)) continue;
    out.push(allowKeyInjection && typeof item.key !== 'string' ? { ...item, key } : item);
  }
  if (out.length > 0) return out;

  return null;
}

function readRawEntries(filePath: string): unknown[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  return entriesFromContainer(parsed, true) ?? [];
}

function readEntriesFromDisk(
  filePath: string,
  now: number,
  ttlMs: number
): Map<string, PersistedParkedSession> {
  const entries = new Map<string, PersistedParkedSession>();
  if (ttlMs <= 0) return entries;
  for (const raw of readRawEntries(filePath)) {
    if (!isValidEntry(raw, now, ttlMs)) continue;
    const entry = normalizeEntry(raw as unknown as Record<string, unknown>);
    const prior = entries.get(entry.key);
    if (!prior || entry.parkedAt >= prior.parkedAt) {
      entries.set(entry.key, entry);
    }
  }
  return entries;
}

function capEntries(
  entries: ReadonlyMap<string, PersistedParkedSession>,
  maxEntries: number
): Map<string, PersistedParkedSession> {
  const result = new Map<string, PersistedParkedSession>();
  if (maxEntries <= 0) return result;
  const sorted = [...entries.values()].sort((a, b) => a.parkedAt - b.parkedAt);
  const kept = sorted.length > maxEntries ? sorted.slice(sorted.length - maxEntries) : sorted;
  for (const entry of kept) result.set(entry.key, entry);
  return result;
}

export function loadParkedSessionsFromDisk(
  filePath: string,
  opts?: LoadParkedSessionsOptions
): Map<string, PersistedParkedSession> {
  try {
    if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
      return new Map();
    }
    const { now, ttlMs, maxEntries } = resolveOptions(opts);
    if (ttlMs <= 0 || maxEntries <= 0) return new Map();
    return capEntries(readEntriesFromDisk(filePath, now, ttlMs), maxEntries);
  } catch {
    return new Map();
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'ESRCH';
  }
}

function tryRecoverStaleLock(lockPath: string): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  }

  let staleByAge = false;
  if (Number.isFinite(mtimeMs)) {
    staleByAge = Date.now() - mtimeMs > LOCK_STALE_MS;
  }

  let deadOwner = false;
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    let pid: number | null = null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed) && typeof parsed.pid === 'number') pid = parsed.pid;
    } catch {
      const numeric = Number(raw);
      if (raw.length > 0) pid = numeric;
    }
    if (pid !== null && Number.isInteger(pid) && pid > 0) deadOwner = isPidDead(pid);
  } catch {
    // Unreadable/corrupt lock: only age-based staleness can recover it.
  }

  if (!staleByAge && !deadOwner) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  }
}

function acquireLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    let fd: number | null = null;
    let created = false;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      created = true;
      writeSync(fd, JSON.stringify({ pid: process.pid }));
      closeSync(fd);
      fd = null;
      return true;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (created) {
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore
        }
        return false;
      }
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') return false;
      if (tryRecoverStaleLock(lockPath)) continue;
      if (attempt < LOCK_MAX_ATTEMPTS - 1) sleepSync(LOCK_RETRY_WAIT_MS);
    }
  }
  return false;
}

export function persistParkedSessionsToDisk(
  filePath: string,
  patch: PersistParkedSessionsPatch,
  opts?: LoadParkedSessionsOptions
): boolean {
  let lockPath: string | null = null;
  let lockHeld = false;
  try {
    if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
      return false;
    }
    const { now, ttlMs, maxEntries } = resolveOptions(opts);
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }

    lockPath = `${filePath}.lock`;
    if (!acquireLock(lockPath)) return false;
    lockHeld = true;

    const merged = ttlMs > 0 ? readEntriesFromDisk(filePath, now, ttlMs) : new Map();

    if (patch?.deletes) {
      for (const key of patch.deletes) {
        if (typeof key === 'string') merged.delete(key);
      }
    }

    if (patch?.upserts) {
      for (const [mapKey, raw] of patch.upserts) {
        if (typeof mapKey !== 'string' || mapKey.length === 0) continue;
        if (!isValidEntry(raw, now, ttlMs)) continue;
        const entry = normalizeEntry(raw as unknown as Record<string, unknown>);
        const existing = merged.get(mapKey);
        if (!existing || entry.parkedAt >= existing.parkedAt) {
          merged.set(mapKey, entry.key === mapKey ? entry : { ...entry, key: mapKey });
        }
      }
    }

    const capped = capEntries(merged, maxEntries);
    const payload = {
      version: FILE_VERSION,
      sessions: [...capped.values()]
    };
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx'
      });
      renameSync(tmpPath, filePath);
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (lockHeld && lockPath) {
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore release failure
      }
    }
  }
}
