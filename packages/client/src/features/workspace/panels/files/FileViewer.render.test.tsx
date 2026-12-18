// @vitest-environment jsdom
// The file viewer for video, audio and binary files: a player that streams from the view URL, or a
// "can't preview" note. Neither reads the file's content.

import { describe, it, expect, afterEach } from 'vitest'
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
