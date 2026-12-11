// What the model lock shows: the take-over question, a thread's badge in lists
// and the header, and the bar of a thread that waits for its model.

import { Show } from 'solid-js'
import { Button, Dialog } from '../../ui/Dialog.js'
import { blockOf, modelsHeldBy, takeBack, takeOverQuestion } from './model-lock.js'

/** Mounted once, in App. */
export function TakeOverDialog() {
  return (
    <Show when={takeOverQuestion()} keyed>
      {(question) => (
        <Dialog title={`Use ${question.model} here?`} onClose={() => question.answer(false)}>
          <p class="text-xs">
            The thread {question.holder.label} is using it. That thread stops until you give the model back.
          </p>
          <div class="flex justify-end gap-2">
            <Button onClick={() => question.answer(false)}>Cancel</Button>
            <Button primary onClick={() => question.answer(true)}>
              Use here
            </Button>
          </div>
        </Dialog>
      )}
    </Show>
  )
}

/** The model a thread holds, or that it is blocked. Shows nothing for neither. */
export function ModelLockBadge(props: { threadId: string }) {
  return (
    <>
      <Show when={modelsHeldBy(props.threadId).join(', ')}>
        {(models) => (
          <span
            data-thread-model
            class="shrink-0 rounded border px-1 py-0.5 text-[9px] leading-none opacity-60"
            style={{ 'border-color': 'var(--c-border)' }}
            title={`This thread is using ${models()}`}
          >
            {models()}
          </span>
        )}
      </Show>
      <Show when={blockOf(props.threadId)}>
        {(block) => (
          <span
            data-thread-blocked
            class="shrink-0 text-[10px] font-medium"
            style={{ color: 'var(--c-warning)' }}
            title={`${block().model} is in use by ${block().holder.label}`}
          >
            Blocked
          </span>
        )}
      </Show>
    </>
  )
}

/** Above the input of a blocked thread. `onChangeModel` opens the route picker. */
export function BlockedBanner(props: { threadId: string; onChangeModel: () => void }) {
  return (
    <Show when={blockOf(props.threadId)}>
      {(block) => (
        <div
          role="status"
          class="flex flex-wrap items-center gap-2 border-t px-3 py-2 text-xs"
          style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
        >
          <span class="min-w-0 flex-1">
            {block().model} is in use by {block().holder.label}
          </span>
          <Button onClick={props.onChangeModel}>Change model</Button>
          <Button primary onClick={() => void takeBack(props.threadId)}>
            Take back
          </Button>
        </div>
      )}
    </Show>
  )
}
