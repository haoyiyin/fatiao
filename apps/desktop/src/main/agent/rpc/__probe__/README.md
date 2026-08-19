# rpcProbe — Phase 0 de-risk probe

Probes the pi rpc-entry child process protocol. Answers 3 unknowns before the
migration touches any product code. Does NOT modify the product path.

## Usage

```bash
node apps/desktop/src/main/agent/rpc/__probe__/rpcProbe.mjs            # default entry discovery
node apps/desktop/src/main/agent/rpc/__probe__/rpcProbe.mjs <entryPath> # explicit
node apps/desktop/src/main/agent/rpc/__probe__/rpcProbe.mjs -ne         # extra pi flags (e.g. -ne = --no-extensions)
```

Entry discovery order: `PI_RPC_ENTRY` env → worktree `node_modules/...` →
worktree `apps/desktop/node_modules/...` → sibling `../fatiao/node_modules/...`.
This worktree has no `node_modules`, so the sibling main checkout is used.
`node_modules/@earendil-works/pi-coding-agent` version: **0.80.10**.

## What the probe does

1. Spawns `node <rpc-entry.js> --mode rpc` with stdio pipes, cwd = worktree root.
2. Waits 5s for a proactive `{type:'ready'}` frame. Reports absence.
3. Sends `{type:'get_state', id:'probe-state'}` — response latency = startup time.
4. Sends `{type:'negotiate_protocol', id:'probe-neg', version:999}` — records rejection.
5. Records exit code, stderr tail, frame count. Kills child on timeout (45s).

Framing: LF-only JSONL, mirrors pi's own `attachJsonlLineReader` (pi deliberately
does NOT use Node readline because readline splits on U+2028/U+2029).

## Measured results (pi 0.80.10, 2026-08-19)

With `-ne` (clean profile):

```
[RPC-PROBE] ready frame: ABSENT (0 frame(s) total in 5s)
[frame@+5051ms] {"id":"probe-state","type":"response","command":"get_state","success":true,
  "data":{"model":{"id":"unknown","name":"unknown","api":"unknown","provider":"unknown",...},
  "thinkingLevel":"off","isStreaming":false,...,"sessionFile":"C:\\Users\\example\\.pi\\agent\\sessions\\--C--Users-yi-fatiao-20260819-pi-rpc-entry-migration--\\2026-08-19T07-11-00-540Z_...jsonl",
  "sessionId":"01a018db-...","autoCompactionEnabled":true,"messageCount":0,...}}
[frame@+5051ms] {"id":"probe-neg","type":"response","command":"negotiate_protocol",
  "success":false,"error":"Unknown command: negotiate_protocol"}
```

Without `-ne`, the user profile has a broken extension and the child **exits(1)
before rpc mode starts** (~18s):

```
Error: Failed to load extension "C:\Users\example\.pi\agent\npm\node_modules\@narumitw\pi-btw\src\index.ts":
Failed to load extension: Class extends value undefined is not a constructor or null
Hint: Start without extensions using "pi -ne".
```

## Q1 — ready / negotiate handshake (D1 unknown)

**pi 0.80.10 has NO ready/negotiate protocol.** No `ready` frame, no
`protocolVersion`, no `supportedProtocolVersions`, no `maxFrameBytes`.
`negotiate_protocol` → `{type:'response', success:false, error:"Unknown command: negotiate_protocol"}`.

Actual protocol (verified in `dist/modes/rpc/rpc-mode.js`): command/response.
- stdin: `{type: <command>, id?: <string>, ...args}`
- stdout: `{id, type:'response', command, success:true, data?}` or
  `{..., success:false, error}`; plus streamed `AgentSessionEvent` objects.
- Liveness check: `get_state` (returns model, thinkingLevel, isStreaming,
  steeringMode, followUpMode, sessionFile, sessionId, sessionName,
  autoCompactionEnabled, messageCount, pendingMessageCount).
- Failure code = `success:false` + `error` string; unknown command →
  `"Unknown command: <type>"`. No numeric error codes.
- No client-side shutdown command — kill the process.

Implication for the migration: any "handshake/maxFrameBytes/version negotiation"
design is fiction for 0.80.10. Re-verify per pi upgrade — the protocol may grow
a negotiate frame later (upgrade path: extend probe with a version check).

## Q2 — ModelRuntime injection via env/cwd

- There is NO env/cwd mechanism to inject an in-process ModelRuntime. The
  spawned agent builds its own from settings: `SettingsManager.create(cwd, agentDir)`.
- Bare spawn → `model.id === "unknown"` (placeholder model object; session.model
  is non-null so rpc mode starts anyway). Model auth comes from its own settings
  files, NOT from fatiao's `createRunModelRuntime` in `modelAuth.ts`.
- Env knobs (pi config.js): `PI_CODING_AGENT_DIR` (config dir, default
  `~/.pi/agent`), `PI_CODING_AGENT_SESSION_DIR` (overrides session dir,
  beats `--session-dir`? no — `--session-dir` arg wins over env).
- cwd decides the project: session dir gets a `--<encoded-cwd>--` subfolder and a
  **new session .jsonl is created on spawn** (side effect observed in the probe
  run above). Product migration must pass the right cwd/env, or pi writes
  sessions into the user profile.
- Broken user-profile extensions kill the child before rpc mode starts
  (see run without `-ne`). Fatiao's in-process usage currently avoids this
  because fatiao controls runtime construction. A standalone spawn inherits the
  host profile → need `-ne` + own extension registration path, or agentDir
  isolation via `PI_CODING_AGENT_DIR`.

## Q3 — import inventory (value vs type-only)

Scope: `apps/desktop/src/main/agent/` plus the 2 files outside it that also
import pi packages (total 32 statements, plan estimated 33 — delta = 1).

Method used (repeatable):

```bash
cd <worktree>
grep -rnE "from ['\"]@earendil-works/pi" --include="*.ts" apps/desktop/src/ | wc -l
# classify: value imports run at module load / runtime; type-only are erasable
grep -rnE "from ['\"]@earendil-works/pi" --include="*.ts" apps/desktop/src/main/agent/ \
  | grep -vE "import type"   # mixed statements need manual split
```

Classification result (28 statements in agent/, 4 more in
`sessionIpc.ts` + `agentFaceE2e.ts`):

**Value imports** (must exist at runtime wherever the importing module runs):

| Symbol(s) | Sites |
|---|---|
| `defineTool` | askUserTool, harnessTools, memoryTools, piTools, workerPiTools, subagentTool, todoTool, agentWorker (8) |
| `createAgentSession` | piSession, childSession, agentWorker (3) |
| `DefaultResourceLoader` | piSession, childSession, agentWorker, agentFaceE2e (4) |
| `SettingsManager` | piSession, childSession, agentWorker (3) |
| `SessionManager` | piSessionStore, sessionIpc, childSession (3) |
| `ModelRuntime` | modelAuth, childSession (2) |
| `createBashTool`, `createLocalBashOperations` | bashGuard (1) |
| `createEditToolDefinition`, `createReadToolDefinition`, `createWriteToolDefinition` | sandboxToolGuards (1) |
| `buildSessionContext` | sessionIpc (1) |

**Type-only imports** (safe under `verbatimModuleSyntax`; no runtime cost):

| Symbol(s) | Sites |
|---|---|
| `ExtensionAPI` | 8 (inline `type` in defineTool imports) |
| `AgentSessionEvent` | piSession, agentWorker, childSession (3) |
| `BashOperations` | bashGuard (1) |
| `Model` (`@earendil-works/pi-ai/compat`) | followUps, piSession, childSession, resolveModel, subagent/types (5) |
| `ModelRuntime` (type) | modelAuthIpc, resolveModel, subagent/types (3) |
| `CredentialInfo` (`pi-ai`) | modelAuth (1) |
| `AuthInteraction`, `AuthPrompt`, `AuthEvent` (`pi-ai`) | modelAuthIpc (1) |
| `AssistantMessage`, `Context` (`pi-ai`) | followUps (1) |

Note: `@earendil-works/pi-coding-agent` package.json exports `.` (dist/index.js)
and `./rpc-entry` (dist/rpc-entry.js). **No `./client` export** in 0.80.10 —
`dist/modes/rpc/rpc-client.js` exists but is not exported. `./rpc-entry` has no
types export. Value-importing from `.` (root index) pulls `dist/index.js`, which
re-exports main-module machinery — the migration must check whether
electron-main-safe or whether `./rpc-entry` + type-only imports is required.

## Failure modes seen

1. Broken host extension → `process.exit(1)` pre-rpc (~18s), zero stdout frames.
2. No model configured → rpc still starts, `get_state.model.id === "unknown"`.
3. Sending commands before pi attaches its reader is safe: lines buffer in stdin.

## Follow-ups

- Re-run probe after every pi upgrade (protocol drift risk).
- If negotiate/ready frames appear in future pi, extend probe version check.
- Decide agentDir/sessionDir isolation strategy for product spawn (Q2).

## Phase 2 Update (rpcHost cutover, 2026-08-19)

Probe findings now baked into product code (`../rpcHost.ts`):

- **get_state liveness** — no ready/negotiate in 0.80.10; rpcHost gates on the
  get_state round-trip (`STATE_PROBE_TIMEOUT_MS = 8000`) and never assumes a
  handshake. Future pi may add a ready frame — re-run this probe and extend
  `../protocol.ts` / `../rpcHost.ts` then (see Q1).
- **prompt command** — confirmed from 0.80.10 `rpc-types.d.ts`; rpcHost fires
  `{type:'prompt', id:<runId>, message:<goal>}` fire-and-forget and treats
  `agent_settled` as the completion signal.
- **-ne flag required** — rpcHost always spawns with `-ne`, so broken
  user-profile extensions cannot kill the child pre-rpc (failure mode 1).
- **PI_CODING_AGENT_DIR isolation** — rpcHost sets it to fatiao's
  `dataRoot/agent` dir (auth/models/tools), keeping pi out of the host profile;
  cwd = sessionCwd pins the project bucket (Q2 resolution).

Entry discovery in product code goes through `../hostBridge.ts`
(require.resolve → module.paths walk); packaged asar layout still unverified.
