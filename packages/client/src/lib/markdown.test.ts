// @vitest-environment jsdom
import { describe, it, expect, beforeAll, vi } from 'vitest'
import {
  renderMarkdown,
  refreshWorkspaceFiles,
  setWorkspaceFilesForTests,
  sanitizeHtml,
  processMarkdown
} from './markdown.js'
import { setActiveWorkspace } from '../features/workspace/store.js'

// Access internal module state for testing tilde expansion.
// The workspace file cache populates absoluteToRelative, which getHomeDir()
// scans for the /home/<user>/ or /Users/<user>/ prefix.
// We import the module and seed the cache directly via the exported refresh +
// a manual workspace load stub — but since the cache is module-private,
// the simplest approach is to test the output behaviour with markdown links
// (Phase 0), which chip unconditionally for absolute paths.

describe('renderMarkdown', () => {
  it('converts markdown to HTML', () => {
    const result = renderMarkdown('**bold**')
    expect(result).toContain('<strong>bold</strong>')
  })

  it('converts headings', () => {
    const result = renderMarkdown('# Hello')
    expect(result).toContain('<h1')
    expect(result).toContain('Hello')
  })

  it('converts links', () => {
    const result = renderMarkdown('[link](https://example.com)')
    expect(result).toContain('<a href="https://example.com"')
    expect(result).toContain('target="_blank"')
  })

  it('handles empty string', () => {
    const result = renderMarkdown('')
    expect(result).toBe('')
  })

  it('converts code blocks', () => {
    const result = renderMarkdown('```js\nconst x = 1\n```')
    expect(result).toContain('<code')
    expect(result).toContain('const x = 1')
  })
})

describe('file chip — markdown link resolution', () => {
  it('chips file:/// URI even when path is not in workspace cache', () => {
    const md =
      '[`011-knowledge-ecology-ontology-plan.md`](file:///Users/alex/workspaces/atlasresearch/.specs/011-knowledge-ecology-ontology-plan.md)'
    const result = renderMarkdown(md)
    expect(result).toContain('class="file-chip"')
    expect(result).toContain(
      'data-file-path="/Users/alex/workspaces/atlasresearch/.specs/011-knowledge-ecology-ontology-plan.md"'
    )
    // label text comes from the inner content
    expect(result).toContain('011-knowledge-ecology-ontology-plan.md')
    // must NOT remain as a plain <a> link
    expect(result).not.toMatch(/<a\s+href="file:\/\//)
  })

  it('chips file://localhost/ URI', () => {
    const md = '[plan](file://localhost/Users/alex/workspaces/atlasresearch/.specs/plan.md)'
    const result = renderMarkdown(md)
    expect(result).toContain('class="file-chip"')
    expect(result).toContain('data-file-path="/Users/alex/workspaces/atlasresearch/.specs/plan.md"')
  })

  it('decodes percent-encoded characters in file:// URIs', () => {
    const md = '[file](file:///Users/alex/my%20docs/plan.md)'
    const result = renderMarkdown(md)
    expect(result).toContain('class="file-chip"')
    expect(result).toContain('data-file-path="/Users/alex/my docs/plan.md"')
  })

  it('preserves external https:// links as <a> tags', () => {
    const md = '[docs](https://example.com/page)'
    const result = renderMarkdown(md)
    expect(result).toContain('<a href="https://example.com/page"')
    expect(result).not.toContain('class="file-chip"')
  })

  it('uses label text as chip display name', () => {
    const md = '[My Plan](file:///Users/alex/workspaces/atlasresearch/.specs/plan.md)'
    const result = renderMarkdown(md)
    expect(result).toContain('My Plan')
    expect(result).toContain('class="file-chip"')
  })
})

describe('injectCodeLinks — URL linkification inside inline code', () => {
  it('wraps a bare https URL inside an inline code span in an <a> tag', () => {
    const result = renderMarkdown('Visit `https://example.com` for docs.')
    expect(result).toContain('<code>')
    expect(result).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">')
  })

  it('wraps a bare http URL inside an inline code span', () => {
    const result = renderMarkdown('`http://localhost:3000`')
    expect(result).toContain('<a href="http://localhost:3000"')
  })

  it('preserves the <code> wrapper so styling and copy-button still apply', () => {
    const result = renderMarkdown('`https://example.com`')
    expect(result).toContain('<code>')
    expect(result).toContain('</code>')
    // The <a> must appear inside the <code>
    const codeStart = result.indexOf('<code>')
    const codeEnd = result.indexOf('</code>')
    const linkStart = result.indexOf('<a href="https://example.com"')
    expect(linkStart).toBeGreaterThan(codeStart)
    expect(linkStart).toBeLessThan(codeEnd)
  })

  it('does not linkify URLs inside fenced code blocks', () => {
    const result = renderMarkdown('```\nhttps://example.com\n```')
    expect(result).toContain('<pre>')
    // Must not inject <a> inside a pre block
    const preContent = result.slice(result.indexOf('<pre>'), result.indexOf('</pre>'))
    expect(preContent).not.toContain('<a href=')
  })

  it('leaves inline code without URLs unchanged', () => {
    const result = renderMarkdown('`npm install`')
    expect(result).toContain('<code>npm install</code>')
    expect(result).not.toContain('<a href=')
  })

  it('trims trailing punctuation from the linked URL', () => {
    const result = renderMarkdown('See `https://example.com/path.`')
    expect(result).toContain('href="https://example.com/path"')
    expect(result).not.toContain('href="https://example.com/path."')
  })

  it('decodes HTML-escaped ampersands in the href attribute', () => {
    // marked HTML-escapes & to &amp; inside code spans
    const result = renderMarkdown('`https://example.com/path?a=1&b=2`')
    // href should have real & (decoded), display text keeps &amp; (escaped)
    expect(result).toContain('href="https://example.com/path?a=1&b=2"')
  })

  it('handles multiple URLs in one code span', () => {
    const result = renderMarkdown('`https://one.com and https://two.com`')
    const linkCount = (result.match(/<a href=/g) || []).length
    expect(linkCount).toBe(2)
  })

  it('does not re-wrap URLs that are already inside an <a> tag from file chip injection', () => {
    // A plain markdown link does not produce a <code> tag, so no double-wrapping possible
    const result = renderMarkdown('[https://example.com](https://example.com)')
    const linkCount = (result.match(/<a href=/g) || []).length
    expect(linkCount).toBe(1)
  })
})

describe('file chip — tilde path expansion', () => {
  it('chips a markdown link with ~/... path even without cached home dir', () => {
    // Phase 0 handles markdown links: [label](path). ~/... paths get chipped
    // unconditionally (same as absolute paths) — the click handler resolves
    // the tilde server-side. Without a cached home dir, expandTilde returns
    // the path unchanged, but it still becomes a file-chip.
    const md = '[memory](~/.sovereign/memory/project_membrane-first-threading.md)'
    const result = renderMarkdown(md)
    expect(result).toContain('class="file-chip"')
    expect(result).toContain('data-file-path="~/.sovereign/memory/project_membrane-first-threading.md"')
    expect(result).not.toContain('<a href="~/')
  })

  it('preserves paths that do not start with ~/', () => {
    const md = '[file](/absolute/path/to/file.md)'
    const result = renderMarkdown(md)
    // Should chip as an absolute path (Phase 0 unconditional)
    expect(result).toContain('class="file-chip"')
    expect(result).toContain('data-file-path="/absolute/path/to/file.md"')
  })
})

// Runs last: it fills the module's workspace caches, which the tests above expect empty.
describe('file chip — paths known to the workspace', () => {
  const ROOT = '/home/u/.sovereign'
  const DEEP = 'membranes/atlas/grants/opportunities/call.md'
  beforeAll(() =>
    setWorkspaceFilesForTests([
      {
        name: 'membranes/coasys/plans/sdk-auth-tree-2026-10.html',
        path: `${ROOT}/membranes/coasys/plans/sdk-auth-tree-2026-10.html`
      },
      {
        name: 'membranes/coasys/plans/sdk-auth-tree-2026-10.json',
        path: `${ROOT}/membranes/coasys/plans/sdk-auth-tree-2026-10.json`
      },
      { name: DEEP, path: `${ROOT}/${DEEP}` }
    ])
  )
  const chipFor = (md: string) => renderMarkdown(md).match(/data-file-path="([^"]+)"/)?.[1]

  it('chips a ~/ path in backticks (regression: the adam thread)', () => {
    expect(chipFor('Page: `~/.sovereign/membranes/coasys/plans/sdk-auth-tree-2026-10.html`.')).toBe(
      `${ROOT}/membranes/coasys/plans/sdk-auth-tree-2026-10.html`
    )
  })

  it('chips an absolute path in backticks', () => {
    expect(chipFor(`See \`${ROOT}/${DEEP}\``)).toBe(`${ROOT}/${DEEP}`)
  })

  it('leaves an unknown absolute or ~/ path in backticks as code', () => {
    const html = renderMarkdown('Run `~/bin/not-a-workspace-file.sh` or `/etc/hosts.conf`')
    expect(html).not.toContain('file-chip')
    expect(html).toContain('<code>~/bin/not-a-workspace-file.sh</code>')
  })

  it('asks the server about a path no file list knows, then chips it if it exists (regression: coasys .specs)', async () => {
    const SPEC = `/home/u/workspaces/coasys/.specs/PLAN_20_AUTH_AND_EVENT_DELIVERY.md`
    const MISSING = `/home/u/workspaces/coasys/.specs/NOPE.md`
    const asked: string[][] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        const { paths } = JSON.parse(init.body) as { paths: string[] }
        asked.push(paths)
        return { ok: true, json: async () => ({ files: paths.filter((p) => p === SPEC) }) }
      })
    )
    const md = `Plan: \`${SPEC}\` and ${MISSING}`
    // First render: unknown, so plain text, and both paths are queued.
    expect(renderMarkdown(md)).not.toContain('file-chip')
    await new Promise((r) => setTimeout(r, 120))
    // One batch; it may also carry paths earlier renders in this file queued.
    expect(asked).toHaveLength(1)
    expect(asked[0]).toEqual(expect.arrayContaining([SPEC, MISSING]))
    // After the answer: the existing file chips, the missing one stays text, nothing is asked again.
    const html = renderMarkdown(md)
    expect(chipFor(md)).toBe(SPEC)
    expect(html).toContain(MISSING)
    expect(html.match(/file-chip"/g)).toHaveLength(1)
    renderMarkdown(md)
    await new Promise((r) => setTimeout(r, 120))
    expect(asked).toHaveLength(1)
    vi.unstubAllGlobals()
  })

  it('asks again after a failed check, with no new render (regression: chips missing after a server restart)', async () => {
    vi.useFakeTimers()
    const SPEC = '/home/u/workspaces/coasys/.specs/RETRY.md'
    const answers: Array<'down' | 503 | 'up'> = ['down', 503, 'up']
    const asked: string[][] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        const { paths } = JSON.parse(init.body) as { paths: string[] }
        asked.push(paths)
        const answer = answers.shift() ?? 'up'
        if (answer === 'down') throw new TypeError('Failed to fetch')
        if (answer === 503) return { ok: false, status: 503, json: async () => ({}) }
        return { ok: true, json: async () => ({ files: paths.filter((p) => p === SPEC) }) }
      })
    )
    try {
      const md = `Spec: ${SPEC}`
      expect(renderMarkdown(md)).not.toContain('file-chip')
      // Only timers run from here on: the cached render of md never asks the server itself.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(asked.filter((paths) => paths.includes(SPEC))).toHaveLength(3)
      expect(chipFor(md)).toBe(SPEC)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('still chips plain-text ~/ paths, relative paths and bare names', () => {
    expect(chipFor('Open ~/.sovereign/membranes/coasys/plans/sdk-auth-tree-2026-10.json now')).toBe(
      `${ROOT}/membranes/coasys/plans/sdk-auth-tree-2026-10.json`
    )
    expect(chipFor(`Open \`${DEEP}\``)).toBe(`${ROOT}/${DEEP}`)
    expect(chipFor('The data sits in `sdk-auth-tree-2026-10.json`.')).toBe(
      `${ROOT}/membranes/coasys/plans/sdk-auth-tree-2026-10.json`
    )
  })
})

// Runs last: it reloads the workspace caches from a stubbed server.
describe('file chip — workspace file lists', () => {
  it('chips workspace files before the project trees answer (regression: 80 trees, one by one, held every chip back)', async () => {
    const ORG = '/home/u/workspaces/org-x'
    const SOV = '/home/u/.sovereign'
    const projects = ['p1', 'p2'].map((id) => ({ id, name: id, repoPath: `${ORG}/${id}` }))
    const trees: Array<{ url: string; resolve: (res: unknown) => void }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/projects')) return Promise.resolve({ ok: true, json: async () => projects })
        if (url.includes('/api/files/tree')) return new Promise((resolve) => trees.push({ url, resolve }))
        if (url.includes('/api/files/workspace'))
          return Promise.resolve({
            ok: true,
            json: async () => ({ entries: [{ name: 'membranes/x/PLAN.md', path: `${SOV}/membranes/x/PLAN.md` }] })
          })
        return Promise.resolve({ ok: false, json: async () => ({}) })
      })
    )
    const chipFor = (md: string) => renderMarkdown(md).match(/data-file-path="([^"]+)"/)?.[1]
    try {
      setActiveWorkspace('org-x')
      refreshWorkspaceFiles()
      // The first project tree is still unanswered, and the workspace file chips already.
      await vi.waitFor(() => expect(trees).toHaveLength(1))
      await vi.waitFor(() => expect(chipFor('See `PLAN.md`')).toBe(`${SOV}/membranes/x/PLAN.md`))
      // The trees still load, one after another, and their files chip too.
      for (let i = 0; i < projects.length; i++) {
        await vi.waitFor(() => expect(trees).toHaveLength(i + 1))
        trees[i].resolve({
          ok: true,
          json: async () => ({
            entries: [{ name: `p${i + 1}.md`, type: 'file', path: `${ORG}/p${i + 1}/p${i + 1}.md` }]
          })
        })
      }
      await vi.waitFor(() => expect(chipFor('Read `p2.md` first')).toBe(`${ORG}/p2/p2.md`))
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('sanitizeHtml', () => {
  it('strips script tags', () => {
    expect(sanitizeHtml('<script>alert(1)</script><p>safe</p>')).toBe('<p>safe</p>')
  })

  it('strips event handler attributes', () => {
    const out = sanitizeHtml('<img src=x onerror=alert(1)>')
    expect(out).not.toContain('onerror')
    expect(out).not.toContain('alert')
  })

  it('strips javascript: hrefs', () => {
    const out = sanitizeHtml('<a href="javascript:alert(1)">x</a>')
    expect(out).not.toContain('javascript:')
  })

  // Pattern stripping missed each of these.
  it.each([
    ['an unclosed script', '<p>a</p><script>alert(1)'],
    ['a split script tag', '<scr<script></script>ipt>alert(1)</script>'],
    ['an iframe', '<iframe src="https://evil.example"></iframe>'],
    ['an object', '<object data="https://evil.example/x.swf"></object>'],
    ['an svg handler', '<svg><animate onbegin=alert(1) attributeName=x dur=1s></animate></svg>'],
    ['a data: html link', '<a href="data:text/html,<script>alert(1)</script>">x</a>'],
    ['a form action', '<form action="javascript:alert(1)"><button>x</button></form>']
  ])('removes %s', (_name, html) => {
    const out = sanitizeHtml(html)
    expect(out).not.toMatch(/<script|<iframe|<object|onbegin|javascript:|data:text\/html/i)
  })

  it('keeps file chips and external links as rendered', () => {
    const chip =
      '<span class="file-chip" data-file-path="a.ts" title="a.ts">📄 a.ts<button class="file-chip-copy" data-copy-path="a.ts" title="Copy path">⧉</button></span>'
    expect(sanitizeHtml(chip)).toBe(chip)
    const link = '<a href="https://x.example" target="_blank" rel="noopener noreferrer">x</a>'
    expect(sanitizeHtml(link)).toBe(link)
  })
})

describe('processMarkdown', () => {
  it('renders markdown', () => {
    expect(processMarkdown('**bold**')).toContain('<strong>bold</strong>')
  })

  it('does not let an inline img onerror through', () => {
    const out = processMarkdown('before\n\n<img src=x onerror=alert(1)>\n\nafter')
    expect(out).not.toContain('onerror')
    expect(out).not.toContain('alert(1)')
    expect(out).toContain('before')
  })

  it('does not let a script tag through', () => {
    const out = processMarkdown('text\n\n<script>alert(1)</script>')
    expect(out).not.toMatch(/<script/i)
    expect(out).toContain('text')
  })
})
