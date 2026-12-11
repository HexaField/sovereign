// @vitest-environment jsdom
// The take-over question and the blocked bar in a live DOM (jsdom, Solid's browser build): a refused request asks the
// user, and only "Use here" repeats it with the take-over flag.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { render } from 'solid-js/web'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api.js', () => ({ apiFetch }))

import { BlockedBanner, ModelLockBadge, TakeOverDialog } from './ModelLock.js'
import { setModelLocks, withTakeOver } from './model-lock.js'

const holder = { id: 'a', label: 'presence' }
const refused = () =>
  new Response(JSON.stringify({ error: 'in use', code: 'model_locked', model: 'qwen4', holder }), { status: 409 })

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name) as HTMLButtonElement

describe('model lock UI', () => {
  let dispose: (() => void) | undefined

  function mount(view: Parameters<typeof render>[0]) {
    const root = document.body.appendChild(document.createElement('div'))
    dispose = render(view, root)
  }

  afterEach(() => {
    dispose?.()
    document.body.innerHTML = ''
    setModelLocks([])
    apiFetch.mockReset()
  })

  it('asks before taking a model and repeats the request only on "Use here"', async () => {
    mount(() => <TakeOverDialog />)

    for (const answer of ['Cancel', 'Use here']) {
      const send = vi.fn(async (takeOver: boolean) => (takeOver ? new Response('{}') : refused()))
      const result = withTakeOver(send)
      await flush()
      expect(document.body.textContent).toContain('Use qwen4 here?')
      expect(document.body.textContent).toContain(
        'The thread presence is using it. That thread stops until you give the model back.'
      )
      expect(send.mock.calls).toEqual([[false]])

      button(answer).click()
      const res = await result
      expect(send.mock.calls).toEqual(answer === 'Cancel' ? [[false]] : [[false], [true]])
      expect(res?.status ?? null).toBe(answer === 'Cancel' ? null : 200)
      expect(document.body.textContent).not.toContain('Use qwen4 here?')
    }
  })

  it('leaves other refusals to the caller', async () => {
    mount(() => <TakeOverDialog />)
    const res = await withTakeOver(async () => new Response('{"error":"nope"}', { status: 409 }))
    expect(res?.status).toBe(409)
    expect(await res?.json()).toEqual({ error: 'nope' })
    expect(button('Use here')).toBeUndefined()
  })

  it('shows a blocked thread what holds its model, and takes it back after the same question', async () => {
    const onChangeModel = vi.fn()
    setModelLocks([{ model: 'qwen4', baseUrl: 'http://hub.example', holder, blocked: [{ id: 'b', label: 'beta' }] }])
    apiFetch.mockResolvedValue(new Response(JSON.stringify({ locks: [] })))
    mount(() => (
      <>
        <ModelLockBadge threadId="b" />
        <BlockedBanner threadId="b" onChangeModel={onChangeModel} />
        <TakeOverDialog />
      </>
    ))
    expect(document.querySelector('[data-thread-blocked]')?.textContent).toBe('Blocked')
    expect(document.body.textContent).toContain('qwen4 is in use by presence')

    button('Change model').click()
    expect(onChangeModel).toHaveBeenCalled()

    button('Take back').click()
    await flush()
    expect(apiFetch).not.toHaveBeenCalled()
    button('Use here').click()
    await flush()
    expect(apiFetch).toHaveBeenCalledWith('/api/threads/b/take-model', { method: 'POST' })
    expect(document.querySelector('[data-thread-blocked]')).toBeNull()
  })
})
