// @vitest-environment jsdom
// Opening a file chip: video and audio get a player on the view URL and no content read; a binary
// file reported by the server gets a "can't preview" note instead of its bytes.

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'

const apiFetch = vi.fn()
vi.mock('./api.js', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }))
vi.mock('./mermaid.js', () => ({ renderMermaidIn: async () => {} }))

const flush = () => new Promise((r) => setTimeout(r, 0))

function chip(path: string): HTMLElement {
  const el = document.createElement('span')
  el.className = 'file-chip'
  el.dataset.filePath = path
  document.body.appendChild(el)
  return el
}

beforeAll(async () => {
  const { registerFileChipHandlers } = await import('./file-chip-handlers.js')
  registerFileChipHandlers()
})

beforeEach(() => {
  apiFetch.mockReset()
  document.body.innerHTML = ''
})

describe('file chip panel: full screen', () => {
  const requestFullscreen = vi.fn(() => Promise.resolve())
  beforeEach(() => {
    requestFullscreen.mockClear()
    ;(HTMLElement.prototype as { requestFullscreen?: unknown }).requestFullscreen = requestFullscreen
  })
  afterEach(() => {
    delete (HTMLElement.prototype as { requestFullscreen?: unknown }).requestFullscreen
  })

  it('puts a video panel body in full screen from its button', () => {
    chip('/home/u/a.mp4').click()
    const button = document.querySelector<HTMLElement>('.file-chip-expanded [data-testid=fullscreen-toggle]')!
    button.click()
    expect(requestFullscreen).toHaveBeenCalledTimes(1)
    const body = (requestFullscreen.mock.contexts as HTMLElement[])[0]!
    expect(body.classList.contains('file-chip-expanded-body')).toBe(true)
    expect(body.querySelector('video')).not.toBeNull()
  })

  it('has the button for an image, and none for audio or HTML', () => {
    chip('/home/u/a.png').click()
    expect(document.querySelector('.file-chip-expanded [data-testid=fullscreen-toggle]')).not.toBeNull()
    document.body.innerHTML = ''
    chip('/home/u/a.mp3').click()
    expect(document.querySelector('[data-testid=fullscreen-toggle]')).toBeNull()
    document.body.innerHTML = ''
    chip('/home/u/a.html').click()
    expect(document.querySelector('[data-testid=fullscreen-toggle]')).toBeNull()
  })
})

describe('file chip panel', () => {
  it('opens a video in a player on the view URL without reading the file', async () => {
    const el = chip('/home/u/out/sv-ad4m-convergence.mp4')
    el.click()
    const video = document.querySelector('.file-chip-expanded video')!
    expect(video.getAttribute('src')).toBe('/api/files/view/home/u/out/sv-ad4m-convergence.mp4')
    expect(video.hasAttribute('controls')).toBe(true)
    expect(video.getAttribute('preload')).toBe('metadata')
    await flush()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('opens audio in a player without reading the file', async () => {
    chip('/home/u/a.mp3').click()
    expect(document.querySelector('.file-chip-expanded audio')!.getAttribute('src')).toBe(
      '/api/files/view/home/u/a.mp3'
    )
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it("says it can't preview a binary file the server sends without content", async () => {
    apiFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ content: '', extension: 'wasm', binary: true, size: 2048 })
    })
    chip('/home/u/app.wasm').click()
    await flush()
    expect(document.querySelector('.file-chip-expanded-body')!.textContent).toContain(
      "Can't preview this file (2.0 KB)"
    )
    expect(document.querySelector('.file-chip-code')).toBeNull()
  })
})
