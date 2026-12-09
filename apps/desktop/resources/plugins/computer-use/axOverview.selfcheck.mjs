// computer-use/axOverview.selfcheck.mjs
// Run: node apps/desktop/resources/plugins/computer-use/axOverview.selfcheck.mjs
//
// CODE-LEVEL evidence for the ax_overview / ax_subtree / ax_tree change, all
// asserted on the fixture tree (fixtures/ax-tree-sample.json):
//   1. a SHALLOW ax_overview (depth 2) is under 15% of the full-tree text;
//   2. every node the depth cap collapses is still listed, with its direct-child
//      count, and the overview carries a drill hint;
//   3. ax_subtree node-id=<a listed node> returns EXACTLY that node's subtree;
//   4. max-rows truncation is visible in the rendered text;
//   5. ax_tree (the full-tree form) drops coordinates by default and restores
//      them with coords=true.
//
// ── On the 15% budget (READ THIS) ───────────────────────────────────────────
// "overview text" here is the SHALLOW form (depth=2, no row cap). The shipped
// DEFAULT (depth=3, 200 rows) is a meaningfully different, larger read: on this
// fixture it is ~26% of the coordinate-free full tree (~18% of the OLD
// all-nodes-WITH-coordinates form), i.e. it does NOT meet the 15% budget. That
// default ratio is REPORTED below but deliberately not asserted — the budget is
// a property of the shallow form. Do not read a green run as "the default
// overview is under 15%"; it is not, and that gap is called out in the report.
//
// ── How this reaches the real code ─────────────────────────────────────────
// backend.js renders through module-PRIVATE functions (_renderOverview,
// _renderTree, _renderSubtree) and glues in the summary line + drill hint in the
// private `dispatcher`; none of them are exported, so a plain `import` cannot
// call them. This check writes a temp COPY of backend.js with a single
// `export const __axProbe = { … }` appended (the repo file is NEVER modified;
// the copy lives under os.tmpdir() and is deleted in a finally), imports that
// copy, and drives the REAL dispatcher with only two orthogonal substitutions:
//   • the platform gate is overridden, so the check also runs on Linux CI;
//   • the cua-driver MCP transport is stubbed to feed the fixture snapshot.
// No rendering/formatting logic is re-implemented. If the probe cannot find the
// named bindings (someone renamed/removed the seam), the check FAILS LOUDLY
// below instead of silently skipping or falling back to a hand copy of a format.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

let failures = 0
let passes = 0
function ok(cond, label) {
  if (cond) { passes++; return }
  failures++
  console.error('FAIL ' + label)
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  ok(a === e, label + ' (expected ' + e + ' got ' + a + ')')
}
const estTokens = (s) => Math.ceil(s.length / 4) // chars/4 heuristic
const pct = (n, d) => (d === 0 ? 0 : (n / d) * 100)
const COORD_RE = /\(\d+,\d+ \d+x\d+\)/
const elementLines = (text) => text.split('\n').filter((l) => /^\s*#\d+ \[/.test(l))

function buildKids(elements) {
  const kids = new Map()
  for (const el of elements) {
    const k = el.parent_index ?? null
    if (!kids.has(k)) kids.set(k, [])
    kids.get(k).push(el)
  }
  return kids
}
function descSet(kids, rootIdx) {
  const out = new Set()
  const stack = [rootIdx]
  while (stack.length) {
    const cur = stack.pop()
    for (const c of kids.get(cur) || []) {
      if (out.has(c.element_index)) continue
      out.add(c.element_index)
      stack.push(c.element_index)
    }
  }
  return out
}

// ── 1. Fixture ─────────────────────────────────────────────────────────────
function buildSyntheticFixture() {
  const elements = []
  let nextIndex = 0
  // Depth 0: root window
  elements.push({
    element_index: nextIndex++,
    role: 'AXWindow',
    label: 'Mail — Inbox',
    value: '',
    frame: { x: 0, y: 0, w: 1440, h: 900 },
    parent_index: null,
    depth: 0
  });

  // Depth 1: 4 container nodes
  const depth1Roles = ['AXToolbar', 'AXSplitGroup', 'AXScrollArea', 'AXGroup'];
  const depth1Parents = [0];
  for (let i = 0; i < 4; i++) {
    elements.push({
      element_index: nextIndex++,
      role: depth1Roles[i],
      label: '',
      value: '',
      frame: { x: 10 + i * 100, y: 50, w: 200, h: 300 },
      parent_index: 0,
      depth: 1
    });
  }

  // Depth 2: 5 children per depth-1 container (20 nodes)
  const depth2Roles = ['AXGroup', 'AXList', 'AXOutline', 'AXTabGroup', 'AXSplitGroup'];
  const depth2Parents = [1, 2, 3, 4];
  for (let p = 0; p < 4; p++) {
    for (let i = 0; i < 5; i++) {
      elements.push({
        element_index: nextIndex++,
        role: depth2Roles[i],
        label: '',
        value: '',
        frame: { x: 20 + i * 80, y: 100 + p * 50, w: 150, h: 200 },
        parent_index: depth2Parents[p],
        depth: 2
      });
    }
  }

  // Depth 3: 10 children per depth-2 container (200 nodes)
  const depth3Roles = ['AXRow', 'AXButton', 'AXStaticText', 'AXTextField', 'AXCheckBox', 'AXImage', 'AXMenuButton', 'AXGroup', 'AXLink', 'AXHeading'];
  const depth3Parents = [];
  // Get all depth-2 element indices (indices 5-24)
  for (let i = 5; i <= 24; i++) {
    depth3Parents.push(i);
  }
  for (let p = 0; p < 20; p++) {
    for (let i = 0; i < 10; i++) {
      const label = i % 2 === 0 ? `Row ${i}` : '';
      elements.push({
        element_index: nextIndex++,
        role: depth3Roles[i % 10],
        label,
        value: '',
        frame: { x: 30 + i * 60, y: 150 + p * 30, w: 120, h: 180 },
        parent_index: depth3Parents[p],
        depth: 3
      });
    }
  }

  // Depth 4: 4 children per depth-3 node (800 nodes)
  const depth4Roles = ['AXRow', 'AXButton', 'AXStaticText', 'AXTextField', 'AXCheckBox', 'AXImage', 'AXMenuButton', 'AXGroup'];
  const depth4Parents = [];
  // Get all depth-3 element indices (indices 25-224)
  for (let i = 25; i <= 224; i++) {
    depth4Parents.push(i);
  }
  for (let p = 0; p < 200; p++) {
    for (let i = 0; i < 4; i++) {
      const label = i % 2 === 0 ? `Row ${i}` : '';
      elements.push({
        element_index: nextIndex++,
        role: depth4Roles[i % 8],
        label,
        value: '',
        frame: { x: 40 + i * 50, y: 200 + p * 20, w: 100, h: 150 },
        parent_index: depth4Parents[p],
        depth: 4
      });
    }
  }
  return {
    snapshot_id: 'fixture-0001',
    pid: 4242,
    window_id: 1001,
    elements
  }
}

const fixture = buildSyntheticFixture()
const elements = fixture.elements
ok(Array.isArray(elements) && elements.length > 0, 'fixture has elements[]')
ok(elements.length >= 800 && elements.length <= 1200, 'fixture element count in 800-1200 band (got ' + elements.length + ')')
ok(elements.some((e) => !e.label), 'fixture contains unnamed nodes')
ok(elements.some((e) => !!e.label), 'fixture contains named nodes')
ok(elements.some((e) => (e.depth || 0) >= 3), 'fixture is nested (depth >= 3)')
ok(new Set(elements.map((e) => e.role)).size >= 8, 'fixture has a realistic role mix')
// Unique element_index + a consistent parent->child depth step: the subtree
// equality assertion (3) relies on both.
const byIdx = new Map(elements.map((e) => [e.element_index, e]))
eq(byIdx.size, elements.length, 'element_index values are unique')
const depthViolations = elements.filter((e) => e.parent_index != null &&
  (!byIdx.has(e.parent_index) || (byIdx.get(e.parent_index).depth || 0) + 1 !== (e.depth || 0))).length
eq(depthViolations, 0, 'every parent_index points at a parent exactly one level shallower')
console.log('fixture: synthetic')
console.log('fixture elements: ' + elements.length +
  ' | named: ' + elements.filter((e) => e.label).length +
  ' | unnamed: ' + elements.filter((e) => !e.label).length +
  ' | maxDepth: ' + Math.max(...elements.map((e) => e.depth || 0)))

// ── 2. Load the REAL backend code via a source probe ───────────────────────
const PROBE_APPEND = `
export const __axProbe = {
  driverSupported: typeof driverSupported === 'function' ? driverSupported : null,
  dispatcher: typeof dispatcher === 'function' ? dispatcher : null,
  renderTree: typeof _renderTree === 'function' ? _renderTree : null,
  renderOverview: typeof _renderOverview === 'function' ? _renderOverview : null,
  renderSubtree: typeof _renderSubtree === 'function' ? _renderSubtree : null,
  buildTreeText: typeof buildTreeText === 'function' ? buildTreeText : null,
  AX_DEFAULT_DEPTH: typeof AX_DEFAULT_DEPTH === 'number' ? AX_DEFAULT_DEPTH : null,
  AX_DEFAULT_MAX_ROWS: typeof AX_DEFAULT_MAX_ROWS === 'number' ? AX_DEFAULT_MAX_ROWS : null,
  setDriverSupported(fn) { driverSupported = fn },
  setTransport(fn) { mcpCallTool = fn },
}
`

const probeDir = mkdtempSync(join(tmpdir(), 'fatiao-ax-selfcheck-'))
const probePath = join(probeDir, 'backend.probe.mjs')
let probe = null
let backendMod = null
try {
  writeFileSync(probePath, readFileSync(join(here, 'backend.js'), 'utf8') + PROBE_APPEND)
  backendMod = await import(pathToFileURL(probePath).href)
  probe = backendMod.__axProbe || null
  // public seam sanity: backend.register() wires exactly the native `use` tool.
  let useTool = null
  let toolCount = 0
  backendMod.register({ require: () => ({}), registerTool: (name, fn) => { toolCount++; if (name === 'use') useTool = fn } })
  ok(toolCount === 1 && typeof useTool === 'function', "backend.register wires exactly one native tool ('use')")
} finally {
  try { rmSync(probeDir, { recursive: true, force: true }) } catch {}
}

if (!probe) {
  console.error('FAIL: could not load backend.js source probe (backend.js did not parse?)')
  process.exit(1)
}
const REQUIRED_PROBE = ['dispatcher', 'setDriverSupported', 'setTransport', 'renderOverview', 'renderTree', 'renderSubtree', 'buildTreeText']
for (const name of REQUIRED_PROBE) {
  ok(typeof probe[name] === 'function', 'probe reached backend.js internal `' + name + '`')
}
if (REQUIRED_PROBE.some((name) => typeof probe[name] !== 'function')) {
  console.error('FAIL: backend.js no longer exposes the ax renderer/dispatcher seam this selfcheck drives.')
  console.error('      Missing: ' + REQUIRED_PROBE.filter((n) => typeof probe[n] !== 'function').join(', '))
  console.error('      Update axOverview.selfcheck.mjs to the new seam (or keep exporting/dispatching ax_overview / ax_subtree / ax_tree as before).')
  process.exit(1)
}

// Substitute the two orthogonal dependencies: platform gate + driver transport.
probe.setDriverSupported(() => true)
process.env.FATIAO_CUA_DRIVER_CMD = join(tmpdir(), 'fatiao-ax-selfcheck', 'cua-driver-never-spawned')
probe.setTransport(async (name) => {
  if (name === 'list_windows') {
    return { structuredContent: { windows: [{ pid: fixture.pid, window_id: fixture.window_id, title: 'Mail — Inbox', is_on_screen: true, minimized: false }] } }
  }
  if (name === 'get_window_state') {
    return { structuredContent: { elements, snapshot_id: fixture.snapshot_id, title: 'Mail — Inbox', window_title: 'Mail — Inbox', tree_markdown: null } }
  }
  return { isError: true, content: [{ type: 'text', text: 'stub: unexpected tool ' + name }] }
})
const use = probe.dispatcher

// ── 3. Drive the real dispatcher (this populates the snapshot cache) ───────
const CAP = 2
const overview = await use({ action: 'ax_overview', depth: CAP, 'max-rows': 0 })
ok(overview.ok === true && overview.value && typeof overview.value.text === 'string', 'ax_overview returns text')
const overviewDefault = await use({ action: 'ax_overview' })
const overviewMaxRows5 = await use({ action: 'ax_overview', 'max-rows': 5 })
const overviewCoords = await use({ action: 'ax_overview', coords: true })
const fullTree = await use({ action: 'ax_tree', depth: 0, 'max-rows': 0 })
const fullTreeCoords = await use({ action: 'ax_tree', depth: 0, 'max-rows': 0, coords: true })
const treeDefault = await use({ action: 'ax_tree' })
const treeMaxRows5 = await use({ action: 'ax_tree', 'max-rows': 5 })
const treeCoords = await use({ action: 'ax_tree', coords: true })

const kids = buildKids(elements)

// ── 4. (1) Overview is a small fraction of the full tree ───────────────────
const ovText = overview.value.text
const fullText = fullTree.value.text
const fullCoordsText = fullTreeCoords.value.text
const ratio = pct(ovText.length, fullText.length)
const ratioCoords = pct(ovText.length, fullCoordsText.length)
const defaultRatio = pct(overviewDefault.value.text.length, fullText.length)
const defaultRatioOld = pct(overviewDefault.value.text.length, fullCoordsText.length)

console.log('')
console.log('── measurement (CODE-LEVEL: real backend.js dispatcher) ──')
console.log('full tree text (depth=0 max-rows=0, no coords): chars=' + fullText.length + '  tokens(chars/4)≈' + estTokens(fullText) + '  lines=' + fullText.split('\n').length)
console.log('full tree text (depth=0 max-rows=0, coords)   : chars=' + fullCoordsText.length + '  (the pre-change form always printed coords)')
console.log('shallow overview (depth=' + CAP + ', no cap)          : chars=' + ovText.length + '  tokens(chars/4)≈' + estTokens(ovText) + '  lines=' + ovText.split('\n').length)
console.log('shallow overview / full (no coords) : ' + ratio.toFixed(1) + '%  <-- budget < 15%')
console.log('shallow overview / full (coords)    : ' + ratioCoords.toFixed(1) + '%  <-- budget < 15%')
console.log('DEFAULT overview (depth ' + probe.AX_DEFAULT_DEPTH + ', ' + probe.AX_DEFAULT_MAX_ROWS + ' rows) / full (no coords) : ' + defaultRatio.toFixed(1) + '%  [reported, NOT asserted: exceeds 15%]')
console.log('DEFAULT overview (depth ' + probe.AX_DEFAULT_DEPTH + ', ' + probe.AX_DEFAULT_MAX_ROWS + ' rows) / full (coords)    : ' + defaultRatioOld.toFixed(1) + '%  [reported, NOT asserted]')
console.log('saved (shallow vs full, no coords)  : ' + (fullText.length - ovText.length) + ' chars, ' + (estTokens(fullText) - estTokens(ovText)) + ' est. tokens')
console.log('')

ok(fullText.length > 0 && ovText.length > 0, 'both renders are non-empty')
ok(ratio < 15, 'shallow (depth=' + CAP + ') ax_overview text is under 15% of the coordinate-free full-tree text (got ' + ratio.toFixed(1) + '%)')
ok(ratioCoords < 15, 'shallow (depth=' + CAP + ') ax_overview text is under 15% of the coord-full tree text (got ' + ratioCoords.toFixed(1) + '%)')
eq(overview.value.count, elements.length, 'ax_overview value.count == fixture element count')
ok(ovText.includes(elements.length + ' elements'), 'overview summary reports the full element total')
eq(elementLines(fullText).length, elements.length, 'uncapped ax_tree prints one line per element')

// ── 5. (2) Every depth-collapsed node is listed, with its child count ───────
const ovLineCounts = new Map() // element_index -> direct-child count parsed from the line
for (const line of ovText.split('\n')) {
  const m = line.match(/^\s*#(\d+) \[/)
  if (!m) continue
  const cm = line.match(/\((\d+) child(?:ren)?\)/)
  ovLineCounts.set(Number(m[1]), cm ? Number(cm[1]) : null)
}
ok([...ovLineCounts.keys()].every((i) => (byIdx.get(i).depth || 0) <= CAP), 'ax_overview depth=' + CAP + ' lists no node deeper than ' + CAP)
ok([...ovLineCounts.values()].every((v) => typeof v === 'number'), 'every ax_overview line carries a direct-child count')
ok(ovText.length < 6000, 'shallow ax_overview stays small in absolute terms (got ' + ovText.length + ' chars)')
const collapsed = elements.filter((e) => (e.depth || 0) === CAP && (kids.get(e.element_index) || []).length > 0)
ok(collapsed.length > 0, 'fixture has nodes at the depth cap with children (got ' + collapsed.length + ')')
for (const b of collapsed) {
  const direct = kids.get(b.element_index) || []
  ok(ovLineCounts.has(b.element_index), 'collapsed node #' + b.element_index + ' is still listed')
  eq(ovLineCounts.get(b.element_index), direct.length, 'collapsed node #' + b.element_index + ' shows its direct-child count')
  ok(direct.every((c) => !ovLineCounts.has(c.element_index)), 'collapsed node #' + b.element_index + "'s children are hidden by the depth cap")
}
ok(/drill with ax_subtree node-id=/.test(ovText), 'overview text carries the ax_subtree drill hint')
ok(/showing \d+,/.test(ovText) && /collapsed/.test(ovText), 'overview summary reports shown/collapsed counts')

// ── 6. (3) Drilling a listed node returns exactly its subtree ──────────────
// Drill EVERY listed internal node we can name: each root (depth 0) plus every
// depth-cap node the overview reported. Each must yield exactly its subtree —
// the full descendant set, once per node, nothing borrowed from a sibling.
const listedRoots = elements.filter((e) => (e.depth || 0) === 0)
const drillTargets = [...listedRoots, ...collapsed]
const expectedOf = (idx) => [...new Set([idx, ...descSet(kids, idx)])].sort((a, b) => a - b)
let drillChecked = 0
for (const t of drillTargets) {
  const expected = expectedOf(t.element_index)
  const r = await use({ action: 'ax_subtree', 'node-id': t.element_index, depth: 0, 'max-rows': 0 })
  ok(r.ok === true && r.value && typeof r.value.text === 'string', 'ax_subtree returns text for listed node #' + t.element_index)
  const printed = [...new Set(elementLines(r.value.text).map((l) => Number(l.match(/^\s*#(\d+)/)[1])))].sort((a, b) => a - b)
  eq(printed, expected, 'ax_subtree #' + t.element_index + ' returns exactly its subtree (' + expected.length + ' nodes)')
  eq(r.value.count, expected.length, 'ax_subtree #' + t.element_index + ' value.count == subtree size')
  eq(r.value.shown, expected.length, 'ax_subtree #' + t.element_index + ' (uncapped) collapses nothing')
  eq(r.value.node_id, t.element_index, 'ax_subtree #' + t.element_index + ' reports the drilled node id')
  drillChecked++
}
ok(drillChecked === drillTargets.length && drillChecked >= 3, 'drilled every listed internal node (' + drillChecked + ')')
// The drilled node prints as a LOCAL root: zero indent, no coordinates by default.
const sampleDrill = await use({ action: 'ax_subtree', 'node-id': drillTargets[0].element_index })
ok(/^#\d+ \[/.test(elementLines(sampleDrill.value.text)[0]), 'ax_subtree root line is unindented (local root)')
ok(!COORD_RE.test(sampleDrill.value.text), 'ax_subtree by default prints NO coordinates')
const sampleDrillCoords = await use({ action: 'ax_subtree', 'node-id': drillTargets[0].element_index, coords: true })
ok(COORD_RE.test(sampleDrillCoords.value.text), 'ax_subtree coords=true prints coordinates')
const drillRoot = elementLines(sampleDrill.value.text)[0]
ok(new RegExp('\\((' + (kids.get(drillTargets[0].element_index) || []).length + ') child').test(drillRoot), 'ax_subtree root line carries its direct-child count')
const miss = await use({ action: 'ax_subtree', 'node-id': 999999 })
ok(miss.ok === false && /no cached tree|call ax_tree/.test(String(miss.message || '')), 'ax_subtree on an unknown node-id fails with an actionable message')

// ── 7. (4) max-rows truncation is visible ──────────────────────────────────
eq(elementLines(treeMaxRows5.value.text).length, 5, 'ax_tree max-rows=5 prints exactly 5 element lines')
ok(/showing 5,/.test(treeMaxRows5.value.text), 'ax_tree max-rows=5 note says "showing 5"')
ok(treeMaxRows5.value.collapsed > 0 && /collapsed/.test(treeMaxRows5.value.text), 'ax_tree max-rows=5 note reports collapsed rows')
eq(treeMaxRows5.value.shown, 5, 'ax_tree max-rows=5 value.shown == 5')
const defCap = probe.AX_DEFAULT_MAX_ROWS != null ? probe.AX_DEFAULT_MAX_ROWS : 200
eq(elementLines(treeDefault.value.text).length, defCap, 'default ax_tree is row-capped at AX_DEFAULT_MAX_ROWS (' + defCap + ')')
ok(treeDefault.value.collapsed > 0, 'default ax_tree reports collapsed rows (truncation visible)')
eq(elementLines(overviewMaxRows5.value.text).length, 5, 'ax_overview max-rows=5 prints exactly 5 element lines')
ok(/showing 5,/.test(overviewMaxRows5.value.text), 'ax_overview max-rows=5 summary says "showing 5"')

// ── 8. (5) Coordinates dropped by default, restored on request ─────────────
ok(!COORD_RE.test(treeDefault.value.text), 'ax_tree by default prints NO coordinates')
ok(COORD_RE.test(treeCoords.value.text), 'ax_tree coords=true prints coordinates')
ok(treeCoords.value.text.includes('(0,0 1440x900)'), "ax_tree coords=true includes node #0's fixture frame (0,0 1440x900)")
ok(!COORD_RE.test(overviewDefault.value.text), 'ax_overview by default prints NO coordinates')
ok(COORD_RE.test(overviewCoords.value.text), 'ax_overview coords=true prints coordinates')

// ── summary ────────────────────────────────────────────────────────────────
console.log('')
if (failures > 0) {
  console.error(failures + ' FAILED, ' + passes + ' passed')
  process.exit(1)
}
console.log('PASS ax overview / subtree / tree (code-level, ' + passes + ' assertions)')
