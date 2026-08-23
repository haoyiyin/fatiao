/**
 * Run: node apps/desktop/src/main/browser/browserTabPool.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM)
 */
import { canCreateTab, pickNextActiveTabId } from './browserTabPoolHelpers.ts'

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

// canCreateTab
assert(canCreateTab(0) === true, 'canCreateTab(0) true')
assert(canCreateTab(31) === true, 'canCreateTab(31) true')
assert(canCreateTab(32) === false, 'canCreateTab(32) false')
assert(canCreateTab(8, 8) === false, 'canCreateTab(8, 8) false')

// pickNextActiveTabId — destroyed was active
assert(pickNextActiveTabId(['a', 'b', 'c'], 'b', 'b') === 'c', "pickNextActiveTabId(['a','b','c'],'b','b') → 'c'")
assert(pickNextActiveTabId(['a', 'b', 'c'], 'c', 'c') === 'b', "pickNextActiveTabId(['a','b','c'],'c','c') → 'b'")
assert(pickNextActiveTabId(['a', 'b', 'c'], 'a', 'a') === 'b', "pickNextActiveTabId(['a','b','c'],'a','a') → 'b'")
assert(pickNextActiveTabId(['a'], 'a', 'a') === null, "pickNextActiveTabId(['a'],'a','a') → null")

// destroyed not active
assert(pickNextActiveTabId(['a', 'b'], 'a', 'b') === 'b', "pickNextActiveTabId(['a','b'],'a','b') → 'b'")

// empty remaining
assert(pickNextActiveTabId([], 'x', 'x') === null, "pickNextActiveTabId([],'x','x') → null")

console.log('\nbrowserTabPool.selfcheck: all passed')
