#!/usr/bin/env node
/**
 * mcp/store.selfcheck — run from the repo root:
 *   node --import tsx apps/desktop/src/main/mcp/store.selfcheck.mjs
 *
 * Locks the frozen contract of the MCP server store (`store.ts`):
 *
 *   1. missing file          → []                         (and nothing created)
 *   2. roundtrip             → stdio + http survive write→read verbatim
 *   3. diagnostics           → duplicate id, bad id, bad URL, unknown field,
 *                              wrong version, non-object, malformed JSON each
 *                              throw an ACTIONABLE error naming the file
 *   4. never overwrite       → every failed read leaves the bytes untouched
 *   5. write safety          → 0600, no `.tmp-*` leftovers, no partial file when
 *                              validation fails, atomic rename (old file intact
 *                              on failure), parent dir created, temp created
 *                              with `wx`, failed temp write cleaned up;
 *   6. never enables         → a written `enabled: false` stays false; no
 *                              migration, no secret fields in the document;
 *   7. size                  → a document the reader would refuse (>
 *                              1 MiB) is refused BEFORE any mkdir/write, and a
 *                              near-limit write is always read back.
 */
import fs from 'node:fs'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, symlinkSync, existsSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const { readMcpServers, writeMcpServers, mcpServersPath, MCP_ID_PATTERN, MCP_STORE_VERSION } = await import('./store.ts')

const here = dirname(fileURLToPath(import.meta.url))
const storeSource = readFileSync(join(here, 'store.ts'), 'utf8')

let failed = 0
function check(name, cond, extra) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`)
  }
}

function throwsWith(label, fn, ...needles) {
  try {
    fn()
    check(label, false, 'did not throw')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const missing = needles.filter((needle) => !message.includes(needle))
    check(label, missing.length === 0, missing.length ? `message lacks ${JSON.stringify(missing)}: ${message}` : message)
  }
}

const roots = []
function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-mcp-store-'))
  roots.push(root)
  return root
}

function mcpFile(root) {
  return join(root, 'agent', 'mcp.json')
}

function seed(root, text) {
  mkdirSync(join(root, 'agent'), { recursive: true })
  writeFileSync(mcpFile(root), text, 'utf8')
}

function tmpLeftovers(root) {
  const agent = join(root, 'agent')
  if (!existsSync(agent)) return []
  return readdirSync(agent).filter((name) => name.includes('.tmp-'))
}

try {
  // ── 0. shape of the module ──────────────────────────────────────────────
  check('exports readMcpServers/writeMcpServers', typeof readMcpServers === 'function' && typeof writeMcpServers === 'function')
  check('MCP_STORE_VERSION is 1', MCP_STORE_VERSION === 1, MCP_STORE_VERSION)
  check('id pattern is the frozen slug', MCP_ID_PATTERN.source === '^[a-z0-9]+(?:-[a-z0-9]+)*$', MCP_ID_PATTERN.source)
  check('store.ts imports no electron', !/from\s+['"]electron['"]/.test(storeSource))
  check('store.ts imports no pi-mcp (ESM-only dep stays out of main)', !/pi-mcp/.test(storeSource))
  check('v1 schema has no env/headers/secret fields', !/\benv\s*:/.test(storeSource) && !/\bheaders\s*:/.test(storeSource))

  // ── 1. missing file → [] and never creates it ──────────────────────────
  {
    const root = freshRoot()
    const got = readMcpServers(root)
    check('missing file ⇒ []', Array.isArray(got) && got.length === 0, JSON.stringify(got))
    check('missing file ⇒ nothing written by the read', !existsSync(mcpFile(root)))
    check('missing file ⇒ no agent dir created by the read', !existsSync(join(root, 'agent')))
    check('path helper points at <dataRoot>/agent/mcp.json', mcpServersPath(root) === mcpFile(root), mcpServersPath(root))
  }

  // ── 2. roundtrip: stdio + http ─────────────────────────────────────────
  {
    const root = freshRoot()
    const entries = [
      {
        id: 'gbrain',
        name: 'gbrain search',
        enabled: false,
        transport: 'stdio',
        command: '/usr/bin/node',
        args: ['server.js', '--flag', 'a b'],
        cwd: '/tmp/work',
      },
      { id: 'remote-1', name: 'Remote', enabled: true, transport: 'http', url: 'https://mcp.example.com/mcp?x=1' },
    ]
    writeMcpServers(root, entries)
    check('write creates <dataRoot>/agent/mcp.json', existsSync(mcpFile(root)))
    const raw = readFileSync(mcpFile(root), 'utf8')
    const doc = JSON.parse(raw)
    check('document is { version: 1, servers: [...] }', doc.version === 1 && Array.isArray(doc.servers), raw.slice(0, 120))
    check('document holds no env/headers keys', !("env" in doc.servers[0]) && !("headers" in doc.servers[1]))
    check('http url is canonicalised to the URL href', doc.servers[1].url === 'https://mcp.example.com/mcp?x=1', doc.servers[1].url)

    const back = readMcpServers(root)
    check('roundtrip returns both servers', back.length === 2, JSON.stringify(back))
    check('stdio roundtrip is byte-identical', JSON.stringify(back[0]) === JSON.stringify(entries[0]), JSON.stringify(back[0]))
    check('http roundtrip is byte-identical', JSON.stringify(back[1]) === JSON.stringify(entries[1]), JSON.stringify(back[1]))
    check('enabled:false is preserved (no implicit enable)', back[0].enabled === false)
    check('enabled:true is preserved', back[1].enabled === true)

    // absent optionals stay absent (no `args: undefined` noise in the file)
    check('absent args/cwd are not serialised', !('args' in doc.servers[1]) && !('cwd' in doc.servers[1]))

    // optional-less stdio entry
    writeMcpServers(root, [{ id: 'min-a', name: 'Min', enabled: false, transport: 'stdio', command: 'node' }])
    const min = readMcpServers(root)
    check('minimal stdio entry roundtrips', min.length === 1 && min[0].id === 'min-a' && !('args' in min[0]) && !('cwd' in min[0]))

    // http on localhost / port, and http (not just https)
    writeMcpServers(root, [{ id: 'local', name: 'Local', enabled: false, transport: 'http', url: 'http://127.0.0.1:8080/mcp' }])
    check('http:// URLs are accepted', readMcpServers(root)[0].url === 'http://127.0.0.1:8080/mcp')

    // empty list is a legal document
    writeMcpServers(root, [])
    check('empty list roundtrips as []', JSON.stringify(readMcpServers(root)) === '[]')
  }

  // ── 3. validation: ids ────────────────────────────────────────────────
  {
    const root = freshRoot()
    throwsWith(
      'duplicate ids rejected on write',
      () =>
        writeMcpServers(root, [
          { id: 'dup', name: 'A', enabled: false, transport: 'stdio', command: 'node' },
          { id: 'dup', name: 'B', enabled: false, transport: 'http', url: 'https://a.example' },
        ]),
      'duplicate id',
      '"dup"',
    )
    check('rejected duplicate write leaves no file', !existsSync(mcpFile(root)))

    const badIds = ['', 'Upper', 'has space', 'under_score', 'dot.dot', '-lead', 'trail-', 'a--b', 'x'.repeat(65)]
    for (const id of badIds) {
      let threw = false
      try {
        writeMcpServers(root, [{ id, name: 'N', enabled: false, transport: 'stdio', command: 'node' }])
      } catch {
        threw = true
      }
      check(`invalid id rejected: ${JSON.stringify(id).slice(0, 24)}`, threw)
    }
    check('no file after all invalid-id writes', !existsSync(mcpFile(root)))

    // the boundary: exactly 64 chars is legal
    const id64 = 'a'.repeat(64)
    writeMcpServers(root, [{ id: id64, name: 'N', enabled: false, transport: 'stdio', command: 'node' }])
    check('64-char id accepted', readMcpServers(root)[0].id === id64)

    // duplicate ids in a HAND-EDITED file are rejected on read
    seed(root, JSON.stringify({
      version: 1,
      servers: [
        { id: 'same', name: 'A', enabled: false, transport: 'stdio', command: 'node' },
        { id: 'same', name: 'B', enabled: false, transport: 'http', url: 'https://a.example' },
      ],
    }))
    throwsWith('duplicate ids rejected on read', () => readMcpServers(root), 'duplicate id', 'left untouched')
  }

  // ── 4. validation: URLs ───────────────────────────────────────────────
  {
    const root = freshRoot()
    const badUrls = [
      'ftp://example.com/mcp',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'not a url',
      '/relative/path',
      'https://user:pass@example.com/mcp',
      'https://user@example.com/mcp',
      '//example.com/mcp',
      '',
    ]
    for (const url of badUrls) {
      let message = ''
      try {
        writeMcpServers(root, [{ id: 'u', name: 'U', enabled: false, transport: 'http', url }])
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      check(`invalid url rejected: ${JSON.stringify(url)}`, message.length > 0, message)
    }
    check('no file after invalid-url writes', !existsSync(mcpFile(root)))

    // hand-edited file: same rejection, file untouched
    for (const url of ['ftp://example.com/mcp', 'https://user:pw@example.com/mcp']) {
      const before = JSON.stringify({ version: 1, servers: [{ id: 'u', name: 'U', enabled: false, transport: 'http', url }] })
      seed(root, before)
      throwsWith(`invalid url rejected on read: ${url.slice(0, 26)}`, () => readMcpServers(root), 'left untouched')
      check(`file bytes unchanged after url rejection (${url.slice(0, 16)})`, readFileSync(mcpFile(root), 'utf8') === before)
    }
  }

  // ── 5. malformed input + malformed file: actionable, never overwritten ─
  {
    const root = freshRoot()
    const cases = [
      ['invalid JSON', '{ not json', ['not valid JSON', 'left untouched']],
      ['JSON array', '[]', ['must contain a JSON object', 'left untouched']],
      ['JSON null', 'null', ['must contain a JSON object', 'left untouched']],
      ['missing version', JSON.stringify({ servers: [] }), ['unsupported version', 'left untouched']],
      ['wrong version', JSON.stringify({ version: 2, servers: [] }), ['unsupported version', 'left untouched']],
      [
        'unknown field on entry (plaintext secret)',
        JSON.stringify({ version: 1, servers: [{ id: 'a', name: 'A', enabled: false, transport: 'http', url: 'https://a.example', headers: { Authorization: 'x' } }] }),
        ['left untouched'],
      ],
      [
        'unknown top-level field',
        JSON.stringify({ version: 1, servers: [], extra: true }),
        ['left untouched'],
      ],
      [
        'unknown transport',
        JSON.stringify({ version: 1, servers: [{ id: 'a', name: 'A', enabled: false, transport: 'sse', url: 'https://a.example' }] }),
        ['left untouched'],
      ],
      [
        'missing required command',
        JSON.stringify({ version: 1, servers: [{ id: 'a', name: 'A', enabled: false, transport: 'stdio' }] }),
        ['left untouched'],
      ],
      [
        'enabled is not a boolean',
        JSON.stringify({ version: 1, servers: [{ id: 'a', name: 'A', enabled: 'yes', transport: 'stdio', command: 'node' }] }),
        ['left untouched'],
      ],
      [
        'servers is not an array',
        JSON.stringify({ version: 1, servers: {} }),
        ['left untouched'],
      ],
    ]
    for (const [label, text, needles] of cases) {
      seed(root, text)
      throwsWith(`malformed file rejected: ${label}`, () => readMcpServers(root), ...needles)
      check(`malformed file untouched: ${label}`, readFileSync(mcpFile(root), 'utf8') === text)
    }

    // bound strings: an enormous command / arg list is refused, not loaded
    seed(root, JSON.stringify({ version: 1, servers: [{ id: 'a', name: 'A', enabled: false, transport: 'stdio', command: 'x'.repeat(2000) }] }))
    throwsWith('over-long command rejected', () => readMcpServers(root), 'left untouched')
    seed(root, JSON.stringify({ version: 1, servers: [{ id: 'a', name: 'A', enabled: false, transport: 'stdio', command: 'node', args: Array.from({ length: 200 }, () => 'a') }] }))
    throwsWith('over-long args array rejected', () => readMcpServers(root), 'left untouched')

    // caller-side garbage also throws before any disk touch
    const fresh = freshRoot()
    for (const [label, value] of [
      ['entries not an array', { servers: [] }],
      ['entry is not an object', ['x']],
      ['entry missing id', [{ name: 'A', enabled: false, transport: 'stdio', command: 'node' }]],
      ['unknown entry key', [{ id: 'a', name: 'A', enabled: false, transport: 'stdio', command: 'node', env: { K: 'v' } }]],
    ]) {
      let threw = false
      try {
        writeMcpServers(fresh, value)
      } catch {
        threw = true
      }
      check(`invalid caller input rejected: ${label}`, threw)
    }
    check('invalid caller input wrote nothing', !existsSync(mcpFile(fresh)))
  }

  // ── 6. write safety ───────────────────────────────────────────────────
  {
    const root = freshRoot()
    writeMcpServers(root, [{ id: 'a', name: 'A', enabled: false, transport: 'stdio', command: 'node' }])
    const mode = statSync(mcpFile(root)).mode & 0o777
    check('file mode is 0600', mode === 0o600, mode.toString(8))
    check('no .tmp-* leftovers after a write', tmpLeftovers(root).length === 0, JSON.stringify(tmpLeftovers(root)))

    // a failing write (invalid input) must leave the previous document intact
    const before = readFileSync(mcpFile(root), 'utf8')
    throwsWith(
      'failed write throws',
      () => writeMcpServers(root, [{ id: 'BROKEN ID', name: 'B', enabled: false, transport: 'stdio', command: 'node' }]),
      'invalid server entry',
    )
    check('failed write leaves the old file byte-identical', readFileSync(mcpFile(root), 'utf8') === before)
    check('failed write leaves no .tmp-*', tmpLeftovers(root).length === 0)

    // overwriting an existing file keeps mode 0600 and replaces content
    writeMcpServers(root, [{ id: 'b', name: 'B', enabled: false, transport: 'http', url: 'https://b.example/mcp' }])
    check('rewrite replaces the document', JSON.parse(readFileSync(mcpFile(root), 'utf8')).servers[0].id === 'b')
    check('rewritten file is still 0600', (statSync(mcpFile(root)).mode & 0o777) === 0o600)
    check('rewrite leaves no .tmp-*', tmpLeftovers(root).length === 0)

    // parent dir is created when absent
    const nested = join(freshRoot(), 'deep', 'profile')
    writeMcpServers(nested, [{ id: 'n', name: 'N', enabled: false, transport: 'stdio', command: 'node' }])
    check('missing dataRoot/agent is created on write', existsSync(mcpFile(nested)))

    // the temporary file must live in the SAME directory as the target (rename
    // is only atomic within one filesystem)
    check('atomic write uses a same-dir temp + renameSync', /const tmp = `\$\{target\}\.tmp-/.test(storeSource) && /renameSync\(tmp, target\)/.test(storeSource))
    check(
      'temp file is created exclusively (wx) with mode 0600',
      /writeFileSync\(tmp, data, \{ encoding: 'utf-8', mode: 0o600, flag: 'wx' \}\)/.test(storeSource),
    )

    // a write failure INSIDE the temp write must still clean the temp up: patch
    // fs.writeFileSync so it creates a PARTIAL temp file and then fails (the
    // ENOSPC shape), and inspect the real directory.
    {
      const failRoot = freshRoot()
      writeMcpServers(failRoot, [{ id: 'keep', name: 'K', enabled: false, transport: 'stdio', command: 'node' }])
      const keep = readFileSync(mcpFile(failRoot), 'utf8')
      const original = fs.writeFileSync
      fs.writeFileSync = (target, data, options) => {
        original(target, String(data).slice(0, 16), options)
        throw Object.assign(new Error('simulated ENOSPC'), { code: 'ENOSPC' })
      }
      syncBuiltinESMExports()
      let message = ''
      try {
        writeMcpServers(failRoot, [{ id: 'next', name: 'N', enabled: false, transport: 'stdio', command: 'node' }])
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      } finally {
        fs.writeFileSync = original
        syncBuiltinESMExports()
      }
      check('a failing temp write throws', message.includes('simulated ENOSPC'), message)
      check('a failing temp write leaves no .tmp-* behind', tmpLeftovers(failRoot).length === 0, JSON.stringify(tmpLeftovers(failRoot)))
      check('a failing temp write leaves the old document intact', readFileSync(mcpFile(failRoot), 'utf8') === keep)
    }
  }

  // ── 6b. a planted symlink at the predictable temp name cannot redirect ──
  {
    const root = freshRoot()
    writeMcpServers(root, [{ id: 'a', name: 'A', enabled: false, transport: 'stdio', command: 'node' }])
    const before = readFileSync(mcpFile(root), 'utf8')
    const victim = join(freshRoot(), 'victim.txt')
    writeFileSync(victim, 'do not overwrite me', 'utf8')
    // the temp name is `${target}.tmp-${pid}-${n}` for a process-wide counter:
    // pre-plant a wide band of names so whichever one is picked already exists
    const planted = []
    for (let n = 1; n <= 1000; n += 1) {
      const candidate = `${mcpFile(root)}.tmp-${process.pid}-${n}`
      symlinkSync(victim, candidate, 'file')
      planted.push(candidate)
    }
    let message = ''
    try {
      writeMcpServers(root, [{ id: 'b', name: 'B', enabled: false, transport: 'stdio', command: 'node' }])
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    check('a pre-planted temp-path symlink blocks the write (EEXIST)', message.includes('EEXIST'), message || 'no error')
    check('planted symlink target was never written through', readFileSync(victim, 'utf8') === 'do not overwrite me')
    check('planted symlink left mcp.json byte-identical', readFileSync(mcpFile(root), 'utf8') === before)
    check('mcp.json is still a regular file, not a symlink', statSync(mcpFile(root)).isFile())
    for (const candidate of planted) rmSync(candidate, { force: true })
    writeMcpServers(root, [{ id: 'b', name: 'B', enabled: false, transport: 'stdio', command: 'node' }])
    check('write succeeds once the planted names are gone', JSON.parse(readFileSync(mcpFile(root), 'utf8')).servers[0].id === 'b')
  }

  // ── 6c. the read cap is also a write cap ───────────────────────────────
  {
    // 8 x (64 args x 2048 chars) serialises past the 1 MiB read cap
    const fat = (count) =>
      Array.from({ length: count }, (_, index) => ({
        id: `bulk-${index}`,
        name: 'Bulk',
        enabled: false,
        transport: 'stdio',
        command: 'node',
        args: Array.from({ length: 64 }, () => 'x'.repeat(2048)),
      }))
    const overRoot = freshRoot()
    throwsWith(
      'an oversized serialized document is rejected on write',
      () => writeMcpServers(overRoot, fat(8)),
      'larger than',
      'nothing was written',
    )
    check('oversized write created no file', !existsSync(mcpFile(overRoot)))
    check('oversized write created no agent dir', !existsSync(join(overRoot, 'agent')))
    check('oversized write left no .tmp-*', tmpLeftovers(overRoot).length === 0)

    // the largest document the cap allows still round-trips
    const nearRoot = freshRoot()
    writeMcpServers(nearRoot, fat(7))
    const bytes = statSync(mcpFile(nearRoot)).size
    check('near-limit document is under 1 MiB', bytes <= 1024 * 1024, `${bytes} bytes`)
    check('near-limit document reads back', readMcpServers(nearRoot).length === 7)
    check('near-limit write left no .tmp-*', tmpLeftovers(nearRoot).length === 0)

    // source order: the size check runs before anything touches the disk
    const sizeAt = storeSource.indexOf('larger than the ')
    const mkdirAt = storeSource.indexOf("mkdirSync(dirname(file)")
    check('size check precedes the first mkdir', sizeAt !== -1 && mkdirAt !== -1 && sizeAt < mkdirAt, `${sizeAt} < ${mkdirAt}`)
  }

  // ── 7. no symlink traversal outside the data root ─────────────────────
  {
    const root = freshRoot()
    const outside = freshRoot()
    mkdirSync(join(outside, 'agent'), { recursive: true })
    writeFileSync(join(outside, 'agent', 'mcp.json'), JSON.stringify({ version: 1, servers: [] }), 'utf8')
    symlinkSync(join(outside, 'agent'), join(root, 'agent'), 'dir')
    throwsWith('a symlinked agent/ is refused', () => readMcpServers(root), 'refusing to follow symlink')
    throwsWith('a symlinked agent/ is refused on write too', () => writeMcpServers(root, []), 'refusing to follow symlink')

    // symlinked FILE (not just dir)
    const root2 = freshRoot()
    mkdirSync(join(root2, 'agent'), { recursive: true })
    const outsideFile = join(outside, 'agent', 'mcp.json')
    symlinkSync(outsideFile, join(root2, 'agent', 'mcp.json'), 'file')
    throwsWith('a symlinked mcp.json is refused', () => readMcpServers(root2), 'refusing to follow symlink')

    // dataRoot that is itself a symlink to a directory is fine (the jail is
    // about escaping the root, not about the root's own resolution) — but the
    // resolved target must still contain the file.
    const root3 = freshRoot()
    const alias = join(root3, 'alias')
    symlinkSync(outside, alias, 'dir')
    const through = readMcpServers(alias)
    check('a symlinked dataRoot is readable (jail is relative to the root)', Array.isArray(through))

    // FIRST RUN through a symlinked dataRoot: `agent/` and the file do not
    // exist yet. The containment check used to compare a lexical path against
    // the real root and reject this legitimate case.
    const alias2 = join(root3, 'alias-fresh')
    const target2 = join(root3, 'real-fresh')
    mkdirSync(target2, { recursive: true })
    symlinkSync(target2, alias2, 'dir')
    let firstRun = []
    let firstRunError = ''
    try {
      firstRun = readMcpServers(alias2)
    } catch (error) {
      firstRunError = error instanceof Error ? error.message : String(error)
    }
    check('first run through a symlinked dataRoot succeeds (ENOENT-aware containment)', firstRunError === '', firstRunError)
    check('first read through a symlinked dataRoot returns []', JSON.stringify(firstRun) === '[]', JSON.stringify(firstRun))
    check('first read through a symlinked dataRoot creates nothing', !existsSync(join(target2, 'agent')))
    let pathError = ''
    let firstPath = ''
    try {
      firstPath = mcpServersPath(alias2)
    } catch (error) {
      pathError = error instanceof Error ? error.message : String(error)
    }
    check('path helper through a symlinked dataRoot', pathError === '' && firstPath === join(alias2, 'agent', 'mcp.json'), pathError || firstPath)
    let writeError = ''
    try {
      writeMcpServers(alias2, [{ id: 'first', name: 'F', enabled: false, transport: 'stdio', command: 'node' }])
    } catch (error) {
      writeError = error instanceof Error ? error.message : String(error)
    }
    check('first write through a symlinked dataRoot succeeds', writeError === '', writeError)
    check('first write through a symlinked dataRoot lands in the real root', existsSync(join(target2, 'agent', 'mcp.json')))
    check('first write through a symlinked dataRoot reads back', readMcpServers(alias2)[0]?.id === 'first')

    // a dangling dataRoot symlink: nothing exists to escape through ⇒ []
    const danglingRoot = join(root3, 'dangling-root')
    symlinkSync(join(root3, 'no-such-target'), danglingRoot, 'dir')
    check('a dangling dataRoot symlink reads as []', JSON.stringify(readMcpServers(danglingRoot)) === '[]')

    // a DANGLING symlink at mcp.json must not be mistaken for "missing" (the
    // old `existsSync` guard followed the link and reported false)
    const danglingFileRoot = freshRoot()
    mkdirSync(join(danglingFileRoot, 'agent'), { recursive: true })
    const missingTarget = join(danglingFileRoot, 'nowhere.json')
    symlinkSync(missingTarget, join(danglingFileRoot, 'agent', 'mcp.json'), 'file')
    throwsWith(
      'a dangling mcp.json symlink is refused, not treated as missing',
      () => readMcpServers(danglingFileRoot),
      'refusing to follow symlink',
    )
    throwsWith(
      'a dangling mcp.json symlink is refused on write',
      () => writeMcpServers(danglingFileRoot, []),
      'refusing to follow symlink',
    )
    check('the dangling symlink target was never created', !existsSync(missingTarget))

    // same for a dangling `agent/` component
    const danglingAgentRoot = freshRoot()
    const agentTarget = join(danglingAgentRoot, 'nowhere-agent')
    symlinkSync(agentTarget, join(danglingAgentRoot, 'agent'), 'dir')
    throwsWith(
      'a dangling agent/ symlink is refused on read',
      () => readMcpServers(danglingAgentRoot),
      'refusing to follow symlink',
    )
    check('the dangling agent/ target was never created', !existsSync(agentTarget))

    // a non-string dataRoot is refused, never guessed
    for (const bad of [undefined, null, '', '   ', 42]) {
      let threw = false
      try {
        readMcpServers(bad)
      } catch {
        threw = true
      }
      check(`non-usable dataRoot rejected: ${JSON.stringify(bad)}`, threw)
    }
  }

  // ── 8. a directory where the file should be ────────────────────────────
  {
    const root = freshRoot()
    mkdirSync(join(root, 'agent', 'mcp.json'), { recursive: true })
    throwsWith('a directory at mcp.json is an error, not []', () => readMcpServers(root), 'not a regular file', 'left untouched')
  }

  // ── 9. the file the reader sees is exactly version 1 ──────────────────
  {
    const root = freshRoot()
    writeMcpServers(root, [{ id: 'v', name: 'V', enabled: false, transport: 'stdio', command: 'node' }])
    const raw = readFileSync(mcpFile(root), 'utf8')
    check('written document is pretty JSON ending in a newline', raw.endsWith('\n') && raw.includes('\n  "servers"'))
    check('written document declares version 1', JSON.parse(raw).version === 1)
  }
} finally {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best-effort cleanup */
    }
  }
}

console.log(failed === 0 ? '\nmcp/store.selfcheck: OK' : `\nmcp/store.selfcheck: ${failed} failure(s)`)
process.exit(failed === 0 ? 0 : 1)
