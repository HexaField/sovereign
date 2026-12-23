// The commit graph of one repo: a row per commit with its lanes drawn in SVG at the left, as in VS Code's Git
// Graph. A dirty worktree has an "Uncommitted changes" row on top of its lane. Rows that no chosen PR owns dim.

import { For, Show, type Component } from 'solid-js'
import { formatRelativeTime } from '../../lib/format.js'
import type { ScmWorktree } from '../scm/types.js'
import type { LaneRow, Lanes } from './graph-lanes.js'
import { foldLabel, laneColor, refPills, shortSha, shortPath, type GraphRow } from './review-model.js'

const COL = 14
const PAD = 10
const x = (col: number): number => PAD + col * COL

/** The lines of one row. The row is `height` tall, the dot is at its middle. */
const Lines: Component<{ row: LaneRow; width: number; height: number; dashed: boolean; dim: boolean }> = (props) => {
  const mid = () => props.height / 2
  const curve = (from: number, to: number, y0: number, y1: number): string =>
    from === to
      ? `M${x(from)} ${y0}V${y1}`
      : `M${x(from)} ${y0}C${x(from)} ${(y0 + y1) / 2} ${x(to)} ${(y0 + y1) / 2} ${x(to)} ${y1}`
  return (
    <svg
      width={PAD * 2 + Math.max(props.width, 1) * COL}
      height={props.height}
      class="shrink-0"
      style={{ opacity: props.dim ? 0.3 : 1 }}
      aria-hidden="true"
    >
      <For each={props.row.through}>
        {(l) => (
          <path d={curve(l.col, l.col, 0, props.height)} stroke={laneColor(l.color)} stroke-width="2" fill="none" />
        )}
      </For>
      <For each={props.row.ins}>
        {(l) => (
          <path d={curve(l.from, props.row.col, 0, mid())} stroke={laneColor(l.color)} stroke-width="2" fill="none" />
        )}
      </For>
      <For each={props.row.outs}>
        {(l) => (
          <path
            d={curve(props.row.col, l.to, mid(), props.height)}
            stroke={laneColor(l.color)}
            stroke-width="2"
            fill="none"
            stroke-dasharray={props.dashed ? '3 3' : undefined}
          />
        )}
      </For>
      <circle
        cx={x(props.row.col)}
        cy={mid()}
        r="4.5"
        fill={props.dashed ? 'var(--c-bg)' : laneColor(props.row.color)}
        stroke={laneColor(props.row.color)}
        stroke-width="2"
        stroke-dasharray={props.dashed ? '2 2' : undefined}
      />
    </svg>
  )
}

export const GitGraph: Component<{
  rows: GraphRow[]
  lanes: Lanes
  worktrees: ScmWorktree[]
  /** Ids of the rows to show in full; null = all */
  highlight: Set<string> | null
  selected: string | null
  onSelect: (id: string) => void
  /** Phone: taller rows */
  roomy?: boolean
}> = (props) => {
  const height = () => (props.roomy ? 44 : 28)
  const now = Date.now()
  return (
    <div class="@container min-w-0 text-xs" role="list" data-testid="review-graph">
      <For each={props.rows}>
        {(row, i) => {
          const lane = () => props.lanes.rows[i()]
          const dim = () => !!props.highlight && !props.highlight.has(row.id)
          return (
            <button
              type="button"
              role="listitem"
              class="flex w-full min-w-0 cursor-pointer items-center gap-2 border-none pr-3 text-left hover:bg-[var(--c-bg-raised)]"
              classList={{ 'bg-[var(--c-bg-raised)]': props.selected === row.id }}
              style={{
                height: `${height()}px`,
                background: props.selected === row.id ? 'var(--c-bg-raised)' : 'transparent'
              }}
              data-row={row.id}
              data-kind={row.kind}
              onClick={() => props.onSelect(row.id)}
            >
              <Show when={lane()}>
                {(l) => (
                  <Lines
                    row={l()}
                    width={props.lanes.width}
                    height={height()}
                    dashed={row.kind === 'uncommitted'}
                    dim={dim()}
                  />
                )}
              </Show>
              <Show
                when={row.kind === 'commit' ? row : undefined}
                fallback={
                  <span
                    class="min-w-0 flex-1 truncate italic"
                    style={{ color: 'var(--c-text-muted)', opacity: dim() ? 0.4 : 1 }}
                  >
                    {row.kind === 'uncommitted'
                      ? `Uncommitted changes (${row.worktree.uncommitted}) · ${shortPath(row.worktree.path)}`
                      : ''}
                  </span>
                }
              >
                {(r) => (
                  <>
                    <span class="flex min-w-0 flex-1 items-center gap-1.5" style={{ opacity: dim() ? 0.4 : 1 }}>
                      <span class="flex max-w-[45%] min-w-0 shrink items-center gap-1 empty:hidden" data-part="pills">
                        <For each={refPills(r().commit, props.worktrees)}>
                          {(pill) => (
                            <span
                              class="min-w-0 truncate rounded border px-1.5 text-[10px] leading-4"
                              classList={{ 'font-semibold': pill.kind === 'branch' }}
                              style={{
                                'border-color': laneColor(lane()?.color ?? 0),
                                color: pill.kind === 'branch' ? 'var(--c-text)' : 'var(--c-text-muted)'
                              }}
                              data-part="pill"
                              title={[
                                pill.name,
                                pill.worktree,
                                pill.synced && `origin/${pill.name} is at the same commit`
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            >
                              {pill.name}
                              <Show when={pill.worktree}> ⎇</Show>
                              <Show when={pill.synced}> ✓</Show>
                            </span>
                          )}
                        </For>
                      </span>
                      <span class="min-w-0 flex-1 truncate" style={{ color: 'var(--c-text)' }} data-part="subject">
                        {r().fold ? foldLabel(r().fold!) : r().commit.subject}
                      </span>
                    </span>
                    <span
                      class="hidden shrink-0 truncate @2xl:inline"
                      style={{ color: 'var(--c-text-muted)', 'max-width': '8rem', opacity: dim() ? 0.4 : 1 }}
                      data-part="author"
                    >
                      {r().commit.author}
                    </span>
                    <span
                      class="shrink-0"
                      style={{ color: 'var(--c-text-muted)', opacity: dim() ? 0.4 : 1 }}
                      data-part="date"
                    >
                      {formatRelativeTime(Date.parse(r().commit.date), { now, style: 'compact' })}
                    </span>
                    <code
                      class="hidden shrink-0 text-[11px] @md:inline"
                      style={{ color: 'var(--c-text-muted)', opacity: dim() ? 0.4 : 1 }}
                      data-part="sha"
                    >
                      {shortSha(r().commit.sha)}
                    </code>
                  </>
                )}
              </Show>
            </button>
          )
        }}
      </For>
    </div>
  )
}
