/**
 * acpSparePool.ts — warm spare `agy acp` process pool and idle donor selector.
 *
 * Manages pre-warmed initialize-only ACP spare processes keyed by a launch
 * fingerprint, and selects idle donor sessions for in-place session/close +
 * session/new process reuse. Race-safe: slots are registered synchronously,
 * take() removes atomically before awaiting readiness, and late-resolving
 * cancelled spares are always closed and cleaned up.
 *
 * No electron imports: transitively bundled into agentWorker.js.
 */
import { createHash } from 'node:crypto';

export const DEFAULT_ACP_MAX_SPARES = 1;
export const HARD_CAP_ACP_MAX_SPARES = 2;
export const DEFAULT_ACP_REUSE_IDLE_MS = 60_000;
export const ACP_SPARE_ENV_KEYS = ['FATIAO_ACP_SPARE', 'AGY_BRIDGE_SPARE'] as const;

const FALSY_ENV_VALUE = /^(?:0|false|off|no|disabled)$/i;

export function isAcpSpareEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const key of ACP_SPARE_ENV_KEYS) {
    const raw = env[key];
    if (raw !== undefined && FALSY_ENV_VALUE.test(raw.trim())) {
      return false;
    }
  }
  return true;
}

export type AcpLaunchKeyInput = {
  binaryPath: string;
  binaryMtimeMs?: number;
  geminiDir?: string | null;
  includeDefaultCustomizations?: boolean;
  envFingerprint?: string;
};

export function computeAcpLaunchKey(input: AcpLaunchKeyInput): string {
  const payload = [
    input.binaryPath,
    Number.isFinite(input.binaryMtimeMs) ? input.binaryMtimeMs : 0,
    input.geminiDir ?? '',
    Boolean(input.includeDefaultCustomizations),
    input.envFingerprint ?? ''
  ];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export type AcpSpareClientLike = {
  readonly isClosed: boolean;
  close(): Promise<void>;
};

export type AcpSpareHandle<TClient extends AcpSpareClientLike, TInit = unknown> = {
  client: TClient;
  initResult: TInit;
  cwd: string;
  launchKey: string;
  createdAt: number;
};

export type CreateAcpSparePoolOptions = {
  maxSpares?: number;
  now?: () => number;
  onCleanupDir?: (cwd: string) => Promise<void> | void;
};

export type AcpSparePool<TClient extends AcpSpareClientLike, TInit = unknown> = {
  warm(
    launchKey: string,
    factory: () => Promise<{ client: TClient; initResult: TInit; cwd: string }>,
    opts?: { canWarm?: () => boolean }
  ): Promise<void>;
  take(launchKey: string): Promise<AcpSpareHandle<TClient, TInit> | null>;
  evictOldest(): Promise<boolean>;
  evictIdle(idleTtlMs: number): Promise<number>;
  disposeAll(): Promise<void>;
  size(): number;
  has(launchKey: string): boolean;
  stats(): { count: number; readyCount: number; maxSpares: number };
};

type SpareSlot<TClient extends AcpSpareClientLike, TInit> = {
  launchKey: string;
  createdAt: number;
  cancelled: boolean;
  readyHandle: AcpSpareHandle<TClient, TInit> | null;
  ready: Promise<AcpSpareHandle<TClient, TInit> | null>;
};

export function createAcpSparePool<
  TClient extends AcpSpareClientLike,
  TInit = unknown
>(opts?: CreateAcpSparePoolOptions): AcpSparePool<TClient, TInit> {
  const maxSpares = Math.max(
    0,
    Math.min(HARD_CAP_ACP_MAX_SPARES, Math.floor(opts?.maxSpares ?? DEFAULT_ACP_MAX_SPARES))
  );
  const now = opts?.now ?? (() => Date.now());
  const onCleanupDir = opts?.onCleanupDir;
  const spares = new Map<string, SpareSlot<TClient, TInit>>();
  let disposed = false;

  const closeAndCleanup = async (client: TClient, cwd: string): Promise<void> => {
    try {
      await client.close().catch(() => {});
    } catch {
      // Ignore close failures; cleanup must still run.
    }
    try {
      await onCleanupDir?.(cwd);
    } catch {
      // Ignore cleanup failures.
    }
  };

  const startSlot = (
    launchKey: string,
    factory: () => Promise<{ client: TClient; initResult: TInit; cwd: string }>
  ): void => {
    const createdAt = now();
    let resolveReady!: (handle: AcpSpareHandle<TClient, TInit> | null) => void;
    const ready = new Promise<AcpSpareHandle<TClient, TInit> | null>((resolve) => {
      resolveReady = resolve;
    });
    // Never let a background warm produce an unhandled rejection.
    ready.catch(() => {});
    const slot: SpareSlot<TClient, TInit> = {
      launchKey,
      createdAt,
      cancelled: false,
      readyHandle: null,
      ready
    };
    spares.set(launchKey, slot);

    const run = async (): Promise<void> => {
      try {
        const { client, initResult, cwd } = await factory();
        const handle: AcpSpareHandle<TClient, TInit> = {
          client,
          initResult,
          cwd,
          launchKey,
          createdAt
        };
        if (slot.cancelled || disposed) {
          if (spares.get(launchKey) === slot) {
            spares.delete(launchKey);
          }
          await closeAndCleanup(client, cwd);
          resolveReady(null);
          return;
        }
        slot.readyHandle = handle;
        resolveReady(handle);
      } catch {
        if (spares.get(launchKey) === slot) {
          spares.delete(launchKey);
        }
        resolveReady(null);
      }
    };
    void run().catch(() => {
      resolveReady(null);
    });
  };

  const evictOldest = async (): Promise<boolean> => {
    let oldest: SpareSlot<TClient, TInit> | null = null;
    for (const slot of spares.values()) {
      if (!oldest || slot.createdAt < oldest.createdAt) {
        oldest = slot;
      }
    }
    if (!oldest) return false;
    spares.delete(oldest.launchKey);
    oldest.cancelled = true;
    if (oldest.readyHandle) {
      await closeAndCleanup(oldest.readyHandle.client, oldest.readyHandle.cwd);
    }
    return true;
  };

  const evictIdle = async (idleTtlMs: number): Promise<number> => {
    const snapshot = Array.from(spares.values());
    let evicted = 0;
    for (const slot of snapshot) {
      const closed = slot.readyHandle?.client.isClosed === true;
      const expired = now() - slot.createdAt >= idleTtlMs;
      if (!closed && !expired) continue;
      if (spares.get(slot.launchKey) !== slot) continue;
      spares.delete(slot.launchKey);
      slot.cancelled = true;
      evicted += 1;
      if (slot.readyHandle) {
        await closeAndCleanup(slot.readyHandle.client, slot.readyHandle.cwd);
      }
    }
    return evicted;
  };

  const disposeAll = async (): Promise<void> => {
    disposed = true;
    const snapshot = Array.from(spares.values());
    spares.clear();
    const readyCloses: Promise<void>[] = [];
    for (const slot of snapshot) {
      slot.cancelled = true;
      if (slot.readyHandle) {
        readyCloses.push(closeAndCleanup(slot.readyHandle.client, slot.readyHandle.cwd));
      }
    }
    await Promise.all(readyCloses);
  };

  const take = async (launchKey: string): Promise<AcpSpareHandle<TClient, TInit> | null> => {
    const slot = spares.get(launchKey);
    if (!slot) return null;
    spares.delete(launchKey);
    const handle = await slot.ready;
    if (!handle) return null;
    if (disposed || slot.cancelled || handle.client.isClosed) {
      await closeAndCleanup(handle.client, handle.cwd);
      return null;
    }
    return handle;
  };

  const warm = async (
    launchKey: string,
    factory: () => Promise<{ client: TClient; initResult: TInit; cwd: string }>,
    warmOpts?: { canWarm?: () => boolean }
  ): Promise<void> => {
    if (maxSpares === 0) return;
    if (disposed) return;
    if (spares.has(launchKey)) return;
    if (warmOpts?.canWarm && !warmOpts.canWarm()) return;
    while (spares.size >= maxSpares) {
      if (!(await evictOldest())) return;
      if (disposed) return;
      if (spares.has(launchKey)) return;
      if (warmOpts?.canWarm && !warmOpts.canWarm()) return;
      if (spares.size < maxSpares) break;
    }
    startSlot(launchKey, factory);
    const slot = spares.get(launchKey);
    if (slot) {
      await slot.ready.catch(() => {});
    }
  };

  return {
    warm,
    take,
    evictOldest,
    evictIdle,
    disposeAll,
    size: () => spares.size,
    has: (launchKey: string) => spares.has(launchKey),
    stats: () => {
      let readyCount = 0;
      for (const slot of spares.values()) {
        if (slot.readyHandle && !slot.readyHandle.client.isClosed) {
          readyCount += 1;
        }
      }
      return { count: spares.size, readyCount, maxSpares };
    }
  };
}

export type SelectIdleDonorOptions<T> = {
  targetLaunchKey: string;
  getLaunchKey: (entry: T) => string;
  isEligible: (entry: T) => boolean;
  getLastUsedAt: (entry: T) => number;
  nowMs: number;
  minIdleMs?: number;
  requireIdleThreshold: boolean;
};

export function selectIdleDonorCandidate<T>(
  entries: Iterable<[string, T]>,
  opts: SelectIdleDonorOptions<T>
): { key: string; entry: T } | null {
  const minIdleMs = opts.minIdleMs ?? DEFAULT_ACP_REUSE_IDLE_MS;
  let best: { key: string; entry: T; lastUsedAt: number } | null = null;
  for (const [key, entry] of entries) {
    if (opts.getLaunchKey(entry) !== opts.targetLaunchKey) continue;
    if (!opts.isEligible(entry)) continue;
    const lastUsedAt = opts.getLastUsedAt(entry);
    if (opts.requireIdleThreshold && opts.nowMs - lastUsedAt < minIdleMs) continue;
    if (!best || lastUsedAt < best.lastUsedAt) {
      best = { key, entry, lastUsedAt };
    }
  }
  return best ? { key: best.key, entry: best.entry } : null;
}
