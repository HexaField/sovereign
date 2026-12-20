// @vitest-environment jsdom
// The file viewer for video, audio and binary files: a player that streams from the view URL, or a
// "can't preview" note. Neither reads the file's content.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render } from 'solid-js/web'
import { FileViewer } from './FileViewer.js'
import type { FileData } from './api.js'
import type { FileSession } from './session.js'

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

function mount(data: FileData): HTMLElement {
  const session = { path: () => data.path, data: () => data, draft: () => data.content } as unknown as FileSession
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(() => <FileViewer session={session} />, root)
  return root
}

describe('FileViewer: full screen', () => {
  const requestFullscreen = vi.fn(() => Promise.resolve())
  beforeEach(() => {
    requestFullscreen.mockClear()
    ;(HTMLElement.prototype as { requestFullscreen?: unknown }).requestFullscreen = requestFullscreen
  })
  afterEach(() => {
    delete (HTMLElement.prototype as { requestFullscreen?: unknown }).requestFullscreen
  })

  it('puts the frame of an image in full screen from its button', () => {
    const root = mount({ path: '/home/u/a.png', content: '', size: 10, binary: true })
    const button = root.querySelector<HTMLElement>('[data-testid=fullscreen-toggle]')!
    expect(button.textContent).toContain('Full screen')
    button.click()
    expect(requestFullscreen).toHaveBeenCalledTimes(1)
    const frame = (requestFullscreen.mock.contexts as HTMLElement[])[0]!
    expect(frame.classList.contains('media-fs')).toBe(true)
    expect(frame.querySelector('img')).not.toBeNull()
  })

  it('puts the frame of a video in full screen from its button', () => {
    const root = mount({ path: '/home/u/a.mp4', content: '', size: 10, binary: true })
    root.querySelector<HTMLElement>('[data-testid=fullscreen-toggle]')!.click()
    expect(requestFullscreen).toHaveBeenCalledTimes(1)
    expect((requestFullscreen.mock.contexts as HTMLElement[])[0]!.querySelector('video')).not.toBeNull()
  })

  it('toggles its label while the frame is the full screen element', () => {
    const root = mount({ path: '/home/u/a.png', content: '', size: 10, binary: true })
    const button = root.querySelector<HTMLElement>('[data-testid=fullscreen-toggle]')!
    const frame = root.querySelector<HTMLElement>('.media-fs')!
    Object.defineProperty(document, 'fullscreenElement', { value: frame, configurable: true })
    document.dispatchEvent(new Event('fullscreenchange'))
    expect(button.textContent).toContain('Exit full screen')
    expect(button.getAttribute('aria-pressed')).toBe('true')
    Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true })
    document.dispatchEvent(new Event('fullscreenchange'))
    expect(button.textContent).not.toContain('Exit')
  })

  it('has no button for text, audio or a binary file', () => {
    expect(
      mount({ path: '/home/u/a.txt', content: 'hi', size: 2, binary: false }).querySelector(
        '[data-testid=fullscreen-toggle]'
      )
    ).toBeNull()
    dispose?.()
    expect(
      mount({ path: '/home/u/a.mp3', content: '', size: 2, binary: true }).querySelector(
        '[data-testid=fullscreen-toggle]'
      )
    ).toBeNull()
  })
})

describe('FileViewer', () => {
  it('plays a video from the view URL and shows no text', () => {
    const root = mount({
      path: '/home/u/out/clip one.mp4',
      content: '',

      size: 11_600_000,
      binary: true
    })
    const video = root.querySelector('video')!
    expect(video.getAttribute('src')).toMatch(/^\/api\/files\/view\/home\/u\/out\/clip%20one\.mp4\?v=/)
    expect(video.hasAttribute('controls')).toBe(true)
    expect(video.getAttribute('preload')).toBe('metadata')
    expect(root.querySelector('pre')).toBeNull()
    expect(root.textContent).not.toContain("Can't preview")
  })

  it('plays audio in an <audio> element', () => {
    const root = mount({ path: '/home/u/a.mp3', content: '', size: 10, binary: true })
    expect(root.querySelector('audio')!.getAttribute('src')).toMatch(/^\/api\/files\/view\/home\/u\/a\.mp3/)
    expect(root.querySelector('video')).toBeNull()
  })

  it("says it can't preview another binary file, with its size", () => {
    const root = mount({ path: '/home/u/app.wasm', content: '', size: 2048, binary: true })
    expect(root.textContent).toContain("Can't preview this file (2.0 KB)")
    expect(root.querySelector('pre')).toBeNull()
    expect(root.querySelector('video')).toBeNull()
  })

  it('still shows a text file as text', () => {
    const root = mount({ path: '/home/u/a.txt', content: 'hello', size: 5, binary: false })
    expect(root.querySelector('pre')!.textContent).toBe('hello')
  })
})
