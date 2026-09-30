// filekey.js — canonical per-run identity for delivered files.
//
// The same deliverable can reach a channel extension by two routes within one
// run:
//   * `artifact.import { path }`      — the tool-input path, often relative to
//     the session cwd (e.g. "note.md");
//   * a `MEDIA:/abs/path` line in the final assistant text — usually absolute.
// Comparing the raw strings lets one file go out twice (relative !== absolute),
// which is exactly the duplicate the channel rules promise not to make.
//
// Canonicalize BOTH against the base the run actually writes/reads from (the
// session cwd — `api.cwd` in both the main and the sandbox seat, which is the
// process cwd the send resolves against there) and fold `./`/`..` segments and
// symlinks with a best-effort realpath. realpath() does NOT canonicalize case on
// macOS: on a case-insensitive volume "NOTE.MD" stays "NOTE.MD" while the file
// on disk is "note.md", so the final component is re-resolved against the
// directory listing when a same-inode entry differs only by case.
//
// One shared copy at the pack root (channels import `../../filekey.js`, enforced
// by channels/registry.selfcheck.mjs): node built-ins only, no pack dependencies.

import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/**
 * Canonical dedupe key for a file path. Empty string when there is no path.
 *
 * @param filePath  raw path as it appeared (relative or absolute)
 * @param base      base directory for relative paths (the run's cwd)
 */
/**
 * Absolute form of a path WITHOUT folding symlinks or case — the spelling the
 * sender should read. A relative path only resolves when the process cwd happens
 * to be the session cwd (true in the sandbox seat, NOT in the inproc seat, where
 * the process cwd is the app dir), so the send must be handed a resolved path.
 * `canonicalFilePath` stays the dedupe key (it also folds symlinks/case); this
 * one keeps the on-disk spelling so logs, jail checks and outbox entries look
 * like the path the user and the tool saw.
 */
export function absoluteFilePath(filePath, base) {
  const raw = String(filePath == null ? '' : filePath).trim()
  if (!raw) return ''
  return isAbsolute(raw) ? raw : resolve(String(base || process.cwd()), raw)
}

export function canonicalFilePath(filePath, base) {
  const abs = absoluteFilePath(filePath, base)
  if (!abs) return ''
  let real
  try {
    real = realpathSync(abs)
  } catch {
    // Missing file: keep the normalized absolute path, so spellings that resolve
    // to the same location still fold together (the send then fails as before).
    return abs
  }
  try {
    const dir = dirname(real)
    const want = basename(real)
    const st = statSync(real)
    // st.ino === 0 (some Windows volumes) means we cannot prove two spellings
    // are one file; Windows realpath already canonicalizes case anyway.
    if (st.ino !== 0) {
      for (const name of readdirSync(dir)) {
        if (name === want || name.toLowerCase() !== want.toLowerCase()) continue
        let other
        try {
          other = statSync(join(dir, name))
        } catch {
          continue
        }
        // Same inode = same file, so the case difference is spelling only.
        if (other.ino === st.ino && other.dev === st.dev) return join(dir, name)
      }
    }
  } catch {
    /* unreadable dir / no inode: the realpath spelling is the best key */
  }
  return real
}
