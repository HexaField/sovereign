// @vitest-environment jsdom
// The thread's git context in a live DOM (jsdom, Solid's browser build). The header reads it, and it is slow: a git
// run per repo. Reading it must never suspend the reader's <Suspense>, or the header's org and thread name stay blank
// until the first answer lands.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { render } from 'solid-js/web'
import { Suspense } from 'solid-js'

import { clearGitCaches, createThreadGitContext } from './store.js'

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('createThreadGitContext', () => {
  let dispose: (() => void) | undefined

  afterEach(() => {
    dispose?.()
    document.body.innerHTML = ''
    clearGitCaches()
    vi.unstubAllGlobals()
  })

  it('does not suspend its reader while the first request is pending, and shows the answer when it lands', async () => {
    let answer: (res: Response) => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
    )

    const { contexts } = createThreadGitContext(() => 'thread-1')
    const root = document.body.appendChild(document.createElement('div'))
    dispose = render(
      () => (
        <Suspense fallback={<span>blank</span>}>
          <span>name</span>
          <span id="files">{contexts()?.length ?? 'none'}</span>
        </Suspense>
      ),
      root
    )
    await flush()

    expect(document.body.textContent).not.toContain('blank')
    expect(document.body.textContent).toContain('name')
    expect(document.getElementById('files')?.textContent).toBe('none')

    answer(
      new Response(
        JSON.stringify({
          contexts: [{ repoRoot: '/r', repoName: 'r', branch: 'b', baseBranch: 'main', aheadBy: 0, files: [] }]
        })
      )
    )
    await flush()
    await flush()

    expect(document.getElementById('files')?.textContent).toBe('1')
    expect(document.body.textContent).not.toContain('blank')
  })
})
