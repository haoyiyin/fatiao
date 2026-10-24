/**
 * workerCredential — the sandbox start-frame key hand-off (#166).
 *
 * The sandboxed agent worker is bare node (`ELECTRON_RUN_AS_NODE=1`) and cannot
 * touch Electron `safeStorage`, so it must never be asked to open
 * `credentials.enc`. Instead the HOST resolves the one provider key this run
 * needs and ships it in the `start` frame:
 *
 *   { type:'start', …, credential?: { providerId, type:'api_key', key } }
 *
 * That key lives in memory only — JSONL pipe between two processes on the same
 * machine, never written to disk by either side. The worker immediately feeds it
 * to `modelRuntime.setRuntimeApiKey()` (an in-memory overlay) and deliberately
 * does NOT pass `credentials` to `ModelRuntime.create`: a bare-node worker has no
 * keyring, so a store there would resolve to nothing and silently look like
 * "not configured".
 *
 * The decision of WHAT to send is pure and lives here so it can be gated under
 * plain node (workerHost.ts itself imports electron for the spawn path):
 *   - unknown / empty provider id → nothing;
 *   - `plugin_*` → nothing (those keys are composed from pack config by
 *     `ensureCustomProvidersRegistered` inside the worker, and a plugin key must
 *     not travel over the frame);
 *   - no resolvable key (env-only auth, `$…` reference pi resolves itself, a
 *     credential sealed on another machine) → nothing, and the worker keeps its
 *     existing "No credentials" error;
 *   - otherwise exactly `{ providerId, type: 'api_key', key }`.
 */
export type WorkerCredential = { providerId: string; type: 'api_key'; key: string }

/** Provider ids whose keys must never cross the worker frame. */
const EXCLUDED_PREFIXES = ['plugin_'] as const

/**
 * Build the `credential` field for the start frame, or `undefined` when this run
 * must fall back to the worker's own auth resolution.
 *
 * `resolveApiKey` is injected (production: the per-root `CredentialStore`) so the
 * rule is testable without a data root.
 */
export function workerCredentialFor(
  providerId: string,
  resolveApiKey: (providerId: string) => string | undefined,
): WorkerCredential | undefined {
  if (typeof providerId !== 'string') return undefined
  const id = providerId.trim()
  if (!id) return undefined
  for (const prefix of EXCLUDED_PREFIXES) {
    if (id.startsWith(prefix)) return undefined
  }
  let key: string | undefined
  try {
    key = resolveApiKey(id)
  } catch {
    // A broken store must not fail the spawn: the worker will report the real
    // "No credentials" error instead of a confusing start-payload failure.
    return undefined
  }
  if (typeof key !== 'string' || key.length === 0) return undefined
  return { providerId: id, type: 'api_key', key }
}

/**
 * Worker side: apply the frame credential to the runtime. Kept here (not in
 * agentWorker.ts) so the exact order — overlay BEFORE the model is resolved and
 * before any request — is expressed once and can be asserted.
 *
 * Returns the runtime it wrote to (for logging), or undefined when there was
 * nothing to apply.
 */
export async function applyWorkerCredential(
  credential: WorkerCredential | undefined,
  runtime: { setRuntimeApiKey: (providerId: string, apiKey: string) => Promise<void> },
): Promise<WorkerCredential | undefined> {
  if (!credential || typeof credential !== 'object') return undefined
  if (credential.type !== 'api_key') return undefined
  if (typeof credential.providerId !== 'string' || !credential.providerId) return undefined
  if (typeof credential.key !== 'string' || !credential.key) return undefined
  await runtime.setRuntimeApiKey(credential.providerId, credential.key)
  return credential
}
