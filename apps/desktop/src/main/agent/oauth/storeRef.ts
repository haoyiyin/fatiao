import type { FatiaoCredentialStore } from './types'

let _store: FatiaoCredentialStore | undefined

export function setOAuthCredentialStore(store: FatiaoCredentialStore | undefined): void {
  _store = store
}

export function getOAuthCredentialStore(): FatiaoCredentialStore | undefined {
  return _store
}
