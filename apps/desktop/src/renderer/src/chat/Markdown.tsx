import { memo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Components } from 'react-markdown'

const REMARK_PLUGINS = [remarkGfm]

function safeHref(href: string | undefined): string | null {
  if (!href) return null
  const trimmed = href.trim()
  const lowered = trimmed.toLowerCase()
  if (lowered.startsWith('https:') || lowered.startsWith('http:')) {
    return trimmed
  }
  // ponytail: mailto/ftp later if needed
  return null
}

const components: Components = {
  a({ href, children, ...props }) {
    const safe = safeHref(href)
    if (safe === null) {
      return <span>{children}</span>
    }
    return (
      <a href={safe} target="_blank" rel="noreferrer noopener" {...props}>
        {children}
      </a>
    )
  },
}

function MarkdownInner({ children }: { children: string }): JSX.Element {
  const text = children ?? ''
  return (
    <div className="ft-md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
}

export const Markdown = memo(MarkdownInner)
