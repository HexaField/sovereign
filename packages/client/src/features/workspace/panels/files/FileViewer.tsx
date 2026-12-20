// Read-only views of the open file: image, video or audio player, HTML page (sandboxed), markdown with mermaid,
// plain text, or a note that a binary file has no preview.
import { Show, createEffect, createMemo, createSignal, onCleanup, onMount, type Component } from 'solid-js'
import { fileViewUrl, HTML_SANDBOX } from '../../../../lib/file-view.js'
import { renderMermaidIn } from '../../../../lib/mermaid.js'
import { processMarkdown } from '../../../../lib/markdown.js'
import { canFullscreen, onFullscreenChange, toggleFullscreen } from '../../../../lib/fullscreen.js'
import { currentTheme } from '../../../theme/store.js'
import { fileName, formatBytes, getExt, isAudio, isHtml, isImage, isVideo } from './file-kind.js'
import type { FileSession } from './session.js'

const PROSE =
  'prose prose-invert prose-sm h-full max-w-none overflow-y-auto p-6 [&_a]:text-[var(--c-accent)] [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--c-accent)] [&_blockquote]:pl-3 [&_blockquote]:text-[var(--c-text-muted)] [&_blockquote]:italic [&_code]:rounded [&_code]:bg-[var(--c-bg-raised)] [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs [&_code]:text-[var(--c-accent)] [&_h1]:mb-3 [&_h1]:text-xl [&_h1]:font-bold [&_h1]:text-[var(--c-text)] [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-lg [&_h2]:font-semibold [&_h2]:text-[var(--c-text)] [&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:text-[var(--c-text)] [&_hr]:my-4 [&_hr]:border-[var(--c-border)] [&_li]:mb-1 [&_ol]:mb-3 [&_ol]:pl-5 [&_ol]:text-sm [&_ol]:text-[var(--c-text-muted)] [&_p]:mb-3 [&_p]:text-sm [&_p]:leading-relaxed [&_p]:text-[var(--c-text-muted)] [&_pre]:mb-3 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-[var(--c-bg-raised)] [&_pre]:p-3 [&_pre]:text-xs [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_strong]:font-semibold [&_strong]:text-[var(--c-text)] [&_table]:mb-3 [&_table]:w-full [&_table]:text-sm [&_td]:border-b [&_td]:border-[var(--c-border)] [&_td]:px-2 [&_td]:py-1 [&_td]:text-[var(--c-text-muted)] [&_th]:border-b [&_th]:border-[var(--c-border)] [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:text-[var(--c-text)] [&_ul]:mb-3 [&_ul]:pl-5 [&_ul]:text-sm [&_ul]:text-[var(--c-text-muted)]'

/** Markdown, then its ```mermaid blocks drawn; re-drawn on a theme change. Shows the draft, so edits show in View. */
const MarkdownView: Component<{ source: string }> = (props) => {
  const [el, setEl] = createSignal<HTMLDivElement>()
  const html = createMemo(() => processMarkdown(props.source))
  let render = 0
  createEffect(() => {
    const h = html()
    currentTheme()
    const div = el()
    if (!div) return
    div.innerHTML = h
    const run = ++render
    void renderMermaidIn(div, () => run === render)
  })
  return <div class={PROSE} ref={setEl} />
}

/** The "Full screen" button of an image or a video: puts `target` (the element holding the media) in full screen. */
const FullscreenButton: Component<{ target: () => HTMLElement | undefined }> = (props) => {
  const [on, setOn] = createSignal(false)
  onMount(() => {
    const sync = () => setOn(!!props.target() && document.fullscreenElement === props.target())
    onCleanup(onFullscreenChange(sync))
  })
  return (
    <Show when={props.target() && canFullscreen(props.target()!)}>
      <button
        class="media-fs-button"
        data-testid="fullscreen-toggle"
        aria-pressed={on()}
        title={on() ? 'Exit full screen (Esc)' : 'Full screen'}
        onClick={() => void toggleFullscreen(props.target()!)}
      >
        {on() ? '⤡ Exit full screen' : '⤢ Full screen'}
      </button>
    </Show>
  )
}

export const FileViewer: Component<{ session: FileSession }> = (props) => {
  const s = props.session
  const path = () => s.path()!
  const ext = () => getExt(s.path() ?? '')
  // Changes whenever the file is (re)loaded, so a rendered page or image reloads after a save.
  const viewVersion = createMemo(() => (s.data(), Date.now()))
  // Content comes as text only for what the viewer draws from it; the rest is served by /view or not previewed.
  // The elements full screen is asked of: the image's and the video's frame.
  const [imageFrame, setImageFrame] = createSignal<HTMLElement>()
  const [videoFrame, setVideoFrame] = createSignal<HTMLElement>()
  const isMedia = () => isImage(ext()) || isVideo(ext()) || isAudio(ext()) || isHtml(ext())

  return (
    <Show when={s.data()}>
      {(fd) => (
        <>
          {/* Image preview: loaded from the file itself (an SVG runs in the server's CSP sandbox) */}
          <Show when={isImage(ext())}>
            <div
              ref={setImageFrame}
              class="media-fs flex h-full items-center justify-center overflow-auto p-6"
              style={{ background: 'var(--c-bg-raised, var(--c-bg))' }}
            >
              <div class="flex flex-col items-center gap-3">
                <img
                  src={fileViewUrl(path(), viewVersion())}
                  alt={fileName(path())}
                  class="max-h-[70vh] max-w-full rounded object-contain shadow-lg"
                  style={{ background: 'repeating-conic-gradient(#808080 0% 25%, transparent 0% 50%) 50% / 16px 16px' }}
                />
                <div class="flex items-center gap-3">
                  <span class="media-fs-hide text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                    {fileName(path())} — {formatBytes(fd().size)}
                  </span>
                  <FullscreenButton target={imageFrame} />
                </div>
              </div>
            </div>
          </Show>

          {/* Video and audio: streamed from the file itself with Range requests; the content is never read */}
          <Show when={isVideo(ext()) || isAudio(ext())}>
            <div
              ref={setVideoFrame}
              class="media-fs flex h-full items-center justify-center overflow-auto p-6"
              style={{ background: 'var(--c-bg-raised, var(--c-bg))' }}
            >
              <div class="flex w-full flex-col items-center gap-3">
                <Show
                  when={isVideo(ext())}
                  fallback={
                    <audio
                      src={fileViewUrl(path(), viewVersion())}
                      controls
                      preload="metadata"
                      class="w-full max-w-xl"
                    />
                  }
                >
                  <video
                    src={fileViewUrl(path(), viewVersion())}
                    controls
                    preload="metadata"
                    class="max-h-[70vh] max-w-full rounded shadow-lg"
                  />
                </Show>
                <div class="flex items-center gap-3">
                  <span class="media-fs-hide text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                    {fileName(path())} — {formatBytes(fd().size)}
                  </span>
                  <Show when={isVideo(ext())}>
                    <FullscreenButton target={videoFrame} />
                  </Show>
                </div>
              </div>
            </div>
          </Show>

          {/* HTML rendered as a page in a sandboxed frame; Edit shows the source */}
          <Show when={isHtml(ext())}>
            <iframe
              src={fileViewUrl(path(), viewVersion())}
              sandbox={HTML_SANDBOX}
              title={fileName(path())}
              class="h-full w-full border-0"
              style={{ background: '#fff' }}
            />
          </Show>

          <Show when={ext() === 'md'}>
            <MarkdownView source={s.draft()} />
          </Show>

          {/* Plain text / code */}
          <Show when={!isMedia() && ext() !== 'md' && fd().binary}>
            <div class="flex h-full items-center justify-center p-6 text-xs" style={{ color: 'var(--c-text-muted)' }}>
              Can't preview this file ({formatBytes(fd().size)}).
            </div>
          </Show>

          <Show when={!isMedia() && ext() !== 'md' && !fd().binary}>
            <pre
              class="h-full overflow-auto p-4 text-xs leading-relaxed"
              style={{ 'font-family': 'var(--font-mono, monospace)', color: 'var(--c-text)' }}
            >
              {fd().content}
            </pre>
          </Show>
        </>
      )}
    </Show>
  )
}
