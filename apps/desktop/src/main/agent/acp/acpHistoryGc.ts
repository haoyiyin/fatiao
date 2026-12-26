/**
 * acpHistoryGc.ts — safe garbage collector for `agy` conversation history files
 * created by Fatiao's ACP pool. Only removes sessions recorded in the state
 * file; user-owned `agy` conversations are never touched.
 *
 * No electron imports: this module is transitively bundled into agentWorker.js.
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const ACP_MADE_SESSIONS_FILE = 'acp-made-sessions.json';
export const DEFAULT_ACP_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ACP_HISTORY_MIN_GAP_MS = 60 * 60 * 1000;

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

type AcpMadeSessionEntry = {
  dir: string;
  at: number;
};

type AcpMadeSessionsState = {
  version: 1;
  prunedAt: number;
  sessions: Record<string, AcpMadeSessionEntry>;
};

type ReadStateResult =
  | { kind: 'ok'; state: AcpMadeSessionsState }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

const stateWriteQueues = new Map<string, Promise<void>>();

function enqueueStateWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = stateWriteQueues.get(key) ?? Promise.resolve();
  const result = previous.then(() => task());
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  stateWriteQueues.set(key, tail);
  tail.then(() => {
    if (stateWriteQueues.get(key) === tail) stateWriteQueues.delete(key);
  });
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseState(raw: string): AcpMadeSessionsState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (typeof parsed.prunedAt !== 'number' || !Number.isFinite(parsed.prunedAt)) return null;
  if (!isRecord(parsed.sessions)) return null;

  const sessions: Record<string, AcpMadeSessionEntry> = {};
  for (const [id, value] of Object.entries(parsed.sessions)) {
    if (!isRecord(value)) return null;
    if (typeof value.dir !== 'string' || !isAbsolute(value.dir)) return null;
    if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return null;
    sessions[id] = { dir: value.dir, at: value.at };
  }
  return { version: 1, prunedAt: parsed.prunedAt, sessions };
}

async function readStateFile(stateFile: string): Promise<ReadStateResult> {
  let raw: string;
  try {
    raw = await readFile(stateFile, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable' };
  }
  const state = parseState(raw);
  if (!state) return { kind: 'unreadable' };
  return { kind: 'ok', state };
}

async function writeStateAtomic(stateFile: string, state: AcpMadeSessionsState): Promise<void> {
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  const tempPath = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(tempPath, stateFile);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readMadeAcpSessionIds(dataRoot: string): Promise<Set<string>> {
  const ids = new Set<string>();
  if (typeof dataRoot !== 'string' || dataRoot.length === 0) return ids;
  try {
    const raw = await readFile(join(dataRoot, ACP_MADE_SESSIONS_FILE), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.sessions)) return ids;
    for (const sessionId of Object.keys(parsed.sessions)) {
      if (SESSION_ID_RE.test(sessionId)) ids.add(sessionId);
    }
  } catch {
    // Missing/corrupt state is treated as no recorded sessions.
  }
  return ids;
}

export async function recordMadeAcpSession(
  stateFile: string,
  sessionId: string,
  agyDir: string,
  nowMs: number = Date.now()
): Promise<void> {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return;
  if (typeof agyDir !== 'string' || !isAbsolute(agyDir)) return;

  const key = resolve(stateFile);
  await enqueueStateWrite(key, async () => {
    const existing = await readStateFile(stateFile);
    let state: AcpMadeSessionsState;
    if (existing.kind === 'ok') {
      state = existing.state;
    } else if (existing.kind === 'missing') {
      state = { version: 1, prunedAt: 0, sessions: {} };
    } else {
      // Fail closed: never overwrite an unreadable/corrupt tracking file.
      return;
    }
    state.sessions[sessionId] = {
      dir: agyDir,
      at: typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
    };
    await writeStateAtomic(stateFile, state);
  });
}

async function removeSessionArtifacts(
  agyDir: string,
  sessionId: string,
  cutoff: number
): Promise<'removed' | 'kept'> {
  if (typeof agyDir !== 'string' || !isAbsolute(agyDir)) return 'kept';

  let realAgyDir: string;
  try {
    realAgyDir = await realpath(agyDir);
  } catch {
    return 'kept';
  }

  const targets: Array<{ path: string; parent: string }> = [];
  const subdirs: ReadonlyArray<{ name: string; matches: (name: string) => boolean }> = [
    {
      name: 'conversations',
      matches: (name) => name === sessionId || name.startsWith(`${sessionId}.`)
    },
    {
      name: 'brain',
      matches: (name) => name === sessionId
    }
  ];

  for (const sub of subdirs) {
    const subPath = join(realAgyDir, sub.name);
    let subStat;
    try {
      subStat = await lstat(subPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return 'kept';
    }
    if (subStat.isSymbolicLink() || !subStat.isDirectory()) return 'kept';

    let names: string[];
    try {
      names = await readdir(subPath);
    } catch {
      return 'kept';
    }

    for (const name of names) {
      if (!sub.matches(name)) continue;
      const target = join(subPath, name);
      let targetStat;
      try {
        targetStat = await lstat(target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') continue;
        return 'kept';
      }
      if (targetStat.isSymbolicLink()) return 'kept';
      if (targetStat.mtimeMs > cutoff) return 'kept';
      targets.push({ path: target, parent: subPath });
    }
  }

  for (const item of targets) {
    try {
      const freshStat = await lstat(item.path);
      if (freshStat.isSymbolicLink()) return 'kept';
      if (freshStat.mtimeMs > cutoff) return 'kept';

      const realParent = await realpath(item.parent);
      const realTarget = await realpath(item.path);
      const rel = relative(realParent, realTarget);
      if (
        !rel ||
        rel === '..' ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel) ||
        rel.includes(sep) ||
        rel.includes('/')
      ) {
        return 'kept';
      }

      await rm(item.path, { recursive: freshStat.isDirectory(), force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') continue;
      return 'kept';
    }
  }

  return 'removed';
}

export async function pruneMadeAcpSessions(opts: {
  stateFile: string;
  ttlMs?: number;
  heldSessionIds: () => Set<string> | Promise<Set<string>>;
  nowMs?: number;
  minGapMs?: number;
}): Promise<{ ran: boolean; reason?: string; removed: string[]; kept: string[] }> {
  const removed: string[] = [];
  const kept: string[] = [];
  const stopped = (reason: string) => ({ ran: false, reason, removed, kept });

  try {
    const ttlMs = opts.ttlMs ?? DEFAULT_ACP_HISTORY_TTL_MS;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      return stopped('off');
    }

    const nowMs =
      typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const minGapMs =
      typeof opts.minGapMs === 'number' && Number.isFinite(opts.minGapMs)
        ? opts.minGapMs
        : DEFAULT_ACP_HISTORY_MIN_GAP_MS;

    const read = await readStateFile(opts.stateFile);
    if (read.kind === 'missing') return stopped('none');
    if (read.kind === 'unreadable') return stopped('unreadable');

    const state = read.state;
    if (nowMs - state.prunedAt < minGapMs) return stopped('recent');

    let held: Set<string>;
    try {
      const result = await opts.heldSessionIds();
      if (!(result instanceof Set)) return stopped('held_unknown');
      held = result;
    } catch {
      return stopped('held_unknown');
    }

    const cutoff = nowMs - ttlMs;
    for (const [sessionId, entry] of Object.entries(state.sessions)) {
      if (!SESSION_ID_RE.test(sessionId)) continue;
      if (held.has(sessionId) || entry.at > cutoff) {
        kept.push(sessionId);
        continue;
      }
      const outcome = await removeSessionArtifacts(entry.dir, sessionId, cutoff);
      if (outcome === 'removed') removed.push(sessionId);
      else kept.push(sessionId);
    }

    try {
      await enqueueStateWrite(resolve(opts.stateFile), async () => {
        const currentRead = await readStateFile(opts.stateFile);
        if (currentRead.kind !== 'ok') return;
        const current = currentRead.state;
        for (const sessionId of removed) {
          const originalEntry = state.sessions[sessionId];
          const currentEntry = current.sessions[sessionId];
          if (
            currentEntry &&
            originalEntry &&
            currentEntry.at === originalEntry.at &&
            currentEntry.dir === originalEntry.dir &&
            currentEntry.at <= cutoff
          ) {
            delete current.sessions[sessionId];
          }
        }
        current.prunedAt = nowMs;
        await writeStateAtomic(opts.stateFile, current);
      });
    } catch {
      // GC is best-effort; never surface state-write failures to callers.
    }

    return { ran: true, removed, kept };
  } catch {
    return stopped('error');
  }
}
