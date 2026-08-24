const crashes = new Map<string, string>()
const listeners = new Set<() => void>()
let snapshot: ReadonlyMap<string, string> = new Map()
function emit(): void { snapshot = new Map(crashes); for (const l of listeners) l() }
export function notePluginCrash(slug: string, message: string): void { crashes.set(slug, message); emit() }
export function clearPluginCrash(slug: string): void { if (crashes.delete(slug)) emit() }
export function getPluginCrashSnapshot(): ReadonlyMap<string, string> { return snapshot }
export function subscribePluginCrashes(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn) } }
