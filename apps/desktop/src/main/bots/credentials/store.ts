// bots/credentials/store.ts — per-bot encrypted credential vault.
//
// One file per bot: `<dataRoot>/bots/<botId>/credentials.enc` (works for
// `default` and custom bots alike). Secrets are sealed with the same OS-backed
// `secretBox` envelope as `agent/credentials.enc`; metadata stays plaintext so
// list/search never need to decrypt. Writes are atomic (`tmp` + chmod + rename)
// and corrupt/unreadable vaults fail closed instead of being overwritten.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { assertSafeBotId } from '../types'
import { decryptString, encryptString } from '../../agent/credentials/secretBox'
import { matchDomainUrl, normalizeDomainList } from './domainMatch'
import {
  ENV_VAR_NAME_PATTERN,
  type BotApiKeyMetadata,
  type BotAuthScheme,
  type BotCredentialCreateInput,
  type BotCredentialKind,
  type BotCredentialMetadata,
  type BotCredentialUpdateInput,
  type BotLoginMetadata,
  type ResolvedBotCredential,
} from './types'

export const BOT_CREDENTIAL_VAULT_VERSION = 1
export const BOT_CREDENTIAL_FILE_NAME = 'credentials.enc'

interface StoredLoginEntry {
  id: string
  label: string
  kind: 'login'
  domains: string[]
  username: string
  notes?: string
  sealedSecret: string
  createdAt: number
  updatedAt: number
}

interface StoredApiKeyEntry {
  id: string
  label: string
  kind: 'api_key'
  allowedDomains: string[]
  authScheme: BotAuthScheme
  headerName?: string
  envVarName?: string
  allowBashEnv: boolean
  notes?: string
  sealedSecret: string
  createdAt: number
  updatedAt: number
}

type StoredVaultEntry = StoredLoginEntry | StoredApiKeyEntry

interface StoredVaultFile {
  version: number
  entries: StoredVaultEntry[]
}

const HEADER_TOKEN_RE = /^[A-Za-z0-9-]+$/
const AUTH_SCHEMES = new Set<BotAuthScheme>(['bearer', 'header', 'basic'])

/** Compute the vault path, validating the bot id before it becomes a segment. */
export function botCredentialsPath(dataRoot: string, botId: string): string {
  const safe = assertSafeBotId(botId)
  return join(dataRoot, 'bots', safe, BOT_CREDENTIAL_FILE_NAME)
}

function vaultError(message: string): Error {
  return new Error(message)
}

function normalizeLabel(raw: unknown): string {
  if (typeof raw !== 'string') throw vaultError('Credential label must be a string')
  const value = raw.trim()
  if (!value) throw vaultError('Credential label must not be empty')
  return value
}

function normalizeUsername(raw: unknown): string {
  if (typeof raw !== 'string') throw vaultError('Credential username must be a string')
  const value = raw.trim()
  if (!value) throw vaultError('Credential username must not be empty')
  return value
}

function normalizeNonEmptySecret(raw: unknown, field: 'password' | 'apiKey'): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw vaultError(`Credential ${field} must be a non-empty string`)
  }
  return raw
}

function normalizeNotes(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw vaultError('Credential notes must be a string or null')
  return raw.length > 0 ? raw : undefined
}

function normalizeRequiredDomains(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw)) throw vaultError(`Credential ${field} must be an array`)
  const list = normalizeDomainList(raw as readonly string[])
  if (list.length === 0) throw vaultError(`Credential ${field} must contain at least one domain`)
  return list
}

function normalizeAllowedDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw vaultError('Credential allowedDomains must be an array')
  return normalizeDomainList(raw as readonly string[])
}

function normalizeAuthScheme(raw: unknown): BotAuthScheme {
  if (typeof raw !== 'string' || !AUTH_SCHEMES.has(raw as BotAuthScheme)) {
    throw vaultError('Credential authScheme must be bearer, header or basic')
  }
  return raw as BotAuthScheme
}

function normalizeHeaderName(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw vaultError('Credential headerName must be a string')
  const value = raw.trim()
  if (!value) throw vaultError('Credential headerName must not be empty')
  if (!HEADER_TOKEN_RE.test(value)) throw vaultError('Credential headerName contains invalid characters')
  return value
}

function normalizeEnvVarName(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw vaultError('Credential envVarName must be a string')
  const value = raw.trim()
  if (!value) throw vaultError('Credential envVarName must not be empty')
  if (!ENV_VAR_NAME_PATTERN.test(value)) {
    throw vaultError('Credential envVarName must match /^[A-Z_][A-Z0-9_]*$/')
  }
  return value
}

function normalizeAllowBashEnv(raw: unknown): boolean {
  if (raw === undefined) return false
  if (typeof raw !== 'boolean') throw vaultError('Credential allowBashEnv must be a boolean')
  return raw
}

function validateApiKeyInvariants(args: {
  allowedDomains: string[]
  authScheme: BotAuthScheme
  headerName?: string
  envVarName?: string
  allowBashEnv: boolean
}): void {
  if (args.authScheme === 'header' && !args.headerName) {
    throw vaultError('Credential headerName is required when authScheme is header')
  }
  if (args.allowBashEnv && !args.envVarName) {
    throw vaultError('Credential envVarName is required when allowBashEnv is true')
  }
  if (!args.allowBashEnv && args.allowedDomains.length === 0) {
    throw vaultError('Credential allowedDomains must contain at least one domain')
  }
}

function sealedSecretFor(secret: string): string {
  const encrypted = encryptString(secret)
  if (!encrypted.blob) throw vaultError('Failed to encrypt credential secret')
  return encrypted.blob
}

function toMetadata(entry: StoredVaultEntry): BotCredentialMetadata {
  if (entry.kind === 'login') {
    const meta: BotLoginMetadata = {
      id: entry.id,
      label: entry.label,
      kind: 'login',
      domains: [...entry.domains],
      username: entry.username,
      hasSecret: true,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    }
    if (entry.notes !== undefined) meta.notes = entry.notes
    return meta
  }
  const meta: BotApiKeyMetadata = {
    id: entry.id,
    label: entry.label,
    kind: 'api_key',
    allowedDomains: [...entry.allowedDomains],
    authScheme: entry.authScheme,
    allowBashEnv: entry.allowBashEnv,
    hasSecret: true,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
  if (entry.headerName !== undefined) meta.headerName = entry.headerName
  if (entry.envVarName !== undefined) meta.envVarName = entry.envVarName
  if (entry.notes !== undefined) meta.notes = entry.notes
  return meta
}

function parseStoredEntry(raw: unknown): StoredVaultEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw vaultError('Bot credential vault is corrupt: entry is not an object')
  }
  const r = raw as Record<string, unknown>
  if (typeof r['id'] !== 'string' || !r['id'].trim()) {
    throw vaultError('Bot credential vault is corrupt: invalid entry id')
  }
  if (typeof r['label'] !== 'string' || !r['label'].trim()) {
    throw vaultError('Bot credential vault is corrupt: invalid entry label')
  }
  if (typeof r['sealedSecret'] !== 'string' || !r['sealedSecret']) {
    throw vaultError('Bot credential vault is corrupt: missing sealed secret')
  }
  if (typeof r['createdAt'] !== 'number' || typeof r['updatedAt'] !== 'number') {
    throw vaultError('Bot credential vault is corrupt: invalid timestamps')
  }
  const id = r['id']
  const label = r['label']
  const sealedSecret = r['sealedSecret']
  const createdAt = r['createdAt']
  const updatedAt = r['updatedAt']
  const notes = normalizeNotes(r['notes'])
  const kind = r['kind']
  if (kind === 'login') {
    if (!Array.isArray(r['domains'])) throw vaultError('Bot credential vault is corrupt: invalid domains')
    const domains = normalizeDomainList(r['domains'] as readonly string[])
    if (domains.length === 0) throw vaultError('Bot credential vault is corrupt: empty domains')
    if (typeof r['username'] !== 'string' || !r['username'].trim()) {
      throw vaultError('Bot credential vault is corrupt: invalid username')
    }
    const entry: StoredLoginEntry = {
      id,
      label,
      kind: 'login',
      domains,
      username: r['username'].trim(),
      sealedSecret,
      createdAt,
      updatedAt,
    }
    if (notes !== undefined) entry.notes = notes
    return entry
  }
  if (kind === 'api_key') {
    if (!Array.isArray(r['allowedDomains'])) {
      throw vaultError('Bot credential vault is corrupt: invalid allowedDomains')
    }
    const allowedDomains = normalizeDomainList(r['allowedDomains'] as readonly string[])
    const authScheme = normalizeAuthScheme(r['authScheme'])
    const headerName = normalizeHeaderName(r['headerName'])
    const envVarName = normalizeEnvVarName(r['envVarName'])
    const allowBashEnv = normalizeAllowBashEnv(r['allowBashEnv'])
    validateApiKeyInvariants({ allowedDomains, authScheme, headerName, envVarName, allowBashEnv })
    const entry: StoredApiKeyEntry = {
      id,
      label,
      kind: 'api_key',
      allowedDomains,
      authScheme,
      allowBashEnv,
      sealedSecret,
      createdAt,
      updatedAt,
    }
    if (headerName !== undefined) entry.headerName = headerName
    if (envVarName !== undefined) entry.envVarName = envVarName
    if (notes !== undefined) entry.notes = notes
    return entry
  }
  throw vaultError('Bot credential vault is corrupt: unknown credential kind')
}

function readVault(dataRoot: string, botId: string): { path: string; entries: StoredVaultEntry[] } {
  const path = botCredentialsPath(dataRoot, botId)
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { path, entries: [] }
    }
    throw vaultError(
      `Unable to read bot credential vault: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw vaultError('Bot credential vault is corrupt: invalid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw vaultError('Bot credential vault is corrupt: root is not an object')
  }
  const root = parsed as Record<string, unknown>
  if (root['version'] !== BOT_CREDENTIAL_VAULT_VERSION) {
    throw vaultError(`Bot credential vault is corrupt: unsupported version ${String(root['version'])}`)
  }
  if (!Array.isArray(root['entries'])) {
    throw vaultError('Bot credential vault is corrupt: entries is not an array')
  }
  const entries = root['entries'].map(parseStoredEntry)
  const ids = new Set<string>()
  for (const entry of entries) {
    if (ids.has(entry.id)) throw vaultError('Bot credential vault is corrupt: duplicate credential id')
    ids.add(entry.id)
  }
  return { path, entries }
}

function writeVault(path: string, entries: StoredVaultEntry[]): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    /* Windows has no POSIX mode; directory ACL inherits from the data root */
  }
  const body = JSON.stringify({ version: BOT_CREDENTIAL_VAULT_VERSION, entries }, null, 2)
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(tmp, 0o600)
    } catch {
      /* best-effort on non-POSIX filesystems */
    }
    renameSync(tmp, path)
    try {
      chmodSync(path, 0o600)
    } catch {
      /* best-effort on non-POSIX filesystems */
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* tmp cleanup is best-effort */
    }
    throw err
  }
}

/** List one bot's credential metadata. Never returns secrets or ciphertext. */
export function listBotCredentials(dataRoot: string, botId: string): BotCredentialMetadata[] {
  return readVault(dataRoot, botId).entries.map(toMetadata)
}

function credentialRules(meta: BotCredentialMetadata): string[] {
  return meta.kind === 'login' ? meta.domains : meta.allowedDomains
}

function credentialMatchesDomain(meta: BotCredentialMetadata, domain: string): boolean {
  const raw = domain.trim()
  if (!raw) return true
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : `https://${raw.replace(/^\/+/, '')}/`
  return matchDomainUrl(candidate, credentialRules(meta)).ok
}

/** Search metadata only (never decrypts) for a bot. */
export function searchBotCredentials(
  dataRoot: string,
  botId: string,
  opts?: { query?: string; kind?: BotCredentialKind; domain?: string },
): BotCredentialMetadata[] {
  const query = typeof opts?.query === 'string' ? opts.query.trim().toLowerCase() : ''
  const domain = typeof opts?.domain === 'string' ? opts.domain.trim() : ''
  return listBotCredentials(dataRoot, botId).filter((meta) => {
    if (opts?.kind && meta.kind !== opts.kind) return false
    if (domain && !credentialMatchesDomain(meta, domain)) return false
    if (query) {
      const haystack = [
        meta.label,
        meta.kind,
        meta.notes ?? '',
        meta.kind === 'login' ? meta.username : meta.envVarName ?? '',
        meta.kind === 'api_key' ? meta.headerName ?? '' : '',
        ...credentialRules(meta),
      ]
        .join('\n')
        .toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
}

/** Create one credential in a bot's vault and return its non-secret metadata. */
export function createBotCredential(
  dataRoot: string,
  botId: string,
  input: BotCredentialCreateInput,
): BotCredentialMetadata {
  if (!input || typeof input !== 'object') throw vaultError('Credential input is required')
  const { path, entries } = readVault(dataRoot, botId)
  const now = Date.now()
  const id = randomUUID()
  let entry: StoredVaultEntry

  if (input.kind === 'login') {
    const label = normalizeLabel(input.label)
    const domains = normalizeRequiredDomains(input.domains, 'domains')
    const username = normalizeUsername(input.username)
    const password = normalizeNonEmptySecret(input.password, 'password')
    const notes = normalizeNotes(input.notes)
    entry = {
      id,
      label,
      kind: 'login',
      domains,
      username,
      sealedSecret: sealedSecretFor(password),
      createdAt: now,
      updatedAt: now,
    }
    if (notes !== undefined) entry.notes = notes
  } else if (input.kind === 'api_key') {
    const label = normalizeLabel(input.label)
    const allowedDomains = normalizeAllowedDomains(input.allowedDomains)
    const authScheme = normalizeAuthScheme(input.authScheme)
    const headerName = normalizeHeaderName(input.headerName)
    const envVarName = normalizeEnvVarName(input.envVarName)
    const allowBashEnv = normalizeAllowBashEnv(input.allowBashEnv)
    validateApiKeyInvariants({ allowedDomains, authScheme, headerName, envVarName, allowBashEnv })
    const apiKey = normalizeNonEmptySecret(input.apiKey, 'apiKey')
    const notes = normalizeNotes(input.notes)
    entry = {
      id,
      label,
      kind: 'api_key',
      allowedDomains,
      authScheme,
      allowBashEnv,
      sealedSecret: sealedSecretFor(apiKey),
      createdAt: now,
      updatedAt: now,
    }
    if (headerName !== undefined) entry.headerName = headerName
    if (envVarName !== undefined) entry.envVarName = envVarName
    if (notes !== undefined) entry.notes = notes
  } else {
    throw vaultError('Credential kind must be login or api_key')
  }

  entries.push(entry)
  writeVault(path, entries)
  return toMetadata(entry)
}

/** Update one credential in place (kind immutable); returns non-secret metadata. */
export function updateBotCredential(
  dataRoot: string,
  botId: string,
  id: string,
  patch: BotCredentialUpdateInput,
): BotCredentialMetadata {
  if (typeof id !== 'string' || !id.trim()) throw vaultError('Credential id is required')
  if (!patch || typeof patch !== 'object') throw vaultError('Credential patch is required')
  const { path, entries } = readVault(dataRoot, botId)
  const index = entries.findIndex((entry) => entry.id === id)
  if (index < 0) throw vaultError(`Bot credential not found: ${id}`)
  const existing = entries[index]!
  const now = Date.now()
  let next: StoredVaultEntry

  if (existing.kind === 'login') {
    const label = patch.label !== undefined ? normalizeLabel(patch.label) : existing.label
    const domains =
      patch.domains !== undefined
        ? normalizeRequiredDomains(patch.domains, 'domains')
        : existing.domains
    const username =
      patch.username !== undefined ? normalizeUsername(patch.username) : existing.username
    const notes =
      patch.notes !== undefined ? normalizeNotes(patch.notes) : existing.notes
    const sealedSecret =
      patch.password !== undefined
        ? sealedSecretFor(normalizeNonEmptySecret(patch.password, 'password'))
        : existing.sealedSecret
    next = {
      id: existing.id,
      label,
      kind: 'login',
      domains,
      username,
      sealedSecret,
      createdAt: existing.createdAt,
      updatedAt: now,
    }
    if (notes !== undefined) next.notes = notes
  } else {
    const label = patch.label !== undefined ? normalizeLabel(patch.label) : existing.label
    const allowedDomains =
      patch.allowedDomains !== undefined
        ? normalizeAllowedDomains(patch.allowedDomains)
        : existing.allowedDomains
    const authScheme =
      patch.authScheme !== undefined ? normalizeAuthScheme(patch.authScheme) : existing.authScheme
    const headerName =
      patch.headerName !== undefined
        ? normalizeHeaderName(patch.headerName)
        : existing.headerName
    const envVarName =
      patch.envVarName !== undefined
        ? normalizeEnvVarName(patch.envVarName)
        : existing.envVarName
    const allowBashEnv =
      patch.allowBashEnv !== undefined
        ? normalizeAllowBashEnv(patch.allowBashEnv)
        : existing.allowBashEnv
    validateApiKeyInvariants({ allowedDomains, authScheme, headerName, envVarName, allowBashEnv })
    const notes =
      patch.notes !== undefined ? normalizeNotes(patch.notes) : existing.notes
    const sealedSecret =
      patch.apiKey !== undefined
        ? sealedSecretFor(normalizeNonEmptySecret(patch.apiKey, 'apiKey'))
        : existing.sealedSecret
    next = {
      id: existing.id,
      label,
      kind: 'api_key',
      allowedDomains,
      authScheme,
      allowBashEnv,
      sealedSecret,
      createdAt: existing.createdAt,
      updatedAt: now,
    }
    if (headerName !== undefined) next.headerName = headerName
    if (envVarName !== undefined) next.envVarName = envVarName
    if (notes !== undefined) next.notes = notes
  }

  entries[index] = next
  writeVault(path, entries)
  return toMetadata(next)
}

/** Delete one credential. Returns false when the id was already absent. */
export function deleteBotCredential(dataRoot: string, botId: string, id: string): boolean {
  if (typeof id !== 'string' || !id.trim()) return false
  const { path, entries } = readVault(dataRoot, botId)
  const index = entries.findIndex((entry) => entry.id === id)
  if (index < 0) return false
  entries.splice(index, 1)
  writeVault(path, entries)
  return true
}

/** Decrypt one secret for a trusted caller. Never leaks ciphertext in errors. */
export function revealBotCredentialSecret(
  dataRoot: string,
  botId: string,
  id: string,
): { ok: true; secret: string } | { ok: false; error: string } {
  try {
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, error: 'Credential id is required' }
    }
    const { entries } = readVault(dataRoot, botId)
    const entry = entries.find((candidate) => candidate.id === id)
    if (!entry) return { ok: false, error: `Bot credential not found: ${id}` }
    const secret = decryptString(entry.sealedSecret)
    if (typeof secret !== 'string' || secret.length === 0) {
      return { ok: false, error: 'Failed to decrypt bot credential secret' }
    }
    return { ok: true, secret }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Decrypt + shape one credential for host-side use (HTTP auth, bash env, …). */
export function resolveBotCredentialForUse(
  dataRoot: string,
  botId: string,
  id: string,
): { ok: true; credential: ResolvedBotCredential } | { ok: false; error: string } {
  try {
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, error: 'Credential id is required' }
    }
    const { entries } = readVault(dataRoot, botId)
    const entry = entries.find((candidate) => candidate.id === id)
    if (!entry) return { ok: false, error: `Bot credential not found: ${id}` }
    const secret = decryptString(entry.sealedSecret)
    if (typeof secret !== 'string' || secret.length === 0) {
      return { ok: false, error: 'Failed to decrypt bot credential secret' }
    }
    if (entry.kind === 'login') {
      return {
        ok: true,
        credential: { meta: toMetadata(entry) as BotLoginMetadata, password: secret },
      }
    }
    return {
      ok: true,
      credential: { meta: toMetadata(entry) as BotApiKeyMetadata, apiKey: secret },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Resolve a list of bash-env credential ids for one bot. Every id must belong to
 * the bot, be an `api_key` with `allowBashEnv === true` and a valid `envVarName`;
 * duplicate env names or any bad id fail the whole request closed.
 */
export function resolveBotBashCredentials(
  dataRoot: string,
  botId: string,
  credentialIds: readonly string[],
):
  | {
      ok: true
      env: Record<string, string>
      secrets: string[]
      summary: Array<{ id: string; label: string; envVarName: string }>
    }
  | { ok: false; error: string } {
  try {
    if (!Array.isArray(credentialIds)) return { ok: false, error: 'credentialIds must be an array' }
    const { entries } = readVault(dataRoot, botId)
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    const env: Record<string, string> = {}
    const secrets: string[] = []
    const summary: Array<{ id: string; label: string; envVarName: string }> = []
    for (const id of credentialIds) {
      if (typeof id !== 'string' || !id.trim()) {
        return { ok: false, error: 'Invalid bot credential id' }
      }
      const entry = byId.get(id)
      if (!entry) return { ok: false, error: `Bot credential not found: ${id}` }
      if (entry.kind !== 'api_key') {
        return { ok: false, error: `Credential ${id} is not an api_key` }
      }
      if (entry.allowBashEnv !== true) {
        return { ok: false, error: `Credential ${id} is not allowed for bash env` }
      }
      if (!entry.envVarName || !ENV_VAR_NAME_PATTERN.test(entry.envVarName)) {
        return { ok: false, error: `Credential ${id} has no valid envVarName` }
      }
      if (Object.prototype.hasOwnProperty.call(env, entry.envVarName)) {
        return { ok: false, error: `Duplicate envVarName: ${entry.envVarName}` }
      }
      const secret = decryptString(entry.sealedSecret)
      if (typeof secret !== 'string' || secret.length === 0) {
        return { ok: false, error: `Failed to decrypt bot credential: ${id}` }
      }
      env[entry.envVarName] = secret
      secrets.push(secret)
      summary.push({ id: entry.id, label: entry.label, envVarName: entry.envVarName })
    }
    return { ok: true, env, secrets, summary }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Remove one bot's vault file plus any leftover atomic-write temp files. */
export function purgeBotCredentials(dataRoot: string, botId: string): void {
  const path = botCredentialsPath(dataRoot, botId)
  const dir = dirname(path)
  if (existsSync(path)) rmSync(path, { force: true })
  if (!existsSync(dir)) return
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (name.startsWith(`${BOT_CREDENTIAL_FILE_NAME}.tmp-`) || name.includes('.tmp-')) {
      rmSync(join(dir, name), { force: true })
    }
  }
}
