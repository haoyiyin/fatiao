import { isHermesNativeAbiError, probeBetterSqlite3 } from './hermesTools'

let failed = 0
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    failed++
    console.error('FAIL', msg)
  } else {
    console.log('ok', msg)
  }
}

assert(
  isHermesNativeAbiError(
    "The module 'better-sqlite3.node' was compiled against a different Node.js version using NODE_MODULE_VERSION 127",
  ),
  'detects NODE_MODULE_VERSION + better-sqlite3',
)
assert(isHermesNativeAbiError(new Error('NODE_MODULE_VERSION 136 required')), 'detects Error object')
assert(!isHermesNativeAbiError('Workflow not found'), 'normal error not ABI')
assert(
  !isHermesNativeAbiError('Cannot find module better-sqlite3'),
  'bare better-sqlite3 name not ABI',
)
assert(
  isHermesNativeAbiError(
    new Error('C:\\x\\better_sqlite3.node is not a valid Win32 application.'),
  ),
  'detects arch dlopen fail',
)
assert(typeof probeBetterSqlite3 === 'function', 'probeBetterSqlite3 exported')
const probe = probeBetterSqlite3()
assert(
  probe.ok === true || (probe.ok === false && typeof probe.message === 'string'),
  'probe shape {ok,message}',
)

if (failed) {
  console.error(`${failed} failed`)
  process.exit(1)
}
console.log('hermesTools.selfcheck: all passed')
