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
import {
  resolveAgyBinary,
  ensureAgyInstalled,
  parseAgyVersionOutput,
  resolveAgyPlatformKey,
  isAllowedAgyDownloadUrl,
  managedAgyBinaryPath,
  readManagedAgyVersion,
  updateManagedAgy,
  startManagedAgyUpdater,
  stopManagedAgyUpdater,
  freshenAgyBinary,
} from './agyInstaller.js';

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
      const postInstall = captured.find((c) => typeof c.cmd === 'string' && c.cmd.startsWith(`${destPath}.new.`) && c.args[0] === '--version');
      assert.ok(postInstall, `${scenario.label}: expected post-install --version spawn at temp path for ${destPath}`);
      assert.equal(postInstall.env?.AGY_CLI_DISABLE_AUTO_UPDATE, scenario.expected, scenario.label);
    }
  } finally {
    if (originalDisable === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = originalDisable;
    await new Promise((resolve) => server.close(resolve));
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});


function sha512Hex(content) {
  return createHash('sha512').update(content).digest('hex');
}

async function startMockServer(handler) {
  let baseUrl = '';
  const server = createServer((req, res) => handler(req, res, () => baseUrl));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    getBaseUrl: () => baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

// Test 13: ensureAgyInstalled writes .version sidecar
await runTest('ensureAgyInstalled writes .version sidecar', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const binContent = '#!/bin/sh\necho 1.5.30\n';
  const sha512 = sha512Hex(binContent);
  const mock = await startMockServer((req, res, baseUrl) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl()}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end(binContent);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  try {
    const resolution = await ensureAgyInstalled({
      dataRoot,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      manifestBaseUrl: mock.getBaseUrl(),
    });
    const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
    assert.equal(resolution.source, 'managed');
    assert.equal(await readManagedAgyVersion(managedPath), '1.5.30');
    assert.equal(await readFile(`${managedPath}.version`, 'utf8'), '1.5.30\n');
  } finally {
    await mock.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 14: failed new binary never overwrites existing working managed binary
await runTest('ensureAgyInstalled preserves existing binary on verification failure or SHA mismatch', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
  await mkdir(join(dataRoot, 'bin'), { recursive: true });
  await writeFile(managedPath, '#!/bin/sh\necho 1.5.18\n', { mode: 0o755 });

  const badBody = '#!/bin/sh\nexit 1\n';
  const badSha = sha512Hex(badBody);
  const goodBody = '#!/bin/sh\necho 1.5.30\n';
  const goodSha = sha512Hex(goodBody);
  let mode = 'bad-version';
  const mock = await startMockServer((req, res, baseUrl) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(
        JSON.stringify({
          version: '1.5.30',
          url: `${baseUrl()}/binary`,
          sha512: mode === 'sha-mismatch' ? goodSha : badSha,
        }),
      );
    } else if (req.url === '/binary') {
      res.end(mode === 'sha-mismatch' ? 'corrupted' : badBody);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  try {
    await assert.rejects(
      ensureAgyInstalled({
        dataRoot,
        minVersion: '1.5.19',
        platform: 'darwin',
        arch: 'arm64',
        env: { PATH: '' },
        manifestBaseUrl: mock.getBaseUrl(),
      }),
      /Version check failed|Installed binary version/,
    );
    assert.equal(await runBinaryVersion(managedPath), '1.5.18');
    assert.equal(await readManagedAgyVersion(managedPath), null);

    mode = 'sha-mismatch';
    await assert.rejects(
      ensureAgyInstalled({
        dataRoot,
        minVersion: '1.5.19',
        platform: 'darwin',
        arch: 'arm64',
        env: { PATH: '' },
        manifestBaseUrl: mock.getBaseUrl(),
      }),
      /SHA-512 mismatch/,
    );
    assert.equal(await runBinaryVersion(managedPath), '1.5.18');
  } finally {
    await mock.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 15: updateManagedAgy skips when auto-update is explicitly disabled
await runTest('updateManagedAgy skips disabled', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  try {
    for (const value of ['true', '1', 'YES']) {
      const result = await updateManagedAgy({
        dataRoot,
        platform: 'darwin',
        env: { PATH: '', AGY_CLI_DISABLE_AUTO_UPDATE: value },
      });
      assert.deepEqual(result, { status: 'skipped', reason: 'disabled' });
    }
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 16: updateManagedAgy never touches a non-managed active binary
await runTest('updateManagedAgy skips not_managed', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
  await mkdir(join(dataRoot, 'bin'), { recursive: true });
  await writeFile(managedPath, '#!/bin/sh\necho 1.5.30\n', { mode: 0o755 });
  try {
    const result = await updateManagedAgy({
      dataRoot,
      platform: 'darwin',
      env: { PATH: '' },
      activeBinaryPath: '/usr/local/bin/agy',
    });
    assert.deepEqual(result, { status: 'skipped', reason: 'not_managed' });
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 17: updateManagedAgy skips when managed binary is missing
await runTest('updateManagedAgy skips missing_managed', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  try {
    const result = await updateManagedAgy({
      dataRoot,
      platform: 'darwin',
      env: { PATH: '' },
    });
    assert.deepEqual(result, { status: 'skipped', reason: 'missing_managed' });
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 18: updateManagedAgy reports up_to_date without re-downloading
await runTest('updateManagedAgy up_to_date avoids binary download', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
  await mkdir(join(dataRoot, 'bin'), { recursive: true });
  await writeFile(managedPath, '#!/bin/sh\necho 1.5.30\n', { mode: 0o755 });

  const binContent = '#!/bin/sh\necho 1.5.30\n';
  const sha512 = sha512Hex(binContent);
  let manifestRequests = 0;
  let binaryRequests = 0;
  const mock = await startMockServer((req, res, baseUrl) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      manifestRequests++;
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl()}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      binaryRequests++;
      res.end(binContent);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  try {
    const result = await updateManagedAgy({
      dataRoot,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      manifestBaseUrl: mock.getBaseUrl(),
    });
    assert.deepEqual(result, { status: 'up_to_date', version: '1.5.30', path: managedPath });
    assert.equal(manifestRequests, 1);
    assert.equal(binaryRequests, 0);
    assert.equal(await readManagedAgyVersion(managedPath), '1.5.30');
  } finally {
    await mock.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 19: updateManagedAgy replaces binary, updates sidecar, cleans stale .old files
await runTest('updateManagedAgy updates binary and cleans stale .old files', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
  await mkdir(join(dataRoot, 'bin'), { recursive: true });
  await writeFile(managedPath, '#!/bin/sh\necho 1.5.19\n', { mode: 0o755 });
  await writeFile(`${managedPath}.version`, '1.5.19\n', 'utf8');
  const staleOldPath = `${managedPath}.old.1700000000000`;
  await writeFile(staleOldPath, 'old binary');

  const newBody = '#!/bin/sh\necho 1.5.30\n';
  const sha512 = sha512Hex(newBody);
  const mock = await startMockServer((req, res, baseUrl) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl()}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end(newBody);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  try {
    const result = await updateManagedAgy({
      dataRoot,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      manifestBaseUrl: mock.getBaseUrl(),
    });
    assert.deepEqual(result, {
      status: 'updated',
      fromVersion: '1.5.19',
      toVersion: '1.5.30',
      path: managedPath,
    });
    assert.equal(await runBinaryVersion(managedPath), '1.5.30');
    assert.equal(await readManagedAgyVersion(managedPath), '1.5.30');
    assert.ok(!existsSync(staleOldPath));
    const entries = await readFile(join(dataRoot, 'bin', 'agy'), 'utf8');
    assert.ok(entries.includes('1.5.30'));
  } finally {
    await mock.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 20: updateManagedAgy failures leave existing working binary untouched
await runTest('updateManagedAgy failures leave existing binary untouched', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
  await mkdir(join(dataRoot, 'bin'), { recursive: true });
  await writeFile(managedPath, '#!/bin/sh\necho 1.5.19\n', { mode: 0o755 });
  await writeFile(`${managedPath}.version`, '1.5.19\n', 'utf8');

  const badBody = '#!/bin/sh\nexit 1\n';
  const badSha = sha512Hex(badBody);
  const goodBody = '#!/bin/sh\necho 1.5.30\n';
  const goodSha = sha512Hex(goodBody);
  let mode = 'manifest-error';
  const mock = await startMockServer((req, res, baseUrl) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      if (mode === 'manifest-error') {
        res.statusCode = 500;
        res.end('nope');
        return;
      }
      if (mode === 'sha-mismatch') {
        res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl()}/binary-sha`, sha512: goodSha }));
        return;
      }
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl()}/bad`, sha512: badSha }));
    } else if (req.url === '/binary-sha') {
      res.end('corrupted');
    } else if (req.url === '/bad') {
      res.end(badBody);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  try {
    const opts = {
      dataRoot,
      platform: 'darwin',
      arch: 'arm64',
      env: { PATH: '' },
      manifestBaseUrl: mock.getBaseUrl(),
    };

    let result = await updateManagedAgy(opts);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /Manifest fetch failed/);
    assert.equal(await runBinaryVersion(managedPath), '1.5.19');

    mode = 'sha-mismatch';
    result = await updateManagedAgy(opts);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /SHA-512 mismatch/);
    assert.equal(await runBinaryVersion(managedPath), '1.5.19');

    mode = 'bad-binary';
    result = await updateManagedAgy(opts);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /Version check failed|not valid/);
    assert.equal(await runBinaryVersion(managedPath), '1.5.19');
    assert.equal(await readManagedAgyVersion(managedPath), '1.5.19');
  } finally {
    await mock.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 21: periodic updater fires, is idempotent per path, and stops cleanly
await runTest('startManagedAgyUpdater / stopManagedAgyUpdater lifecycle', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const managedPath = managedAgyBinaryPath(dataRoot, 'darwin');
  await mkdir(join(dataRoot, 'bin'), { recursive: true });
  await writeFile(managedPath, '#!/bin/sh\necho 1.5.30\n', { mode: 0o755 });
  await writeFile(`${managedPath}.version`, '1.5.30\n', 'utf8');
  const binContent = '#!/bin/sh\necho 1.5.30\n';
  const sha512 = sha512Hex(binContent);
  const mock = await startMockServer((req, res, baseUrl) => {
    if (req.url === '/manifests/darwin_arm64.json') {
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl()}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end(binContent);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  const baseOpts = {
    dataRoot,
    platform: 'darwin',
    arch: 'arm64',
    env: { PATH: '' },
    manifestBaseUrl: mock.getBaseUrl(),
    initialDelayMs: 20,
    intervalMs: 30,
  };
  let h1;
  let h2;
  try {
    const results1 = [];
    h1 = startManagedAgyUpdater({ ...baseOpts, onResult: (r) => results1.push(r) });
    await waitFor(() => results1.length >= 1, 1500);
    assert.ok(results1.every((r) => r.status === 'up_to_date'));

    const results2 = [];
    h2 = startManagedAgyUpdater({ ...baseOpts, onResult: (r) => results2.push(r) });
    await waitFor(() => results2.length >= 2, 1500);
    assert.ok(results2.every((r) => r.status === 'up_to_date'));

    await sleep(40);
    const count1 = results1.length;
    await sleep(100);
    assert.equal(results1.length, count1, 'replaced updater must not keep firing');

    h2.stop();
    await sleep(40);
    const count2 = results2.length;
    await sleep(120);
    assert.equal(results2.length, count2, 'stopped updater must not fire again');

    const results3 = [];
    startManagedAgyUpdater({ ...baseOpts, onResult: (r) => results3.push(r) });
    await waitFor(() => results3.length >= 1, 1500);
    stopManagedAgyUpdater();
    await sleep(40);
    const count3 = results3.length;
    await sleep(120);
    assert.equal(results3.length, count3, 'stopManagedAgyUpdater() must stop all handles');
  } finally {
    h1?.stop();
    h2?.stop();
    stopManagedAgyUpdater(dataRoot, 'darwin');
    await mock.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

function makeStatefulSpawn({ initialVersion, updatedVersion, updateExit }) {
  let version = initialVersion;
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args: args ? [...args] : [], opts });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    setTimeout(() => {
      if (args?.[0] === 'update') {
        if (updateExit === 0) version = updatedVersion;
        proc.emit('close', updateExit);
      } else if (args?.[0] === '--version') {
        proc.stdout.emit('data', Buffer.from(`agy ${version}\n`));
        proc.emit('close', 0);
      } else {
        proc.emit('close', 1);
      }
    }, 0);
    return proc;
  };
  return { spawnFn, calls };
}

// Test 22: freshenAgyBinary self-updates outdated system binary
await runTest('freshenAgyBinary upgrades system binary via agy update', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
  const env = { PATH: '' };
  const { spawnFn, calls } = makeStatefulSpawn({
    initialVersion: '1.5.18',
    updatedVersion: '1.5.30',
    updateExit: 0,
  });
  let fetchCalls = 0;
  try {
    const resolution = await freshenAgyBinary(
      { path: '/fake/system/agy', version: '1.5.18', source: 'system' },
      {
        dataRoot,
        minVersion: '1.5.19',
        platform: 'darwin',
        arch: 'arm64',
        env,
        spawnFn,
        updateTimeoutMs: 1234,
        fetchFn: async () => {
          fetchCalls++;
          throw new Error('manifest should not be fetched');
        },
      },
    );
    assert.deepEqual(resolution, { path: '/fake/system/agy', version: '1.5.30', source: 'system' });
    assert.equal(fetchCalls, 0);
    const updateCall = calls.find((c) => c.args[0] === 'update');
    assert.ok(updateCall, 'expected agy update spawn');
    assert.equal(updateCall.cmd, '/fake/system/agy');
    assert.equal(updateCall.opts.windowsHide, true);
    assert.equal(updateCall.opts.timeout, 1234);
    assert.deepEqual(updateCall.opts.env, env);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

// Test 23: freshenAgyBinary falls back to managed install when system update fails or is disabled
await runTest('freshenAgyBinary falls back to managed install', async () => {
  const binContent = '#!/bin/sh\necho 1.5.30\n';
  const sha512 = sha512Hex(binContent);
  const mock = await startMockServer((req, res, baseUrl) => {
    if (req.url === '/manifests/linux_amd64.json') {
      res.end(JSON.stringify({ version: '1.5.30', url: `${baseUrl()}/binary`, sha512 }));
    } else if (req.url === '/binary') {
      res.end(binContent);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  const roots = [];
  try {
    for (const scenario of [
      { label: 'update-fails', env: { PATH: '' }, expectUpdate: true },
      { label: 'disabled', env: { PATH: '', AGY_CLI_DISABLE_AUTO_UPDATE: '1' }, expectUpdate: false },
    ]) {
      const dataRoot = await mkdtemp(join(tmpdir(), 'agy-data-'));
      roots.push(dataRoot);
      const managedPath = managedAgyBinaryPath(dataRoot, 'linux');
      const { spawnFn, calls } = makeStatefulSpawn({
        initialVersion: '1.5.18',
        updatedVersion: '1.5.30',
        updateExit: 1,
      });
      const baseSpawn = spawnFn;
      const wrappedSpawn = (cmd, args, opts) => {
        if (args?.[0] === '--version' && typeof cmd === 'string' && (cmd.includes('.new.') || cmd === managedPath)) {
          const proc = new EventEmitter();
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          proc.kill = () => {};
          calls.push({ cmd, args: [...args], opts });
          setTimeout(() => {
            proc.stdout.emit('data', Buffer.from('agy 1.5.30\n'));
            proc.emit('close', 0);
          }, 0);
          return proc;
        }
        return baseSpawn(cmd, args, opts);
      };
      const resolution = await freshenAgyBinary(
        { path: '/fake/system/agy', version: '1.5.18', source: 'system' },
        {
          dataRoot,
          minVersion: '1.5.19',
          platform: 'linux',
          arch: 'x64',
          env: scenario.env,
          spawnFn: wrappedSpawn,
          manifestBaseUrl: mock.getBaseUrl(),
        },
      );
      assert.equal(resolution.source, 'managed', scenario.label);
      assert.equal(resolution.version, '1.5.30', scenario.label);
      assert.equal(resolution.path, managedPath, scenario.label);
      const updateCalls = calls.filter((c) => c.args[0] === 'update');
      assert.equal(updateCalls.length, scenario.expectUpdate ? 1 : 0, scenario.label);
    }
  } finally {
    await mock.close();
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${total - passed} failed`);
if (passed < 9 || total !== passed) process.exit(1);
