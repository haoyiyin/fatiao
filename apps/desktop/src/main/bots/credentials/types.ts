// bots/credentials/types.ts — vocabulary for the per-bot encrypted credential vault.
//
// Pure types + constants only: no electron, no fs, so every seat (host IPC,
// agent tools, selfchecks) can share one definition without side effects.

export type BotCredentialKind = 'login' | 'api_key'

export type BotAuthScheme = 'bearer' | 'header' | 'basic'

/** POSIX-style environment variable name accepted for bash env injection. */
export const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/

export interface BotLoginMetadata {
  id: string
  label: string
  kind: 'login'
  domains: string[]
  username: string
  notes?: string
  hasSecret: true
  createdAt: number
  updatedAt: number
}

export interface BotApiKeyMetadata {
  id: string
  label: string
  kind: 'api_key'
  allowedDomains: string[]
  authScheme: BotAuthScheme
  headerName?: string
  envVarName?: string
  allowBashEnv: boolean
  notes?: string
  hasSecret: true
  createdAt: number
  updatedAt: number
}

export type BotCredentialMetadata = BotLoginMetadata | BotApiKeyMetadata

export type BotCredentialCreateInput =
  | {
      kind: 'login'
      label: string
      domains: string[]
      username: string
      password: string
      notes?: string
    }
  | {
      kind: 'api_key'
      label: string
      allowedDomains: string[]
      authScheme: BotAuthScheme
      headerName?: string
      envVarName?: string
      allowBashEnv?: boolean
      apiKey: string
      notes?: string
    }

export type BotCredentialUpdateInput = {
  label?: string
  domains?: string[]
  username?: string
  password?: string
  allowedDomains?: string[]
  authScheme?: BotAuthScheme
  headerName?: string | null
  envVarName?: string | null
  allowBashEnv?: boolean
  apiKey?: string
  notes?: string | null
}

export interface ResolvedLoginCredential {
  meta: BotLoginMetadata
  password: string
}

export interface ResolvedApiKeyCredential {
  meta: BotApiKeyMetadata
  apiKey: string
}

export type ResolvedBotCredential = ResolvedLoginCredential | ResolvedApiKeyCredential
