// @vitest-environment jsdom
// The Work view's desktop header row: the sort and the horizon left of the picker, the view picker right-most.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render } from 'solid-js/web'
import { setWorkspaceView, workspaceView } from '../workspace/store.js'
import { ReviewHeader } from './ReviewHeader.js'

let dispose: (() => void) | undefined
beforeEach(() => setWorkspaceView('work'))
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

describe('ReviewHeader', () => {
  it('holds the sort, the horizon and, right-most, the view picker; Files switches back', () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    dispose = render(() => <ReviewHeader />, root)
    const header = root.querySelector('[data-testid="review-top-row"]')!
    const picker = header.querySelector<HTMLElement>('[data-testid="view-picker"]')!
    expect(picker.textContent).toContain('Work')
    expect(header.lastElementChild!.contains(picker)).toBe(true)
    const sort = header.querySelector<HTMLSelectElement>('[data-testid="work-sort"]')!
    const horizon = header.querySelector<HTMLSelectElement>('[data-testid="review-horizon"]')!
    expect([...sort.options].map((o) => o.textContent)).toEqual(['Priority', 'Latest activity', 'Latest by us'])
    expect(sort.compareDocumentPosition(horizon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    picker.click()
    const files = [...header.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === 'Files')!
    files.click()
    expect(workspaceView()).toBe('files')
  })
})
