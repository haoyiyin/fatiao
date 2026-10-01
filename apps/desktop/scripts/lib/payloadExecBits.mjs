// payloadExecBits.mjs — the POSIX executable bit on a staged engine payload.
//
// WHY THIS MODULE EXISTS
// A user installs Fatiao from Steam and it must work with no extra step ("开箱即用"). The native
// engine helper (`node_modules/@deepseek-ai/libreoffice-kit-<target>/bin/libreoffice-kit`) is a Mach-O
// binary on macOS and is spawned with its path; if its executable bit is gone the spawn fails with
// EACCES and the product reports `E_OFFICE_ENGINE` — a silent "the engine is broken" for every user
// of that build, with nothing on the build machine to hint at it (the build machine's copy very
// likely keeps the bit, because `fs.cp` preserves modes today).
//
// Two places measure memory, not intent:
//   * Fatiao ships macOS arm64 + Windows x64/arm64 only, so the platforms that CARE about the bit
//     are the darwin ones (and linux, which is the dev box's wasm payload — it carries no helper).
//   * The bit can be lost between `pnpm install` and the user's machine: an archive that does not
//     record modes, a copy that does not preserve them, a re-generated payload, a zip step.
//
// So: the staging step ENFORCES the bit and records it in the receipt, and the packaging gate
// ASSERTS it from the files on disk (the receipt is evidence, never the source of truth — gates that
// trust a recorded field cannot catch a payload assembled by an older script).

import { chmod, stat } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { join } from 'node:path'

/** Where the prebuilt helper lives inside a staged engine package (`.exe` on Windows). */
export const ENGINE_HELPER_REL = ['bin/libreoffice-kit', 'bin/libreoffice-kit.exe']

/** The mode a POSIX helper must have to be spawnable. */
export const HELPER_MODE = 0o755

/**
 * Does a staged payload for this target need a POSIX executable bit?
 *
 * Windows has no such bit (the `.exe` extension is what makes it runnable), and `linux-x64` ships
 * the wasm payload, which carries no native helper at all.
 */
export function needsPosixExecBit(platform) {
  return platform.startsWith('darwin')
}

/** `mode & 0o111` — true when any execute bit is set. */
export function isExecutable(mode) {
  return (mode & 0o111) !== 0
}

/** The helper relative path that exists in this engine package, or null. */
export function findEngineHelperRel(engineDir, { exists = (p) => statSync(p, { throwIfNoEntry: false }) } = {}) {
  for (const rel of ENGINE_HELPER_REL) {
    if (exists(join(engineDir, rel))) return rel
  }
  return null
}

/**
 * Enforce the bit on a POSIX helper. Returns the mode it ended up with and whether anything changed,
 * so the caller can report a repair instead of hiding it.
 */
export async function enforcePosixExecBit(abs, mode = HELPER_MODE) {
  const before = (await stat(abs)).mode & 0o777
  if (before === mode) return { mode: before, changed: false }
  await chmod(abs, mode)
  return { mode: (await stat(abs)).mode & 0o777, changed: true }
}

/**
 * The gate's check, kept here so it is unit-testable without a 146 MB payload.
 *
 * `files` is the set of relative paths that exist under `engineDir` (the payload walk the gate
 * already does), so no extra filesystem access is needed in the hot path.
 */
export function checkEngineHelper(platform, engineDir, files) {
  const problems = []
  const facts = []
  const rel = ENGINE_HELPER_REL.find((candidate) => files.includes(candidate))
    ?? ENGINE_HELPER_REL.find((candidate) => {
      try {
        return statSync(join(engineDir, candidate), { throwIfNoEntry: false })
      } catch {
        return false
      }
    })

  if (!rel) {
    if (platform.startsWith('win32')) problems.push('payload missing bin/libreoffice-kit.exe (the engine is spawned through it)')
    else if (needsPosixExecBit(platform)) problems.push('payload missing bin/libreoffice-kit (the engine is spawned through it)')
    else facts.push('no native helper (wasm payload) — nothing to make executable')
    return { problems, facts }
  }

  if (!needsPosixExecBit(platform)) {
    facts.push(`${rel} present (no POSIX exec bit on ${platform})`)
    return { problems, facts }
  }

  let mode
  try {
    mode = statSync(join(engineDir, rel)).mode & 0o777
  } catch (err) {
    problems.push(`cannot stat ${rel} (${err?.code ?? err})`)
    return { problems, facts }
  }
  if (!isExecutable(mode)) {
    problems.push(`${rel} is not executable (mode ${mode.toString(8)}) — macOS cannot spawn the engine, the app would report E_OFFICE_ENGINE for every conversion`)
  } else {
    facts.push(`${rel} executable (mode ${mode.toString(8)})`)
  }
  return { problems, facts }
}
