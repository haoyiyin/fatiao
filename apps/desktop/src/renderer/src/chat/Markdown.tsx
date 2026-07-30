import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Components } from 'react-markdown'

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

export function Markdown({ children }: { children: string }): JSX.Element {
  const text = children ?? ''
  return (
    <div className="ft-md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
}
