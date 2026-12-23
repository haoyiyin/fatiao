import { z } from 'zod'
import { dirname, extname, join, relative, resolve, sep } from 'path'
import { mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import type { Observation, ToolDef } from './types'
import { resolveSessionCwd, getSessionEntry } from '../session/store'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { botIdFromMainChatId } from '../session/paths'
import { sessionBotIdOf } from '../session/store'
import { resolveBotCredentialForUse } from '../bots/credentials/store'
import { redactSecrets } from '../bots/credentials/redact'

// ── Host interface ──
export interface DesktopToolsExecResult {
  code: number
  stdout: string
  stderr: string
}

export interface DesktopToolsHost {
  status: (botId: string) => Promise<{ running: boolean; state: string; containerName: string | null; viewerUrl: string | null; reason?: string }>
  start: (botId: string) => Promise<{ running: boolean; state: string; containerName: string | null; viewerUrl: string | null; reason?: string }>
  exec: (botId: string, argv: string[], opts?: { timeoutMs?: number }) => Promise<DesktopToolsExecResult>
  execWithStdin?: (
    botId: string,
    argv: string[],
    stdinData: string,
    opts?: { timeoutMs?: number },
  ) => Promise<DesktopToolsExecResult>
  copyFrom: (botId: string, containerPath: string, hostDestPath: string) => Promise<DesktopToolsExecResult>
}

let _desktopHost: DesktopToolsHost | null = null

export function setDesktopToolsHost(host: DesktopToolsHost | null): void {
  _desktopHost = host
}

function getHost(): DesktopToolsHost | undefined {
  return _desktopHost ?? undefined
}

// ── Bot ID resolution (same pattern as browserTools.ts) ──
function getCurrentBotId(): string {
  try {
    const sid = getCurrentAgentSessionId()
    if (sid) {
      const mainBotId = botIdFromMainChatId(sid)
      if (mainBotId) return mainBotId
      // Child session of custom bot: look up via session store
      const entry = getSessionEntry(sid)
      const botId = sessionBotIdOf(entry)
      if (botId && botId !== 'default') return botId
    }
  } catch {
    // Outside a session or selfcheck - fall through to default
  }
  return 'default'
}

// ── Bounds validation ──
export const DESKTOP_WIDTH = 1280
export const DESKTOP_HEIGHT = 800

function validateBounds(x: number, y: number, dx?: number, dy?: number): void {
  if (x < 0 || x > DESKTOP_WIDTH) {
    throw new Error(`x out of bounds: ${x} (must be 0-${DESKTOP_WIDTH})`)
  }
  if (y < 0 || y > DESKTOP_HEIGHT) {
    throw new Error(`y out of bounds: ${y} (must be 0-${DESKTOP_HEIGHT})`)
  }
  if (dx !== undefined && dy !== undefined) {
    const targetX = x + dx
    const targetY = y + dy
    if (targetX < 0 || targetX > DESKTOP_WIDTH) {
      throw new Error(`drag target x out of bounds: ${targetX} (must be 0-${DESKTOP_WIDTH})`)
    }
    if (targetY < 0 || targetY > DESKTOP_HEIGHT) {
      throw new Error(`drag target y out of bounds: ${targetY} (must be 0-${DESKTOP_HEIGHT})`)
    }
  }
}

// ── Session cwd / jail path (same as browserTools.ts) ──
function jailPath(cwd: string, userPath: string): string {
  if (userPath.split(/[\\/]/).some((seg) => /^\.{1,2}[ .]+$/.test(seg))) {
    throw new Error(`Path escapes session cwd: ${userPath}`)
  }
  const abs = resolve(cwd, userPath)
  const normCwd = resolve(cwd)
  if (abs !== normCwd && !abs.startsWith(normCwd + sep)) {
    throw new Error(`Path escapes session cwd: ${userPath}`)
  }
  return abs
}

function sessionCwd(): string {
  const sid = getCurrentAgentSessionId()
  const dataRoot = process.env['FATIAO_DATA_ROOT'] ?? ''
  if (sid && dataRoot) {
    try {
      return resolveSessionCwd(sid, dataRoot)
    } catch {
      // invalid session id → fall through
    }
  }
  const fallback = dataRoot ? join(dataRoot, 'workspace') : tmpdir()
  mkdirSync(fallback, { recursive: true })
  return fallback
}

// ── Truncate helper ──
function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max) + '\u2026'
}

// ── Schemas ──
const ActionEnum = z.enum([
  'status',
  'start',
  'screenshot',
  'click',
  'double_click',
  'right_click',
  'move',
  'drag',
  'scroll',
  'type',
  'key',
  'launch',
  'exec',
  'wait',
  'fill_credential',
])

const LaunchAppEnum = z.enum(['files', 'browser', 'terminal'])

const DesktopUseSchema = z.object({
  action: ActionEnum,
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  dx: z.number().int().optional(),
  dy: z.number().int().optional(),
  amount: z.number().int().min(-20).max(20).optional().default(3),
  text: z.string().max(10000).optional(),
  keys: z.string().max(128).optional(),
  app: LaunchAppEnum.optional(),
  url: z.string().max(2048).optional(),
  command: z.string().max(8000).optional(),
  ms: z.number().int().min(0).max(10000).optional(),
  filePath: z.string().optional(),
  credentialId: z.string().min(1).optional(),
  usernameSelector: z.string().min(1).optional(),
  passwordSelector: z.string().min(1).optional(),
  submit: z.boolean().optional(),
})

// ── Tool implementations ──
async function desktopUse(args: unknown, ctx?: { signal?: AbortSignal }): Promise<Observation> {
  const parsed = DesktopUseSchema.safeParse(args)
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
  }
  const {
    action,
    x,
    y,
    dx,
    dy,
    amount,
    text,
    keys,
    app,
    url,
    command,
    ms,
    filePath,
    credentialId,
    usernameSelector,
    passwordSelector,
    submit,
  } = parsed.data

  const host = getHost()
  if (!host) {
    return { ok: false, message: 'Virtual desktop host is unavailable in this runtime' }
  }

  const botId = getCurrentBotId()

  switch (action) {
    case 'status': {
      const res = await host.status(botId)
      return {
        ok: true,
        value: { botId, width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT, ...res },
      }
    }

    case 'start': {
      const res = await host.start(botId)
      if (!res.running) {
        return { ok: false, message: res.reason ?? 'Failed to start virtual desktop' }
      }
      return {
        ok: true,
        value: { botId, width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT, ...res },
      }
    }

    case 'screenshot': {
      const cwd = sessionCwd()
      const pngPath = filePath
        ? jailPath(cwd, filePath)
        : join(cwd, `desktop-screenshot-${Date.now()}-${randomUUID()}.png`)
      const png = extname(pngPath).toLowerCase() === '.png' ? pngPath : `${pngPath}.png`
      mkdirSync(dirname(png), { recursive: true })

      const execRes = await host.exec(botId, ['scrot', '-o', '/tmp/fatiao-desktop-shot.png'])
      if (execRes.code !== 0) {
        return { ok: false, message: `scrot failed: ${execRes.stderr}` }
      }

      const copyRes = await host.copyFrom(botId, '/tmp/fatiao-desktop-shot.png', png)
      if (copyRes.code !== 0) {
        return { ok: false, message: `copy failed: ${copyRes.stderr}` }
      }

      return {
        ok: true,
        value: { botId, path: png, relative: relative(cwd, png), width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT },
      }
    }

    case 'move': {
      if (x === undefined || y === undefined) return { ok: false, message: 'x and y are required for move' }
      validateBounds(x, y)
      const res = await host.exec(botId, ['xdotool', 'mousemove', '--sync', String(x), String(y)])
      if (res.code !== 0) return { ok: false, message: res.stderr || 'xdotool move failed' }
      return { ok: true, value: { botId, x, y } }
    }

    case 'click': {
      if (x === undefined || y === undefined) return { ok: false, message: 'x and y are required for click' }
      validateBounds(x, y)
      const res = await host.exec(botId, ['xdotool', 'mousemove', '--sync', String(x), String(y), 'click', '1'])
      if (res.code !== 0) return { ok: false, message: res.stderr || 'xdotool click failed' }
      return { ok: true, value: { botId, x, y } }
    }

    case 'double_click': {
      if (x === undefined || y === undefined) return { ok: false, message: 'x and y are required for double_click' }
      validateBounds(x, y)
      const res = await host.exec(botId, [
        'xdotool',
        'mousemove',
        '--sync',
        String(x),
        String(y),
        'click',
        '--repeat',
        '2',
        '--delay',
        '80',
        '1',
      ])
      if (res.code !== 0) return { ok: false, message: res.stderr || 'xdotool double_click failed' }
      return { ok: true, value: { botId, x, y } }
    }

    case 'right_click': {
      if (x === undefined || y === undefined) return { ok: false, message: 'x and y are required for right_click' }
      validateBounds(x, y)
      const res = await host.exec(botId, ['xdotool', 'mousemove', '--sync', String(x), String(y), 'click', '3'])
      if (res.code !== 0) return { ok: false, message: res.stderr || 'xdotool right_click failed' }
      return { ok: true, value: { botId, x, y } }
    }

    case 'drag': {
      if (x === undefined || y === undefined || dx === undefined || dy === undefined) {
        return { ok: false, message: 'x, y, dx, dy are required for drag' }
      }
      validateBounds(x, y, dx, dy)
      const res = await host.exec(botId, [
        'xdotool',
        'mousemove',
        '--sync',
        String(x),
        String(y),
        'mousedown',
        '1',
        'mousemove',
        '--sync',
        String(x + dx),
        String(y + dy),
        'mouseup',
        '1',
      ])
      if (res.code !== 0) return { ok: false, message: res.stderr || 'xdotool drag failed' }
      return { ok: true, value: { botId, x, y, dx, dy } }
    }

    case 'scroll': {
      const button = amount! < 0 ? '5' : '4'
      const repeat = Math.min(20, Math.max(1, Math.abs(amount! || 3)))
      const argv = ['xdotool']
      if (x !== undefined && y !== undefined) {
        validateBounds(x, y)
        argv.push('mousemove', '--sync', String(x), String(y))
      }
      argv.push('click', '--repeat', String(repeat), button)
      const res = await host.exec(botId, argv)
      if (res.code !== 0) return { ok: false, message: res.stderr || 'xdotool scroll failed' }
      return { ok: true, value: { botId, scrollButton: button, repeat } }
    }

    case 'type': {
      if (!text) {
        return { ok: false, message: 'text is required for type action' }
      }
      const res = await host.exec(botId, ['xdotool', 'type', '--clearmodifiers', '--delay', '12', '--', text])
      if (res.code !== 0) return { ok: false, message: res.stderr || 'xdotool type failed' }
      return { ok: true, value: { botId, typedLength: text.length } }
    }

    case 'key': {
      if (!keys) {
        return { ok: false, message: 'keys is required for key action' }
      }
      const res = await host.exec(botId, ['xdotool', 'key', '--clearmodifiers', '--', keys])
      if (res.code !== 0) return { ok: false, message: res.stderr || 'xdotool key failed' }
      return { ok: true, value: { botId, keysPressed: keys } }
    }

    case 'launch': {
      if (!app) {
        return { ok: false, message: 'app is required for launch action' }
      }
      let cmd: string[]
      switch (app) {
        case 'files':
          cmd = ['bash', '-lc', 'nohup thunar /root >/dev/null 2>&1 &']
          break
        case 'terminal':
          cmd = ['bash', '-lc', 'nohup xfce4-terminal >/dev/null 2>&1 &']
          break
        case 'browser': {
          if (url !== undefined && url.trim() !== '') {
            const lower = url.toLowerCase()
            if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
              return { ok: false, message: 'URL must start with http:// or https://' }
            }
            cmd = [
              'bash',
              '-lc',
              'nohup chromium --no-sandbox --disable-dev-shm-usage --no-first-run --disable-gpu --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 "$1" >/dev/null 2>&1 &',
              '_',
              url,
            ]
          } else {
            cmd = [
              'bash',
              '-lc',
              'nohup chromium --no-sandbox --disable-dev-shm-usage --no-first-run --disable-gpu --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 >/dev/null 2>&1 &',
            ]
          }
          break
        }
      }
      const res = await host.exec(botId, cmd)
      if (res.code !== 0) return { ok: false, message: res.stderr || `Failed to launch ${app}` }
      return { ok: true, value: { botId, launched: app, url: url ?? null } }
    }

    case 'exec': {
      if (!command) {
        return { ok: false, message: 'command is required for exec action' }
      }
      const res = await host.exec(botId, ['bash', '-lc', command], { timeoutMs: 30_000 })
      const stdout = truncate(res.stdout, 16000)
      const stderr = truncate(res.stderr, 8000)
      if (res.code !== 0) {
        return {
          ok: false,
          message: `Command exited with code ${res.code}${stderr ? `\nstderr: ${stderr}` : ''}${stdout ? `\nstdout: ${stdout}` : ''}`,
        }
      }
      return {
        ok: true,
        value: {
          botId,
          exitCode: res.code,
          stdout,
          stderr,
        },
      }
    }

    case 'fill_credential': {
      if (!credentialId) {
        return { ok: false, message: 'credentialId is required for fill_credential' }
      }
      const root = process.env['FATIAO_DATA_ROOT'] ?? ''
      if (!root) return { ok: false, message: 'FATIAO_DATA_ROOT is not set' }
      const resolved = resolveBotCredentialForUse(root, botId, credentialId)
      if (!resolved.ok) return { ok: false, message: resolved.error }
      if (resolved.credential.meta.kind !== 'login' || !('password' in resolved.credential)) {
        return { ok: false, message: 'desktop.use fill_credential requires a login credential' }
      }
      const meta = resolved.credential.meta
      const password = resolved.credential.password
      const secrets = [password]
      const fail = (message: string) => ({ ok: false as const, message: redactSecrets(message, secrets) })
      if (typeof host.execWithStdin !== 'function') {
        return fail(
          'desktop.use fill_credential requires stdin-capable container exec; refusing fallback to xdotool or clipboard',
        )
      }
      const stdinPayload = JSON.stringify({
        username: meta.username,
        password,
        domains: meta.domains,
        usernameSelector,
        passwordSelector,
        submit: submit === true,
      })
      try {
        const res = await host.execWithStdin(
          botId,
          ['python3', '/usr/local/bin/fatiao-fill-credential.py'],
          stdinPayload,
        )
        let parsed: Record<string, unknown> | null = null
        try {
          parsed = JSON.parse((res.stdout ?? '').trim()) as Record<string, unknown>
        } catch {
          parsed = null
        }
        if (!parsed) {
          if (res.code !== 0) {
            return fail(
              `fill_credential helper failed (exit ${res.code}): ${redactSecrets((res.stderr || res.stdout || '').slice(0, 400), secrets)}`,
            )
          }
          return fail(`fill_credential helper returned invalid output: ${redactSecrets((res.stdout || '').slice(0, 400), secrets)}`)
        }
        if (parsed.ok !== true) {
          const reason = typeof parsed.error === 'string' ? parsed.error : 'credential fill failed'
          return fail(reason)
        }
        if (res.code !== 0) {
          return fail(`fill_credential helper exited with code ${res.code}`)
        }
        return {
          ok: true,
          value: {
            credentialId: meta.id,
            label: meta.label,
            domain: typeof parsed.domain === 'string' ? parsed.domain : '',
            filledUsername: parsed.filledUsername === true,
            filledPassword: parsed.filledPassword === true,
            submitted: parsed.submitted === true,
          },
        }
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
    }

    case 'wait': {
      const waitMs = ms ?? 1000
      if (ctx?.signal?.aborted) {
        return { ok: false, message: 'Aborted while waiting' }
      }
      try {
        await new Promise<void>((resolveWait, rejectWait) => {
          const timer = setTimeout(() => {
            cleanup()
            resolveWait()
          }, waitMs)
          const abortHandler = () => {
            clearTimeout(timer)
            cleanup()
            rejectWait(new Error('Aborted while waiting'))
          }
          const cleanup = () => {
            if (ctx?.signal) {
              ctx.signal.removeEventListener('abort', abortHandler)
            }
          }
          if (ctx?.signal) {
            ctx.signal.addEventListener('abort', abortHandler, { once: true })
          }
        })
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
      return { ok: true, value: { botId, waitedMs: waitMs } }
    }

    default:
      return { ok: false, message: `Unknown action: ${action}` }
  }
}

// ── Tool definitions ──
export const DESKTOP_TOOLS: ToolDef[] = [
  {
    name: 'desktop.use',
    description:
      'Control a virtual desktop environment (X11 tools) inside an isolated container. Actions: status, start, screenshot, click, double_click, right_click, move, drag, scroll, type, key, launch, exec, wait, fill_credential.',
    schema: DesktopUseSchema,
    fn: desktopUse,
  },
]

export const DESKTOP_TOOL_NAMES = DESKTOP_TOOLS.map((t) => t.name)

export function registerDesktopTools(): void {
  // Idempotent registration — only register tools not already present in the registry.
  const existing = new Set(listToolDefs().map((d) => d.name))
  for (const def of DESKTOP_TOOLS) {
    if (!existing.has(def.name)) {
      register(def)
    }
  }
}

// Import from registry at the end to avoid circular dependency issues
import { listToolDefs, register } from './registry'
