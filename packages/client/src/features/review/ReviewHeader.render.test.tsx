// @vitest-environment jsdom
// The Review view's desktop header row: the horizon at its left of the picker, the view picker right-most.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render } from 'solid-js/web'
import { setWorkspaceView, workspaceView } from '../workspace/store.js'
import { ReviewHeader } from './ReviewHeader.js'

let dispose: (() => void) | undefined
beforeEach(() => setWorkspaceView('review'))
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

describe('ReviewHeader', () => {
  it('holds the horizon and, right-most, the view picker; Files switches back', () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    dispose = render(() => <ReviewHeader />, root)
    const header = root.querySelector('[data-testid="review-top-row"]')!
    const picker = header.querySelector<HTMLElement>('[data-testid="view-picker"]')!
    expect(picker.textContent).toContain('Review')
    expect(header.lastElementChild!.contains(picker)).toBe(true)
    expect(header.querySelector('select')).not.toBeNull()
    picker.click()
    const files = [...header.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === 'Files')!
    files.click()
    expect(workspaceView()).toBe('files')
  })
})
