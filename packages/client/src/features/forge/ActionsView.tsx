// The Actions list: things to do that agents (action_open) or the user left in the
// Forge, of one membrane or all of them, or of one thread (`local`). Each has a what,
// a why and a how. A row can be asked about (the question goes to the action's thread
// as one message), marked done or dropped (nothing is sent), or edited. New actions
// are typed or dictated. Logic lives in actions-model.ts.

import { createMemo, createSignal, For, Show, type Component } from 'solid-js'
import type { Action } from '@sovereign/core'
import type { ForgeApi } from './api.js'
import type { ThreadChoice } from './NodeCard.js'
import {
  ACTION_STATUS_FILTERS,
  ACTION_STATUS_LABELS,
  actionThreadOptions,
  addActionBody,
  canDictateAction,
  canSaveAction,
  dictatedActionBody,
  EMPTY_ACTION_DRAFT,
  filterActions,
  openActionCount,
  saveHint,
  sectionActions,
  sentLabel,
  type ActionDraft,
  type ActionFilters,
  type ActionStatusFilter
} from './actions-model.js'
import { Keyed } from './DecisionsView.js'
import { ageLabel, NONE, sourceText, SOURCE_KIND_LABELS, threadLabel } from './decisions-model.js'
import type { MembraneMeta } from './membrane.js'
import { renderMarkdown } from '../../lib/markdown.js'
import DictateField, { MicIcon } from '../voice/DictateField.js'
import { createDictation } from '../voice/dictation.js'

const btn = 'rounded border px-2 py-0.5 text-xs transition-colors disabled:opacity-40 hover:bg-[var(--c-hover-bg)]'
const btnStyle = { 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'var(--c-bg)' }
const primaryStyle = { 'border-color': 'var(--c-accent)', color: 'var(--c-accent)', background: 'var(--c-bg)' }
const chip =
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] whitespace-nowrap transition-colors'
const chipStyle = (on: boolean) => ({
  'border-color': on ? 'var(--c-accent)' : 'var(--c-border)',
  color: on ? 'var(--c-accent)' : 'var(--c-text)',
  background: 'var(--c-bg)'
})
const inputStyle = { 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'var(--c-bg)' }
const muted = { color: 'var(--c-text-muted)' }

export interface ActionsViewProps {
  api: ForgeApi
  actions: Action[]
  membranes: MembraneMeta[]
  loading: boolean
  error: string | null
  reload: () => void | Promise<void>
  threads: () => ThreadChoice[]
  onOpenThread: (id: string) => void
  /** The membrane a new action without a thread goes to. */
  membrane: string | null
  /** The list spans several membranes: section by membrane. */
  all?: boolean
  /** A thread's own list: no thread filter or thread sections; new actions belong to `threadId`. */
  local?: boolean
  threadId?: string | null
}

/** A thread picker: a native select, which behaves on a phone too. */
const ThreadSelect: Component<{
  value: string
  onChange: (v: string) => void
  threads: ThreadChoice[]
  none: string
  testid: string
}> = (p) => (
  <select
    class="min-h-8 min-w-0 rounded border px-2 py-1 text-xs"
    style={inputStyle}
    value={p.value}
    onChange={(e) => p.onChange(e.currentTarget.value)}
    aria-label="Thread"
    data-testid={p.testid}
  >
    <option value={NONE}>{p.none}</option>
    <For each={p.threads}>{(t) => <option value={t.id}>{t.label}</option>}</For>
  </select>
)

const Body: Component<{ title: string; text: string; testid: string }> = (p) => (
  <div class="mt-1.5">
    <div class="text-[11px] font-semibold tracking-wider uppercase" style={muted}>
      {p.title}
    </div>
    <Show
      when={p.text.trim()}
      fallback={
        <div class="text-xs italic" style={muted} data-testid={p.testid}>
          Not filled in yet
        </div>
      }
    >
      <div
        class="prose prose-sm max-w-none text-xs"
        style={{ color: 'var(--c-text)' }}
        data-testid={p.testid}
        // eslint-disable-next-line solid/no-innerhtml
        innerHTML={renderMarkdown(p.text)}
      />
    </Show>
  </div>
)

const ActionRow: Component<{
  action: () => Action
  api: ForgeApi
  threads: ThreadChoice[]
  nameOf: (id: string) => string | undefined
  onOpenThread: (id: string) => void
  reload: () => void | Promise<void>
}> = (p) => {
  const a = p.action
  const [expanded, setExpanded] = createSignal(false)
  const [mode, setMode] = createSignal<'none' | 'ask' | 'edit'>('none')
  const [question, setQuestion] = createSignal('')
  const [askThread, setAskThread] = createSignal(NONE)
  const [sent, setSent] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [err, setErr] = createSignal<string | null>(null)
  const [edit, setEdit] = createSignal<ActionDraft>({ ...EMPTY_ACTION_DRAFT })

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setErr(null)
    try {
      await fn()
      await p.reload()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const close = (status: 'done' | 'dropped') =>
    run(async () => void (await p.api.closeAction(a().membrane, a().id, status)))
  const startEdit = () => {
    const x = a()
    setEdit({ what: x.what, why: x.why, how: x.how, threadId: x.threadId ?? NONE })
    setExpanded(true)
    setMode('edit')
  }
  const saveEdit = () =>
    run(async () => {
      const d = edit()
      await p.api.updateAction(a().membrane, a().id, {
        what: d.what.trim(),
        why: d.why.trim(),
        how: d.how.trim(),
        threadId: d.threadId === NONE ? null : d.threadId
      })
      setMode('none')
    })
  const send = () =>
    run(async () => {
      const q = question().trim()
      if (!q) return
      let target = a().threadId
      if (!target) {
        if (askThread() === NONE) throw new Error('Pick a thread to ask.')
        target = askThread()
        await p.api.updateAction(a().membrane, a().id, { threadId: target })
      }
      const res = await p.api.askAction(a().membrane, a().id, q)
      setSent(sentLabel(res.delivery.threadId, p.nameOf))
      setQuestion('')
    })

  const isOpen = () => a().status === 'open'
  return (
    <div
      class="border-b px-3 py-2"
      style={{ 'border-color': 'var(--c-border)' }}
      data-testid="action-row"
      data-action-id={a().id}
      data-status={a().status}
    >
      <div class="flex items-start gap-2">
        <button
          class="min-w-0 flex-1 cursor-pointer border-none bg-transparent p-0 text-left"
          style={{ color: 'var(--c-text)' }}
          onClick={() => setExpanded(!expanded())}
          aria-expanded={expanded()}
          data-testid="action-toggle"
        >
          <span class="mr-1 text-xs opacity-60">{expanded() ? '▾' : '▸'}</span>
          <span
            class="text-sm font-medium"
            classList={{ 'line-through opacity-60': !isOpen() }}
            data-testid="action-what"
          >
            {a().what}
          </span>
        </button>
        <span class="shrink-0 text-[11px]" style={muted}>
          {ageLabel(a().createdAt, Date.now())}
        </span>
      </div>
      <Show when={!isOpen()}>
        <div class="mt-0.5 text-[11px]" style={muted} data-testid="action-status">
          {a().status === 'done' ? 'Done' : 'Dropped'}
          {a().note ? ` · ${a().note}` : ''}
        </div>
      </Show>
      <Show when={expanded()}>
        <div data-testid="action-details">
          <Body title="Why" text={a().why} testid="action-why" />
          <Body title="How" text={a().how} testid="action-how" />
          <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]" style={muted}>
            <Show when={a().threadId}>
              {(id) => (
                <button
                  class="cursor-pointer border-none bg-transparent p-0 text-[11px] underline"
                  style={{ color: 'var(--c-accent)' }}
                  onClick={() => p.onOpenThread(id())}
                  data-testid="action-thread"
                >
                  {threadLabel(id(), p.nameOf)}
                </button>
              )}
            </Show>
            <Show when={a().source}>
              {(s) => (
                <span data-testid="action-source">
                  {SOURCE_KIND_LABELS[s().kind]}: {sourceText(s())}
                </span>
              )}
            </Show>
            <Show when={a().group}>
              <span>Group: {a().group}</span>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={isOpen()}>
        <div class="mt-1.5 flex flex-wrap gap-1.5">
          <button
            class={btn}
            style={mode() === 'ask' ? primaryStyle : btnStyle}
            onClick={() => {
              setSent(null)
              setMode(mode() === 'ask' ? 'none' : 'ask')
            }}
            data-testid="action-ask"
          >
            Ask
          </button>
          <button
            class={btn}
            style={btnStyle}
            disabled={busy()}
            onClick={() => void close('done')}
            data-testid="action-done"
          >
            Done
          </button>
          <button
            class={btn}
            style={btnStyle}
            disabled={busy()}
            onClick={() => void close('dropped')}
            data-testid="action-drop"
          >
            Drop
          </button>
          <button
            class={btn}
            style={btnStyle}
            onClick={() => (mode() === 'edit' ? setMode('none') : startEdit())}
            data-testid="action-edit"
          >
            Edit
          </button>
        </div>
      </Show>
      <Show when={mode() === 'ask' && isOpen()}>
        <div class="mt-2 flex flex-col gap-1.5" data-testid="action-ask-panel">
          <Show when={!a().threadId}>
            <div class="flex items-center gap-2 text-xs" style={muted}>
              This action has no thread.
              <ThreadSelect
                value={askThread()}
                onChange={setAskThread}
                threads={p.threads}
                none="Pick a thread"
                testid="action-ask-thread"
              />
            </div>
          </Show>
          <DictateField
            value={question()}
            onInput={setQuestion}
            placeholder="Ask about this action"
            testid="action-ask-input"
            onEnter={() => void send()}
          />
          <div class="flex items-center gap-2">
            <button
              class={btn}
              style={primaryStyle}
              disabled={busy() || !question().trim() || (!a().threadId && askThread() === NONE)}
              onClick={() => void send()}
              data-testid="action-ask-send"
            >
              Send
            </button>
            <Show when={sent()}>
              <span class="text-xs" style={muted} data-testid="action-sent">
                {sent()}
              </span>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={mode() === 'edit' && isOpen()}>
        <div class="mt-2 flex flex-col gap-1.5" data-testid="action-edit-panel">
          <DictateField
            value={edit().what}
            onInput={(v) => setEdit({ ...edit(), what: v })}
            placeholder="What"
            testid="action-edit-what"
          />
          <DictateField
            multiline
            value={edit().why}
            onInput={(v) => setEdit({ ...edit(), why: v })}
            placeholder="Why"
            testid="action-edit-why"
          />
          <DictateField
            multiline
            value={edit().how}
            onInput={(v) => setEdit({ ...edit(), how: v })}
            placeholder="How"
            testid="action-edit-how"
          />
          <ThreadSelect
            value={edit().threadId}
            onChange={(v) => setEdit({ ...edit(), threadId: v })}
            threads={p.threads}
            none="No thread"
            testid="action-edit-thread"
          />
          <div class="flex gap-2">
            <button
              class={btn}
              style={primaryStyle}
              disabled={busy() || !edit().what.trim()}
              onClick={() => void saveEdit()}
              data-testid="action-edit-save"
            >
              Save
            </button>
            <button class={btn} style={btnStyle} onClick={() => setMode('none')}>
              Cancel
            </button>
          </div>
        </div>
      </Show>
      <Show when={err()}>
        <div class="mt-1 text-xs" style={{ color: 'var(--c-danger, #c0392b)' }} data-testid="action-error">
          {err()}
        </div>
      </Show>
    </div>
  )
}

const ActionsView: Component<ActionsViewProps> = (p) => {
  const [filters, setFilters] = createSignal<ActionFilters>({ status: 'open', q: '', threads: [] })
  const [adding, setAdding] = createSignal(false)
  const [draft, setDraft] = createSignal<ActionDraft>({ ...EMPTY_ACTION_DRAFT })
  const [saving, setSaving] = createSignal(false)
  const [notice, setNotice] = createSignal<string | null>(null)
  const [formError, setFormError] = createSignal<string | null>(null)
  const [spoken, setSpoken] = createSignal('')
  const [dictating, setDictating] = createSignal(false)

  const choices = createMemo(() => p.threads().filter((t) => !t.archived))
  const nameOf = (id: string) => p.threads().find((t) => t.id === id)?.label
  const visible = createMemo(() => filterActions(p.actions, filters(), nameOf))
  const sections = createMemo(() =>
    sectionActions(visible(), { name: nameOf, membranes: p.membranes, showMembranes: !!p.all && !p.local })
  )
  const threadOptions = createMemo(() => actionThreadOptions(p.actions, filters().threads, nameOf))
  const setStatus = (status: ActionStatusFilter) => setFilters({ ...filters(), status })

  const membraneFor = (threadId: string): string | null =>
    (threadId !== NONE ? p.threads().find((t) => t.id === threadId)?.membraneId : undefined) ??
    p.membrane ??
    p.membranes[0]?.id ??
    null
  /** The thread a one-shot dictation goes to: the panel's thread, or the single thread picked in the filter. */
  const dictateThread = (): string | null => {
    if (p.local) return p.threadId ?? null
    const only = filters().threads
    return only.length === 1 && only[0] !== NONE ? only[0] : null
  }

  const openForm = () => {
    setNotice(null)
    setFormError(null)
    setDraft({ ...EMPTY_ACTION_DRAFT, threadId: p.local && p.threadId ? p.threadId : NONE })
    setAdding(true)
  }
  const create = async (body: ReturnType<typeof addActionBody>, membrane: string | null): Promise<boolean> => {
    if (!membrane) {
      setFormError('No membrane to add this to.')
      return false
    }
    setSaving(true)
    setFormError(null)
    try {
      const res = await p.api.addAction(membrane, body)
      if (res.delivery) {
        setNotice(
          res.delivery.sent
            ? `Added. ${sentLabel(res.delivery.threadId, nameOf)} to fill in why and how.`
            : `Added, but the thread could not be reached: ${res.delivery.error ?? 'unknown error'}`
        )
      } else setNotice('Added.')
      await p.reload()
      return true
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      setSaving(false)
    }
  }
  const save = async () => {
    const d = draft()
    if (!canSaveAction(d)) return
    if (await create(addActionBody(d), membraneFor(d.threadId))) setAdding(false)
  }

  // One-shot dictation: say the task, and the thread fills in why and how.
  const dictation = createDictation(spoken, setSpoken)
  const startDictate = async () => {
    setNotice(null)
    setFormError(null)
    setSpoken('')
    setDictating(true)
    await dictation.toggle()
  }
  const cancelDictate = () => {
    dictation.stop()
    setDictating(false)
    setSpoken('')
  }
  const finishDictate = async () => {
    // Pause first so the last words arrive, then end the session.
    if (dictation.listening()) {
      await dictation.toggle()
      await new Promise((r) => setTimeout(r, 800))
    }
    dictation.stop()
    const thread = dictateThread()
    const body = dictatedActionBody(spoken(), thread)
    setDictating(false)
    setSpoken('')
    if (body && thread) await create(body, membraneFor(thread))
  }

  return (
    <div class="flex h-full min-h-0 flex-col" data-testid="actions-view">
      <div class="flex flex-wrap items-center gap-1.5 border-b px-3 py-2" style={{ 'border-color': 'var(--c-border)' }}>
        <For each={ACTION_STATUS_FILTERS}>
          {(s) => (
            <button
              class={chip}
              style={chipStyle(filters().status === s)}
              onClick={() => setStatus(s)}
              data-testid={`actions-status-${s}`}
            >
              {ACTION_STATUS_LABELS[s]}
              <Show when={s === 'open'}>
                <span class="opacity-60">{openActionCount(p.actions)}</span>
              </Show>
            </button>
          )}
        </For>
        <input
          class="min-h-7 min-w-24 flex-1 rounded border px-2 py-0.5 text-xs"
          style={inputStyle}
          placeholder="Search"
          aria-label="Search actions"
          value={filters().q}
          onInput={(e) => setFilters({ ...filters(), q: e.currentTarget.value })}
          data-testid="actions-search"
        />
        <Show when={!p.local}>
          <select
            class="min-h-7 max-w-40 rounded border px-1 py-0.5 text-xs"
            style={inputStyle}
            value={filters().threads.length === 1 ? filters().threads[0] : '*'}
            onChange={(e) =>
              setFilters({ ...filters(), threads: e.currentTarget.value === '*' ? [] : [e.currentTarget.value] })
            }
            aria-label="Thread filter"
            data-testid="actions-thread-filter"
          >
            <option value="*">All threads</option>
            <For each={threadOptions()}>
              {(o) => (
                <option value={o.value}>
                  {o.label} ({o.count})
                </option>
              )}
            </For>
          </select>
        </Show>
      </div>
      <div class="flex flex-wrap items-center gap-1.5 border-b px-3 py-2" style={{ 'border-color': 'var(--c-border)' }}>
        <button class={btn} style={primaryStyle} onClick={openForm} disabled={adding()} data-testid="actions-add">
          + Add
        </button>
        <Show when={canDictateAction(dictateThread()) && !dictating()}>
          <button
            class={`${btn} inline-flex items-center gap-1`}
            style={btnStyle}
            onClick={() => void startDictate()}
            data-testid="actions-dictate"
          >
            <MicIcon size={12} /> Dictate
          </button>
        </Show>
        <Show when={notice()}>
          <span class="text-xs" style={muted} data-testid="actions-notice">
            {notice()}
          </span>
        </Show>
      </div>
      <Show when={dictating()}>
        <div
          class="flex flex-col gap-1.5 border-b px-3 py-2"
          data-testid="actions-dictate-bar"
          style={{ 'border-color': 'var(--c-border)' }}
        >
          <div class="text-xs" style={muted}>
            {dictation.listening()
              ? 'Listening… say what to do'
              : dictation.failed()
                ? 'Microphone unavailable'
                : 'Paused'}
          </div>
          <div class="min-h-8 rounded border px-2 py-1 text-sm" style={inputStyle} data-testid="actions-dictate-text">
            {spoken() || '…'}
          </div>
          <div class="flex gap-2">
            <button
              class={btn}
              style={primaryStyle}
              disabled={!spoken().trim() || saving()}
              onClick={() => void finishDictate()}
              data-testid="actions-dictate-save"
            >
              Save
            </button>
            <button class={btn} style={btnStyle} onClick={() => void dictation.toggle()}>
              {dictation.listening() ? 'Pause' : 'Resume'}
            </button>
            <button class={btn} style={btnStyle} onClick={cancelDictate} data-testid="actions-dictate-cancel">
              Cancel
            </button>
          </div>
        </div>
      </Show>
      <Show when={adding()}>
        <div
          class="flex flex-col gap-1.5 border-b px-3 py-2"
          data-testid="actions-form"
          style={{ 'border-color': 'var(--c-border)' }}
        >
          <DictateField
            value={draft().what}
            onInput={(v) => setDraft({ ...draft(), what: v })}
            placeholder="What (one line)"
            label="What"
            testid="actions-form-what"
          />
          <DictateField
            multiline
            value={draft().why}
            onInput={(v) => setDraft({ ...draft(), why: v })}
            placeholder="Why it matters"
            label="Why"
            testid="actions-form-why"
          />
          <DictateField
            multiline
            value={draft().how}
            onInput={(v) => setDraft({ ...draft(), how: v })}
            placeholder="How to do it"
            label="How"
            testid="actions-form-how"
          />
          <Show when={!p.local}>
            <div class="flex items-center gap-2 text-xs" style={muted}>
              Thread
              <ThreadSelect
                value={draft().threadId}
                onChange={(v) => setDraft({ ...draft(), threadId: v })}
                threads={choices()}
                none="None"
                testid="actions-form-thread"
              />
            </div>
          </Show>
          <div class="flex items-center gap-2">
            <button
              class={btn}
              style={primaryStyle}
              disabled={!canSaveAction(draft()) || saving()}
              onClick={() => void save()}
              data-testid="actions-form-save"
            >
              Save
            </button>
            <button class={btn} style={btnStyle} onClick={() => setAdding(false)} data-testid="actions-form-cancel">
              Cancel
            </button>
            <Show when={saveHint(draft())}>
              <span class="text-xs" style={muted} data-testid="actions-form-hint">
                {saveHint(draft())}
              </span>
            </Show>
          </div>
          <Show when={formError()}>
            <div class="text-xs" style={{ color: 'var(--c-danger, #c0392b)' }} data-testid="actions-form-error">
              {formError()}
            </div>
          </Show>
        </div>
      </Show>
      <Show when={p.error}>
        <div class="px-3 py-1 text-xs" style={{ color: 'var(--c-danger, #c0392b)' }}>
          {p.error}
        </div>
      </Show>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <Show
          when={sections().length}
          fallback={
            <div class="px-3 py-6 text-center text-sm" style={muted} data-testid="actions-empty">
              {p.loading ? 'Loading…' : filters().status === 'open' ? 'No open actions' : 'No actions'}
            </div>
          }
        >
          <Keyed each={sections()} by={(s) => s.key}>
            {(m) => (
              <section data-testid="actions-membrane-section" data-membrane={m().key}>
                <Show when={!!p.all && !p.local}>
                  <div
                    class="px-3 pt-2 text-xs font-semibold"
                    style={{ color: m().color ?? 'var(--c-text)' }}
                    data-testid="actions-membrane-header"
                  >
                    {m().label}
                  </div>
                </Show>
                <Keyed each={m().threads} by={(s) => s.key}>
                  {(t) => (
                    <div data-testid="actions-thread-section" data-thread={t().key}>
                      <Show when={!p.local}>
                        <div
                          class="px-3 pt-2 pb-0.5 text-[11px] font-semibold tracking-wider uppercase"
                          style={muted}
                          data-testid="actions-thread-header"
                        >
                          {t().label}
                        </div>
                      </Show>
                      <Keyed each={t().items} by={(a) => a.id}>
                        {(action) => (
                          <ActionRow
                            action={action}
                            api={p.api}
                            threads={choices()}
                            nameOf={nameOf}
                            onOpenThread={p.onOpenThread}
                            reload={p.reload}
                          />
                        )}
                      </Keyed>
                    </div>
                  )}
                </Keyed>
              </section>
            )}
          </Keyed>
        </Show>
      </div>
    </div>
  )
}

export default ActionsView
