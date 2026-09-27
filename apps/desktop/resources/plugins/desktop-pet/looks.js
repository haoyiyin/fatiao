// Three real animals sitting front-on, so the face is visible. 48x48.
// The body is drawn from smooth shapes at 4x and downsampled, then shaded and
// outlined. The eyes and mouth are NOT baked in: each pet exports a `face`
// anchor and the pet window paints the expression for the current mood, which
// is why the sprite can look happy, sleepy, confused or pleased.
//
// Letters: o base, s light, d shade, b patch, w eye white, e eye dark,
// n nose, h blush, k outline.

const W = 48
const H = 48
const S = 4

// --- shape helpers, all in output-pixel coordinates -------------------------

function ellipse(cx, cy, rx, ry) {
  return (x, y) => {
    const dx = (x - cx) / rx
    const dy = (y - cy) / ry
    return dx * dx + dy * dy <= 1
  }
}

function circle(cx, cy, r) {
  return ellipse(cx, cy, r, r)
}

function capsule(x0, y0, x1, y1, r) {
  const vx = x1 - x0
  const vy = y1 - y0
  const len2 = vx * vx + vy * vy
  return (x, y) => {
    let t = len2 ? ((x - x0) * vx + (y - y0) * vy) / len2 : 0
    t = t < 0 ? 0 : t > 1 ? 1 : t
    const dx = x - (x0 + t * vx)
    const dy = y - (y0 + t * vy)
    return dx * dx + dy * dy <= r * r
  }
}

function segDist(x, y, x0, y0, x1, y1) {
  const vx = x1 - x0
  const vy = y1 - y0
  const len2 = vx * vx + vy * vy
  let t = len2 ? ((x - x0) * vx + (y - y0) * vy) / len2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  return Math.hypot(x - (x0 + t * vx), y - (y0 + t * vy))
}

function inTri(x, y, ax, ay, bx, by, cx, cy) {
  const d1 = (x - bx) * (ay - by) - (ax - bx) * (y - by)
  const d2 = (x - cx) * (by - cy) - (bx - cx) * (y - cy)
  const d3 = (x - ax) * (cy - ay) - (cx - ax) * (y - ay)
  const neg = d1 < 0 || d2 < 0 || d3 < 0
  const pos = d1 > 0 || d2 > 0 || d3 > 0
  return !(neg && pos)
}

// Triangle thickened by r, which rounds every corner.
function ear(ax, ay, bx, by, cx, cy, r) {
  return (x, y) => {
    if (inTri(x, y, ax, ay, bx, by, cx, cy)) return true
    return Math.min(
      segDist(x, y, ax, ay, bx, by),
      segDist(x, y, bx, by, cx, cy),
      segDist(x, y, cx, cy, ax, ay),
    ) <= r
  }
}

// --- renderer --------------------------------------------------------------

function render(layers) {
  const grid = []
  for (let y = 0; y < H; y++) grid.push(new Array(W).fill('.'))

  const votes = new Map()
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      votes.clear()
      for (let dy = 0; dy < S; dy++) {
        for (let dx = 0; dx < S; dx++) {
          const px = (x * S + dx + 0.5) / S
          const py = (y * S + dy + 0.5) / S
          let hit = null
          for (const layer of layers) if (layer.shape(px, py)) hit = layer.ch
          if (hit) votes.set(hit, (votes.get(hit) || 0) + 1)
        }
      }
      let best = '.'
      let n = 0
      for (const [ch, c] of votes) if (c > n) { n = c; best = ch }
      if (n >= S * S * 0.34) grid[y][x] = best
    }
  }

  // Light rim on top, shade underneath, only on plain body pixels.
  const shaded = grid.map((r) => r.slice())
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (grid[y][x] !== 'o') continue
      const up = y - 2 < 0 ? '.' : grid[y - 2][x]
      const down = y + 2 >= H ? '.' : grid[y + 2][x]
      if (up === '.') shaded[y][x] = 's'
      else if (down === '.') shaded[y][x] = 'd'
    }
  }

  const add = []
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (shaded[y][x] !== '.') continue
      const near = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
        const nx = x + dx
        const ny = y + dy
        return nx >= 0 && nx < W && ny >= 0 && ny < H && shaded[ny][nx] !== '.'
      })
      if (near) add.push([x, y])
    }
  }
  for (const [x, y] of add) shaded[y][x] = 'k'

  return shaded.map((r) => r.join(''))
}

function pet(id, colors, layers, face) {
  return { id, colors, rows: render(layers), face }
}

// --- shared pieces ---------------------------------------------------------

// A sitting animal seen from the front is a pear: narrow chest, wide haunches.
// The front legs come down in front of the belly, so they get their own shade
// and a dark seam — the outline pass only traces the outside silhouette, and
// anything it does not separate reads as one blob.

const SIT_BODY = [
  { ch: 'o', shape: ellipse(24, 37, 15, 8.5) },
  { ch: 'o', shape: ellipse(24, 29, 10, 8) },
]

const FRONT_LEGS = [
  { ch: 'd', shape: capsule(24, 35, 24, 43, 3.4) },
  { ch: 's', shape: capsule(19, 30, 19, 42, 2.3) },
  { ch: 's', shape: capsule(29, 30, 29, 42, 2.3) },
  { ch: 's', shape: circle(19, 43, 2.7) },
  { ch: 's', shape: circle(29, 43, 2.7) },
  { ch: 'k', shape: capsule(16.6, 33, 16.6, 42, 0.35) },
  { ch: 'k', shape: capsule(21.4, 33, 21.4, 42, 0.35) },
  { ch: 'k', shape: capsule(26.6, 33, 26.6, 42, 0.35) },
  { ch: 'k', shape: capsule(31.4, 33, 31.4, 42, 0.35) },
]

const HEAD = { ch: 'o', shape: circle(24, 18, 12.5) }

const FACE = {
  eyes: [[17.5, 16.5], [30.5, 16.5]],
  eyeR: 3.4,
  mouth: [24, 26.5],
  blush: [[12, 22.5], [36, 22.5]],
}

// 土松犬: cream spitz, big upright ears, light ruff.
function dog() {
  return [
    ...SIT_BODY,
    ...FRONT_LEGS,
    HEAD,
    { ch: 'b', shape: ear(14.5, 3, 10, 12, 19, 12, 1.1) },
    { ch: 'b', shape: ear(33.5, 3, 29, 12, 38, 12, 1.1) },
    { ch: 's', shape: ellipse(24, 29, 7, 4.5) },
    { ch: 's', shape: ellipse(24, 25, 6.2, 4.6) },
    { ch: 'n', shape: ellipse(24, 23, 2, 1.6) },
  ]
}

// 狸花猫: brown tabby. Pointed ears with a pink inner ear, slit pupils and a
// ringed tail are what make it a cat at a glance; the forehead bars and flank
// stripes are what stop it reading as the dog.
function cat() {
  return [
    { ch: 'o', shape: capsule(36, 42, 38.5, 39.5, 2.2) },
    { ch: 'd', shape: capsule(38.5, 39.5, 41, 37, 2.2) },
    { ch: 'o', shape: capsule(41, 37, 43.5, 34.5, 2.2) },
    { ch: 'd', shape: circle(43.5, 34.5, 2.2) },
    ...SIT_BODY,
    { ch: 'd', shape: capsule(12, 33, 12, 40, 0.45) },
    { ch: 'd', shape: capsule(15.5, 32, 15.5, 41, 0.45) },
    { ch: 'd', shape: capsule(32.5, 32, 32.5, 41, 0.45) },
    { ch: 'd', shape: capsule(36, 33, 36, 40, 0.45) },
    ...FRONT_LEGS,
    HEAD,
    { ch: 'd', shape: capsule(21.5, 9.5, 21.5, 12.5, 0.45) },
    { ch: 'd', shape: capsule(26.5, 9.5, 26.5, 12.5, 0.45) },
    { ch: 'b', shape: ear(13.5, 1, 9, 12.5, 18, 12.5, 0.8) },
    { ch: 'b', shape: ear(34.5, 1, 30, 12.5, 39, 12.5, 0.8) },
    { ch: 'h', shape: ear(13.5, 4.5, 11, 11, 16, 11, 0.4) },
    { ch: 'h', shape: ear(34.5, 4.5, 32, 11, 37, 11, 0.4) },
    { ch: 's', shape: ellipse(24, 25, 6, 4.4) },
    { ch: 'n', shape: ellipse(24, 23.5, 1.8, 1.4) },
  ]
}

// 大熊猫: not a squat — it plops its bottom on the ground, so the body is one
// low mass with the hind feet poking out at the sides and black arms in front.
function panda() {
  return [
    { ch: 'o', shape: ellipse(24, 33, 15, 12) },
    { ch: 'b', shape: ellipse(11, 43, 4.5, 2.5) },
    { ch: 'b', shape: ellipse(37, 43, 4.5, 2.5) },
    { ch: 'b', shape: capsule(19, 28, 19, 42, 2.5) },
    { ch: 'b', shape: capsule(29, 28, 29, 42, 2.5) },
    { ch: 'b', shape: circle(19, 42.5, 2.8) },
    { ch: 'b', shape: circle(29, 42.5, 2.8) },
    HEAD,
    { ch: 'b', shape: circle(15, 6.5, 4.2) },
    { ch: 'b', shape: circle(33, 6.5, 4.2) },
    { ch: 'b', shape: ellipse(17.5, 17.5, 4.6, 4.8) },
    { ch: 'b', shape: ellipse(30.5, 17.5, 4.6, 4.8) },
    { ch: 'b', shape: ellipse(24, 23, 2.2, 1.8) },
  ]
}

const PALETTE = {
  dog: {
    o: '#e8c48e', s: '#f7e6c4', d: '#c99a5c', b: '#a8703a',
    w: '#ffffff', e: '#2b2118', n: '#3a2a1c', h: '#f2a0a8', k: '#5c3f22',
  },
  cat: {
    o: '#a8927a', s: '#cdbda6', d: '#5a4832', b: '#8a7660',
    w: '#ffffff', e: '#2b2118', n: '#e79aa8', h: '#e8949c', k: '#3b332a',
  },
  panda: {
    o: '#f7f5f0', s: '#ffffff', d: '#e0dbd2', b: '#23262c',
    w: '#ffffff', e: '#23262c', n: '#23262c', h: '#f2a0a8', k: '#1b2430',
  },
}

// face.bg is the colour behind the eye: the pet window repaints that disc
// before every expression so the eye is redrawn on a clean patch.
export const LOOKS = [
  pet('dog', PALETTE.dog, dog(), { ...FACE, bg: PALETTE.dog.o, tongue: true }),
  pet('cat', PALETTE.cat, cat(), { ...FACE, bg: PALETTE.cat.o, pupil: 'slit' }),
  pet('panda', PALETTE.panda, panda(), { ...FACE, bg: PALETTE.panda.b }),
]

export function lookById(id) {
  return LOOKS.find((l) => l.id === id) || LOOKS[0]
}
