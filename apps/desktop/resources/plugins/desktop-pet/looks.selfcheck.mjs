import assert from 'node:assert/strict'
import { LOOKS, lookById } from './looks.js'

assert.deepEqual(LOOKS.map((l) => l.id), ['dog', 'cat', 'panda'])
for (const look of LOOKS) {
  assert.equal(look.rows.length, 48, look.id)
  for (const row of look.rows) assert.equal(row.length, 48, look.id)
  assert.ok(look.colors.o && look.colors.e, look.id)
  assert.equal(look.face.eyes.length, 2, look.id + ' needs two eyes')
  assert.ok(look.face.eyeR > 0 && look.face.bg, look.id)
  for (const eye of look.face.eyes) {
    assert.ok(eye[0] > 0 && eye[0] < 48 && eye[1] > 0 && eye[1] < 48, look.id + ' eye off canvas')
  }
  const mx = Math.round(look.face.mouth[0])
  const my = Math.round(look.face.mouth[1])
  assert.notEqual(look.rows[my][mx], '.', look.id + ' mouth must land on the face')
}
assert.equal(lookById('nope').id, 'dog')
console.log('looks ok')
