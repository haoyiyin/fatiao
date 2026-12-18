#!/usr/bin/env node
/**
 * R3 security/lifecycle selfcheck — run:
 *   node --import tsx apps/desktop/src/main/hostR3SecurityLifecycle.selfcheck.mjs
 *
 * WHY each gate exists:
 *  1. sessionLayout: a `.artifact-root` marker containing the base itself, a
 *     `..` traversal, or a symlink pointing outside the base must never let
 *     removeRelocatedArtifacts() delete outside the configured session folder.
 *  2. ipcSender/index: IPC senders with a URL must be the packaged renderer (or
 *     configured dev origin); main window navigation/webview attachment is
 *     guarded.
 *  3. WeChat login: only https: URLs may be stored or passed to openExternal.
 *  4. darwinProfile: SBPL protected-path regexes match case variants on
 *     case-insensitive APFS.
 *  5. before-quit: workspace/desktopView teardown is awaited centrally by
 *     index.ts instead of standalone fire-and-forget app listeners.
 *  6. browserTabPool: purging a never-opened bot does not create an empty
 *     Chromium partition and clearing an existing one is time-bounded.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { installTsHooks } from '../../scripts/selfcheckHarness.mjs'

installTsHooks()

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(HERE, rel), 'utf8')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`PASS ${name}`)
  } else {
    failed++
    console.error(`FAIL ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

const previousRendererUrl = process.env['ELECTRON_RENDERER_URL']
delete process.env['ELECTRON_RENDERER_URL']

const tempRoot = mkdtempSync(join(tmpdir(), 'fatiao-r3-security-'))
const userData = join(tempRoot, 'userData')
const stubDir = join(tempRoot, 'electron-stub')
mkdirSync(userData, { recursive: true })
mkdirSync(stubDir, { recursive: true })
const stubPath = join(stubDir, 'electronStub.mjs')
writeFileSync(
  stubPath,
  `
export class WebContentsView {
  constructor() {
    this.webContents = {
      on() {}, close() {}, setWindowOpenHandler() {}, loadURL: async () => {},
      getURL: () => '', getUserAgent: () => '',
    }
  }
}
export const session = {
  fromPartition(partition) {
    globalThis.__r3Calls.fromPartition.push(partition)
    return {
      setPermissionRequestHandler() {},
      on() {},
      clearStorageData() {
        globalThis.__r3Calls.clearStorageData++
        return globalThis.__r3Hang ? new Promise(() => {}) : Promise.resolve()
      },
      clearCache() {
        globalThis.__r3Calls.clearCache++
        return globalThis.__r3Hang ? new Promise(() => {}) : Promise.resolve()
      },
    }
  },
}
export const app = {
  getPath(name) {
    return name === 'userData' ? globalThis.__r3UserData : undefined
  },
}
`,
  'utf8',
)
globalThis.__r3UserData = userData
globalThis.__r3Calls = { fromPartition: [], clearStorageData: 0, clearCache: 0 }
globalThis.__r3Hang = false

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return nextResolve(pathToFileURL(stubPath).href, context)
    }
    return nextResolve(specifier, context)
  },
})

try {
  // ── 1. sessionLayout strict marker containment ───────────────────────────
  {
    const sl = await import('./session/sessionLayout.ts')
    const base = join(tempRoot, 'artifact-base')
    const outside = join(tempRoot, 'outside')
    const sessionDir = join(tempRoot, 'sessions', 's1')
    mkdirSync(base, { recursive: true })
    mkdirSync(outside, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(outside, 'sentinel.txt'), 'KEEP', 'utf8')
    sl.setSessionArtifactBase(base)

    const marker = (value) => writeFileSync(join(sessionDir, sl.ARTIFACT_ROOT_FILE), `${value}\n`)

    marker(base)
    check('marker pointing at base itself is refused', sl.readSessionArtifactRoot(sessionDir) === undefined)

    marker(join(base, '..', 'outside'))
    check('marker with .. traversal outside base is refused', sl.readSessionArtifactRoot(sessionDir) === undefined)

    marker(`${base}/nested/../../outside`)
    check('marker with nested .. traversal is refused', sl.readSessionArtifactRoot(sessionDir) === undefined)

    const validRoot = join(base, 'valid-root')
    mkdirSync(validRoot, { recursive: true })
    marker(validRoot)
    check('marker pointing strictly inside base is accepted', sl.readSessionArtifactRoot(sessionDir) === validRoot)

    sl.removeRelocatedArtifacts(sessionDir, base)
    check('removeRelocatedArtifacts refuses to delete the base itself', existsSync(base))
    sl.removeRelocatedArtifacts(sessionDir, outside)
    check('removeRelocatedArtifacts refuses an explicit outside path', existsSync(join(outside, 'sentinel.txt')))

    const linkPath = join(base, 'link-outside')
    let symlinkReady = false
    try {
      symlinkSync(outside, linkPath, 'dir')
      symlinkReady = true
    } catch {
      // filesystem may not allow symlinks
    }
    if (symlinkReady) {
      marker(linkPath)
      check('marker symlink escaping base is refused', sl.readSessionArtifactRoot(sessionDir) === undefined)
      sl.removeRelocatedArtifacts(sessionDir, linkPath)
      check('removeRelocatedArtifacts rejects symmetric symlink escape', existsSync(join(outside, 'sentinel.txt')))
    }

    check(
      'pathIsInside rejects .. traversal out of parent',
      sl.pathIsInside(base, join(base, '..', 'outside')) === false,
    )
    check(
      'pathIsInside remains inclusive for equality (pickSessionArtifactBase contract)',
      sl.pathIsInside(base, base) === true,
    )

    marker(validRoot)
    sl.removeRelocatedArtifacts(sessionDir)
    check('valid relocated root is removed on session delete', !existsSync(validRoot))
    sl.setSessionArtifactBase(undefined)
  }

  // ── 2. isTrustedAppUrl + isTrustedSender URL validation ──────────────────
  {
    const { isTrustedAppUrl, isTrustedSender } = await import('./ipcSender.ts')
    const packaged = 'file:///opt/Fatiao/resources/app.asar/out/renderer/index.html'
    check('trusted packaged renderer file URL accepted', isTrustedAppUrl(packaged, '') === true)
    check(
      'trusted renderer hash route accepted',
      isTrustedAppUrl(`${packaged}#/settings`, '') === true,
    )
    check(
      'harness renderer file URL accepted',
      isTrustedAppUrl('file:///opt/Fatiao/out/renderer/harness.html', '') === true,
    )
    check(
      'configured dev renderer origin accepted',
      isTrustedAppUrl('http://localhost:5173/index.html', 'http://localhost:5173') === true,
    )
    check(
      'different dev origin rejected',
      isTrustedAppUrl('http://localhost:5174/index.html', 'http://localhost:5173') === false,
    )
    for (const bad of [
      'https://example.com/renderer/index.html',
      'http://example.com/',
      'file:///etc/passwd',
      'file:///tmp/evil.html',
      'file://evil-host/share/renderer/index.html',
      'javascript:alert(1)',
      'data:text/html,hi',
      'blob:https://example.com/x',
      'custom://open/renderer/index.html',
    ]) {
      check(`untrusted URL rejected: ${bad}`, isTrustedAppUrl(bad, '') === false)
    }
    check(
      'isTrustedSender rejects matching id with untrusted sender.url',
      isTrustedSender({ id: 7, url: 'https://evil.example/' }, { id: 7 }) === false,
    )
    check(
      'isTrustedSender accepts matching id with trusted sender.url',
      isTrustedSender({ id: 7, url: packaged }, { id: 7 }) === true,
    )
    check(
      'isTrustedSender rejects frame with untrusted sender.url',
      isTrustedSender(
        { frameTreeNodeId: 11, url: 'file:///tmp/evil.html' },
        { mainFrame: { frameTreeNodeId: 11 } },
      ) === false,
    )
    check(
      'isTrustedSender keeps legacy stub without .url working',
      isTrustedSender({ id: 7 }, { id: 7 }) === true &&
        isTrustedSender({ frameTreeNodeId: 11 }, { mainFrame: { frameTreeNodeId: 11 } }) === true,
    )

    const indexSrc = read('index.ts')
    check(
      'index.ts attaches will-navigate guard with isTrustedAppUrl + preventDefault',
      /webContents\.on\('will-navigate'[\s\S]{0,400}isTrustedAppUrl\(url[\s\S]{0,200}preventDefault\(\)/.test(
        indexSrc,
      ),
    )
    check(
      'index.ts attaches will-attach-webview preventDefault',
      /webContents\.on\('will-attach-webview'[\s\S]{0,120}event\.preventDefault\(\)/.test(indexSrc),
    )
  }

  // ── 3. WeChat https-only login URL ───────────────────────────────────────
  {
    const { assertSafeLoginUrl } = await import('./bots/channels/wechat/login.js')
    const good = 'https://ilinkai.weixin.qq.com/verify?qrcode=abc'
    check('WeChat https login URL accepted', assertSafeLoginUrl(good) === good)
    for (const bad of [
      'http://example.com/qr',
      'file:///etc/passwd',
      'smb://server/share/qr',
      'javascript:alert(1)',
      'custom-scheme://host/qr',
      'not a url',
      '',
    ]) {
      let err = null
      try {
        assertSafeLoginUrl(bad)
      } catch (e) {
        err = e
      }
      check(
        `WeChat rejects unsafe login URL: ${JSON.stringify(bad)}`,
        err instanceof Error && typeof err.code === 'string' && err.code.startsWith('E_WECHAT_LOGIN_URL'),
      )
    }
    const loginSrc = read('bots/channels/wechat/login.js')
    const wechatIndexSrc = read('bots/channels/wechat/index.js')
    check(
      'login.js validates both initial and refreshed login URLs before storing',
      (loginSrc.match(/assertSafeLoginUrl\(content\)/g) || []).length >= 2,
    )
    check(
      'wechat index validates before shell.openExternal',
      /assertSafeLoginUrl\(snap\.url\)[\s\S]{0,300}shell\.openExternal\(safeUrl\)/.test(wechatIndexSrc),
    )
  }

  // ── 4. darwinProfile case-insensitive protected regexes ──────────────────
  {
    const { buildDarwinProfile, toCaseInsensitiveSbplRegex } = await import(
      './agent/sandbox/darwinProfile.ts'
    )
    const ci = toCaseInsensitiveSbplRegex('MCP.JSON')
    check(
      'darwin helper emits [aA]-style classes with escaped dot',
      ci === '[mM][cC][pP]\\.[jJ][sS][oO][nN]',
      ci,
    )
    const profile = buildDarwinProfile({ writableRoots: ['/data/agent'] })
    const regexes = []
    for (const line of profile.split('\n')) {
      for (const m of line.matchAll(/\(regex #"((?:[^"\\]|\\.)*)"\)/g)) {
        regexes.push(m[1].replace(/\\"/g, '"'))
      }
    }
    const matchesDeny = (target) =>
      regexes.some((src) => {
        try {
          return new RegExp(src).test(target)
        } catch {
          return false
        }
      })
    check(
      'darwin profile regexes match case-variant protected paths',
      matchesDeny('/data/agent/MCP.JSON') &&
        matchesDeny('/data/agent/Credentials.ENC') &&
        matchesDeny('/data/agent/Plugins/foo/plugin.json'),
    )
  }

  // ── 5. central before-quit teardown coordination ─────────────────────────
  {
    const { WorkspaceRegistry, registerWorkspaceQuitCleanup, stopAllWorkspaces } = await import(
      './workspace/registry.ts'
    )
    const listeners = {}
    const fakeApp = {
      on: (event, cb) => {
        listeners[event] = cb
      },
      removeListener: () => {},
    }
    registerWorkspaceQuitCleanup(fakeApp)
    check('default workspace quit hook installs no standalone listener', Object.keys(listeners).length === 0)

    const explicit = new WorkspaceRegistry()
    registerWorkspaceQuitCleanup(fakeApp, explicit)
    check(
      'explicit-registry compatibility hook still works for embedders/tests',
      typeof listeners['before-quit'] === 'function',
    )
    await stopAllWorkspaces(new WorkspaceRegistry())
    check('stopAllWorkspaces awaited cleanly on an empty registry', true)

    const registrySrc = read('workspace/registry.ts')
    const desktopViewSrc = read('desktopView/ipc.ts')
    const indexSrc = read('index.ts')
    check(
      'workspace/registry.ts has no standalone app.on before-quit listener',
      !/app\.on\(\s*['"]before-quit['"]/.test(registrySrc),
    )
    check(
      'desktopView/ipc.ts has no standalone app.on before-quit listener',
      !/app\.on\(\s*['"]before-quit['"]/.test(desktopViewSrc),
    )
    check(
      'desktopView/ipc.ts exports both teardown helpers',
      desktopViewSrc.includes('export async function disposeContainerDesktop') &&
        desktopViewSrc.includes('export { disposeDesktopView }'),
    )
    check(
      'index.ts imports and awaits all teardown helpers in bounded barrier',
      /stopAllWorkspaces\(\)/.test(indexSrc) &&
        /disposeDesktopView\(\)/.test(indexSrc) &&
        /disposeContainerDesktop\(\)/.test(indexSrc) &&
        /Promise\.resolve\(disposeOAuthHost\(\)\)/.test(indexSrc) &&
        /Promise\.allSettled\(\[[\s\S]{0,2500}stopAllWorkspaces\(\)[\s\S]{0,2500}delay\(2500\),\s*\]\)/.test(
          indexSrc,
        ),
    )
  }

  // ── 6. browser purge skips never-created partition + bounds clearing ─────
  {
    const pool = await import('./browser/browserTabPool.ts')
    const partitionDirFor = (botId) => {
      const partition = pool.browserPartitionForBot(botId)
      return {
        partition,
        dir: join(userData, 'Partitions', partition.replace(/^persist:/, '')),
      }
    }

    const neverOpened = partitionDirFor('r3-never-opened')
    rmSync(neverOpened.dir, { recursive: true, force: true })
    globalThis.__r3Calls = { fromPartition: [], clearStorageData: 0, clearCache: 0 }
    await pool.purgeBotBrowserData('r3-never-opened')
    check(
      'purge skips session.fromPartition when no tabs and no partition dir exist',
      globalThis.__r3Calls.fromPartition.length === 0 &&
        globalThis.__r3Calls.clearStorageData === 0 &&
        globalThis.__r3Calls.clearCache === 0,
    )

    const existing = partitionDirFor('r3-existing')
    mkdirSync(existing.dir, { recursive: true })
    globalThis.__r3Calls = { fromPartition: [], clearStorageData: 0, clearCache: 0 }
    await pool.purgeBotBrowserData('r3-existing')
    check(
      'purge clears an existing partition directory',
      globalThis.__r3Calls.fromPartition.length === 1 &&
        globalThis.__r3Calls.clearStorageData === 1 &&
        globalThis.__r3Calls.clearCache === 1,
    )

    globalThis.__r3Calls = { fromPartition: [], clearStorageData: 0, clearCache: 0 }
    globalThis.__r3Hang = true
    const startedAt = Date.now()
    await pool.purgeBotBrowserData('r3-existing')
    const elapsed = Date.now() - startedAt
    globalThis.__r3Hang = false
    check(
      'purge bounds hung clearStorageData/clearCache with short timeout',
      elapsed >= 2500 && elapsed < 5000 && globalThis.__r3Calls.clearStorageData === 1,
      `${elapsed}ms`,
    )
  }
} finally {
  if (previousRendererUrl === undefined) delete process.env['ELECTRON_RENDERER_URL']
  else process.env['ELECTRON_RENDERER_URL'] = previousRendererUrl
  try {
    rmSync(tempRoot, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('hostR3SecurityLifecycle.selfcheck PASSED')
