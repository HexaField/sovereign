import { Show, createSignal, createMemo, createEffect, onCleanup, type JSX } from 'solid-js'
import type { ParsedTurn, ForwardedMessage, TurnKind } from '@sovereign/core'
import { renderMarkdown, escapeHtml, renderFileChip } from '../../lib/markdown.js'
import { splitUploadLines } from '../../lib/upload-lines.js'
import { formatTimestamp as sharedFormatTimestamp } from '../../lib/format.js'
import { messageToMarkdown, downloadText, exportMessagePdf, turnsToMarkdown, exportThreadPdf } from './export.js'
import { turns, ttsDeliveredTurns } from './store.js'
import { speakText } from '../voice/speak.js'
import { stopSpeechHere, isTtsPlaying } from '../voice/tts-player.js'
import { wsStore } from '../../ws/index.js'
import {
  WriteIcon,
  BotIcon,
  AlertIcon,
  ClockIcon,
  FileIcon,
  ChatIcon,
  ListIcon,
  ExternalLinkIcon,
  ChevronDownIcon,
  BroomIcon,
  WrenchIcon,
  SystemIcon
} from '../../ui/icons.js'

// ── Icons ────────────────────────────────────────────────────────────

const copyIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`
const checkIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`
// Modality indicators — a mic badge marks a user turn that arrived via
// voice STT; a speaker badge marks an assistant turn Sovereign read back
// through TTS. Both stay small and muted, always visible (not hover-only)
// so the modality reads at a glance while scrolling a thread.
const playIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`
const stopIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>`
const micIcon = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>`
const speakerIcon = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>`

// ── Exported helpers (tests depend on these) ─────────────────────────

export function formatTimestamp(ts: number): string {
  return sharedFormatTimestamp(ts, { time: 'locale' })
}

/** Card labels of user turns a service sent (by their origin modality): the server counts them as system turns too
 *  (`viaOf` in packages/chat). */
const PUSHED_LABELS: Record<string, string | undefined> = { ad4m: 'Coasys', webhook: 'Webhook' }

// ── Kind icons ───────────────────────────────────────────────────────

function iconForKind(kind: TurnKind): JSX.Element {
  switch (kind.variant) {
    case 'cron-fired':
      return <ClockIcon class="inline h-4 w-4" />
    case 'task-notification':
      return <BotIcon class="inline h-4 w-4" />
    case 'sdk-invoke':
      return <WrenchIcon class="inline h-4 w-4" />
    case 'compaction':
      return <BroomIcon class="inline h-4 w-4" />
    case 'agent-error':
      return <AlertIcon class="inline h-4 w-4" />
    default:
      return <SystemIcon class="inline h-4 w-4" />
  }
}

// ── MarkdownContent (internal) ───────────────────────────────────────

function injectCopyButtons(container: HTMLDivElement): void {
  container.querySelectorAll('pre').forEach((pre) => {
    if (pre.querySelector('.code-copy-btn')) return
    const btn = document.createElement('button')
    btn.className = 'code-copy-btn'
    btn.title = 'Copy code'
    btn.innerHTML = copyIcon
    btn.onclick = async () => {
      const code = pre.querySelector('code')
      const text = (code || pre).textContent || ''
      try {
        await navigator.clipboard.writeText(text)
        btn.innerHTML = checkIcon
        setTimeout(() => (btn.innerHTML = copyIcon), 1500)
      } catch {
        /* empty */
      }
    }
    pre.style.position = 'relative'
    pre.appendChild(btn)
  })
  container.querySelectorAll('code').forEach((code) => {
    if (code.closest('pre')) return
    if (code.querySelector('.inline-code-copy')) return
    const wrapper = document.createElement('span')
    wrapper.className = 'inline-code-wrap'
    code.parentNode?.insertBefore(wrapper, code)
    wrapper.appendChild(code)
    const btn = document.createElement('button')
    btn.className = 'inline-code-copy'
    btn.title = 'Copy'
    btn.innerHTML = copyIcon
    btn.onclick = async (e) => {
      e.stopPropagation()
      try {
        await navigator.clipboard.writeText(code.textContent || '')
        btn.innerHTML = checkIcon
        setTimeout(() => (btn.innerHTML = copyIcon), 1500)
      } catch {
        /* empty */
      }
    }
    wrapper.appendChild(btn)
  })
}

function MarkdownContentInternal(props: { text: string }) {
  let ref!: HTMLDivElement
  let lastHtml = ''
  const html = createMemo(() => renderMarkdown(props.text))
  createEffect(() => {
    const h = html()
    if (h === lastHtml) return
    lastHtml = h
    ref.innerHTML = h
    requestAnimationFrame(() => injectCopyButtons(ref))
  })
  return (
    <div
      ref={ref}
      class="[&_a]:text-[var(--c-accent)] [&_a]:underline [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--c-accent)] [&_blockquote]:pl-3 [&_blockquote]:text-[var(--c-text-muted)] [&_blockquote]:italic [&_em]:italic [&_h1]:mt-1 [&_h1]:mb-3 [&_h1]:text-xl [&_h1]:font-bold [&_h2]:mt-4 [&_h2]:mb-2 [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1.5 [&_h3]:text-base [&_h3]:font-semibold [&_h4]:mt-2 [&_h4]:mb-1 [&_h4]:text-sm [&_h4]:font-semibold [&_h5]:mt-2 [&_h5]:mb-1 [&_h5]:text-sm [&_h5]:font-medium [&_h6]:mt-2 [&_h6]:mb-1 [&_h6]:text-xs [&_h6]:font-medium [&_hr]:my-3 [&_hr]:border-[var(--c-border)] [&_li]:mb-0.5 [&_li>ol]:mt-1 [&_li>ul]:mt-1 [&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:mb-2 [&_p]:leading-relaxed [&_strong]:font-semibold [&_table]:mb-2 [&_table]:w-full [&_table]:text-xs [&_td]:border [&_td]:border-[var(--c-border)] [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-[var(--c-border)] [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold [&_ul]:mb-2 [&_ul]:list-disc [&_ul]:pl-5 [&>p:last-child]:mb-0"
    />
  )
}

// ── Context menu item ────────────────────────────────────────────────

function ContextMenuItem(props: { icon: JSX.Element | string; label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      class="flex w-full cursor-pointer items-center gap-2 px-3 py-2.5 text-left text-sm transition-colors"
      style={{ color: props.danger ? '#ef4444' : 'var(--c-text)' }}
      onMouseEnter={(e) => ((e.currentTarget as HTMLElement).style.background = 'var(--c-hover-bg-strong)')}
      onMouseLeave={(e) => ((e.currentTarget as HTMLElement).style.background = '')}
      onClick={props.onClick}
    >
      <span>{props.icon}</span>
      {props.label}
    </button>
  )
}

/** A user turn: its words, then a file chip for each uploaded file (the same chip an agent reply shows). */
function UserText(props: { text: string }) {
  const parts = createMemo(() => splitUploadLines(props.text))
  return (
    <>
      <Show when={parts().text}>
        <span innerHTML={escapeHtml(parts().text).replace(/\n/g, '<br>')} />
      </Show>
      <Show when={parts().files.length}>
        <div
          class="user-upload-chips"
          style={{ 'margin-top': parts().text ? '8px' : '0' }}
          innerHTML={parts()
            .files.map((f) => renderFileChip(f.path, f.name))
            .join('')}
        />
      </Show>
    </>
  )
}

// ── Props ────────────────────────────────────────────────────────────

export interface MessageBubbleProps {
  turn: ParsedTurn
  /** The thread the turn belongs to. */
  threadKey?: string
  pending?: boolean
  forwarded?: ForwardedMessage
  onCopyText?: (text: string) => void
  onCopyMarkdown?: (md: string) => void
  onExportPdf?: (turn: ParsedTurn) => void
  onForward?: (turn: ParsedTurn) => void
  onRetry?: (turn: ParsedTurn) => void
}

// ── Component ────────────────────────────────────────────────────────

export function MessageBubble(props: MessageBubbleProps) {
  const [menuPos, setMenuPos] = createSignal<{ x: number; y: number } | null>(null)
  const [copied, setCopied] = createSignal(false)
  const [ttsLoading, setTtsLoading] = createSignal(false)
  const [ttsError, setTtsError] = createSignal('')
  let longPressTimer: ReturnType<typeof setTimeout> | undefined
  let bubbleRef!: HTMLDivElement
  let wrapperRef!: HTMLDivElement
  let menuRef!: HTMLDivElement

  // A service pushed this message into the thread: it renders as a card, as cron and subagent reports do.
  const pushedLabel = () => (props.turn.role === 'user' ? PUSHED_LABELS[props.turn.origin?.modality ?? ''] : undefined)
  const role = () => (pushedLabel() ? 'system' : props.turn.role)
  const content = () => props.turn.content
  const kind = () => props.turn.kind
  const timestamp = () => props.turn.timestamp
  const pending = () => props.pending ?? props.turn.pending
  const sendFailed = () => props.turn.sendFailed === true

  const showMenu = (x: number, y: number) => {
    setMenuPos({ x, y })
    setCopied(false)
    requestAnimationFrame(() => {
      if (!menuRef) return
      const rect = menuRef.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const mx = Math.min(x, vw - rect.width - 8)
      const my = rect.bottom > vh ? y - rect.height : y
      setMenuPos({ x: Math.max(8, mx), y: Math.max(8, my) })
    })
  }

  const hideMenu = () => setMenuPos(null)

  const handleContextMenu = (e: MouseEvent) => {
    e.preventDefault()
    showMenu(e.clientX, e.clientY)
  }

  const handleTouchStart = (e: TouchEvent) => {
    const target = e.target as HTMLElement
    if (target !== bubbleRef && target !== wrapperRef) {
      if (isTextElement(target)) return
    }
    const touch = e.touches[0]
    longPressTimer = setTimeout(() => {
      showMenu(touch.clientX, touch.clientY)
    }, 500)
  }

  const handleTouchEnd = () => clearTimeout(longPressTimer)
  const handleTouchMove = () => clearTimeout(longPressTimer)

  function isTextElement(el: HTMLElement): boolean {
    if (el === bubbleRef || el === wrapperRef) return false
    const textTags = new Set([
      'p',
      'span',
      'a',
      'em',
      'strong',
      'code',
      'li',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'pre',
      'blockquote',
      'td',
      'th'
    ])
    if (textTags.has(el.tagName?.toLowerCase())) return true
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) return true
    }
    return false
  }

  const copyText = async () => {
    try {
      const sel = window.getSelection()
      if (sel && sel.toString().trim() && wrapperRef?.contains(sel.anchorNode)) {
        await navigator.clipboard.writeText(sel.toString())
      } else {
        await navigator.clipboard.writeText(content())
      }
      setCopied(true)
      setTimeout(hideMenu, 800)
    } catch {
      /* empty */
    }
  }

  const handleDocClick = () => {
    if (menuPos()) hideMenu()
  }

  document.addEventListener('click', handleDocClick, true)
  onCleanup(() => document.removeEventListener('click', handleDocClick, true))

  // ── System message rendering ─────────────────────
  // Every system turn is classified by its backend adapter into a `TurnKind`.
  // The variant decides the card; the body comes verbatim from `turn.content`
  // and the header time prefers `kind.firedAt` (envelope wall-clock) over the
  // SDK-message `timestamp` so e.g. cron turns show when the cron fired, not
  // when the SDK delivered the prompt.

  if (role() === 'system') {
    if (!content()?.trim() && !kind()) return null

    const k = kind()

    // Compaction and hook-output turns are folded into the preceding assistant
    // turn's workItems by `absorbFoldableTurn` on the SSE path and
    // `foldSystemEventsIntoWork` on the history path, so they never reach
    // MessageBubble as standalone entries. Return null defensively for the
    // race where a fold couldn't find an anchor (e.g. hooks fired before the
    // first assistant reply) — the content lives in JSONL for audit and will
    // fold correctly on the next reload once an assistant turn exists.
    if (k?.variant === 'compaction' || k?.variant === 'hook-output') return null

    // Agent error — red, prominent, not collapsible.
    if (k?.variant === 'agent-error') {
      const headerTs = k?.firedAt ?? timestamp()
      return (
        <div class="my-2 flex w-full justify-center">
          <div
            class="max-w-[90%] rounded-2xl px-4 py-3 text-sm leading-relaxed break-words select-text"
            style={{
              background: 'color-mix(in srgb, #ef4444 15%, var(--c-bg-raised))',
              color: '#ef4444',
              border: '1px solid color-mix(in srgb, #ef4444 40%, var(--c-border))'
            }}
          >
            <div class="mb-1 flex items-center gap-1.5 text-[11px] font-medium" style={{ color: '#ef4444' }}>
              <AlertIcon class="inline h-4 w-4" />
              <span>{k.label}</span>
              <Show when={headerTs}>
                <span style={{ opacity: 0.5, 'font-weight': 'normal', 'margin-left': '4px' }}>
                  {new Date(headerTs!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </Show>
            </div>
            <span>{content()}</span>
          </div>
        </div>
      )
    }

    // Card-style system turns: cron-fired, task-notification, sdk-invoke, or
    // any unclassified system turn. All share one expandable layout.
    const [expanded, setExpanded] = createSignal(false)
    const label = k?.label ?? pushedLabel() ?? 'System'
    const headerTs = k?.firedAt ?? timestamp()
    return (
      <div class="my-1 flex w-full justify-center">
        <div
          class="msg-assistant max-w-[90%] cursor-pointer rounded-2xl px-4 py-3 text-sm leading-relaxed break-words select-text"
          style={{
            background: 'var(--c-bg-raised)',
            color: 'var(--c-text)',
            border: '1px solid color-mix(in srgb, var(--c-accent) 30%, var(--c-border))'
          }}
          onClick={() => setExpanded((v) => !v)}
        >
          <div class="flex items-center gap-1.5 text-[11px] font-medium" style={{ color: 'var(--c-accent)' }}>
            <span>{k ? iconForKind(k) : <SystemIcon class="inline h-4 w-4" />}</span>
            <span class="min-w-0 flex-1 truncate">{label}</span>
            <Show when={headerTs}>
              <span style={{ opacity: 0.5, 'font-weight': 'normal' }}>
                {new Date(headerTs!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </span>
            </Show>
            <span style={{ 'font-size': '10px', opacity: 0.6 }}>
              <ChevronDownIcon class={`inline h-3 w-3 transition-transform ${expanded() ? 'rotate-180' : ''}`} />
            </span>
          </div>
          <Show when={expanded()}>
            <div class="mt-2 border-t pt-2" style={{ 'border-color': 'var(--c-border)' }}>
              <MarkdownContentInternal text={content()} />
            </div>
          </Show>
        </div>
      </div>
    )
  }

  // ── Empty content ──────────────────────────────────

  if (!content()?.trim()) return null

  // ── User / Assistant rendering ─────────────────────

  return (
    <>
      <div
        ref={wrapperRef}
        class="flex w-full"
        classList={{
          'justify-end': role() === 'user',
          'justify-start': role() === 'assistant'
        }}
        onContextMenu={handleContextMenu}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        onTouchMove={handleTouchMove}
      >
        {/* Forwarded header */}
        <Show when={props.forwarded}>
          {(fwd) => (
            <div
              class="mb-1 border-l-2 pl-2 text-xs"
              style={{ 'border-color': 'var(--c-accent)', color: 'var(--c-text-muted)' }}
            >
              Forwarded from {fwd().sourceThreadLabel}
              {' · '}
              {formatTimestamp(fwd().originalTimestamp)}
            </div>
          )}
        </Show>

        <div
          ref={bubbleRef}
          class="group relative max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed break-words select-text"
          classList={{
            'rounded-br-sm whitespace-pre-wrap': role() === 'user',
            'rounded-bl-sm msg-assistant': role() === 'assistant',
            'streaming-dots': !!props.turn.streaming
          }}
          style={{
            background: role() === 'user' ? 'var(--c-user-bubble)' : 'var(--c-bg-raised)',
            color: role() === 'user' ? 'var(--c-user-bubble-text)' : 'var(--c-text)',
            border: role() === 'assistant' ? '1px solid var(--c-border)' : 'none',
            ...(pending() ? { opacity: '0.5', 'font-style': 'italic' } : {}),
            ...(props.turn.streaming ? { opacity: '0.7' } : {}),
            ...(sendFailed() ? { opacity: '0.6', border: '1px solid #ef4444' } : {})
          }}
        >
          <Show when={role() === 'assistant'} fallback={<UserText text={content()} />}>
            <MarkdownContentInternal text={content()} />
          </Show>
          <Show when={role() === 'user' && props.turn.origin?.modality === 'voice'}>
            <span class="msg-origin-icon" title="Sent by voice" innerHTML={micIcon} />
          </Show>
          <Show when={role() === 'assistant' && ttsDeliveredTurns().has(timestamp())}>
            <span class="msg-origin-icon" title="Delivered by voice" innerHTML={speakerIcon} />
          </Show>
          <button
            class="msg-copy-btn"
            title="Copy message"
            onClick={async (e) => {
              e.stopPropagation()
              try {
                await navigator.clipboard.writeText(content())
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              } catch {
                /* empty */
              }
            }}
          >
            <Show when={!copied()} fallback={<span innerHTML={checkIcon} />}>
              <span innerHTML={copyIcon} />
            </Show>
          </button>
        </div>
      </div>
      <Show when={menuPos()}>
        <div
          ref={menuRef}
          class="fixed z-[999] min-w-[160px] overflow-hidden rounded-lg shadow-xl"
          style={{
            left: `${menuPos()!.x}px`,
            top: `${menuPos()!.y}px`,
            background: 'var(--c-menu-bg)',
            border: '1px solid var(--c-border-strong)'
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <Show when={timestamp()}>
            <div
              class="px-3 py-2 text-[11px]"
              style={{ color: 'var(--c-text-muted)', 'border-bottom': '1px solid var(--c-border-strong)' }}
            >
              {formatTimestamp(timestamp()!)}
            </div>
          </Show>
          <button
            class="flex w-full cursor-pointer items-center gap-2 px-3 py-2.5 text-left text-sm transition-colors"
            style={{ color: 'var(--c-text)' }}
            onMouseEnter={(e) => ((e.currentTarget as HTMLElement).style.background = 'var(--c-hover-bg-strong)')}
            onMouseLeave={(e) => ((e.currentTarget as HTMLElement).style.background = '')}
            onClick={copyText}
          >
            <Show
              when={!copied()}
              fallback={
                <>
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="#4ade80"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                  <span style={{ color: '#4ade80' }}>Copied!</span>
                </>
              }
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              Copy text
            </Show>
          </button>

          <div style={{ height: '1px', background: 'var(--c-border-strong)' }} />

          <ContextMenuItem
            icon={<WriteIcon class="h-3.5 w-3.5" />}
            label="Export message as Markdown"
            onClick={() => {
              const md = messageToMarkdown(role(), content(), timestamp())
              downloadText(md, `message-${Date.now()}.md`)
              hideMenu()
            }}
          />
          <ContextMenuItem
            icon={<FileIcon class="h-3.5 w-3.5" />}
            label="Export message as PDF"
            onClick={() => {
              exportMessagePdf(role(), content(), timestamp())
              hideMenu()
            }}
          />

          <div style={{ height: '1px', background: 'var(--c-border-strong)' }} />

          <ContextMenuItem
            icon={<ChatIcon class="h-3.5 w-3.5" />}
            label="Export thread as Markdown"
            onClick={() => {
              const md = turnsToMarkdown(turns())
              downloadText(md, `chat-export-${Date.now()}.md`)
              hideMenu()
            }}
          />
          <ContextMenuItem
            icon={<ListIcon class="h-3.5 w-3.5" />}
            label="Export thread as PDF"
            onClick={() => {
              exportThreadPdf(turns())
              hideMenu()
            }}
          />

          <Show when={props.onForward}>
            <div style={{ height: '1px', background: 'var(--c-border-strong)' }} />
            <ContextMenuItem
              icon={<ExternalLinkIcon class="h-3.5 w-3.5" />}
              label="Forward to thread"
              onClick={() => {
                props.onForward?.(props.turn)
                hideMenu()
              }}
            />
          </Show>

          {/* Play aloud / Stop — assistant messages only */}
          <Show when={role() === 'assistant'}>
            <div style={{ height: '1px', background: 'var(--c-border-strong)' }} />
            <Show
              when={!isTtsPlaying()}
              fallback={
                <ContextMenuItem
                  icon={<span innerHTML={stopIcon} />}
                  label="Stop playback"
                  onClick={() => {
                    stopSpeechHere(wsStore)
                    hideMenu()
                  }}
                />
              }
            >
              <ContextMenuItem
                icon={<span innerHTML={ttsLoading() ? '⏳' : playIcon} />}
                label={ttsLoading() ? 'Synthesising…' : ttsError() || 'Play aloud'}
                onClick={() => {
                  if (ttsLoading()) return
                  setTtsLoading(true)
                  setTtsError('')
                  speakText(content(), props.threadKey)
                    .then(() => {
                      setTtsLoading(false)
                      hideMenu()
                    })
                    .catch((err) => {
                      setTtsLoading(false)
                      setTtsError(err.message || 'TTS failed')
                      setTimeout(() => setTtsError(''), 4000)
                    })
                }}
              />
            </Show>
          </Show>
        </div>
      </Show>
    </>
  )
}
