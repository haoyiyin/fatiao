// Simple INI store for [变量名] section in Generate/variable.ini.
// C# uses kernel32 WritePrivateProfileString (ANSI); we use UTF-8.
// pony-tail: if C# interop needed, add BOM or switch to ANSI encoding.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'

const SECTION = '变量名'

export class VariableStore {
  private _path = ''
  private _vars = new Map<string, string>()

  /** Set the Generate directory path (e.g. {dataRoot}/Generate) */
  setGenerateDir(dir: string): void {
    this._path = join(dir, 'variable.ini')
  }

  /** Load [变量名] section from disk */
  load(): void {
    if (!this._path || !existsSync(this._path)) return
    const content = readFileSync(this._path, 'utf-8')
    let inSection = false
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === `[${SECTION}]`) { inSection = true; continue }
      if (trimmed.startsWith('[')) { inSection = false; continue }
      if (!inSection) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx === -1) continue
      const key = trimmed.slice(0, eqIdx).trim()
      const value = trimmed.slice(eqIdx + 1).trim()
      if (key) this._vars.set(key, value)
    }
  }

  /** Persist in-memory vars to disk (UTF-8, \r\n line endings for CRLF compat) */
  save(): void {
    if (!this._path) return
    mkdirSync(dirname(this._path), { recursive: true })
    const lines = [`[${SECTION}]`]
    for (const [k, v] of this._vars) {
      lines.push(`${k}=${v}`)
    }
    writeFileSync(this._path, lines.join('\r\n') + '\r\n', 'utf-8')
  }

  get(name: string): string {
    return this._vars.get(name) ?? ''
  }

  set(name: string, value: string): void {
    this._vars.set(name, value)
    this.save()
  }
}
