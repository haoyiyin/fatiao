// bots/channels/staticChannels.ts — the five shipped adapters, STATICALLY reachable.
//
// The registry's contract is disk auto-discovery (`channels/<id>/index.js`). That
// is exactly right for a source checkout, a dropped-in third-party channel and
// `hostChannels.selfcheck.mjs` — but the packaged main process is a single
// rollup bundle (`out/main/index.js`), so on a user's machine there is no
// `channels/` tree to read.
//
// These static imports are the fallback: because they are real `import`s the
// bundler emits the adapter modules into the app, and `discoverChannelsWithFallback`
// prefers whatever it finds on disk and only falls back to this map when the disk
// answer is empty. Adding a channel therefore still means "add a directory" for
// anything source-visible; shipping it in the bundle means adding one line here.
//
// The `.js` extension is required (the adapters are plain ESM, `allowJs` is on in
// tsconfig.node.json).

import * as feishu from './feishu/index.js'
import * as qq from './qq/index.js'
import * as signal from './signal/index.js'
import * as telegram from './telegram/index.js'
import * as wechat from './wechat/index.js'

export const STATIC_CHANNELS: Record<string, unknown> = {
  feishu,
  qq,
  signal,
  telegram,
  wechat,
}

/** The ids the host ships, in discovery order. */
export const SHIPPED_CHANNEL_IDS = Object.keys(STATIC_CHANNELS).sort()