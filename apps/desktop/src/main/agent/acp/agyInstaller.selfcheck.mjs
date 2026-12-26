// Gate: cross-platform Antigravity (agy) auto-installer — URL allowlist, SHA-512
// verification, tar.gz/raw installs, upgrade, single-flight, and zero-request reuse.
// run: node --import tsx apps/desktop/src/main/agent/acp/agyInstaller.selfcheck.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { resolveAgyBinary, ensureAgyInstalled, parseAgyVersionOutput, resolveAgyPlatformKey, isAllowedAgyDownloadUrl, managedAgyBinaryPath } from './agyInstaller.js';

let total = 0;
let passed = 0;

async function runTest(name, fn) {
  total++;
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error(`❌ ${name} failed: ${err.message}\n${err.stack}`);
    throw err;
  }
}

async function runBinaryVersion(binaryPath) {
  const { stdout } = await new Promise((resolve, reject) => {
    const proc = spawn(binaryPath, ['--version']);
    let stdout = '';
    proc.stdout.on('data', (chunk) => (stdout += chunk.toString()));
    proc.on('close', (code) => (code === 0 ? resolve({ stdout }) : reject(new Error(`exit ${code}`))));
    proc.on('error', reject);
  });
  return parseAgyVersionOutput(stdout);
}

// Test 1: parseAgyVersionOutput
await runTest('parseAgyVersionOutput', async () => {
  assert.equal(parseAgyVersionOutput('1.5.30\n'), '1.5.30');
  assert.equal(parseAgyVersionOutput('agy v1.5.19\n'), '1.5.19');
  assert.equal(parseAgyVersionOutput('I0101 12:00:00.000 ...\n1.5.30\n'), '1.5.30');
  assert.equal(parseAgyVersionOutput('Invalid output'), null);
});

// Test 2: resolveAgyPlatformKey
await runTest('resolveAgyPlatformKey', async () => {
  assert.equal(resolveAgyPlatformKey('darwin', 'arm64'), 'darwin_arm64');
  assert.equal(resolveAgyPlatformKey('darwin', 'x64'), 'darwin_amd64');
  assert.equal(resolveAgyPlatformKey('win32', 'x64'), 'windows_amd64');
  assert.equal(resolveAgyPlatformKey('linux', 'x64', true), 'linux_amd64_musl');
  assert.throws(() => resolveAgyPlatformKey('freebsd', 'x64'), /Unsupported platform/);
});

// Test 3: isAllowedAgyDownloadUrl
await runTest('isAllowedAgyDownloadUrl', async () => {
  const baseUrl = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';
  assert.ok(isAllowedAgyDownloadUrl('https://storage.googleapis.com/path', baseUrl));
  assert.ok(isAllowedAgyDownloadUrl(`${baseUrl}/manifests/darwin_arm64.json`, baseUrl));
  assert.ok(isAllowedAgyDownloadUrl('http://127.0.0.1:8080/path', 'http://127.0.0.1:8080'));
  assert.ok(!isAllowedAgyDownloadUrl('http://evil.com/path', baseUrl));
  assert.ok(!isAllowedAgyDownloadUrl('ftp://storage.googleapis.com/path', baseUrl));
  assert.ok(!isAllowedAgyDownloadUrl('http://storage.googleapis.com/path', baseUrl));
});

// Test 4: Mock server for tar.gz download
await runTest('ensureAgyInstalled tar.gz', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const srcDir = await mkdtemp(join(tmpdir(), 'agy-src-'));
  const mockVersion = '1.5.30';
  const binContent = `#!/bin/sh\necho ${mockVersion}`;
  await writeFile(join(srcDir, 'antigravity'), binContent, { mode: 0o755 });
  execFileSync('tar', ['-czf', join(srcDir, 'mock.tar.gz'), '-C', srcDir, 'antigravity']);
  const archive = await readFile(join(srcDir, 'mock.tar.gz'));
  const sha512 = createHash('sha512').update(archive).digest('hex');
  assert.equal(sha512.length, 128);

  let baseUrl = '';
  const server = createServer((req, res) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(JSON.stringify({ version: mockVersion, url: `${baseUrl}/mock.tar.gz`, sha512 }));
    } else if (req.url === '/mock.tar.gz') {
      res.end(archive);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const stages = [];
    const resolution = await ensureAgyInstalled({
      dataRoot,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      manifestBaseUrl: baseUrl,
      onProgress: (stage) => stages.push(stage),
    });

    assert.equal(resolution.source, 'managed');
    assert.equal(resolution.version, mockVersion);
    assert.ok(stages.includes('downloading'));
    assert.ok(stages.includes('extracting'));
    assert.ok(existsSync(managedAgyBinaryPath(dataRoot, 'darwin')));
    assert.equal(await runBinaryVersion(managedAgyBinaryPath(dataRoot, 'darwin')), mockVersion);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(srcDir, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 5: Raw binary download
await runTest('ensureAgyInstalled raw binary', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const mockVersion = '1.5.30';
  const binContent = `#!/bin/sh\necho ${mockVersion}`;
  const sha512 = createHash('sha512').update(binContent).digest('hex');
  assert.equal(sha512.length, 128);

  let baseUrl = '';
  const server = createServer((req, res) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(JSON.stringify({ version: mockVersion, url: `${baseUrl}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end(binContent);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await ensureAgyInstalled({
      dataRoot,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      manifestBaseUrl: baseUrl,
    });
    const binaryPath = managedAgyBinaryPath(dataRoot, 'darwin');
    assert.ok(existsSync(binaryPath));
    assert.equal(await runBinaryVersion(binaryPath), mockVersion);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 6: SHA-512 mismatch
await runTest('SHA-512 mismatch', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const expectedContent = '#!/bin/sh\necho 1.5.30';
  const sha512 = createHash('sha512').update(expectedContent).digest('hex');
  assert.equal(sha512.length, 128);

  let baseUrl = '';
  const server = createServer((req, res) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end('corrupted');
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await assert.rejects(
      ensureAgyInstalled({
        dataRoot,
        platform: 'darwin',
        arch: 'arm64',
        env: { PATH: '' },
        manifestBaseUrl: baseUrl,
      }),
      /SHA-512 mismatch/,
    );
    assert.ok(!existsSync(managedAgyBinaryPath(dataRoot, 'darwin')));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 7: Upgrade outdated binary
await runTest('Upgrade outdated binary', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
  await mkdir(join(dataRoot, 'bin'), { recursive: true });
  await writeFile(managedPath, '#!/bin/sh\necho 1.5.18', { mode: 0o755 });

  const binContent = '#!/bin/sh\necho 1.5.30';
  const sha512 = createHash('sha512').update(binContent).digest('hex');
  assert.equal(sha512.length, 128);

  let baseUrl = '';
  const server = createServer((req, res) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end(binContent);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const resolution = await ensureAgyInstalled({
      dataRoot,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      manifestBaseUrl: baseUrl,
    });
    assert.equal(resolution.version, '1.5.30');
    assert.equal(await runBinaryVersion(managedPath), '1.5.30');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 8: Single-flight concurrency
await runTest('Single-flight concurrency', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const binContent = '#!/bin/sh\necho 1.5.30';
  const sha512 = createHash('sha512').update(binContent).digest('hex');
  assert.equal(sha512.length, 128);

  let requestCount = 0;
  let baseUrl = '';
  const server = createServer((req, res) => {
    requestCount++;
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end(binContent);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const promises = [];
    for (let i = 0; i < 3; i++) {
      promises.push(
        ensureAgyInstalled({
          dataRoot,
          platform: 'darwin',
          arch: 'arm64',
          env: { PATH: '' },
          manifestBaseUrl: baseUrl,
        }),
      );
    }
    await Promise.all(promises);
    assert.equal(requestCount, 2); // manifest + binary
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 9: Reuse existing valid binary with zero HTTP requests
await runTest('Reuse existing valid binary', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
  await mkdir(join(dataRoot, 'bin'), { recursive: true });
  await writeFile(managedPath, '#!/bin/sh\necho 1.5.30', { mode: 0o755 });

  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount++;
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const resolution = await ensureAgyInstalled({
      dataRoot,
      minVersion: '1.5.0',
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      manifestBaseUrl: baseUrl,
    });
    assert.equal(resolution.source, 'managed');
    assert.equal(resolution.version, '1.5.30');
    assert.equal(requestCount, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  }
});

function makeFakeVersionSpawn(version, captured) {
  return (cmd, args, opts) => {
    captured.push({ cmd, args: args ? [...args] : [], env: opts?.env });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    setTimeout(() => {
      proc.stdout.emit('data', Buffer.from(`agy ${version}\n`));
      proc.emit('close', 0);
    }, 0);
    return proc;
  };
}

// Test 10: resolveAgyBinary --version defaults AGY_CLI_DISABLE_AUTO_UPDATE=true
await runTest('resolveAgyBinary --version disables agy auto-updater by default', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const binaryPath = join(dataRoot, 'agy');
  await writeFile(binaryPath, '#!/bin/sh\necho 1.5.30\n', { mode: 0o755 });
  const originalDisable = process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
  delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
  try {
    const captured = [];
    const resolution = await resolveAgyBinary({
      dataRoot,
      agyPath: binaryPath,
      minVersion: '1.5.0',
      platform: 'linux',
      env: { PATH: '' },
      spawnFn: makeFakeVersionSpawn('1.5.30', captured),
    });
    assert.equal(resolution.path, binaryPath);
    const versionCall = captured.find((c) => c.args[0] === '--version');
    assert.ok(versionCall, 'expected --version spawn');
    assert.equal(versionCall.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  } finally {
    if (originalDisable === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = originalDisable;
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 11: resolveAgyBinary honors explicit override env
await runTest('resolveAgyBinary --version honors explicit auto-update override', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const binaryPath = join(dataRoot, 'agy');
  await writeFile(binaryPath, '#!/bin/sh\necho 1.5.30\n', { mode: 0o755 });
  try {
    const captured = [];
    await resolveAgyBinary({
      dataRoot,
      agyPath: binaryPath,
      minVersion: '1.5.0',
      platform: 'linux',
      env: { PATH: '', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' },
      spawnFn: makeFakeVersionSpawn('1.5.30', captured),
    });
    const versionCall = captured.find((c) => c.args[0] === '--version');
    assert.ok(versionCall, 'expected --version spawn');
    assert.equal(versionCall.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'false');
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 12: ensureAgyInstalled post-install --version env default + override
await runTest('ensureAgyInstalled post-install --version env default and override', async () => {
  const mockVersion = '1.5.30';
  const binContent = '#!/bin/sh\necho 1.5.30\n';
  const sha512 = createHash('sha512').update(binContent).digest('hex');
  let baseUrl = '';
  const server = createServer((req, res) => {
    if (req.url === '/manifests/linux_amd64.json') {
      res.end(JSON.stringify({ version: mockVersion, url: `${baseUrl}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end(binContent);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalDisable = process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
  const roots = [];
  try {
    for (const scenario of [
      { label: 'default', env: { PATH: '' }, expected: 'true', envOverride: undefined },
      { label: 'override', env: { PATH: '', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }, expected: 'false', envOverride: 'false' },
    ]) {
      if (scenario.envOverride === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
      else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = scenario.envOverride;
      const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
      roots.push(dataRoot);
      const captured = [];
      const destPath = managedAgyBinaryPath(dataRoot, 'linux');
      const resolution = await ensureAgyInstalled({
        dataRoot,
        platform: 'linux',
        arch: 'x64',
        env: scenario.env,
        manifestBaseUrl: baseUrl,
        spawnFn: makeFakeVersionSpawn(mockVersion, captured),
      });
      assert.equal(resolution.source, 'managed', scenario.label);
      const postInstall = captured.find((c) => c.cmd === destPath && c.args[0] === '--version');
      assert.ok(postInstall, `${scenario.label}: expected post-install --version spawn at ${destPath}`);
      assert.equal(postInstall.env?.AGY_CLI_DISABLE_AUTO_UPDATE, scenario.expected, scenario.label);
    }
  } finally {
    if (originalDisable === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = originalDisable;
    await new Promise((resolve) => server.close(resolve));
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${total - passed} failed`);
if (passed < 9 || total !== passed) process.exit(1);
