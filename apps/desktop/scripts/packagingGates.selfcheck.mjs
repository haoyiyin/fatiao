// ponytail: synthetic PE header and ARM64 payload shape only; extend if package layout changes.
import assert from 'node:assert/strict'
import { arm64OfficeProblems, assertPeMachine, peMachine } from './lib/packagingGates.mjs'

function pe(machine) {
  const b = Buffer.alloc(0x200)
  b.write('MZ', 0, 'ascii')
  b.writeUInt32LE(0x80, 0x3c)
  b.write('PE\0\0', 0x80, 'ascii')
  b.writeUInt16LE(machine, 0x84)
  return b
}
assert.equal(peMachine(pe(0xaa64)), 0xaa64)
assert.deepEqual(assertPeMachine(pe(0xaa64), 'win32-arm64'), [])
assert.match(assertPeMachine(pe(0x8664), 'win32-arm64')[0], /Fatiao\.exe.*win32-arm64.*0xaa64.*0x8664/)
assert.equal(peMachine(Buffer.alloc(0x200)), null)
assert.deepEqual(arm64OfficeProblems(['bin/soffice.exe']), [
  'payload @deepseek-ai/libreoffice-kit-win32-arm64 missing required DLL files (*.dll)',
])
assert.deepEqual(arm64OfficeProblems(['program/soffice.exe', 'program/msvcp140.dll']), [])
console.log('PASS packagingGates.selfcheck (6 assertions)')
