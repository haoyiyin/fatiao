// permissions.ts — macOS TCC permission state / prompt / deep-link wrapper.
//
// This is a THIN, never-throwing wrapper over Electron's
// `systemPreferences.getMediaAccessStatus` / `askForMediaAccess` plus a
// System Settings deep link (`shell.openExternal`). It deliberately sits
// BEHIND `./pluginHost/mediaGate.ts`: that gate is the capability-driven
// decision of whether the app may prompt for `media` at all; this module only
// reports current state, requests the OS prompt, and opens the relevant
// Settings pane. It never widens who is allowed to prompt.
//
// Contract (locked by permissions.selfcheck.mjs):
//   - Every entry point is a no-op on win32 (and any non-darwin platform).
//   - No entry point ever throws; failures collapse to a neutral state.
//   - `getMediaAccessState` always returns a typed MediaAccessState.
//
// No renderer coupling. Pure against the (typed) electron surface.

import * as electron from 'electron'

/** TCC media-access states surfaced to the renderer. Mirrors Electron. */
export type MediaAccessState =
  | 'not-determined'
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'unknown'

/** Types accepted by getMediaAccessStatus. */
export type MediaKind = 'microphone' | 'camera' | 'screen'

/** Types accepted by askForMediaAccess (screen has no prompt API). */
export type AskMediaKind = 'microphone' | 'camera'

/**
 * The state returned on platforms / hosts where TCC is not applicable and
 * when the Electron API is missing or misbehaving.
 */
export const NEUTRAL_MEDIA_ACCESS_STATE: MediaAccessState = 'unknown'

/**
 * The exact System Settings deep link for the Microphone privacy pane.
 * Documented value — asserted verbatim by permissions.selfcheck.mjs.
 */
export const MICROPHONE_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'

export const ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'

export const SCREEN_RECORDING_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'

type SystemPreferencesLike = {
  getMediaAccessStatus?: (mediaType: MediaKind) => unknown
  askForMediaAccess?: (mediaType: AskMediaKind) => Promise<boolean>
}

type ShellLike = {
  openExternal?: (url: string) => Promise<void>
}

function electronPrefs(): SystemPreferencesLike | undefined {
  // Namespace access: a missing property is `undefined` (never a load-time
  // SyntaxError), which is what lets this module survive an Electron stub that
  // does not define `systemPreferences` at all.
  return (electron as unknown as { systemPreferences?: SystemPreferencesLike }).systemPreferences
}

function electronShell(): ShellLike | undefined {
  return (electron as unknown as { shell?: ShellLike }).shell
}

function isMac(platform: NodeJS.Platform): boolean {
  return platform === 'darwin'
}

function normalizeState(value: unknown): MediaAccessState {
  switch (value) {
    case 'not-determined':
    case 'granted':
    case 'denied':
    case 'restricted':
    case 'unknown':
      return value
    default:
      return NEUTRAL_MEDIA_ACCESS_STATE
  }
}

/**
 * Current TCC state for `kind`. Non-darwin → neutral. Never throws.
 */
export function getMediaAccessState(
  kind: MediaKind = 'microphone',
  platform: NodeJS.Platform = process.platform,
): MediaAccessState {
  if (!isMac(platform)) return NEUTRAL_MEDIA_ACCESS_STATE
  try {
    const prefs = electronPrefs()
    const get = prefs?.getMediaAccessStatus
    if (typeof get !== 'function') return NEUTRAL_MEDIA_ACCESS_STATE
    return normalizeState(get.call(prefs, kind))
  } catch {
    return NEUTRAL_MEDIA_ACCESS_STATE
  }
}

/** Convenience alias for the microphone pane. */
export function getMicrophoneAccessState(
  platform: NodeJS.Platform = process.platform,
): MediaAccessState {
  return getMediaAccessState('microphone', platform)
}

/**
 * Ask the OS to grant `kind`. Returns true only on an explicit grant.
 * Non-darwin / missing API / any error → false. Never throws.
 */
export async function askForMediaAccess(
  kind: AskMediaKind = 'microphone',
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!isMac(platform)) return false
  try {
    const prefs = electronPrefs()
    const ask = prefs?.askForMediaAccess
    if (typeof ask !== 'function') return false
    return (await ask.call(prefs, kind)) === true
  } catch {
    return false
  }
}

/** Convenience alias for the microphone. */
export function askForMicrophoneAccess(
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return askForMediaAccess('microphone', platform)
}

/**
 * Open an arbitrary System Settings URL via `shell.openExternal`.
 * Non-darwin / missing API / any error → false. Never throws.
 */
export async function openSystemSettingsUrl(
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!isMac(platform)) return false
  try {
    const s = electronShell()
    const open = s?.openExternal
    if (typeof open !== 'function') return false
    await open.call(s, url)
    return true
  } catch {
    return false
  }
}

/**
 * Deep-link the user to the Microphone privacy pane so a denial can be undone.
 * Non-darwin / missing API / any error → false. Never throws.
 */
export function openMicrophoneSettings(
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return openSystemSettingsUrl(MICROPHONE_SETTINGS_URL, platform)
}

export function openAccessibilitySettings(
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return openSystemSettingsUrl(ACCESSIBILITY_SETTINGS_URL, platform)
}

export function openScreenRecordingSettings(
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return openSystemSettingsUrl(SCREEN_RECORDING_SETTINGS_URL, platform)
}
