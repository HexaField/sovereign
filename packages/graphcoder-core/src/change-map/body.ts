// The steps of a pull request description and the block that binds them to the
// code. Steps are the bullets under "Mental model shifts" and the bullets of
// the numbered groups under "Change map". The block is an HTML comment:
//
//   <!-- change-map v1
//   s1: core/src/model.ts#Model.delete
//   1.1: rust/src/agent.rs rust/src/db/
//   -->

export interface Step {
  text: string
  /** The `code` spans of the text */
  code: string[]
}

export interface ChangeMapBody {
  /** Key `sN` is `shifts[N - 1]` */
  shifts: Step[]
  /** Key `G.B` is `groups[G - 1].items[B - 1]`; a group with no bullets is left out */
  groups: Array<{ title: string; items: Step[] }>
  /** Step key → entries; null when the body has no block */
  binding: Map<string, string[]> | null
  bindingErrors: string[]
}

// Both only at the start of a line: a `<!--` quoted inside a sentence is text.
const BLOCK = /^[ \t]*<!--[ \t]*change-map v1\b([\s\S]*?)-->/gm
const BLOCK_START = /^[ \t]*<!--[ \t]*change-map v1\b/m
const COMMENT = /^[ \t]*<!--[\s\S]*?-->/gm

/** The lines of a body outside fenced code blocks: an example in a fence is not a step or a block */
function unfenced(body: string): string {
  let fence: string | null = null
  const out: string[] = []
  for (const line of body.split(/\r?\n/)) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence === null && mark) fence = mark
    else if (fence !== null) {
      if (mark?.startsWith(fence)) fence = null
    } else out.push(line)
  }
  return out.join('\n')
}

// Group titles: "**1. Title (≈ +a / −b)**", "#### 1. Title" or "1. **Title**".
const GROUP_TITLES = [/^\*\*\s*\d+\.\s*(.+?)\s*\*\*/, /^#{3,6}\s*\d+\.\s*(.+)$/, /^\d+\.\s+\*\*(.+?)\*\*/]

function groupTitle(line: string): string | null {
  for (const re of GROUP_TITLES) {
    const m = re.exec(line)
    if (m) return m[1].replace(/\*\*/g, '').trim()
  }
  return null
}

/** The lines of the section named `name`: to the next heading at its level or above, or the other section */
function section(lines: string[], name: string): string[] {
  const heading = new RegExp(`^(#{2,6}\\s*|\\*\\*)${name}`, 'i')
  const start = lines.findIndex((l) => heading.test(l))
  if (start < 0) return []
  const level = /^#+/.exec(lines[start])?.[0].length ?? 5
  const out: string[] = []
  for (const line of lines.slice(start + 1)) {
    const next = /^(#+)\s/.exec(line)?.[1].length
    // A group title written as a heading of the section's own level stays inside it
    if (next !== undefined && (next < level || (next === level && groupTitle(line) === null))) break
    if (/^\*\*(Mental model shifts|Change map)\*\*\s*$/i.test(line)) break
    out.push(line)
  }
  return out
}

/** "- " or "* " bullets at the left edge (up to 3 spaces), with their indented continuation lines */
function bullets(lines: string[]): Step[] {
  const texts: string[] = []
  for (const line of lines) {
    const bullet = /^ {0,3}[-*] (.*)$/.exec(line)
    if (bullet) texts.push(bullet[1])
    else if (texts.length > 0 && /^\s+\S/.test(line)) texts[texts.length - 1] += ' ' + line.trim()
  }
  return texts.map((t) => {
    const text = t.trim()
    return { text, code: [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]) }
  })
}

function parseBinding(text: string): Pick<ChangeMapBody, 'binding' | 'bindingErrors'> {
  const blocks = [...text.matchAll(BLOCK)]
  if (blocks.length === 0) {
    return {
      binding: null,
      bindingErrors: BLOCK_START.test(text) ? ['The change-map block is not closed with `-->`.'] : []
    }
  }
  const binding = new Map<string, string[]>()
  const bindingErrors: string[] = []
  if (blocks.length > 1)
    bindingErrors.push(`The body has ${blocks.length} change-map blocks; only one block is allowed.`)
  for (const line of blocks[0][1].split('\n')) {
    if (line.trim() === '') continue
    const m = /^\s*(s\d+|\d+\.\d+):(.*)$/.exec(line)
    if (!m) bindingErrors.push(`The block line "${line.trim()}" is not \`<key>: <entries>\` with a key sN or G.B.`)
    else if (binding.has(m[1])) bindingErrors.push(`The key ${m[1]} is in the block twice.`)
    else binding.set(m[1], m[2].split(/\s+/).filter(Boolean))
  }
  return { binding, bindingErrors }
}

export function parseChangeMapBody(body: string): ChangeMapBody {
  const text = unfenced(body)
  const lines = text.replace(COMMENT, '').split('\n')

  const groups: Array<{ title: string; lines: string[] }> = []
  for (const line of section(lines, 'Change map')) {
    const title = groupTitle(line)
    if (title !== null) groups.push({ title, lines: [] })
    else if (groups.length > 0) groups[groups.length - 1].lines.push(line)
  }

  return {
    shifts: bullets(section(lines, 'Mental model shifts')),
    groups: groups.map((g) => ({ title: g.title, items: bullets(g.lines) })).filter((g) => g.items.length > 0),
    ...parseBinding(text)
  }
}
