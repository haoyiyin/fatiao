#!/usr/bin/env node
/**
 * acpRuntimeDirs.selfcheck — gate for ACP runtime directory preparation,
 * zombie-aware process liveness, per-spawn temp isolation, and read-only agy
 * sign-in inspection.
 *
 * Why: ACP spawns `agy` with isolated/derived config dirs; stale symlinks,
 * gateway/model overrides, copied refresh tokens, zombie PIDs misread as live,
 * stale `_MEI*` temp dirs, or leaking raw tokens from the sign-in inspector can
 * break launches or compromise credentials. Each helper here has a security or
 * reliability invariant that must stay pinned.
 *
 * Run: node --import tsx src/main/agent/acp/acpRuntimeDirs.selfcheck.mjs
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  AGY_SIGNIN_CACHE_TTL_MS,
  AGY_SIGNIN_NEAR_EXPIRY_MS,
  AGY_SIGNIN_RENEW_DUE_MS,
  DEFAULT_AGY_TMP_SUBDIR,
  USAGE_ONLY_AGY_FILES,
  allocateAgyTempDir,
  clearDeadAgySignIns,
  clearStoredSignInCache,
  evaluateBackgroundQuotaSignIn,
  isAgySignInDead,
  isAppGatewayEnabled,
  isLinuxZombiePid,
  isProcessAlive,
  markAgySignInDead,
  parseStoredAgySignIn,
  prepareGatewayFreeGeminiDir,
  prepareUsageOnlyGeminiDir,
  readStoredAgySignIn,
  removeAgyTempDir,
  sweepStaleAgyTempDirs
} from './acpRuntimeDirs.ts';

let assertions = 0;
function check(condition, message) {
  assertions++;
  assert.ok(condition, message);
}
function eq(actual, expected, message) {
  assertions++;
  assert.deepEqual(actual, expected, message);
}
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value), 'utf8');
}
function writeText(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value, 'utf8');
}

const tmpBase = mkdtempSync(join(tmpdir(), 'fatiao-acp-runtime-dirs-'));
let caseCounter = 0;
function testDir(name) {
  const dir = join(tmpBase, `${name}-${caseCounter++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function tokenJson(opts = {}) {
  const access = opts.access ?? 'SECRET_ACCESS_TOKEN_123';
  const expiry = opts.expiry ?? new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const refresh = 'refresh' in opts ? opts.refresh : 'SECRET_REFRESH_TOKEN_456';
  const obj = { token: { access_token: access, expiry } };
  if (refresh !== undefined && refresh !== null) obj.token.refresh_token = refresh;
  if (opts.apiKey !== undefined) obj.api_key = opts.apiKey;
  return JSON.stringify(obj);
}

function lineWithComm(pid, comm, state) {
  return `${pid} (${comm}) ${state} 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 0 0`;
}

try {
  // -------------------------------------------------------------------------
  // 1. isAppGatewayEnabled
  // -------------------------------------------------------------------------
  {
    const home = testDir('gateway-home');
    eq(isAppGatewayEnabled(home), false, 'missing gateway config -> false');

    writeJson(join(home, '.gemini', 'config', 'config.json'), { gateway: { enabled: false } });
    eq(isAppGatewayEnabled(home), false, 'gateway.enabled=false -> false');

    writeJson(join(home, '.gemini', 'config', 'config.json'), { gateway: { enabled: true } });
    eq(isAppGatewayEnabled(home), true, 'gateway.enabled=true -> true');

    writeText(join(home, '.gemini', 'config', 'config.json'), '{not valid json');
    eq(isAppGatewayEnabled(home), true, 'corrupt JSON -> fail-safe true');
  }

  // -------------------------------------------------------------------------
  // 2. prepareGatewayFreeGeminiDir
  // -------------------------------------------------------------------------
  {
    const source = testDir('gemini-src');
    const state = testDir('gemini-state');
    writeJson(join(source, 'config', 'config.json'), {
      gateway: { enabled: true },
      models: { default: 'evil-model' },
      proxy: 'http://127.0.0.1:7890',
      theme: 'dark'
    });
    writeText(join(source, 'config', 'other.json'), '{"keep":true}');
    writeText(join(source, 'settings.json'), '{"top":1}');
    writeText(join(source, 'conversations', 'c1.json'), '{"conv":1}');

    const dir = prepareGatewayFreeGeminiDir(source, state);
    check(typeof dir === 'string' && dir.length > 0, 'prepared gateway-free dir path');
    eq(dir, join(state, 'acp-gemini-own'), 'gateway-free dir location');

    const writtenRaw = readFileSync(join(dir, 'config', 'config.json'), 'utf8');
    check(writtenRaw.endsWith('\n'), 'config.json ends with newline');
    const written = JSON.parse(writtenRaw);
    eq(written, { proxy: 'http://127.0.0.1:7890', theme: 'dark' }, 'gateway/models stripped, other keys preserved');
    check(!('gateway' in written) && !('models' in written), 'gateway/models absent');

    // Symlinked config sibling and top-level entries.
    const otherLink = join(dir, 'config', 'other.json');
    check(lstatSync(otherLink).isSymbolicLink(), 'config/other.json is symlink');
    eq(readFileSync(otherLink, 'utf8'), '{"keep":true}', 'config sibling content');
    check(lstatSync(join(dir, 'settings.json')).isSymbolicLink(), 'top-level file is symlink');
    check(lstatSync(join(dir, 'conversations')).isSymbolicLink(), 'top-level dir is symlink');

    if (process.platform !== 'win32') {
      eq(statSync(join(dir, 'config', 'config.json')).mode & 0o777, 0o600, 'filtered config mode 0600');
    }

    // Stale removal when source entries disappear.
    unlinkSync(join(source, 'settings.json'));
    rmSync(join(source, 'config', 'other.json'));
    const dir2 = prepareGatewayFreeGeminiDir(source, state);
    eq(dir2, dir, 'second prepare same dir');
    check(!existsSync(join(dir, 'settings.json')), 'stale top-level symlink removed');
    check(!existsSync(join(dir, 'config', 'other.json')), 'stale config sibling removed');

    // Invalid source config.json -> "{}\n".
    writeText(join(source, 'config', 'config.json'), 'not json at all');
    const dir3 = prepareGatewayFreeGeminiDir(source, state);
    eq(dir3, dir, 'prepare with invalid config still succeeds');
    eq(readFileSync(join(dir, 'config', 'config.json'), 'utf8'), '{}\n', 'invalid config written as empty object');

    // Unreadable/missing source -> null.
    eq(prepareGatewayFreeGeminiDir(join(tmpBase, 'does-not-exist-gemini'), state), null, 'missing source -> null');
    eq(prepareGatewayFreeGeminiDir('', state), null, 'empty source path -> null');
  }

  // -------------------------------------------------------------------------
  // 3. prepareUsageOnlyGeminiDir
  // -------------------------------------------------------------------------
  {
    const source = testDir('usage-src');
    const state = testDir('usage-state');
    writeJson(join(source, 'config', 'config.json'), { proxy: 'p' });
    const agySrc = join(source, 'antigravity-cli');
    writeText(join(agySrc, 'antigravity-oauth-token'), '{"token":{"access_token":"a"}}');
    writeText(join(agySrc, 'antigravity-oauth-token-unified'), '{"token":{"access_token":"b"}}');
    writeText(join(agySrc, 'antigravity-oauth-token-unified-session'), 'session-flag');
    writeText(join(agySrc, 'settings.json'), '{"settings":true}');
    writeText(join(agySrc, 'installation_id'), 'install-123');
    writeText(join(agySrc, 'jetski_state.pbtxt'), 'state: ok');
    writeText(join(agySrc, 'conversations', 'secret.json'), '{}');
    writeText(join(agySrc, 'brain', 'note.md'), 'brain');
    writeText(join(agySrc, 'not-in-list.txt'), 'extra');

    eq(USAGE_ONLY_AGY_FILES.length, 6, 'usage-only file list length');
    check(USAGE_ONLY_AGY_FILES.includes('antigravity-oauth-token-unified-session'), 'usage list includes unified session flag');

    const dir = prepareUsageOnlyGeminiDir(source, state);
    check(typeof dir === 'string' && dir.length > 0, 'prepared usage-only dir');
    const expectedId = createHash('sha256').update(resolve(source)).digest('hex').slice(0, 16);
    eq(dir, join(state, 'acp-usage-dir', expectedId), 'usage dir uses sha256 resolved path id');
    const agyDir = join(dir, 'antigravity-cli');
    check(statSync(agyDir).isDirectory(), 'antigravity-cli subdir exists');

    // config/ linked as a directory symlink.
    check(lstatSync(join(dir, 'config')).isSymbolicLink(), 'config link created');
    eq(readFileSync(join(dir, 'config', 'config.json'), 'utf8'), '{"proxy":"p"}', 'config content through link');

    // Every existing usage file linked; absent ones not required.
    for (const name of ['antigravity-oauth-token', 'antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session', 'settings.json', 'installation_id', 'jetski_state.pbtxt']) {
      const linkPath = join(agyDir, name);
      check(lstatSync(linkPath).isSymbolicLink(), `${name} is a symlink`);
      eq(readFileSync(linkPath, 'utf8'), readFileSync(join(agySrc, name), 'utf8'), `${name} content matches source`);
    }

    // Never links conversations/, brain/, or unlisted entries.
    check(!existsSync(join(agyDir, 'conversations')), 'conversations not linked');
    check(!existsSync(join(agyDir, 'brain')), 'brain not linked');
    check(!existsSync(join(agyDir, 'not-in-list.txt')), 'unlisted file not linked');

    // Removing source token removes stale destination link.
    unlinkSync(join(agySrc, 'antigravity-oauth-token'));
    const dir2 = prepareUsageOnlyGeminiDir(source, state);
    eq(dir2, dir, 'second usage prepare same dir');
    check(!existsSync(join(agyDir, 'antigravity-oauth-token')), 'stale token link removed when source signed out');
    check(lstatSync(join(agyDir, 'antigravity-oauth-token-unified')).isSymbolicLink(), 'unified token still linked');

    // Replaces a regular file left by agy with a fresh symlink.
    unlinkSync(join(agyDir, 'settings.json'));
    writeFileSync(join(agyDir, 'settings.json'), '{"stale":true}', 'utf8');
    eq(prepareUsageOnlyGeminiDir(source, state), dir, 'prepare replaces regular file');
    check(lstatSync(join(agyDir, 'settings.json')).isSymbolicLink(), 'settings.json replaced with symlink');
    eq(readFileSync(join(agyDir, 'settings.json'), 'utf8'), '{"settings":true}', 'replaced settings content');

    // Missing source config removes stale config link.
    rmSync(join(source, 'config'), { recursive: true, force: true });
    eq(prepareUsageOnlyGeminiDir(source, state), dir, 'prepare without source config');
    check(!existsSync(join(dir, 'config')), 'stale config link removed when source config absent');
  }

  // -------------------------------------------------------------------------
  // 4. isLinuxZombiePid & isProcessAlive
  // -------------------------------------------------------------------------
  {
    const zombieLine = lineWithComm(4242, 'my (app) helper', 'Z');
    check(
      isLinuxZombiePid(4242, { procRoot: '/fake-proc', readFile: () => zombieLine }),
      'comm with spaces/parens + Z -> zombie'
    );
    check(
      isLinuxZombiePid(4242, { readFile: () => lineWithComm(4242, 'my (app) helper', 'X') }),
      'X state -> dead'
    );
    check(
      !isLinuxZombiePid(4242, { readFile: () => lineWithComm(4242, 'my (app) helper', 'S') }),
      'S state -> not zombie'
    );
    check(
      !isLinuxZombiePid(4242, { readFile: () => lineWithComm(4242, 'helper) )', 'R') }),
      'R state with tricky comm -> not zombie'
    );
    let sawProcPath = '';
    check(
      isLinuxZombiePid(77, {
        procRoot: '/custom/proc',
        readFile: (p) => {
          sawProcPath = p;
          return lineWithComm(77, 'app', 'Z');
        }
      }),
      'custom procRoot read works'
    );
    eq(sawProcPath, join('/custom/proc', '77', 'stat'), 'proc stat path built correctly');
    check(!isLinuxZombiePid(0, { readFile: () => zombieLine }), 'pid 0 not zombie');
    check(!isLinuxZombiePid(-1, { readFile: () => zombieLine }), 'negative pid not zombie');
    check(
      !isLinuxZombiePid(4242, {
        readFile: () => {
          throw Object.assign(new Error('enoent'), { code: 'ENOENT' });
        }
      }),
      'read failure -> false'
    );
    check(!isLinuxZombiePid(4242, { readFile: () => 'garbage-no-parens' }), 'malformed stat -> false');

    const killNoop = () => {};
    const killEsrch = () => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    };
    const killEperm = () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    };

    check(
      isProcessAlive(1234, { platform: 'linux', kill: killNoop, readFile: () => lineWithComm(1234, 'app', 'S') }),
      'linux running process alive'
    );
    check(
      !isProcessAlive(1234, { platform: 'linux', kill: killNoop, readFile: () => lineWithComm(1234, 'app', 'Z') }),
      'linux zombie process dead'
    );
    check(
      !isProcessAlive(1234, { platform: 'linux', kill: killNoop, readFile: () => lineWithComm(1234, 'app', 'X') }),
      'linux X state dead'
    );
    check(
      isProcessAlive(1234, { platform: 'linux', kill: killEperm, readFile: () => lineWithComm(1234, 'app', 'S') }),
      'EPERM running process alive'
    );
    check(
      !isProcessAlive(1234, { platform: 'linux', kill: killEperm, readFile: () => lineWithComm(1234, 'app', 'Z') }),
      'EPERM zombie still dead on linux'
    );
    check(!isProcessAlive(1234, { platform: 'linux', kill: killEsrch, readFile: () => lineWithComm(1234, 'app', 'S') }), 'ESRCH -> dead');
    check(
      isProcessAlive(1234, { platform: 'darwin', kill: killNoop, readFile: () => lineWithComm(1234, 'app', 'Z') }),
      'non-linux EPERM/success ignores proc zombie'
    );
    let killCalls = 0;
    check(
      !isProcessAlive(0, {
        kill: () => {
          killCalls++;
        }
      }),
      'pid 0 dead'
    );
    check(isProcessAlive(-5, { kill: () => { killCalls++; } }) === false, 'negative pid dead');
    eq(killCalls, 0, 'invalid pid never calls kill');
  }

  // -------------------------------------------------------------------------
  // 5. Temp dir allocate / remove / sweep
  // -------------------------------------------------------------------------
  {
    const base = testDir('tmp-base');
    eq(DEFAULT_AGY_TMP_SUBDIR, 'acp-rt-tmp', 'default tmp subdir constant');

    const dir = allocateAgyTempDir(base);
    check(typeof dir === 'string' && dir.length > 0, 'allocated temp dir');
    eq(dirname(dir), join(base, 'acp-rt-tmp'), 'temp dir under base/acp-rt-tmp');
    check(dirname(dir).endsWith('acp-rt-tmp'), 'dir name under correct subdir');
    check(lstatSync(dir).isDirectory(), 'allocated dir exists');
    check(new RegExp(`^p-${process.pid}-[0-9a-f]+$`).test(dir.split(/[\\/]/).pop()), 'dir naming pattern');
    if (process.platform !== 'win32') {
      eq(statSync(dir).mode & 0o777, 0o700, 'allocated temp dir mode 0700');
    }
    const dir2 = allocateAgyTempDir(base);
    check(dir2 !== dir, 'unique temp dirs per allocation');
    await removeAgyTempDir(dir, { attempts: 2, baseDelayMs: 5 });
    check(!existsSync(dir), 'temp dir removed cleanly');
    check(existsSync(dir2), 'other temp dir untouched');
    await removeAgyTempDir(dir2, { attempts: 2, baseDelayMs: 5 });
    await removeAgyTempDir(null, { attempts: 1 });

    // Sweep: dead PID removed, live and current PID preserved.
    const root = join(base, 'acp-rt-tmp');
    mkdirSync(root, { recursive: true });
    const deadDir = join(root, 'p-999999-deadbeef');
    const liveDir = join(root, 'p-12345-livecafe');
    const currentDir = join(root, `p-${process.pid}-current`);
    mkdirSync(deadDir, { recursive: true });
    mkdirSync(liveDir, { recursive: true });
    mkdirSync(currentDir, { recursive: true });
    const removed = await sweepStaleAgyTempDirs(base, {
      isAlive: (pid) => pid === 12345,
      nowMs: Date.now()
    });
    eq(removed, 1, 'sweep removes only dead pid dir');
    check(!existsSync(deadDir), 'dead pid dir removed');
    check(existsSync(liveDir), 'live pid dir preserved');
    check(existsSync(currentDir), 'current process pid dir preserved');

    // Recent unparseable entry skipped by minAgeMs; old unparseable entry removed.
    const recentUnknown = join(root, 'unrelated-recent');
    const oldUnknown = join(root, 'unrelated-old');
    mkdirSync(recentUnknown);
    mkdirSync(oldUnknown);
    const now = Date.now();
    const oldSec = (now - 60_000) / 1000;
    utimesSync(oldUnknown, oldSec, oldSec);
    const removed2 = await sweepStaleAgyTempDirs(base, {
      isAlive: (pid) => pid === 12345,
      minAgeMs: 5000,
      nowMs: now
    });
    eq(removed2, 1, 'sweep removes old unparseable dir only');
    check(existsSync(recentUnknown), 'recent unparseable dir preserved');
    check(!existsSync(oldUnknown), 'old unparseable dir removed');

    // Missing root never throws and returns 0.
    eq(await sweepStaleAgyTempDirs(join(tmpBase, 'no-such-base')), 0, 'missing root sweep -> 0');
  }

  // -------------------------------------------------------------------------
  // 6. parseStoredAgySignIn
  // -------------------------------------------------------------------------
  {
    const NOW = 1_800_000_000_000;
    const MIN = 60_000;
    eq(AGY_SIGNIN_NEAR_EXPIRY_MS, 2 * MIN, 'near expiry threshold');
    eq(AGY_SIGNIN_RENEW_DUE_MS, 15 * MIN, 'renew due threshold');
    eq(AGY_SIGNIN_CACHE_TTL_MS, 30_000, 'cache TTL');

    const freshToken = tokenJson({
      access: 'ACCESS_SECRET_X',
      refresh: 'REFRESH_SECRET_Y',
      expiry: new Date(NOW + 60 * MIN).toISOString()
    });
    const parsed = parseStoredAgySignIn(freshToken, { nowMs: NOW, unified: true });
    eq(parsed.state, 'present', 'plain JSON token present');
    check(/^[0-9a-f]{32}$/.test(parsed.fp), 'fp is 32-char hex');
    eq(parsed.fp, createHash('sha256').update(freshToken.trim()).digest('hex').slice(0, 32), 'fp matches sha256 trimmed raw');
    eq(parsed.canRenew, true, 'refresh token present -> canRenew');
    eq(parsed.expiresAt, Date.parse(new Date(NOW + 60 * MIN).toISOString()), 'expiresAt parsed');
    eq(parsed.expired, false, 'fresh not expired');
    eq(parsed.nearExpiry, false, 'fresh not near expiry');
    eq(parsed.renewDue, false, 'fresh not renew due');
    eq(parsed.unified, true, 'unified flag propagated');
    const serialized = JSON.stringify(parsed);
    check(!serialized.includes('ACCESS_SECRET_X'), 'raw access token not exposed');
    check(!serialized.includes('REFRESH_SECRET_Y'), 'raw refresh token not exposed');

    // go-keyring-base64 prefix.
    const b64 = `go-keyring-base64:${Buffer.from(freshToken, 'utf8').toString('base64')}`;
    const parsedB64 = parseStoredAgySignIn(b64, { nowMs: NOW });
    eq(parsedB64.state, 'present', 'go-keyring-base64 decodes');
    eq(parsedB64.fp, createHash('sha256').update(b64).digest('hex').slice(0, 32), 'fp over raw prefixed payload');
    check(!JSON.stringify(parsedB64).includes('ACCESS_SECRET_X'), 'base64 token not exposed');

    // go-keyring-encoded hex prefix.
    const hex = `go-keyring-encoded:${Buffer.from(freshToken, 'utf8').toString('hex')}`;
    const parsedHex = parseStoredAgySignIn(hex, { nowMs: NOW });
    eq(parsedHex.state, 'present', 'go-keyring-encoded decodes');

    // Go zero time means non-expiring.
    const zeroTime = parseStoredAgySignIn(
      tokenJson({ expiry: '0001-01-01T00:00:00Z' }),
      { nowMs: NOW }
    );
    eq(zeroTime.state, 'present', 'zero time token present');
    eq(zeroTime.expiresAt, 0, 'Go zero time normalized to 0');
    eq(zeroTime.expired, false, 'zero time not expired');
    eq(zeroTime.nearExpiry, false, 'zero time not near expiry');
    eq(zeroTime.renewDue, false, 'zero time not renew due');

    // Expired with and without refresh_token.
    const expiredNoRefresh = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW - 5 * MIN).toISOString(), refresh: undefined }),
      { nowMs: NOW }
    );
    eq(expiredNoRefresh.state, 'present', 'expired no-refresh present');
    eq(expiredNoRefresh.canRenew, false, 'no refresh_token -> canRenew false');
    eq(expiredNoRefresh.expired, true, 'past expiry -> expired');
    eq(expiredNoRefresh.nearExpiry, true, 'expired is near expiry');
    eq(expiredNoRefresh.renewDue, true, 'expired is renew due');

    const expiredWithRefresh = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW - 5 * MIN).toISOString(), refresh: 'r' }),
      { nowMs: NOW }
    );
    eq(expiredWithRefresh.canRenew, true, 'refresh_token -> canRenew true');
    eq(expiredWithRefresh.expired, true, 'expired with refresh still expired');

    // nearExpiry <=2m vs renewDue <=15m vs fresh >15m.
    const near = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW + 90_000).toISOString(), refresh: 'r' }),
      { nowMs: NOW }
    );
    eq(near.nearExpiry, true, '90s remaining -> nearExpiry');
    eq(near.renewDue, true, '90s remaining -> renewDue');
    eq(near.expired, false, '90s remaining -> not expired');

    const renewOnly = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW + 10 * MIN).toISOString(), refresh: 'r' }),
      { nowMs: NOW }
    );
    eq(renewOnly.nearExpiry, false, '10m remaining -> not nearExpiry');
    eq(renewOnly.renewDue, true, '10m remaining -> renewDue');

    const far = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW + 30 * MIN).toISOString(), refresh: 'r' }),
      { nowMs: NOW }
    );
    eq(far.nearExpiry, false, '30m remaining -> not nearExpiry');
    eq(far.renewDue, false, '30m remaining -> not renewDue');

    // API key auth -> unknown regardless of token.
    eq(parseStoredAgySignIn(JSON.stringify({ api_key: 'AIza-secret', token: { access_token: 'a' } }), { nowMs: NOW }), { state: 'unknown' }, 'api_key -> unknown');

    // Empty token / missing token / corrupt JSON / non-object.
    eq(parseStoredAgySignIn(JSON.stringify({ token: {} }), { nowMs: NOW }), { state: 'missing' }, 'empty token -> missing');
    eq(parseStoredAgySignIn(JSON.stringify({ token: { expiry: '2030-01-01T00:00:00Z' } }), { nowMs: NOW }), { state: 'missing' }, 'token without access/refresh -> missing');
    eq(parseStoredAgySignIn('{corrupt', { nowMs: NOW }), { state: 'unknown' }, 'corrupt JSON -> unknown');
    eq(parseStoredAgySignIn(JSON.stringify({}), { nowMs: NOW }), { state: 'unknown' }, 'missing token field -> unknown');
    eq(parseStoredAgySignIn('[]', { nowMs: NOW }), { state: 'unknown' }, 'array JSON -> unknown');
    eq(parseStoredAgySignIn('null', { nowMs: NOW }), { state: 'unknown' }, 'null JSON -> unknown');
    eq(parseStoredAgySignIn('"str"', { nowMs: NOW }), { state: 'unknown' }, 'string JSON -> unknown');
  }

  // -------------------------------------------------------------------------
  // 7. readStoredAgySignIn
  // -------------------------------------------------------------------------
  {
    clearStoredSignInCache();
    const NOW = 1_800_000_000_000;
    const freshA = tokenJson({ access: 'ACCESS_A', refresh: 'REFRESH_A', expiry: new Date(NOW + 60 * 60 * 1000).toISOString() });
    const freshB = tokenJson({ access: 'ACCESS_B', refresh: 'REFRESH_B', expiry: new Date(NOW + 60 * 60 * 1000).toISOString() });

    // Normal token vs unified-session flag precedence.
    const agy = testDir('read-agy');
    const home = testDir('read-home');
    writeText(join(agy, 'antigravity-oauth-token'), freshA);
    writeText(join(agy, 'antigravity-oauth-token-unified'), freshB);

    const normal = await readStoredAgySignIn({
      agyDataDir: agy,
      homeDir: home,
      platform: 'linux',
      nowMs: NOW,
      fresh: true
    });
    eq(normal.state, 'present', 'file token read');
    eq(normal.unified, false, 'normal token preferred without unified-session flag');
    eq(normal.fp, createHash('sha256').update(freshA).digest('hex').slice(0, 32), 'normal token fp');

    // Cache hit returns previous value even after file changes.
    const cachedToken = tokenJson({ access: 'ACCESS_CACHED', refresh: 'R', expiry: new Date(NOW + 2 * 60 * 60 * 1000).toISOString() });
    writeText(join(agy, 'antigravity-oauth-token'), cachedToken);
    const cached = await readStoredAgySignIn({
      agyDataDir: agy,
      homeDir: home,
      platform: 'linux',
      nowMs: NOW
    });
    eq(cached.fp, normal.fp, '30s cache hit returns cached result');
    const fresh = await readStoredAgySignIn({
      agyDataDir: agy,
      homeDir: home,
      platform: 'linux',
      nowMs: NOW,
      fresh: true
    });
    eq(fresh.fp, createHash('sha256').update(cachedToken).digest('hex').slice(0, 32), 'fresh:true bypasses cache');

    // Unified-session flag in agy data dir prefers unified token.
    writeText(join(agy, 'antigravity-oauth-token-unified-session'), 'flag');
    const unified = await readStoredAgySignIn({
      agyDataDir: agy,
      homeDir: home,
      platform: 'linux',
      nowMs: NOW,
      fresh: true
    });
    eq(unified.state, 'present', 'unified file token read');
    eq(unified.unified, true, 'unified-session flag selects unified token first');
    eq(unified.fp, createHash('sha256').update(freshB).digest('hex').slice(0, 32), 'unified token fp');

    // --- darwin keyring fallback mocks ---
    clearStoredSignInCache();
    const darwinHome = testDir('darwin-home');
    const darwinAgy = testDir('darwin-agy'); // no token files

    const keyringToken = tokenJson({ access: 'KEYRING_ACCESS', refresh: 'KEYRING_REFRESH', expiry: new Date(NOW + 60 * 60 * 1000).toISOString() });
    const seenCalls = [];
    const darwinOk = await readStoredAgySignIn({
      agyDataDir: darwinAgy,
      homeDir: darwinHome,
      platform: 'darwin',
      nowMs: NOW,
      fresh: true,
      execFileFn: async (file, args) => {
        seenCalls.push({ file, args });
        if (args.includes('antigravity')) return { code: 0, stdout: keyringToken };
        return { code: 44, stdout: '' };
      }
    });
    eq(darwinOk.state, 'present', 'darwin security exit 0 parses token');
    eq(darwinOk.unified, false, 'darwin default account unified false');
    eq(seenCalls[0].file, '/usr/bin/security', 'darwin uses /usr/bin/security');
    check(seenCalls[0].args.join(' ').includes('-s gemini'), 'darwin security service gemini');
    check(seenCalls[0].args.includes('-w'), 'darwin security -w');

    const darwinMissing = await readStoredAgySignIn({
      agyDataDir: darwinAgy,
      homeDir: darwinHome,
      platform: 'darwin',
      nowMs: NOW,
      fresh: true,
      execFileFn: async () => ({ code: 44, stdout: '' })
    });
    eq(darwinMissing, { state: 'missing' }, 'darwin all exit 44 -> missing');

    const darwinUnknown = await readStoredAgySignIn({
      agyDataDir: darwinAgy,
      homeDir: darwinHome,
      platform: 'darwin',
      nowMs: NOW,
      fresh: true,
      execFileFn: async () => ({ code: 1, stdout: '' })
    });
    eq(darwinUnknown, { state: 'unknown' }, 'darwin exit 1 -> unknown');

    const darwinThrow = await readStoredAgySignIn({
      agyDataDir: darwinAgy,
      homeDir: darwinHome,
      platform: 'darwin',
      nowMs: NOW,
      fresh: true,
      execFileFn: async () => {
        throw new Error('timeout');
      }
    });
    eq(darwinThrow, { state: 'unknown' }, 'darwin timeout/throw -> unknown');

    // Unified flag selects antigravity-unified first on darwin.
    writeText(join(darwinHome, '.gemini', 'antigravity-unified-session'), 'flag');
    const darwinUnified = await readStoredAgySignIn({
      agyDataDir: darwinAgy,
      homeDir: darwinHome,
      platform: 'darwin',
      nowMs: NOW,
      fresh: true,
      execFileFn: async (file, args) => {
        if (args[args.indexOf('-a') + 1] === 'antigravity-unified') return { code: 0, stdout: keyringToken };
        return { code: 44, stdout: '' };
      }
    });
    eq(darwinUnified.state, 'present', 'darwin unified account parsed');
    eq(darwinUnified.unified, true, 'darwin unified flag propagated');

    // --- win32 keyring fallback mocks ---
    clearStoredSignInCache();
    const winHome = testDir('win-home');
    const winAgy = testDir('win-agy');
    const winCalls = [];
    const winOk = await readStoredAgySignIn({
      agyDataDir: winAgy,
      homeDir: winHome,
      platform: 'win32',
      nowMs: NOW,
      fresh: true,
      execFileFn: async (file, args) => {
        winCalls.push({ file, args });
        return { code: 0, stdout: keyringToken };
      }
    });
    eq(winOk.state, 'present', 'win32 powershell exit 0 parses token');
    eq(winCalls[0].file, 'powershell.exe', 'win32 uses powershell.exe');
    check(winCalls[0].args.includes('-NoProfile') && winCalls[0].args.includes('-NonInteractive'), 'win32 powershell flags');
    const script = winCalls[0].args[winCalls[0].args.indexOf('-Command') + 1];
    check(script.includes('CredReadW') || script.includes('CredRead'), 'win32 script uses CredRead');
    check(script.includes('gemini:antigravity'), 'win32 script targets gemini:account');
    check(script.includes('advapi32.dll'), 'win32 script uses advapi32.dll');

    const winMissing = await readStoredAgySignIn({
      agyDataDir: winAgy,
      homeDir: winHome,
      platform: 'win32',
      nowMs: NOW,
      fresh: true,
      execFileFn: async () => ({ code: 44, stdout: '' })
    });
    eq(winMissing, { state: 'missing' }, 'win32 all exit 44 -> missing');

    const winError = await readStoredAgySignIn({
      agyDataDir: winAgy,
      homeDir: winHome,
      platform: 'win32',
      nowMs: NOW,
      fresh: true,
      execFileFn: async () => ({ code: 1, stdout: '' })
    });
    eq(winError, { state: 'unknown' }, 'win32 error exit -> unknown');

    const winThrow = await readStoredAgySignIn({
      agyDataDir: winAgy,
      homeDir: winHome,
      platform: 'win32',
      nowMs: NOW,
      fresh: true,
      execFileFn: async () => {
        throw new Error('spawn failed');
      }
    });
    eq(winThrow, { state: 'unknown' }, 'win32 spawn failure -> unknown');

    // Linux/other with no file -> unknown (never falsely missing).
    clearStoredSignInCache();
    const linuxHome = testDir('linux-home');
    const linuxAgy = testDir('linux-agy');
    const linuxNoFile = await readStoredAgySignIn({
      agyDataDir: linuxAgy,
      homeDir: linuxHome,
      platform: 'linux',
      nowMs: NOW,
      fresh: true
    });
    eq(linuxNoFile, { state: 'unknown' }, 'linux no token file -> unknown');
  }

  // -------------------------------------------------------------------------
  // 8. Dead sign-in tracking + background quota verdicts
  // -------------------------------------------------------------------------
  {
    const NOW = 1_800_000_000_000;
    clearDeadAgySignIns();

    const presentFresh = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW + 60 * 60 * 1000).toISOString(), refresh: 'r' }),
      { nowMs: NOW }
    );
    eq(presentFresh.state, 'present', 'fixture present');
    eq(evaluateBackgroundQuotaSignIn(presentFresh), { action: 'allow' }, 'fresh sign-in allowed');

    eq(
      evaluateBackgroundQuotaSignIn({ state: 'missing' }),
      { action: 'skip_expired', reason: 'no_stored_signin' },
      'missing -> skip_expired no_stored_signin'
    );
    eq(evaluateBackgroundQuotaSignIn({ state: 'unknown' }), { action: 'allow' }, 'unknown -> allow fail-open');

    markAgySignInDead(presentFresh.fp);
    check(isAgySignInDead(presentFresh), 'isAgySignInDead accepts object');
    check(isAgySignInDead(presentFresh.fp), 'isAgySignInDead accepts fp string');
    check(!isAgySignInDead(null) && !isAgySignInDead(undefined), 'isAgySignInDead handles nullish');
    eq(
      evaluateBackgroundQuotaSignIn(presentFresh),
      { action: 'skip_expired', reason: 'dead_signin' },
      'dead fp -> skip_expired dead_signin'
    );
    clearDeadAgySignIns();
    check(!isAgySignInDead(presentFresh), 'clearDeadAgySignIns clears');

    const expiredNoRefresh = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW - 60_000).toISOString(), refresh: undefined }),
      { nowMs: NOW }
    );
    eq(
      evaluateBackgroundQuotaSignIn(expiredNoRefresh),
      { action: 'skip_expired', reason: 'expired_no_refresh' },
      'expired without refresh -> skip_expired expired_no_refresh'
    );

    const expiredWithRefresh = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW - 60_000).toISOString(), refresh: 'r' }),
      { nowMs: NOW }
    );
    eq(
      evaluateBackgroundQuotaSignIn(expiredWithRefresh),
      { action: 'defer_renewal', reason: 'near_expiry_renewal' },
      'expired with refresh -> defer_renewal'
    );

    const nearExpiry = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW + 60_000).toISOString(), refresh: 'r' }),
      { nowMs: NOW }
    );
    eq(
      evaluateBackgroundQuotaSignIn(nearExpiry),
      { action: 'defer_renewal', reason: 'near_expiry_renewal' },
      '<=2m remaining -> defer_renewal near_expiry_renewal'
    );

    const renewOnly = parseStoredAgySignIn(
      tokenJson({ expiry: new Date(NOW + 10 * 60_000).toISOString(), refresh: 'r' }),
      { nowMs: NOW }
    );
    eq(evaluateBackgroundQuotaSignIn(renewOnly), { action: 'allow' }, 'renewDue but not nearExpiry -> allow');

    markAgySignInDead(null);
    markAgySignInDead(undefined);
    markAgySignInDead('');
    check(!isAgySignInDead(''), 'empty fp not marked dead');

    clearStoredSignInCache();
    clearDeadAgySignIns();
  }

  console.log(`acpRuntimeDirs.selfcheck: ${assertions} assertions passed`);
} finally {
  clearStoredSignInCache();
  clearDeadAgySignIns();
  rmSync(tmpBase, { recursive: true, force: true });
}
