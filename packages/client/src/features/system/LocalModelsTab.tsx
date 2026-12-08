// System → Local models: the model servers, what each runs, and the memory left.
// The decisions are in local-models.ts; this file draws them.

import { createSignal, onMount, onCleanup, Show, For, type Component, type JSX } from 'solid-js'
import { wsStore } from '../../ws/index.js'
import { startVisiblePoll } from '../../lib/visible-poll.js'
import {
  addModel,
  confirmFor,
  fetchLocalModels,
  gb,
  inProgress,
  loadModel,
  modelChoice,
  operationNotice,
  serverStatus,
  startChoice,
  startServer,
  stopServer,
  suggestKey,
  usedPercent,
  type Confirm,
  type LocalModelsState,
  type ModelState,
  type Operation,
  type ServerState,
  type Tone
} from './local-models.js'

const POLL_MS = 5000
const DOT: Record<Tone, string> = { ok: 'var(--c-success)', busy: 'var(--c-warning)', off: 'var(--c-text-muted)' }
const card = { background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }
const outline = { 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'transparent' }
const filled = { 'border-color': 'var(--c-accent)', color: '#fff', background: 'var(--c-accent)' }

const Button: Component<{
  children: JSX.Element
  onClick: () => void
  primary?: boolean
  disabled?: boolean
  label?: string
}> = (props) => (
  <button
    type="button"
    class="shrink-0 cursor-pointer rounded-md border px-3 py-1.5 text-xs font-medium disabled:cursor-default disabled:opacity-40"
    style={props.primary ? filled : outline}
    disabled={props.disabled}
    aria-label={props.label}
    onClick={() => props.onClick()}
  >
    {props.children}
  </button>
)

const Dialog: Component<{ title: string; onClose: () => void; children: JSX.Element }> = (props) => (
  <div
    class="fixed inset-0 z-50 flex items-center justify-center p-3"
    style={{ background: 'rgba(0,0,0,0.5)' }}
    onClick={(e) => {
      if (e.target === e.currentTarget) props.onClose()
    }}
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-label={props.title}
      tabindex="-1"
      ref={(el) => queueMicrotask(() => el.focus())}
      on:keydown={(e) => {
        if (e.key !== 'Escape') return
        e.stopPropagation()
        props.onClose()
      }}
      class="flex max-h-[80vh] w-full max-w-md flex-col gap-3 rounded-xl border p-4 shadow-2xl outline-none"
      style={card}
    >
      <h2 class="text-sm font-semibold">{props.title}</h2>
      {props.children}
    </div>
  </div>
)

const MemoryBar: Component<{ label: string; free: number; total: number }> = (props) => (
  <div class="min-w-0 flex-1 basis-52">
    <div class="flex justify-between gap-2 text-xs">
      <span>{props.label}</span>
      <span class="opacity-60">
        {gb(props.free)} free of {gb(props.total)}
      </span>
    </div>
    <div class="mt-1 h-2 overflow-hidden rounded-full" style={{ background: 'var(--c-border)' }}>
      <div
        class="h-full"
        style={{ width: `${usedPercent(props.free, props.total)}%`, background: 'var(--c-accent)' }}
      />
    </div>
  </div>
)

const ServerCard: Component<{
  server: ServerState
  operation?: Operation
  onStart: () => void
  onStop: () => void
  onLoad: () => void
}> = (props) => {
  const status = () => serverStatus(props.server, props.operation)
  const changing = () => inProgress(props.operation)
  const start = () => startChoice(props.server)
  return (
    <div class="rounded-lg border p-4" style={card} data-testid={`model-server-${props.server.id}`}>
      <div class="flex items-center gap-2">
        <span class="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: DOT[status().tone] }} />
        <span class="text-sm font-semibold">{props.server.label}</span>
        <span class="text-xs opacity-60">{status().text}</span>
        <Show when={props.server.protected}>
          <span class="ml-auto rounded border px-1.5 py-0.5 text-xs opacity-70" style={outline}>
            <span aria-hidden="true">🔒 </span>
            <span>Locked</span>
          </span>
        </Show>
      </div>
      <div class="mt-2 text-sm break-words">{props.server.model ?? 'No model'}</div>
      <div class="mt-1 flex flex-wrap gap-x-4 text-xs opacity-60">
        <span>Port {props.server.port}</span>
        <Show when={props.server.active && props.server.memoryBytes !== null}>
          <span>{gb(props.server.memoryBytes!)} memory</span>
        </Show>
      </div>
      <Show when={!props.server.active && start().reasons.length > 0}>
        <p class="mt-2 text-xs" style={{ color: 'var(--c-warning)' }}>
          {start().reasons.join(' ')}
        </p>
      </Show>
      <div class="mt-3 flex flex-wrap gap-2 empty:hidden">
        <Show when={props.server.installed && !props.server.active}>
          <Button primary disabled={changing() || start().disabled} onClick={props.onStart}>
            Start
          </Button>
        </Show>
        <Show when={!props.server.protected && props.server.active}>
          <Button disabled={changing()} onClick={props.onStop}>
            Stop
          </Button>
        </Show>
        <Show when={!props.server.protected}>
          <Button disabled={changing()} onClick={props.onLoad}>
            Load model
          </Button>
        </Show>
      </div>
    </div>
  )
}

const ModelRow: Component<{ model: ModelState; server: ServerState; onPick: (forcedReasons: string[]) => void }> = (
  props
) => {
  const choice = () => modelChoice(props.model, props.server)
  return (
    <li class="flex items-center gap-3 border-t py-2" style={{ 'border-color': 'var(--c-border)' }}>
      <div class="min-w-0 flex-1">
        <div class="text-sm break-words">{props.model.label}</div>
        <div class="text-xs opacity-60">{props.model.missing ? 'Missing' : gb(props.model.sizeBytes)}</div>
        <Show when={choice().reasons.length > 0}>
          <div class="text-xs" style={{ color: 'var(--c-warning)' }}>
            {choice().reasons.join(' ')}
          </div>
        </Show>
      </div>
      <Show when={!choice().loaded} fallback={<span class="text-xs opacity-60">Loaded</span>}>
        <Button
          disabled={choice().disabled}
          label={`Load ${props.model.label}${choice().forced ? ' anyway' : ''}`}
          onClick={() => props.onPick(choice().forced ? choice().reasons : [])}
        >
          {choice().forced ? 'Load anyway' : 'Load'}
        </Button>
      </Show>
    </li>
  )
}

const field = 'w-full rounded-md border bg-transparent px-2 py-1.5 text-sm'

const AddModelDialog: Component<{
  file: string
  models: ModelState[]
  onClose: () => void
  onAdded: () => void
}> = (props) => {
  const [label, setLabel] = createSignal((props.file.split('/').pop() ?? props.file).replace(/\.gguf$/i, ''))
  const [key, setKey] = createSignal(suggestKey(props.file))
  const [ctx, setCtx] = createSignal('8192')
  const [basedOn, setBasedOn] = createSignal('')
  const [error, setError] = createSignal('')

  const save = async () => {
    try {
      await addModel({
        key: key().trim(),
        file: props.file,
        label: label().trim(),
        ctx: Number(ctx()),
        basedOn: basedOn() || undefined
      })
      props.onAdded()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <Dialog title="Add model" onClose={props.onClose}>
      <div class="text-xs break-all opacity-60">{props.file}</div>
      <label class="text-xs">
        Name
        <input class={field} style={outline} value={label()} onInput={(e) => setLabel(e.currentTarget.value)} />
      </label>
      <label class="text-xs">
        Short name
        <input class={field} style={outline} value={key()} onInput={(e) => setKey(e.currentTarget.value)} />
      </label>
      <label class="text-xs">
        Context length
        <input
          class={field}
          style={outline}
          type="number"
          min="256"
          value={ctx()}
          onInput={(e) => setCtx(e.currentTarget.value)}
        />
      </label>
      <label class="text-xs">
        Copy settings from
        <select class={field} style={card} value={basedOn()} onChange={(e) => setBasedOn(e.currentTarget.value)}>
          <option value="">Default</option>
          <For each={props.models}>{(m) => <option value={m.key}>{m.label}</option>}</For>
        </select>
      </label>
      <Show when={error()}>
        <p class="text-xs" style={{ color: 'var(--c-error)' }} role="alert">
          {error()}
        </p>
      </Show>
      <div class="flex justify-end gap-2">
        <Button onClick={props.onClose}>Cancel</Button>
        <Button primary onClick={save}>
          Add
        </Button>
      </div>
    </Dialog>
  )
}

const LocalModelsTab: Component = () => {
  const [state, setState] = createSignal<LocalModelsState>()
  const [error, setError] = createSignal('')
  /** The server whose model picker is open. */
  const [picking, setPicking] = createSignal<string>()
  const [adding, setAdding] = createSignal<string>()
  const [asking, setAsking] = createSignal<Confirm & { run: () => void }>()
  let latest = 0

  const load = async () => {
    const mine = ++latest
    try {
      const next = await fetchLocalModels()
      // An older answer that arrives late is out of date.
      if (mine === latest) setState(next)
    } catch (e) {
      if (mine === latest && !state()) setError((e as Error).message)
    }
  }

  onMount(() => {
    wsStore.subscribe(['local-models'])
    const offs = [
      wsStore.on('local-models.operation', (msg) => {
        const { type: _type, ...operation } = msg
        setState((s) => s && { ...s, operation: operation as unknown as Operation })
      }),
      wsStore.on('local-models.changed', () => void load()),
      wsStore.on('ws.reconnected', () => void load())
    ]
    const stopPoll = startVisiblePoll(() => void load(), POLL_MS, { immediate: true })
    onCleanup(() => {
      stopPoll()
      offs.forEach((off) => off())
      wsStore.unsubscribe(['local-models'])
    })
  })

  const run = async (action: () => Promise<void>) => {
    setError('')
    try {
      await action()
    } catch (e) {
      setError((e as Error).message)
    }
    await load()
  }

  /** Run now, or after the user confirms. */
  const ask = (confirm: Confirm | undefined, action: () => Promise<void>) => {
    if (!confirm) return void run(action)
    setAsking({
      ...confirm,
      run: () => {
        setAsking(undefined)
        void run(action)
      }
    })
  }

  const start = (server: ServerState) => {
    const { forced, reasons } = startChoice(server)
    ask(confirmFor(server, 'start', forced ? reasons : []), () => startServer(server.id, forced))
  }
  const stop = (server: ServerState) => ask(confirmFor(server, 'stop'), () => stopServer(server.id))
  const pick = (server: ServerState, model: ModelState, reasons: string[]) => {
    setPicking(undefined)
    ask(confirmFor(server, 'load', reasons), () => loadModel(server.id, model.key, reasons.length > 0))
  }

  const notice = () => state() && operationNotice(state()!.operation, state()!)
  const pickingServer = () => state()?.servers.find((s) => s.id === picking())

  return (
    <div class="mx-auto max-w-3xl space-y-4">
      <Show when={error()}>
        <div class="rounded border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400" role="alert">
          {error()}
        </div>
      </Show>
      <Show when={state()} fallback={<Show when={!error()}>{<div class="text-sm opacity-50">Loading…</div>}</Show>}>
        {(current) => (
          <>
            <div class="flex flex-wrap gap-4 rounded-lg border p-4" style={card}>
              <MemoryBar label="Memory" free={current().machine.ramAvailable} total={current().machine.ramTotal} />
              <Show when={current().machine.gttTotal !== undefined}>
                <MemoryBar
                  label="GPU memory"
                  free={current().machine.gttFree ?? 0}
                  total={current().machine.gttTotal!}
                />
              </Show>
            </div>

            <Show when={notice()}>
              {(n) => (
                <div
                  class="rounded-lg border p-3 text-sm"
                  style={{ ...card, color: n().failed ? 'var(--c-error)' : 'var(--c-text)' }}
                  role="status"
                >
                  {n().text}
                </div>
              )}
            </Show>

            {/* Keyed by id, so a refresh updates the cards in place. */}
            <For each={current().servers.map((s) => s.id)}>
              {(id) => {
                const server = () => current().servers.find((s) => s.id === id)!
                return (
                  <Show when={current().servers.some((s) => s.id === id)}>
                    <ServerCard
                      server={server()}
                      operation={current().operation}
                      onStart={() => start(server())}
                      onStop={() => stop(server())}
                      onLoad={() => setPicking(id)}
                    />
                  </Show>
                )
              }}
            </For>

            <Show when={current().registryError}>
              <div class="text-sm" style={{ color: 'var(--c-warning)' }}>
                {current().registryError}
              </div>
            </Show>

            <Show when={current().unregistered.length > 0}>
              <details class="rounded-lg border p-4" style={card}>
                <summary class="cursor-pointer text-sm font-medium">
                  New files ({current().unregistered.length})
                </summary>
                <ul class="mt-2">
                  <For each={current().unregistered}>
                    {(found) => (
                      <li class="flex items-center gap-3 border-t py-2" style={{ 'border-color': 'var(--c-border)' }}>
                        <div class="min-w-0 flex-1">
                          <div class="text-xs break-all">{found.file}</div>
                          <div class="text-xs opacity-60">{gb(found.sizeBytes)}</div>
                        </div>
                        <Button label={`Add ${found.file}`} onClick={() => setAdding(found.file)}>
                          Add
                        </Button>
                      </li>
                    )}
                  </For>
                </ul>
              </details>
            </Show>

            <Show when={pickingServer()}>
              {(server) => (
                <Dialog title={`Load model on ${server().label}`} onClose={() => setPicking(undefined)}>
                  <ul class="min-h-0 overflow-y-auto">
                    <For each={current().models} fallback={<li class="text-sm opacity-60">No models</li>}>
                      {(model) => (
                        <ModelRow
                          model={model}
                          server={server()}
                          onPick={(reasons) => pick(server(), model, reasons)}
                        />
                      )}
                    </For>
                  </ul>
                  <div class="flex justify-end">
                    <Button onClick={() => setPicking(undefined)}>Cancel</Button>
                  </div>
                </Dialog>
              )}
            </Show>

            <Show when={adding()}>
              {(file) => (
                <AddModelDialog
                  file={file()}
                  models={current().models}
                  onClose={() => setAdding(undefined)}
                  onAdded={() => {
                    setAdding(undefined)
                    void load()
                  }}
                />
              )}
            </Show>
          </>
        )}
      </Show>

      <Show when={asking()}>
        {(confirm) => (
          <Dialog title={confirm().title} onClose={() => setAsking(undefined)}>
            <p class="text-sm">{confirm().body}</p>
            <div class="flex justify-end gap-2">
              <Button onClick={() => setAsking(undefined)}>Cancel</Button>
              <Button primary onClick={() => confirm().run()}>
                {confirm().button}
              </Button>
            </div>
          </Dialog>
        )}
      </Show>
    </div>
  )
}

export default LocalModelsTab
