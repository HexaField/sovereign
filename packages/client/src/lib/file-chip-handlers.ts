import { renderMarkdown, escapeHtml } from './markdown.js'
import { apiFetch } from './api.js'
import { fileRenderKind, fileViewUrl, HTML_SANDBOX } from './file-view.js'
import { renderMermaidIn } from './mermaid.js'
import { formatBytes } from './format.js'
import { canFullscreen, onFullscreenChange, toggleFullscreen } from './fullscreen.js'

function openFileInWorkspace(filePath: string): void {
  window.dispatchEvent(new CustomEvent('sovereign:open-file', { detail: { path: filePath } }))
}

function openFileInNewTab(filePath: string): void {
  const url = new URL(window.location.href)
  url.searchParams.set('view', 'workspace')
  url.searchParams.set('file', filePath)
  window.open(url.toString(), '_blank')
}

/** An image or video in a chip's panel: a "Full screen" button under it, which puts the panel body on screen. */
function addFullscreenButton(body: HTMLElement): void {
  if (!canFullscreen(body)) return
  body.classList.add('media-fs')
  const button = document.createElement('button')
  button.className = 'media-fs-button'
  button.dataset.testid = 'fullscreen-toggle'
  const sync = () => {
    const on = document.fullscreenElement === body
    button.textContent = on ? '⤡ Exit full screen' : '⤢ Full screen'
    button.title = on ? 'Exit full screen (Esc)' : 'Full screen'
    button.setAttribute('aria-pressed', String(on))
  }
  sync()
  button.addEventListener('click', (e) => {
    e.stopPropagation()
    void toggleFullscreen(body)
  })
  const row = document.createElement('div')
  row.style.cssText = 'display:flex;justify-content:center;padding:0 0 8px'
  row.append(button)
  body.append(row)
  // The button is gone with its panel; its listener goes at the next change after that.
  const off = onFullscreenChange(() => (body.isConnected ? sync() : off()))
}

export function registerFileChipHandlers(): void {
  // Middle-click on file chips
  document.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return
    const chip = (e.target as HTMLElement).closest('.file-chip') as HTMLElement | null
    if (!chip?.dataset.filePath) return
    e.preventDefault()
    openFileInNewTab(chip.dataset.filePath!)
  })

  // Global click handler for file-chip elements
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement

    const copyBtn = target.closest('.file-chip-copy') as HTMLElement | null
    if (copyBtn) {
      e.preventDefault()
      e.stopPropagation()
      const path = copyBtn.getAttribute('data-copy-path') || ''
      if (path) {
        navigator.clipboard.writeText(path).then(() => {
          const orig = copyBtn.textContent
          copyBtn.textContent = '✓'
          setTimeout(() => {
            copyBtn.textContent = orig
          }, 1500)
        })
      }
      return
    }

    const openBtn = target.closest('.file-chip-expanded-open') as HTMLElement | null
    if (openBtn) {
      e.preventDefault()
      e.stopPropagation()
      const path = openBtn.getAttribute('data-file-path') || ''
      if (path) openFileInWorkspace(path)
      return
    }

    const chip = target.closest('.file-chip') as HTMLElement | null
    if (!chip?.dataset.filePath) return
    e.preventDefault()
    e.stopPropagation()
    const filePath = chip.dataset.filePath!

    if (e.metaKey || e.ctrlKey) {
      openFileInNewTab(filePath)
      return
    }

    const existing = chip.nextElementSibling as HTMLElement | null
    if (existing?.classList.contains('file-chip-expanded')) {
      existing.remove()
      return
    }

    const panel = document.createElement('div')
    panel.className = 'file-chip-expanded'
    panel.innerHTML = `<div class="file-chip-expanded-header"><span class="file-chip-expanded-path">${escapeHtml(filePath)}</span><div style="display:flex;gap:4px;flex-shrink:0"><button class="file-chip-expanded-open" data-file-path="${escapeHtml(filePath)}" title="Open in workspace">↗</button><button class="file-chip-expanded-close">✕</button></div></div><div class="file-chip-expanded-body"><span class="file-chip-expanded-loading">Loading…</span></div>`
    chip.insertAdjacentElement('afterend', panel)

    panel.querySelector('.file-chip-expanded-close')!.addEventListener('click', () => panel.remove())

    // HTML renders as a page, images as images, video and audio in a player: straight from the file.
    const kind = fileRenderKind(filePath)
    if (kind === 'html' || kind === 'image' || kind === 'video' || kind === 'audio') {
      const src = fileViewUrl(filePath)
      const body = panel.querySelector('.file-chip-expanded-body')!
      body.classList.add('file-chip-expanded-body--media')
      const tag = escapeHtml(src)
      body.innerHTML =
        kind === 'html'
          ? `<div class="file-chip-html"><iframe sandbox="${HTML_SANDBOX}" src="${tag}" title="${escapeHtml(filePath)}"></iframe></div>`
          : kind === 'video'
            ? `<video class="file-chip-video" controls preload="metadata" src="${tag}"></video>`
            : kind === 'audio'
              ? `<audio class="file-chip-audio" controls preload="metadata" src="${tag}"></audio>`
              : `<img class="file-chip-image" src="${tag}" alt="${escapeHtml(filePath)}">`
      if (kind === 'image' || kind === 'video') addFullscreenButton(body as HTMLElement)
      panel
        .querySelector('.file-chip-expanded-header div')!
        .insertAdjacentHTML(
          'afterbegin',
          `<a class="file-chip-expanded-newtab" href="${escapeHtml(src)}" target="_blank" rel="noopener" title="Open in a new tab">⧉</a>`
        )
      return
    }

    apiFetch(`/api/files/workspace/read?path=${encodeURIComponent(filePath)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${r.status}`))))
      .then((data: { content: string; extension: string; binary?: boolean; size?: number }) => {
        const body = panel.querySelector('.file-chip-expanded-body')!
        const ext = data.extension || filePath.split('.').pop()?.toLowerCase() || ''

        // The server sends no content for a binary file: say so, with the size.
        if (data.binary) {
          body.innerHTML = `<span style="color:var(--c-text-muted)">Can't preview this file${data.size === undefined ? '' : ` (${formatBytes(data.size)})`}.</span>`
          return
        }

        if (ext === 'md' || ext === 'markdown') {
          body.innerHTML = `<div class="file-chip-markdown">${renderMarkdown(data.content)}</div>`
          void renderMermaidIn(body as HTMLElement)
        } else {
          const lines = data.content.split('\n')
          const lineNums = lines.map((_, i) => `<span class="file-chip-line-num">${i + 1}</span>`).join('\n')
          const code = escapeHtml(data.content)
          body.innerHTML = `<div class="file-chip-code"><pre class="file-chip-line-nums">${lineNums}</pre><pre class="file-chip-code-content"><code class="language-${ext}">${code}</code></pre></div>`
        }
      })
      .catch((err) => {
        const body = panel.querySelector('.file-chip-expanded-body')
        if (body) body.innerHTML = `<span style="color:var(--c-text-muted)">Failed to load: ${err.message}</span>`
      })
  })
}
