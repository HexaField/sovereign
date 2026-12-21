// The `📎 name (path)` lines the input area appends to a message that carries uploaded files. They are part of the
// message text, so the agent reads the paths and history keeps them: the bubble turns them back into file chips.

export interface UploadedFileRef {
  /** The name the user's file had. */
  name: string
  /** The stored upload's absolute path. */
  path: string
}

const LINE = '📎 '

function parseLine(line: string): UploadedFileRef | null {
  if (!line.startsWith(LINE) || !line.endsWith(')')) return null
  // The path is absolute and has no " (/" in it; the name may hold parentheses.
  const open = line.lastIndexOf(' (/')
  if (open <= LINE.length - 1) return null
  const name = line.slice(LINE.length, open)
  const path = line.slice(open + 2, -1)
  return name && path ? { name, path } : null
}

const ATTACHED = '[File attached: '
const DASH = ' — /'

function parseAttachedLine(line: string): UploadedFileRef | null {
  if (!line.startsWith(ATTACHED) || !line.endsWith(']')) return null
  const dash = line.lastIndexOf(DASH)
  if (dash < ATTACHED.length) return null
  const name = line.slice(ATTACHED.length, dash)
  const path = line.slice(dash + 3, -1)
  return name && path ? { name, path } : null
}

/**
 * Split the trailing upload lines off a user message: the `📎 name (path)` lines the input area wrote and, after them
 * in history, the `[File attached: name — path]` lines the backend adds for a file it does not inline. A name without
 * an absolute path (not uploaded) stays text. The backend's line names a second stored copy of a file the user line
 * already names, so it only makes a chip for a name no user line has.
 */
export function splitUploadLines(text: string): { text: string; files: UploadedFileRef[] } {
  const lines = text.split('\n')
  let end = lines.length
  const attached: UploadedFileRef[] = []
  while (end > 0) {
    const ref = parseAttachedLine(lines[end - 1])
    if (!ref) break
    attached.unshift(ref)
    end--
  }
  const uploaded: UploadedFileRef[] = []
  while (end > 0) {
    const ref = parseLine(lines[end - 1])
    if (!ref) break
    uploaded.unshift(ref)
    end--
  }
  const files = [...uploaded, ...attached.filter((a) => !uploaded.some((u) => u.name === a.name))]
  if (!files.length) return { text, files }
  return { text: lines.slice(0, end).join('\n').trimEnd(), files }
}
