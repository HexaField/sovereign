import { sanitizeHtml } from '../../lib/markdown.js'
import { copyText } from '../../lib/copy-text.js'
export { sanitizeHtml, processMarkdown } from '../../lib/markdown.js'

export interface MarkdownContentProps {
  html: string
  class?: string
}

/** Extract language from a code block's class attribute */
export function detectLanguage(className: string): string {
  const match = className.match(/language-(\w+)/)
  return match?.[1] ?? ''
}

/** Copy text to clipboard - returns true on success */
export async function copyToClipboard(text: string): Promise<boolean> {
  return copyText(text)
}

export function MarkdownContent(props: MarkdownContentProps) {
  return (
    <div
      class={`markdown-content prose prose-sm max-w-none ${props.class ?? ''}`}
      innerHTML={sanitizeHtml(props.html)}
      style={{
        '--tw-prose-headings': 'var(--c-text-heading)',
        '--tw-prose-links': 'var(--c-accent)',
        '--tw-prose-code': 'var(--c-text)',
        color: 'var(--c-text)'
      }}
    />
  )
}
