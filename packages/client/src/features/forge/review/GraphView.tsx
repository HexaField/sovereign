// The laid-out graph diff as SVG: drag to pan, wheel to zoom, click a symbol or
// a file for its text diff.

import { createEffect, createSignal, For, on, onCleanup, onMount, Show, type Component } from 'solid-js'
import type { DiffSymbol } from '@sovereign/graphcoder-core/contract'
import type { GraphLayout, LayoutBox } from './graph-layout.js'
import type { PaneTarget } from './review-model.js'

/** Symbol fills by kind (Graphcoder's light palette); the outline says what changed. */
const KIND_FILL: Record<string, string> = {
  class: '#c4b5fd',
  struct: '#c4b5fd',
  interface: '#5eead4',
  trait: '#5eead4',
  function: '#93c5fd',
  method: '#93c5fd',
  component: '#93c5fd',
  property: '#fde047',
  field: '#fde047',
  variable: '#86efac',
  constant: '#86efac',
  enum: '#f9a8d4',
  enum_member: '#f9a8d4',
  type_alias: '#cbd5e1',
  module: '#cbd5e1',
  namespace: '#7dd3fc',
  route: '#6ee7b7'
}

const tooltip = (s: DiffSymbol): string =>
  [
    `${s.status === 'container' ? '' : `${s.status} `}${s.kind} ${s.name}`,
    `${s.filePath}:${s.line}${s.test ? ' (test code)' : ''}`,
    ...(s.previousSignature ? [`− ${s.previousSignature}`, `+ ${s.signature ?? ''}`] : s.signature ? [s.signature] : [])
  ].join('\n')

/** A folder label keeps its end (the folder's own name) and fits its box. */
const clip = (text: string, width: number): string => {
  const n = Math.max(4, Math.floor((width - 20) / 6))
  return text.length > n ? `…${text.slice(1 - n)}` : text
}

/** Pointer travel that makes a press a drag, in px */
const DRAG = 4

export interface GraphViewProps {
  layout: GraphLayout
  picked: PaneTarget | null
  /** Null: the background */
  onPick: (target: PaneTarget | null) => void
}

export const GraphView: Component<GraphViewProps> = (props) => {
  let svg!: SVGSVGElement
  const [view, setView] = createSignal({ x: 0, y: 0, k: 1 })
  const [hovered, setHovered] = createSignal<string | null>(null)
  const [dragging, setDragging] = createSignal(false)
  let press: { x: number; y: number; from: { x: number; y: number; k: number } } | null = null
  /** The last press moved: its click picks nothing */
  let moved = false

  const fit = (): void => {
    const { width, height } = props.layout
    // A shut graph panel has no size: it is fitted when it comes back.
    if (!width || !height || !svg.clientWidth) return
    const w = svg.clientWidth
    const h = svg.clientHeight
    const k = Math.max(0.05, Math.min(1.2, (w - 40) / width, (h - 40) / height))
    setView({ k, x: (w - width * k) / 2, y: Math.max(20, (h - height * k) / 2) })
  }
  createEffect(on(() => props.layout, fit))
  /** The picked symbol or file stays where the eye is: same zoom, moved to the middle of the graph's new width */
  const keepPicked = (): void => {
    if (!svg.clientWidth) return
    const p = props.picked
    const id = p?.kind === 'symbol' ? p.id : p?.kind === 'file' ? `file:${p.path}` : undefined
    const b = id && props.layout.boxes.find((x) => x.id === id)
    if (!b) return fit()
    const { k } = view()
    setView({ k, x: svg.clientWidth / 2 - (b.x + b.w / 2) * k, y: svg.clientHeight / 2 - (b.y + b.h / 2) * k })
  }
  // The diff pane opening or closing resizes the graph: keep the picked box in view, else fit again
  onMount(() => {
    if (typeof ResizeObserver === 'undefined') return
    const resized = new ResizeObserver(keepPicked)
    resized.observe(svg)
    onCleanup(() => resized.disconnect())
  })

  const onWheel = (e: WheelEvent): void => {
    e.preventDefault()
    const t = view()
    const r = svg.getBoundingClientRect()
    const px = e.clientX - r.left
    const py = e.clientY - r.top
    const k = Math.min(4, Math.max(0.05, t.k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))))
    setView({ k, x: px - (px - t.x) * (k / t.k), y: py - (py - t.y) * (k / t.k) })
  }
  // Not passive, so the wheel zooms the graph and does not scroll the page.
  onMount(() => svg.addEventListener('wheel', onWheel, { passive: false }))

  const endDrag = (): void => {
    press = null
    setDragging(false)
  }
  const onPointerDown = (e: PointerEvent): void => {
    if (e.button) return
    moved = false
    press = { x: e.clientX, y: e.clientY, from: view() }
  }
  const onPointerMove = (e: PointerEvent): void => {
    if (!press) return
    if (!e.buttons) return endDrag()
    const dx = e.clientX - press.x
    const dy = e.clientY - press.y
    if (!moved && Math.hypot(dx, dy) < DRAG) return
    // Captured only once it is a drag: a captured press would send the click to the svg, not the symbol.
    if (!moved) svg.setPointerCapture(e.pointerId)
    moved = true
    setDragging(true)
    setView({ k: press.from.k, x: press.from.x + dx, y: press.from.y + dy })
  }

  const pick = (e: MouseEvent, target: PaneTarget | null): void => {
    e.stopPropagation()
    if (!moved) props.onPick(target)
  }
  const isPicked = (b: LayoutBox): boolean => {
    const p = props.picked
    if (p?.kind === 'symbol') return p.id === b.id
    return p?.kind === 'file' && b.type === 'file' && p.path === b.path
  }

  const box = (b: LayoutBox) => {
    const rect = (radius: number, fill?: string) => (
      <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={radius} style={fill ? { fill } : undefined} />
    )
    const s = b.symbol
    if (b.type === 'dir')
      return (
        <g class="gx-dir">
          {rect(10)}
          <text x={b.x + 10} y={b.y + 16}>
            {clip(b.label, b.w)}
          </text>
        </g>
      )
    if (b.type === 'file')
      return (
        <g
          class="gx-file"
          classList={{ 'gx-picked': isPicked(b) }}
          data-file={b.path}
          onClick={(e) => pick(e, { kind: 'file', path: b.path })}
        >
          <title>{`${b.path}: click for its diff`}</title>
          {rect(8)}
          <text x={b.x + 10} y={b.y + 16}>
            {b.label}
          </text>
        </g>
      )
    return (
      <g
        class={`gx-${b.type} gx-st-${s!.status}`}
        classList={{ 'gx-picked': isPicked(b) }}
        data-symbol={b.id}
        onClick={(e) => pick(e, { kind: 'symbol', id: b.id })}
        onPointerEnter={() => setHovered(b.id)}
        onPointerLeave={() => setHovered(null)}
      >
        <title>{tooltip(s!)}</title>
        {rect(
          b.type === 'holder' ? 9 : 5,
          b.type === 'symbol' && s!.status !== 'container' ? (KIND_FILL[s!.kind] ?? '#e2e8f0') : undefined
        )}
        <text x={b.x + (b.type === 'holder' ? 10 : 8)} y={b.y + 17}>
          {b.label} <tspan class="gx-kind">{s!.kind}</tspan>
        </text>
      </g>
    )
  }

  return (
    <>
      <svg
        ref={svg}
        class="gx"
        classList={{ 'gx-drag': dragging() }}
        width="100%"
        height="100%"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={(e) => pick(e, null)}
        data-testid="graph-diff-svg"
      >
        <defs>
          <For each={['added', 'removed', 'kept']}>
            {(st) => (
              <marker
                id={`gx-arrow-${st}`}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path class={`gx-arrow-${st}`} d="M0 0 L8 4 L0 8 z" />
              </marker>
            )}
          </For>
        </defs>
        <g transform={`translate(${view().x} ${view().y}) scale(${view().k})`}>
          <For each={props.layout.boxes.filter((b) => b.type !== 'symbol')}>{box}</For>
          <For each={props.layout.lines}>
            {(line) => (
              <path
                class={`gx-e gx-e-${line.edge.status} gx-k-${line.edge.kind}`}
                classList={{ 'gx-hi': hovered() === line.edge.source || hovered() === line.edge.target }}
                d={`M${line.points.map((p) => p.join(' ')).join(' L')}`}
                marker-end={`url(#gx-arrow-${line.edge.status})`}
              >
                <title>{`${line.edge.kind.replace('_', ' ')}, ${line.edge.status}`}</title>
              </path>
            )}
          </For>
          <For each={props.layout.boxes.filter((b) => b.type === 'symbol')}>{box}</For>
        </g>
      </svg>
      <Show when={props.layout.boxes.length}>
        <button class="gx-fit" onClick={fit} data-testid="graph-diff-fit">
          Fit
        </button>
      </Show>
    </>
  )
}

export default GraphView
