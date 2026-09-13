declare module 'turndown' {
  interface TurndownOptions {
    headingStyle?: 'setext' | 'atx'
    hr?: string
    bulletListMarker?: '-' | '+' | '*'
    codeBlockStyle?: 'indented' | 'fenced'
    fence?: '```' | '~~~'
    emDelimiter?: '_' | '*'
    strongDelimiter?: '__' | '**'
    linkStyle?: 'inlined' | 'referenced'
    linkReferenceStyle?: 'full' | 'collapsed' | 'shortcut'
    preformattedCode?: boolean
  }
  class TurndownService {
    constructor(options?: TurndownOptions)
    turndown(input: string | HTMLElement): string
    addRule(key: string, rule: { filter: string | string[] | ((node: unknown) => boolean); replacement: (content: string, node: unknown, options?: unknown) => string }): void
    keep(filter: string | string[] | ((node: unknown) => boolean)): void
    remove(filter: string | string[] | ((node: unknown) => boolean)): void
    use(plugin: (service: TurndownService) => void): TurndownService
    escape(str: string): string
  }
  export default TurndownService
}
