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
 * is the buildable spec and the user builds `fatiao/virtual-desktop:1` once (Dockerfile,
 * compose and launcher are pinned by the selfcheck). Ship a prebuilt image with the
 * installer only if image availability ever becomes the blocker.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'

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
  /** Human-readable explanation for `unavailable` / `error` / `starting`. */
  reason?: string
}

export type ContainerRunnerResult = { code: number; stdout: string; stderr: string }

/** Injectable docker CLI (argv, never a shell string). */
export type ContainerRunner = (args: string[], opts: { timeoutMs: number }) => Promise<ContainerRunnerResult>

export interface ContainerDesktopOptions {
  runner?: ContainerRunner
  image?: string
  /** Docker CLI timeout per call. */
  timeoutMs?: number
  /** Poll delay seam (`start()` waits for the published port). Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>
  /** Port-poll attempts after `docker run` before the status stays `starting`. */
  portAttempts?: number
}

export interface ContainerDesktopManager {
  status: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  start: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  stop: (sessionId?: string | null) => Promise<ContainerDesktopStatus>
  getViewerUrl: (sessionId?: string | null) => Promise<string | null>
  /** App quit: stop every container this manager started. Idempotent. */
  dispose: () => Promise<void>
}

// ── Constants (the contract the image/compose spec must satisfy) ──

export const VIRTUAL_DESKTOP_IMAGE = 'fatiao/virtual-desktop:1'
/** Inside the container noVNC/websockify listens here. */
export const VIRTUAL_DESKTOP_PORT = 6080
/** `docker run --publish` value: loopback IP, EMPTY host port = docker picks a free one. */
export const VIRTUAL_DESKTOP_PUBLISH = `127.0.0.1::${VIRTUAL_DESKTOP_PORT}`
/** noVNC static viewer + autoconnect, served by the image on the published port. */
export const VIRTUAL_DESKTOP_VIEWER_PATH = '/vnc.html?autoconnect=1&resize=scale&reconnect=1'
export const VIRTUAL_DESKTOP_LABEL_ROLE = 'fatiao.role=virtual-desktop'
export const DEFAULT_CONTAINER_TIMEOUT_MS = 20_000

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

/** The `docker run` argv for one isolated desktop. Pure: the selfcheck pins it. */
export function containerStartArgs(name: string, sessionId?: string | null, image = VIRTUAL_DESKTOP_IMAGE): string[] {
  return [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '--label',
    VIRTUAL_DESKTOP_LABEL_ROLE,
    '--label',
    `fatiao.session=${(sessionId ?? 'default').slice(0, 128)}`,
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

export function unavailableStatus(reason: string, image = VIRTUAL_DESKTOP_IMAGE): ContainerDesktopStatus {
  return {
    state: 'unavailable',
    dockerAvailable: false,
    running: false,
    containerName: null,
    viewerUrl: null,
    image,
    reason,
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

// ── Manager ──

export function createContainerDesktop(options: ContainerDesktopOptions = {}): ContainerDesktopManager {
  const runner = options.runner ?? defaultRunner
  const image = options.image ?? VIRTUAL_DESKTOP_IMAGE
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTAINER_TIMEOUT_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const portAttempts = options.portAttempts ?? 10
  /** Containers THIS manager started: quit teardown only stops our own. */
  const started = new Set<string>()

  async function run(args: string[]): Promise<ContainerRunnerResult> {
    try {
      return await runner(args, { timeoutMs })
    } catch (err) {
      return { code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
    }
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

  async function viewerUrl(name: string): Promise<{ url: string | null; reason?: string }> {
    const res = await run(['port', name, `${VIRTUAL_DESKTOP_PORT}/tcp`])
    if (res.code !== 0) {
      return { url: null, reason: firstLine(res.stderr) || 'no published port yet' }
    }
    const port = parsePublishedPort(res.stdout)
    if (port === null) {
      // Published somewhere else (0.0.0.0) or not at all: refuse, never embed.
      return { url: null, reason: 'the container did not publish a loopback-only viewer port' }
    }
    const url = viewerUrlForPort(port)
    if (!url || !isLoopbackViewerUrl(url)) {
      return { url: null, reason: 'refused a non-loopback viewer URL' }
    }
    return { url }
  }

  async function status(sessionId?: string | null): Promise<ContainerDesktopStatus> {
    const name = containerNameFor(sessionId, image)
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
      ...(viewer.url ? {} : { reason: viewer.reason }),
    }
  }

  async function start(sessionId?: string | null): Promise<ContainerDesktopStatus> {
    const name = containerNameFor(sessionId, image)
    const docker = await dockerAvailable()
    if (!docker.ok) return unavailableStatus(docker.reason ?? 'Docker is not available', image)

    const current = await containerState(name)
    if (current === 'running') {
      const viewer = await viewerUrl(name)
      return {
        state: viewer.url ? 'running' : 'starting',
        dockerAvailable: true,
        running: viewer.url !== null,
        containerName: name,
        viewerUrl: viewer.url,
        image,
        ...(viewer.url ? {} : { reason: viewer.reason }),
      }
    }
    // A stopped leftover (--rm containers usually disappear; a crashed one may not).
    if (current === 'exited') await run(['rm', '-f', name])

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
      }
    }
    started.add(name)

    // The container is up as soon as `docker run` returns, but the published port can
    // take a moment to appear. Poll briefly; a miss is `starting`, never an error.
    let last: { url: string | null; reason?: string } = { url: null, reason: 'waiting for the viewer port' }
    for (let attempt = 0; attempt < portAttempts; attempt++) {
      last = await viewerUrl(name)
      if (last.url) break
      if (attempt < portAttempts - 1) await sleep(150)
    }
    return {
      state: last.url ? 'running' : 'starting',
      dockerAvailable: true,
      running: last.url !== null,
      containerName: name,
      viewerUrl: last.url,
      image,
      ...(last.url ? {} : { reason: last.reason }),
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

  return { status, start, stop, getViewerUrl, dispose }
}
