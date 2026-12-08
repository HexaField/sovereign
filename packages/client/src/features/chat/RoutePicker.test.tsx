// @vitest-environment jsdom
// The route picker mounted in a live DOM (jsdom, Solid's browser build): the full
// catalogue at every level, unusable options disabled with their reason as the
// tooltip, and a change at one level moving the lower ones that no longer fit.

import { afterEach, describe, expect, it } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import {
  DEFAULT_ROUTE_PROVIDERS,
  type AgentRoute,
  type RouteContext,
  type RouteHarness
} from '@sovereign/core/agent-route'
import { RoutePicker } from './RoutePicker.js'

const ready = { configured: true, installed: true, enabled: true, vendors: [] as string[], logins: [] as string[] }
const harnesses: Record<string, RouteHarness> = {
  claude: {
    ...ready,
    label: 'Claude Code',
    protocols: ['anthropic'],
    credentials: ['login'],
    logins: ['claude'],
    roles: ['thread', 'subagent'],
    remote: false,
    privateOk: true
  },
  devin: {
    ...ready,
    label: 'Devin',
    protocols: [],
    vendors: ['cognition'],
    credentials: ['login'],
    logins: ['devin'],
    roles: ['thread', 'subagent'],
    remote: true
  },
  pi: {
    ...ready,
    label: 'Pi',
    protocols: ['openai', 'anthropic'],
    credentials: ['apiKey', 'local'],
    roles: ['subagent'],
    remote: false,
    needsEndpoint: true
  }
}

const context = (over: Partial<RouteContext> = {}): RouteContext => ({
  role: 'subagent',
  harnesses,
  providers: DEFAULT_ROUTE_PROVIDERS,
  logins: { claude: true, devin: true },
  secrets: { 'deepseek-api-key': true },
  endpoints: { deepseek: { api: 'openai', local: false } },
  privateCwd: false,
  ...over
})

const swe: AgentRoute = { harness: 'devin', provider: 'cognition', model: 'swe-2', version: 'swe-2-high' }

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

function mount(
  route: AgentRoute,
  ctx: RouteContext,
  extra: { error?: string; folder?: { cwd: string; choices: string[] } } = {}
) {
  const folders: string[] = []
  const saved: AgentRoute[] = []
  const [current, setCurrent] = createSignal(route)
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(
    () => (
      <RoutePicker
        title="Subagents"
        route={current()}
        context={ctx}
        error={extra.error}
        folder={extra.folder}
        onFolder={(f) => folders.push(f)}
        onChange={(r) => {
          saved.push(r)
          setCurrent(r)
        }}
      />
    ),
    root
  )
  const select = (level: string) => root.querySelector<HTMLSelectElement>(`select[data-level="${level}"]`)!
  const option = (level: string, id: string) => select(level).querySelector<HTMLOptionElement>(`option[value="${id}"]`)!
  const choose = (level: string, id: string) => {
    select(level).value = id
    select(level).dispatchEvent(new Event('change', { bubbles: true }))
  }
  const folder = () => root.querySelector<HTMLSelectElement>('select[data-level="folder"]')
  return { root, saved, folders, select, option, choose, folder }
}

describe('RoutePicker', () => {
  it('lists the full catalogue and greys what cannot be chosen, with the reason as the tooltip', () => {
    const p = mount(swe, context({ privateCwd: true }))
    expect([...p.select('harness').options].map((o) => o.value)).toEqual(['claude', 'devin', 'pi'])
    expect([...p.select('provider').options].map((o) => o.value)).toEqual(Object.keys(DEFAULT_ROUTE_PROVIDERS))
    // Devin is the current choice, so it stays selectable to show, but carries its reason; the route is flagged.
    expect(p.option('harness', 'devin').title).toBe('Private folder: Devin sends code to its own service')
    expect(p.root.querySelector('[role="alert"]')!.textContent).toBe(
      'Private folder: Devin sends code to its own service'
    )
    // The folder is the harness's problem, so the levels below carry that reason too.
    expect(p.option('provider', 'cognition').title).toBe('Private folder: Devin sends code to its own service')
  })

  it('says why a harness is greyed out in the option itself, with the harness named', () => {
    const p = mount(
      swe,
      context({
        harnesses: {
          ...harnesses,
          pi: { ...harnesses.pi!, installed: false },
          devin: { ...harnesses.devin!, cwdRefusal: 'No folder to work in' }
        }
      })
    )
    const text = (id: string) => p.option('harness', id).textContent
    expect(text('claude')).toBe('Claude Code')
    // Pi runs subagents only in this list: the reason names it already.
    expect(text('pi')).toBe('Pi is not installed')
    expect(text('devin')).toBe('Devin: No folder to work in')
  })

  it('offers the folder of a harness that takes one, and reports the choice', () => {
    const choices = ['~/workspaces', '~/workspaces/site']
    const p = mount(swe, context(), { folder: { cwd: '~/workspaces/site', choices } })
    const folder = p.folder()!
    expect(folder.getAttribute('aria-label')).toBe('Subagents Folder')
    expect([...folder.options].map((o) => o.value)).toEqual(choices)
    expect(folder.value).toBe('~/workspaces/site')
    folder.value = '~/workspaces'
    folder.dispatchEvent(new Event('change', { bubbles: true }))
    expect(p.folders).toEqual(['~/workspaces'])
  })

  it('shows a folder outside the list, and no folder choice without one', () => {
    const p = mount(swe, context(), { folder: { cwd: '~/code/other', choices: ['~/workspaces'] } })
    expect([...p.folder()!.options].map((o) => o.value)).toEqual(['~/code/other', '~/workspaces'])
    dispose?.()
    expect(mount(swe, context()).folder()).toBeNull()
  })

  it('hides the folder while the shown harness is not the saved one', () => {
    // pi cannot run here, so the choice stays unsaved: the saved harness's folders do not belong to it.
    const p = mount(swe, context({ endpoints: {}, secrets: {} }), {
      folder: { cwd: '~/workspaces', choices: ['~/workspaces'] }
    })
    p.choose('harness', 'pi')
    expect(p.saved).toEqual([])
    expect(p.folder()).toBeNull()
  })

  it('greys each provider the harness cannot use, with its own reason', () => {
    const p = mount(swe, context())
    const reason = (id: string) => [p.option('provider', id).disabled, p.option('provider', id).title]
    expect(reason('anthropic')).toEqual([true, 'Devin cannot use Anthropic'])
    expect(reason('cognition')).toEqual([false, ''])
    expect(p.root.querySelector('[role="alert"]')).toBeNull()
  })

  it('a greyed option cannot be selected: the browser skips it, and a route that cannot run saves nothing', () => {
    const ds: AgentRoute = { harness: 'pi', provider: 'deepseek', model: 'deepseek-flash', version: 'deepseek-flash' }
    const p = mount(
      ds,
      context({
        logins: { devin: true },
        endpoints: { ...context().endpoints, openai: { api: 'openai', local: false } }
      })
    )
    const openai = p.option('provider', 'openai')
    expect([openai.disabled, openai.title]).toEqual([true, 'No OpenAI API key'])
    // The browser will not offer a disabled option; a change forced by script still saves nothing.
    p.choose('provider', 'openai')
    expect(p.saved).toEqual([])
    expect(p.root.querySelector('[role="alert"]')!.textContent).toBe('No OpenAI API key')
    // Claude Code with no login: every Anthropic route is refused, so nothing is saved and the reason shows.
    p.choose('harness', 'claude')
    expect(p.saved).toEqual([])
    // Nothing can run: the provider moves to the one only the missing login stops, and says so.
    expect(p.select('provider').value).toBe('anthropic')
    expect(p.root.querySelector('[role="alert"]')!.textContent).toBe('Not logged in to claude')
  })

  it('changing an upper level resets the lower ones that no longer fit, then saves', () => {
    const p = mount(swe, context())
    p.choose('harness', 'pi')
    // Cognition is Devin's alone: provider, model and version move to the first that Pi can use.
    expect(p.saved).toEqual([
      { harness: 'pi', provider: 'deepseek', model: 'deepseek-v4-pro', version: 'deepseek-v4-pro' }
    ])
    expect(p.select('provider').value).toBe('deepseek')
    expect(p.select('version').value).toBe('deepseek-v4-pro')
    // A model change moves the version with it.
    p.choose('model', 'deepseek-flash')
    expect(p.saved[1]).toEqual({
      harness: 'pi',
      provider: 'deepseek',
      model: 'deepseek-flash',
      version: 'deepseek-flash'
    })
    expect(p.select('version').value).toBe('deepseek-flash')
  })

  it('shows the whole new route while its save is in flight, not the new harness over the old provider', () => {
    const saved: AgentRoute[] = []
    const root = document.createElement('div')
    document.body.appendChild(root)
    // The parent has not answered yet: its route is still the old one.
    dispose = render(
      () => <RoutePicker title="Subagents" route={swe} context={context()} saving onChange={(r) => saved.push(r)} />,
      root
    )
    const select = root.querySelector<HTMLSelectElement>('select[data-level="harness"]')!
    select.disabled = false
    select.value = 'pi'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    const value = (level: string) => root.querySelector<HTMLSelectElement>(`select[data-level="${level}"]`)!.value
    expect(saved).toHaveLength(1)
    expect(['harness', 'provider', 'model', 'version'].map(value)).toEqual([
      'pi',
      'deepseek',
      'deepseek-v4-pro',
      'deepseek-v4-pro'
    ])
  })

  it('shows prices beside versions and the server refusal', () => {
    const p = mount(
      { harness: 'pi', provider: 'deepseek', model: 'deepseek-v4-pro', version: 'deepseek-v4-pro' },
      context(),
      {
        error: 'No harness profile runs pi'
      }
    )
    expect(p.option('version', 'deepseek-v4-pro').textContent).toContain('$1.32 / $3.96 per M')
    expect(p.root.querySelector('[role="alert"]')!.textContent).toBe('No harness profile runs pi')
  })
})
