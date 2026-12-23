// @vitest-environment jsdom
// The Actions view in a DOM: expanding a row, Ask, Done, and the add form's rules and microphone controls.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import type { Action } from '@sovereign/core'
import ActionsView from './ActionsView.js'
import type { ForgeApi } from './api.js'
import type { ThreadChoice } from './NodeCard.js'

const action = (id: string, over: Partial<Action> = {}): Action => ({
  id: `forge-action://acme/${id}`,
  membrane: 'acme',
  what: `Task ${id}`,
  why: `Why **${id}**`,
  how: `1. Do ${id}`,
  status: 'open',
  createdAt: '2026-11-01T10:00:00.000Z',
  ...over
})

const THREADS: ThreadChoice[] = [
  { id: 't1', label: 'Indexer', membraneId: 'acme' },
  { id: 't2', label: 'Release', membraneId: 'acme' }
]

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

function mount(list: Action[], api: Partial<ForgeApi> = {}, props: { local?: boolean; threadId?: string } = {}) {
  const [actions, setActions] = createSignal(list)
  const reload = vi.fn(async () => {})
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(
    () => (
      <ActionsView
        api={api as ForgeApi}
        actions={actions()}
        membranes={[{ id: 'acme', name: 'Acme', workspaceIds: [] }]}
        loading={false}
        error={null}
        reload={reload}
        threads={() => THREADS}
        onOpenThread={() => {}}
        membrane="acme"
        all
        {...props}
      />
    ),
    root
  )
  return { root, reload, setActions }
}

const q = <T extends HTMLElement>(root: HTMLElement, id: string): T => {
  const el = root.querySelector<T>(`[data-testid="${id}"]`)
  if (!el) throw new Error(`no ${id}`)
  return el
}
const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string): void => {
  el.value = text
  el.dispatchEvent(new InputEvent('input', { bubbles: true }))
}
const flush = () => new Promise((r) => setTimeout(r, 0))

describe('ActionsView', () => {
  it('shows each action by its what, and why and how rendered when expanded', () => {
    const { root } = mount([action('1', { threadId: 't1' })])
    expect(q(root, 'action-what').textContent).toBe('Task 1')
    expect(root.querySelector('[data-testid="action-why"]')).toBeNull()
    q(root, 'action-toggle').click()
    expect(q(root, 'action-why').innerHTML).toContain('<strong>1</strong>')
    expect(q(root, 'action-how').innerHTML).toContain('<li>')
    expect(q(root, 'action-thread').textContent).toBe('Indexer')
  })

  it('keeps an expanded row and a question being typed when the list reloads with new objects', () => {
    const list = [action('1', { threadId: 't1' }), action('2')]
    const { root, setActions } = mount(list)
    const row = () => root.querySelector('[data-action-id="forge-action://acme/1"]') as HTMLElement
    row().querySelector<HTMLElement>('[data-testid="action-toggle"]')!.click()
    row().querySelector<HTMLElement>('[data-testid="action-ask"]')!.click()
    type(row().querySelector('[data-testid="action-ask-input"]') as HTMLInputElement, 'half a ques')
    const before = row()
    setActions(structuredClone(list))
    expect(row()).toBe(before)
    expect(row().querySelector('[data-testid="action-why"]')).not.toBeNull()
    expect((row().querySelector('[data-testid="action-ask-input"]') as HTMLInputElement).value).toBe('half a ques')
  })

  it('sections by membrane and thread', () => {
    const { root } = mount([action('1', { threadId: 't1' }), action('2')])
    expect(q(root, 'actions-membrane-header').textContent).toBe('Acme')
    const heads = [...root.querySelectorAll('[data-testid="actions-thread-header"]')].map((h) => h.textContent)
    expect(heads).toEqual(['Indexer', 'No thread'])
  })

  it('hides closed actions until Done or All is picked, and the filter search narrows', () => {
    const { root } = mount([action('1'), action('2', { status: 'done', doneAt: '2026-11-02T00:00:00.000Z' })])
    expect(root.querySelectorAll('[data-testid="action-row"]')).toHaveLength(1)
    q(root, 'actions-status-all').click()
    expect(root.querySelectorAll('[data-testid="action-row"]')).toHaveLength(2)
    type(q<HTMLInputElement>(root, 'actions-search'), 'task 2')
    expect(root.querySelectorAll('[data-testid="action-row"]')).toHaveLength(1)
    expect(q(root, 'action-status').textContent).toContain('Done')
  })

  it('Ask sends the question through the ask route and says where it went', async () => {
    const askAction = vi.fn(async (_m: string, _id: string, _q: string) => ({
      action: action('1'),
      delivery: { threadId: 't1', sent: true }
    }))
    const { root } = mount([action('1', { threadId: 't1' })], { askAction })
    q(root, 'action-ask').click()
    const send = q<HTMLButtonElement>(root, 'action-ask-send')
    expect(send.disabled).toBe(true)
    expect(root.querySelector('[data-testid="action-ask-input-mic"]')).not.toBeNull()
    type(q<HTMLInputElement>(root, 'action-ask-input'), 'Which key?')
    send.click()
    await flush()
    expect(askAction).toHaveBeenCalledWith('acme', 'forge-action://acme/1', 'Which key?')
    expect(q(root, 'action-sent').textContent).toBe('Sent to Indexer')
  })

  it('Ask on an action with no thread offers a thread chooser, sets the thread, then asks', async () => {
    const calls: string[] = []
    const updateAction = vi.fn(async () => {
      calls.push('update')
      return action('2', { threadId: 't2' })
    })
    const askAction = vi.fn(async () => {
      calls.push('ask')
      return { action: action('2'), delivery: { threadId: 't2', sent: true } }
    })
    const { root } = mount([action('2')], { updateAction, askAction })
    q(root, 'action-ask').click()
    const pick = q<HTMLSelectElement>(root, 'action-ask-thread')
    type(q<HTMLInputElement>(root, 'action-ask-input'), 'Why now?')
    expect(q<HTMLButtonElement>(root, 'action-ask-send').disabled).toBe(true)
    pick.value = 't2'
    pick.dispatchEvent(new Event('change', { bubbles: true }))
    q(root, 'action-ask-send').click()
    await flush()
    expect(updateAction).toHaveBeenCalledWith('acme', 'forge-action://acme/2', { threadId: 't2' })
    expect(calls).toEqual(['update', 'ask'])
    expect(q(root, 'action-sent').textContent).toBe('Sent to Release')
  })

  it('Done and Drop close the action without a message, then reload', async () => {
    const closeAction = vi.fn(async () => action('1', { status: 'done' }))
    const { root, reload } = mount([action('1')], { closeAction })
    q(root, 'action-done').click()
    await flush()
    expect(closeAction).toHaveBeenCalledWith('acme', 'forge-action://acme/1', 'done')
    expect(reload).toHaveBeenCalled()
    q(root, 'action-drop').click()
    await flush()
    expect(closeAction).toHaveBeenLastCalledWith('acme', 'forge-action://acme/1', 'dropped')
  })

  it('Edit saves what, why, how and thread', async () => {
    const updateAction = vi.fn(async () => action('1'))
    const { root } = mount([action('1')], { updateAction })
    q(root, 'action-edit').click()
    type(q<HTMLInputElement>(root, 'action-edit-what'), 'Renamed')
    q(root, 'action-edit-save').click()
    await flush()
    expect(updateAction).toHaveBeenCalledWith('acme', 'forge-action://acme/1', {
      what: 'Renamed',
      why: 'Why **1**',
      how: '1. Do 1',
      threadId: null
    })
  })

  describe('the add form', () => {
    it('has a microphone on What, Why and How, and Save waits for all three without a thread', async () => {
      const addAction = vi.fn(async () => action('9'))
      const { root, reload } = mount([], { addAction })
      q(root, 'actions-add').click()
      for (const f of ['what', 'why', 'how']) {
        expect(q(root, `actions-form-${f}-mic`).getAttribute('aria-label')).toMatch(/Dictate/)
      }
      const save = q<HTMLButtonElement>(root, 'actions-form-save')
      expect(save.disabled).toBe(true)
      type(q<HTMLInputElement>(root, 'actions-form-what'), 'Rotate key')
      type(q<HTMLTextAreaElement>(root, 'actions-form-why'), 'Expires')
      expect(save.disabled).toBe(true)
      expect(q(root, 'actions-form-hint').textContent).toMatch(/why and how/)
      type(q<HTMLTextAreaElement>(root, 'actions-form-how'), 'Run it')
      expect(save.disabled).toBe(false)
      save.click()
      await flush()
      expect(addAction).toHaveBeenCalledWith('acme', { what: 'Rotate key', why: 'Expires', how: 'Run it' })
      expect(reload).toHaveBeenCalled()
      expect(root.querySelector('[data-testid="actions-form"]')).toBeNull()
    })

    it('a thread picked in the form lets Save through with a what alone, and asks the thread to fill in', async () => {
      const addAction = vi.fn(async () => ({ ...action('9'), delivery: { threadId: 't1', sent: true } }))
      const { root } = mount([], { addAction })
      q(root, 'actions-add').click()
      type(q<HTMLInputElement>(root, 'actions-form-what'), 'Check backups')
      const pick = q<HTMLSelectElement>(root, 'actions-form-thread')
      pick.value = 't1'
      pick.dispatchEvent(new Event('change', { bubbles: true }))
      const save = q<HTMLButtonElement>(root, 'actions-form-save')
      expect(save.disabled).toBe(false)
      save.click()
      await flush()
      expect(addAction).toHaveBeenCalledWith('acme', { what: 'Check backups', threadId: 't1', fill: true })
      expect(q(root, 'actions-notice').textContent).toBe('Added. Sent to Indexer to fill in why and how.')
    })

    it("in a thread's own list the thread is fixed and there is no thread picker", async () => {
      const addAction = vi.fn(async () => action('9'))
      const { root } = mount([], { addAction }, { local: true, threadId: 't2' })
      q(root, 'actions-add').click()
      expect(root.querySelector('[data-testid="actions-form-thread"]')).toBeNull()
      expect(root.querySelector('[data-testid="actions-dictate"]')).not.toBeNull()
      type(q<HTMLInputElement>(root, 'actions-form-what'), 'Ship it')
      q(root, 'actions-form-save').click()
      await flush()
      expect(addAction).toHaveBeenCalledWith('acme', { what: 'Ship it', threadId: 't2', fill: true })
    })

    it('Dictate is offered only where a thread can fill in the rest', () => {
      expect(mount([]).root.querySelector('[data-testid="actions-dictate"]')).toBeNull()
    })
  })
})
