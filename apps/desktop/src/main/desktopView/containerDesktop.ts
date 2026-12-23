/**
 * desktopView/containerDesktop.ts — Issue #273: containerized Linux virtual desktop.
 *
 * The third Desktop View surface next to the screen mirror and the agent's browser tab:
 * a throwaway Linux desktop (Xvnc + minimal Xfce + chromium + xfce4-terminal) that runs
 * in a Docker container and is embedded in `OutputPanel` as a loopback noVNC viewer.
 * Modelled on Hermes Agent's `bot_desktop/sandbox_host.py`: one container per
 * session/app, loopback-only publishing, an explicit lifecycle, and a clean teardown.
 *
 * Invariants this file owns (all pinned by `desktopView.selfcheck.mjs`):
 *   - LOOPBACK ONLY. The published port is requested as `127.0.0.1::6080` (a dynamic
 *     host port), and a `docker port` answer that is not loopback is thrown away: a
 *     viewer URL that is not `http://127.0.0.1:<port>` never leaves this module.
 *   - NO SHELL. Every docker invocation is an argv array (`execFile`), and the
 *     container name/session label is sanitised, so a session id can never inject a
 *     flag or a command.
 *   - PER-SESSION ISOLATION. The container name is derived from the session id, so
 *     two chats never share a desktop and stopping one never stops the other.
 *   - GRACEFUL WITHOUT DOCKER. `status()` resolves to `state: 'unavailable'` with a
 *     reason; nothing throws, so the panel can show its status/action card and fall
 *     back to the off-screen browser mirror.
 *   - NO ELECTRON. Plain node only, so a selfcheck drives the real code with a fake
 *     docker runner and this module can never flash a window.
 *
 * ponytail: the image is NOT a packaged payload — `apps/desktop/resources/virtual-desktop/`
 * (now shipped as `extraResources` → `<resources>/virtual-desktop`) is the buildable spec,
 * and a missing image is built on demand from it before the first `docker run` (a cold
 * `docker build` takes 1–2 min, so the panel says so). Ship a prebuilt image with the
 * installer only if that build ever becomes the blocker.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

// ── Types ──

export type ContainerDesktopState = 'unavailable' | 'stopped' | 'starting' | 'running' | 'error'

export interface ContainerDesktopStatus {
  state: ContainerDesktopState
  /** `docker info` answered: a runtime exists on this machine. */
  dockerAvailable: boolean
  /** The container for this session is up AND its viewer URL is loopback. */
  running: boolean
  containerName: string | null
  /** Loopback-only noVNC URL, or `null` whenever we refuse to hand one out. */
  viewerUrl: string | null
  image: string
  /** Human-readable explanation for `unavailable` / `error` / `starting`. English,
   *  diagnostic only — half of them are verbatim docker stderr. */
  reason?: string
  /** #273: WHY `reason` is set. The panel localizes this code and never the text above
   *  (a Chinese headline followed by an English docker error read as a bilingual card). */
  reasonCode?: ContainerDesktopReasonCode
}

export type ContainerDesktopReasonCode =
  | 'docker_unavailable'
  | 'image_building'
  | 'container_exited'
  | 'port_not_loopback'
  | 'waiting_port'
  | 'run_failed'
  | 'build_failed'
  | 'stop_failed'
  | 'unsupported'

export type ContainerRunnerResult = { code: number; stdout: string; stderr: string }

/** Injectable docker CLI (argv, never a shell string). */
export type ContainerRunner = (args: string[], opts: { timeoutMs: number }) => Promise<ContainerRunnerResult>

/** Injectable docker CLI that also receives stdin bytes (argv, never a shell). */
export type ContainerStdinRunner = (
  args: string[],
  stdinData: string,
  opts: { timeoutMs: number },
) => Promise<ContainerRunnerResult>

export interface ContainerDesktopOptions {
  runner?: ContainerRunner
  /** Stdin-capable runner seam (defaults to real `spawn('docker', ...)`). */
  stdinRunner?: ContainerStdinRunner
  image?: string
  /** Docker CLI timeout per call. */
  timeoutMs?: number
  /** Poll delay seam (`start()` waits for the published port). Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>
  /** Port-poll attempts after `docker run` before the status stays `starting`. */
  portAttempts?: number
  /**
   * #273: the dir holding `Dockerfile` (the shipped image spec). Set ⇒ a missing image is
   * built automatically before `docker run`; unset/null ⇒ we only ever run.
   */
  buildContextDir?: string | null
  /** Cap for the auto build (`docker build`, not the ordinary CLI timeout). */
  buildTimeoutMs?: number
  /**
   * Viewer readiness probe (HTTP 2xx). `undefined` ⇒ probe with the real docker runner
   * only (a fake runner in a test must not touch the network); `null` ⇒ never probe.
   */
  probeViewer?: ((url: string) => Promise<boolean>) | null
}

export interface ContainerDesktopManager {
  status: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  start: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  stop: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  getViewerUrl: (sessionId?: string | null) => Promise<string | null>
  removeBotData: (botId: string) => Promise<void>
  /** App quit: stop every container this manager started. Idempotent. */
  dispose: () => Promise<void>
  // #254 lane 2: argv-only exec and copyFrom for bot containers
  exec: (botId: string | null | undefined, argv: string[], opts?: { timeoutMs?: number }) => Promise<ContainerRunnerResult>
  /** #120: argv-only exec with a stdin payload (secrets never in argv/env). */
  execWithStdin: (
    botId: string | null | undefined,
    argv: string[],
    stdinData: string,
    opts?: { timeoutMs?: number },
  ) => Promise<ContainerRunnerResult>
  copyFrom: (botId: string | null | undefined, containerPath: string, hostDestPath: string) => Promise<ContainerRunnerResult>
}

// ── Constants (the contract the image/compose spec must satisfy) ──

export const VIRTUAL_DESKTOP_IMAGE = 'fatiao/virtual-desktop:5'
/** Inside the container noVNC/websockify listens here. */
export const VIRTUAL_DESKTOP_PORT = 6080
/** `docker run --publish` value: loopback IP, EMPTY host port = docker picks a free one. */
export const VIRTUAL_DESKTOP_PUBLISH = `127.0.0.1::${VIRTUAL_DESKTOP_PORT}`
/** noVNC static viewer + autoconnect, served by the image on the published port. */
export const VIRTUAL_DESKTOP_VIEWER_PATH = '/fatiao.html?autoconnect=1&resize=scale&reconnect=1'
export const VIRTUAL_DESKTOP_LABEL_ROLE = 'fatiao.role=virtual-desktop'
export const DEFAULT_CONTAINER_TIMEOUT_MS = 20_000
/** Cleanup must fail fast when the Docker daemon is stopped/unresponsive (bot deletion). */
export const REMOVE_BOT_DATA_TIMEOUT_MS = 3_000
/** A cold `docker build` of the image is 1–2 min, so it gets its own, much larger cap. */
export const DEFAULT_BUILD_TIMEOUT_MS = 600_000
/** `status().reason` while the image is being built: the panel shows this verbatim. */
export const BUILDING_REASON = 'building the virtual desktop image (the first build takes 1–2 min)'
/** The port appears before noVNC answers; an iframe on a dead port paints a browser error. */
export const VIEWER_PROBE_ATTEMPTS = 20
export const VIEWER_PROBE_INTERVAL_MS = 500
export const VIEWER_PROBE_TIMEOUT_MS = 1_500

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
/** `docker run` refusal worth surfacing verbatim in the panel card. */
const NO_SUCH_CONTAINER = /no such (container|object)/i

// ── Pure helpers (exported so the selfcheck pins them directly) ──

/** True for a host we are willing to publish/embed on: loopback literals only. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

/**
 * Validate an embedded viewer URL. Anything that is not plain http(s) on a loopback
 * host with an explicit port is refused — a container that somehow published on
 * 0.0.0.0 must never be embedded in the (network-reachable) renderer.
 */
export function isLoopbackViewerUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!isLoopbackHost(parsed.hostname)) return false
  if (parsed.port.length === 0) return false
  // `http://user:pass@127.0.0.1:…` — credentials have no business in a viewer URL.
  if (parsed.username.length > 0 || parsed.password.length > 0) return false
  return true
}

/** `http://127.0.0.1:<port><viewer path>` (always loopback; never 0.0.0.0/localhost). */
export function viewerUrlForPort(port: number): string | null {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return `http://127.0.0.1:${port}${VIRTUAL_DESKTOP_VIEWER_PATH}`
}

/**
 * Parse one `docker port <name> 6080/tcp` line. Both `127.0.0.1:49153` and
 * `[::1]:49153` are accepted; `0.0.0.0:49153` / `:::49153` are REJECTED (that is the
 * "exposed to the LAN" case this module exists to prevent).
 */
export function parsePublishedPort(output: string): number | null {
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    const idx = line.lastIndexOf(':')
    if (idx <= 0) continue
    const host = line.slice(0, idx)
    const port = Number.parseInt(line.slice(idx + 1), 10)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
    if (!isLoopbackHost(host)) continue
    return port
  }
  return null
}

/** Session id -> a docker-safe container name (deterministic, so stop() finds it again). */
export function containerNameFor(sessionId?: string | null, image = VIRTUAL_DESKTOP_IMAGE): string {
  const seed = (sessionId ?? '').trim()
  const slug = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  const digest = createHash('sha1').update(seed.length > 0 ? seed : 'default').digest('hex').slice(0, 8)
  const prefix = image.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 16) || 'vd'
  return `fatiao-vd-${prefix}-${slug.length > 0 ? slug + '-' : ''}${digest}`
}

/** Volume name for a botId (deterministic, valid Docker volume name). Different bots never collide. */
export function volumeNameFor(botId?: string | null): string {
  const seed = botId ?? 'default'
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 12)
  return `fatiao-vd-home-${hash}`
}
/** The `docker run` argv for one isolated desktop. Pure: the selfcheck pins it. */
export function containerStartArgs(name: string, scopeId?: string | null, image = VIRTUAL_DESKTOP_IMAGE): string[] {
  const volName = volumeNameFor(scopeId)
  return [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '--label',
    VIRTUAL_DESKTOP_LABEL_ROLE,
    '--label',
    `fatiao.bot=${scopeId ?? 'default'}`,
    '--label',
    `fatiao.session=${(scopeId ?? 'default').slice(0, 128)}`,
    // Persistent home directory per bot
    '-v',
    `${volName}:/root`,
    // Loopback-only publish with an EMPTY host port: docker assigns a free one.
    '--publish',
    VIRTUAL_DESKTOP_PUBLISH,
    '--security-opt',
    'no-new-privileges',
    '--shm-size=512m',
    image,
  ]
}

/** First non-empty line of docker stderr, for the panel's reason line. */
export function firstLine(text: string, max = 200): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  if (!line) return ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}

export function unavailableStatus(
  reason: string,
  image = VIRTUAL_DESKTOP_IMAGE,
  reasonCode: ContainerDesktopReasonCode = 'docker_unavailable',
): ContainerDesktopStatus {
  return {
    state: 'unavailable',
    dockerAvailable: false,
    running: false,
    containerName: null,
    viewerUrl: null,
    image,
    reason,
    reasonCode,
  }
}

// ── Default runner (argv only; no shell, no shell:true) ──

const defaultRunner: ContainerRunner = (args, { timeoutMs }) =>
  new Promise((resolve) => {
    execFile('docker', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? (err ? err.message : '')) })
    })
  })

const defaultStdinRunner: ContainerStdinRunner = (args, stdinData, { timeoutMs }) =>
  new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let child: ReturnType<typeof spawn> | null = null
    const finish = (result: ContainerRunnerResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child?.kill()
      } catch {
        // already gone
      }
      finish({ code: 124, stdout, stderr: stderr || `docker command timed out after ${timeoutMs}ms` })
    }, timeoutMs)
    try {
      child = spawn('docker', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      finish({ code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
      return
    }
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.stdin?.on('error', () => {
      // EPIPE when the child exits early — surfaced through the exit status.
    })
    child.on('error', (err) => {
      finish({ code: 1, stdout, stderr: stderr || err.message })
    })
    child.on('close', (code) => {
      if (timedOut) return
      finish({ code: typeof code === 'number' ? code : 1, stdout, stderr })
    })
    try {
      child.stdin?.end(stdinData)
    } catch {
      // handled by child error/close path
    }
  })

/** Real readiness probe: a 2xx from the noVNC page means websockify is actually up. */
async function defaultProbeViewer(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(VIEWER_PROBE_TIMEOUT_MS) })
    return res.status >= 200 && res.status < 300
  } catch {
    return false
  }
}

// ── Manager ──

export function createContainerDesktop(options: ContainerDesktopOptions = {}): ContainerDesktopManager {
  const runner = options.runner ?? defaultRunner
  const stdinRunner = options.stdinRunner ?? defaultStdinRunner
  const image = options.image ?? VIRTUAL_DESKTOP_IMAGE
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTAINER_TIMEOUT_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const portAttempts = options.portAttempts ?? 10
  const buildContextDir = options.buildContextDir ?? null
  const buildTimeoutMs = options.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS
  // Default-on with the real runner, default-off with an injected one (a fake runner in a
  // selfcheck must never wait on a socket). An explicit value always wins.
  const probeViewer =
    options.probeViewer === undefined ? (options.runner ? null : defaultProbeViewer) : options.probeViewer
  /** Containers THIS manager started: quit teardown only stops our own. */
  const started = new Set<string>()
  /** One build at a time: concurrent starts share it instead of racing two `docker build`s. */
  let buildInFlight: Promise<ContainerRunnerResult> | null = null

  async function run(args: string[], timeoutOverride?: number): Promise<ContainerRunnerResult> {
    try {
      return await runner(args, { timeoutMs: timeoutOverride ?? timeoutMs })
    } catch (err) {
      return { code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
    }
  }

  function buildContext(): string | null {
    if (!buildContextDir) return null
    return existsSync(join(buildContextDir, 'Dockerfile')) ? buildContextDir : null
  }

  /**
   * #273: the image no longer has to be built by hand — a missing `fatiao/virtual-desktop:1`
   * is built from the shipped spec before the first `docker run`. Answers `null` when there
   * was nothing to do (no spec, or the image is already there).
   */
  async function ensureImage(): Promise<ContainerRunnerResult | null> {
    const context = buildContext()
    if (!context) return null
    const inspected = await run(['image', 'inspect', '--format', '{{.Id}}', image])
    if (inspected.code === 0) return null
    if (!buildInFlight) {
      buildInFlight = run(['build', '-t', image, context], buildTimeoutMs).then((res) => {
        buildInFlight = null
        return res
      })
    }
    return await buildInFlight
  }

  /** True when the viewer answers (or when probing is off — the URL is then taken on trust). */
  async function viewerAnswers(url: string): Promise<boolean> {
    if (!probeViewer) return true
    for (let attempt = 0; attempt < VIEWER_PROBE_ATTEMPTS; attempt++) {
      if (await probeViewer(url)) return true
      if (attempt < VIEWER_PROBE_ATTEMPTS - 1) await sleep(VIEWER_PROBE_INTERVAL_MS)
    }
    return false
  }

  /** Only a live viewer is `running`: mounting the iframe early shows a browser error page. */
  async function settled(
    url: string | null,
    reason?: string,
    reasonCode?: ContainerDesktopReasonCode,
  ): Promise<{ url: string | null; reason?: string; reasonCode?: ContainerDesktopReasonCode }> {
    if (!url) return { url: null, reason, reasonCode }
    if (await viewerAnswers(url)) return { url }
    return { url: null, reason: 'the viewer is not answering yet', reasonCode: 'waiting_port' }
  }

  async function dockerAvailable(): Promise<{ ok: boolean; reason?: string }> {
    const res = await run(['info', '--format', '{{.ServerVersion}}'])
    if (res.code === 0) return { ok: true }
    const detail = firstLine(res.stderr) || firstLine(res.stdout)
    return {
      ok: false,
      reason: detail.length > 0 ? `Docker is not available: ${detail}` : 'Docker is not available on this machine',
    }
  }

  async function containerState(name: string): Promise<'running' | 'exited' | 'missing'> {
    const res = await run(['inspect', '--type', 'container', '--format', '{{.State.Status}}', name])
    if (res.code !== 0) return 'missing'
    const state = res.stdout.trim()
    if (state === 'running') return 'running'
    return state.length > 0 ? 'exited' : 'missing'
  }

  async function viewerUrl(
    name: string,
  ): Promise<{ url: string | null; reason?: string; reasonCode?: ContainerDesktopReasonCode }> {
    const res = await run(['port', name, `${VIRTUAL_DESKTOP_PORT}/tcp`])
    if (res.code !== 0) {
      return { url: null, reason: firstLine(res.stderr) || 'no published port yet', reasonCode: 'waiting_port' }
    }
    const port = parsePublishedPort(res.stdout)
    if (port === null) {
      // Published somewhere else (0.0.0.0) or not at all: refuse, never embed. An empty
      // answer is just early (docker has not assigned the port yet), not a security event.
      return res.stdout.trim() === ''
        ? { url: null, reason: 'no published port yet', reasonCode: 'waiting_port' }
        : {
            url: null,
            reason: 'the container did not publish a loopback-only viewer port',
            reasonCode: 'port_not_loopback',
          }
    }
    const url = viewerUrlForPort(port)
    if (!url || !isLoopbackViewerUrl(url)) {
      return { url: null, reason: 'refused a non-loopback viewer URL', reasonCode: 'port_not_loopback' }
    }
    return { url }
  }

  async function status(sessionId?: string | null): Promise<ContainerDesktopStatus> {
    const name = containerNameFor(sessionId, image)
    if (buildInFlight) {
      return {
        state: 'starting',
        dockerAvailable: true,
        running: false,
        containerName: name,
        viewerUrl: null,
        image,
        reason: BUILDING_REASON,
        reasonCode: 'image_building',
      }
    }
    const docker = await dockerAvailable()
    if (!docker.ok) return unavailableStatus(docker.reason ?? 'Docker is not available', image)
    const state = await containerState(name)
    if (state === 'missing') {
      return {
        state: 'stopped',
        dockerAvailable: true,
        running: false,
        containerName: name,
        viewerUrl: null,
        image,
      }
    }
    if (state === 'exited') {
      return {
        state: 'stopped',
        dockerAvailable: true,
        running: false,
        containerName: name,
        viewerUrl: null,
        image,
        reason: 'the container exited',
        reasonCode: 'container_exited',
      }
    }
    const viewer = await viewerUrl(name)
    return {
      state: viewer.url ? 'running' : 'starting',
      dockerAvailable: true,
      running: viewer.url !== null,
      containerName: name,
      viewerUrl: viewer.url,
      image,
      ...(viewer.url ? {} : { reason: viewer.reason, reasonCode: viewer.reasonCode }),
    }
  }

  async function start(sessionId?: string | null): Promise<ContainerDesktopStatus> {
    const name = containerNameFor(sessionId, image)
    const docker = await dockerAvailable()
    if (!docker.ok) return unavailableStatus(docker.reason ?? 'Docker is not available', image)

    const current = await containerState(name)
    if (current === 'running') {
      const raw = await viewerUrl(name)
      const viewer = await settled(raw.url, raw.reason, raw.reasonCode)
      return {
        state: viewer.url ? 'running' : 'starting',
        dockerAvailable: true,
        running: viewer.url !== null,
        containerName: name,
        viewerUrl: viewer.url,
        image,
        ...(viewer.url ? {} : { reason: viewer.reason, reasonCode: viewer.reasonCode }),
      }
    }
    // A stopped leftover (--rm containers usually disappear; a crashed one may not).
    if (current === 'exited') await run(['rm', '-f', name])

    const built = await ensureImage()
    if (built && built.code !== 0) {
      return {
        state: 'error',
        dockerAvailable: true,
        running: false,
        containerName: name,
        viewerUrl: null,
        image,
        reason: firstLine(built.stderr) || 'docker build failed',
        reasonCode: 'build_failed',
      }
    }

    const created = await run(containerStartArgs(name, sessionId, image))
    if (created.code !== 0) {
      return {
        state: 'error',
        dockerAvailable: true,
        running: false,
        containerName: name,
        viewerUrl: null,
        image,
        reason: firstLine(created.stderr) || 'docker run failed',
        reasonCode: 'run_failed',
      }
    }
    started.add(name)

    // The container is up as soon as `docker run` returns, but the published port can
    // take a moment to appear. Poll briefly; a miss is `starting`, never an error.
    let last: { url: string | null; reason?: string; reasonCode?: ContainerDesktopReasonCode } = {
      url: null,
      reason: 'waiting for the viewer port',
      reasonCode: 'waiting_port',
    }
    for (let attempt = 0; attempt < portAttempts; attempt++) {
      last = await viewerUrl(name)
      if (last.url) break
      if (attempt < portAttempts - 1) await sleep(150)
    }
    last = await settled(last.url, last.reason, last.reasonCode)
    return {
      state: last.url ? 'running' : 'starting',
      dockerAvailable: true,
      running: last.url !== null,
      containerName: name,
      viewerUrl: last.url,
      image,
      ...(last.url ? {} : { reason: last.reason, reasonCode: last.reasonCode }),
    }
  }

  async function stop(sessionId?: string | null): Promise<ContainerDesktopStatus> {
    const name = containerNameFor(sessionId, image)
    const res = await run(['rm', '-f', name])
    started.delete(name)
    if (res.code !== 0 && !NO_SUCH_CONTAINER.test(`${res.stderr} ${res.stdout}`)) {
      const docker = await dockerAvailable()
      if (!docker.ok) return unavailableStatus(docker.reason ?? 'Docker is not available', image)
      return {
        state: 'error',
        dockerAvailable: true,
        running: false,
        containerName: name,
        viewerUrl: null,
        image,
        reason: firstLine(res.stderr) || 'docker rm failed',
        reasonCode: 'stop_failed',
      }
    }
    return {
      state: 'stopped',
      dockerAvailable: true,
      running: false,
      containerName: name,
      viewerUrl: null,
      image,
    }
  }

  async function getViewerUrl(sessionId?: string | null): Promise<string | null> {
    const next = await status(sessionId)
    return next.running ? next.viewerUrl : null
  }
  async function removeBotData(botId: string): Promise<void> {
    if (botId === 'default') {
      throw new Error('cannot remove default bot data')
    }
    const name = containerNameFor(botId, image)
    let removed: ContainerRunnerResult
    try {
      removed = await run(['rm', '-f', name], REMOVE_BOT_DATA_TIMEOUT_MS)
    } catch {
      // best-effort: deletion must never throw
      return
    }
    // Absent container is fine (the volume may still exist and must be
    // removed). Any other failure means Docker is missing/unreachable/timed
    // out — skip the second command so bot deletion does not hang for 2x20s.
    if (removed.code !== 0 && !NO_SUCH_CONTAINER.test(`${removed.stderr} ${removed.stdout}`)) {
      return
    }
    const volName = volumeNameFor(botId)
    try {
      await run(['volume', 'rm', '-f', volName], REMOVE_BOT_DATA_TIMEOUT_MS)
    } catch {
      // best-effort: volume removal must never throw
    }
  }
  async function dispose(): Promise<void> {
    const names = [...started]
    started.clear()
    for (const name of names) {
      try {
        await run(['rm', '-f', name])
      } catch {
        // best-effort: quitting must never throw
      }
    }
  }

  // #254 lane 2: argv-only exec inside a bot's container
  async function exec(
    botId: string | null | undefined,
    argv: string[],
    opts?: { timeoutMs?: number },
  ): Promise<ContainerRunnerResult> {
    if (argv.length === 0) {
      return { code: 1, stdout: '', stderr: 'argv must have at least one element' }
    }
    const name = containerNameFor(botId, image)
    let st = await status(botId)
    if (!st.running) {
      st = await start(botId)
    }
    if (!st.running || !st.containerName) {
      return {
        code: 1,
        stdout: '',
        stderr: st.reason ?? 'virtual desktop container is not running',
      }
    }
    return await run(['exec', '-e', 'DISPLAY=:1', name, ...argv], opts?.timeoutMs)
  }

  // #120: argv-only exec with a stdin payload (secrets never appear in argv/env)
  async function execWithStdin(
    botId: string | null | undefined,
    argv: string[],
    stdinData: string,
    opts?: { timeoutMs?: number },
  ): Promise<ContainerRunnerResult> {
    if (argv.length === 0) {
      return { code: 1, stdout: '', stderr: 'argv must have at least one element' }
    }
    const name = containerNameFor(botId, image)
    let st = await status(botId)
    if (!st.running) {
      st = await start(botId)
    }
    if (!st.running || !st.containerName) {
      return {
        code: 1,
        stdout: '',
        stderr: st.reason ?? 'virtual desktop container is not running',
      }
    }
    try {
      return await stdinRunner(['exec', '-i', name, ...argv], stdinData, {
        timeoutMs: opts?.timeoutMs ?? timeoutMs,
      })
    } catch (err) {
      return { code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
    }
  }

  // #254 lane 2: copy a file from a bot's container to host
  async function copyFrom(
    botId: string | null | undefined,
    containerPath: string,
    hostDestPath: string,
  ): Promise<ContainerRunnerResult> {
    const name = containerNameFor(botId, image)
    const st = await status(botId)
    if (!st.running || !st.containerName) {
      return {
        code: 1,
        stdout: '',
        stderr: st.reason ?? 'virtual desktop container is not running',
      }
    }
    return await run(['cp', `${name}:${containerPath}`, hostDestPath])
  }

  return { status, start, stop, getViewerUrl, removeBotData, dispose, exec, execWithStdin, copyFrom }
}
