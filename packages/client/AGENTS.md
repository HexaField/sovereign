# Client (`packages/client/`)

## The header while a thread loads

The workspace header (`nav/Header.tsx` → `workspace/WorkspaceHeaderContent.tsx`: org name, thread picker) must show from the first paint, whatever the conversation does. Two rules keep it so:

- **Do not make `WorkspaceHeaderContent` lazy.** Its chunk pulled four more chunks in turn, and the header was blank until the last arrived.
- **Never read `resource.latest` before the first answer in a view that has to stay visible.** It suspends the nearest `<Suspense>` (Solid's `latest` calls the resource's read until it resolved). `createThreadGitContext` (`diff/store.ts`) reads it only in the `ready`/`refreshing` state, so the header's `<Suspense>` no longer waits for the thread's slow git context. Pinned by `diff/thread-git-context.test.tsx`; wind-tunnel UI script `header-while-loading`.

## Dictation: the draft bubble

While speech-to-text streams, the transcript shows in the thread as an outlined user bubble with a recording dot (`chat/VoiceDraftBubble.tsx`), not in the input bar, so the chat area is room to read it. `InputArea` publishes the draft through `chat/voice-draft-store.ts`; `ChatView` renders it for its own thread and routes edits back. Tap the bubble to pause the mic and edit in place; blur resumes; Enter sends.

- **Dictation state is module-level** in `InputArea.tsx` (`editingTranscript`, `voiceUsedForMessage`), shared by the input area and the draft bubble. A closed chat pane stays mounted, so only a visible bubble's editor takes focus.
- **A resume starts a new segment after the current text** (`voice/streaming.ts`), so edits made while paused stay. A paused segment's final transcript that lands after the resume is dropped (`owedFinals`); one that lands while the user edits is ignored by `InputArea`.
- **Server path:** wind-tunnel s38 drives `voice-stream.start/chunk/stop` against the mock `/transcribe` and checks the interim and final transcripts.

## Voice replies: the web player

`features/voice/tts-queue.ts` (pure scheduling) plus `tts-player.ts` (Web Audio). The server sends one reply at a time; the wire contract is in `packages/voice/AGENTS.md`.

- **Gapless:** each clip is decoded on arrival and started on the audio clock at the exact end of the one before (`source.start(endsAt)`), while that one still plays. Never wait for `onended` to start the next clip.
- **Reports:** one `voice.tts.played` per clip, in order: `ended` when it played out (also for a clip that cannot be decoded, so the server moves on), `stopped` when a stop or a mute cut or dropped it. The server paces synthesis and its queue by these.
- **Stop:** `stopSpeechHere` sends `voice.tts.stop` **before** `interruptTts()`, so the server skips the job before the `stopped` reports arrive. `voice.tts.stop` and `voice.tts.mute { muted: true }` from the server stop playback.
- **Mute** is the device's, owned by the server. The header speaker button (`chat/TtsToggle.tsx`, in every view, hidden while the device has no name) shows `device-mute-store.ts` and sends `voice.tts.mute` with the opposite state. The store moves only on the server's `voice.tts.mute`, so every tab of the device agrees. Never send it on connect or reconnect.
- **Speak every reply** (`chat/tts-override-store.ts`): the per-thread TTS override, a checkbox item in the thread actions menu (`threads/ThreadActions.tsx`). It speaks only replies to the user's own messages, so every send must carry a client origin (`clientOrigin` in `chat/store.ts`: this connection's `deviceId`, `text` or `voice`). The menu loads its thread's state when it opens; `voice.tts-override.state` keeps it current. Ticked means this device holds it; another device's name shows beside the unticked item. wind-tunnel `--ui --ui-script device-mute-shots` checks both controls in a browser.
- **Play aloud** (`speak.ts`): `POST /api/voice/speak` with this tab's `deviceId` and device name. 202 `{ utterance }`: the audio arrives over the socket like any reply. 200: the server could not reach this device, so the response carries the audio. 409: muted.
- Under vitest the queue runs against a fake player (`tts-queue.test.ts`); wind-tunnel s50 covers the server's half.

## System → Local models (`features/system/LocalModelsTab.tsx`)

Servers, memory left, Start / Stop / Load model and adding a new model file. The rules and API are in `packages/local-models/AGENTS.md`.

- Every decision (status words, what the picker offers, when to ask first) is pure in `local-models.ts`; the component only draws. Put new rules there.
- The server's reasons show as they are, so they stay short and plain. A locked server gets no Stop and no Load model.
- Live updates come from the `local-models` WS channel, with a 5 s poll while the tab is visible.
- Browser check: `./wind-tunnel/run.sh --ui --ui-script local-models-shots`.

## Thread settings: the agent pickers (`chat/RoutePicker.tsx`)

The route rules and API are in `packages/agent-backend/src/harness/AGENTS.md` (Agent routes). In the UI:

- A greyed **harness** option shows why as its own text (a phone has no tooltip), so the server's reasons must stay short and name the fix. Other levels keep a `✕` and a tooltip.
- The **Folder** row shows only for a Main agent whose saved harness works in a folder of its own; it saves on change.
- `ChatSettings` replaces its whole routes state with the `PUT` answer, so that answer must hold everything the `GET` does.
- Browser check: `./wind-tunnel/run.sh --ui --ui-script route-picker-shots`.

## Model lock (`features/threads/model-lock.ts`, `ModelLock.tsx`)

- `modelLocks` mirrors `GET /api/model-locks` and the `chat.model-locks` messages. `ModelLockBadge` (thread list, header, picker) and `BlockedBanner` (above the input) read it; "Change model" opens thread settings through `OPEN_SETTINGS_EVENT`.
- A request that can be refused goes through `withTakeOver`: it sends `takeOver: false`, and on a `model_locked` 409 shows `TakeOverDialog` (mounted once in `App`), then repeats with `true`. A cancelled message returns to the input; a cancelled route change keeps the saved route.
- `ui/Dialog.tsx` is the shared modal and button.

## The IDE has two views: Files and Review (`features/workspace/`, `features/review/`)

`workspaceView` (`workspace/store.ts`, persisted as `sovereign:workspace-view`) is `files` or `review`. Desktop: a slim Files | Review switch over the view (`ViewSwitch` in `WorkspaceView.tsx`). Phone: the `ViewPicker` (in the file drawer's header on Files, on the `view-row` on Review, which also holds the Review header). The old tabs (Git, Diff, Planning, Tasks, Notifications, Terminal, Recordings, Meetings, Logs), the sidebar and its Cmd+B toggle are gone, and with them `tab-registry.ts`, `TabPanel.tsx` and the client code only those tabs used. A draft being edited (`draftsStore.selectedDraftId()`) takes the Files view's place.

The Review view shows the **thread's** PRs only, not the Forge's whole graph:

- **Data** (`review/store.ts`): `GET /api/threads/:id/review` (the PRs the thread owns, by repo, each with its branch, worktree and ahead/behind) then, per repo with a checkout, `GET /api/scm/:checkout/graph?branch=<head>:<base>` (the commits of those branches). It reads on open, on a thread switch and on a push: `tasks` events and `scm.changed` on `thread:<id>` and `org:<id>`. Pushes within `settleMs` make one read; nothing polls while the socket is up. **A push never aborts a read in flight**: a busy thread pushes every few seconds and a read can take longer, so aborting would leave `loading` on forever. The push marks the data stale and exactly one more read starts when the current one settles; only a thread switch (`open`) or unmount cancels. The PR list shows as soon as the review read answers; each repo's graph then loads on its own (the last graph stays until the new one answers), and a failed graph is `graphErrors[repo]`, shown for that repo only. A graph holds at most 200 branches (the server cap). Test it through the pure store (`store.test.ts`).
- **Graph:** `graph-lanes.ts` lays out the lanes (pure; unit tests). `review-model.ts` builds the rows: one per commit, and an "Uncommitted changes (N)" row on top of each dirty worktree of a PR, hanging off the commit that worktree is at. Choosing PRs dims the other rows (`owned`). `GitGraph.tsx` draws one SVG per row. A row never overlaps itself: pills truncate (45% of the row at most), an `origin/x` pill at the commit of the local branch `x` is dropped and the branch pill gets a ✓ (`refPills`), and by container width (`@container`) the author hides under 42rem and the sha under 28rem, so the subject keeps the room.
- **Detail:** a commit reads `against=commit:<sha>` on the repo's checkout, an uncommitted row `against=uncommitted` on its worktree's checkout id (`CommitDetail.tsx`). The diff is `diff/FileDiffBlock.tsx`, the one the old Diff panel used. "Review" on a PR opens `PrReview.tsx`: the Forge's Review and Graph diff tabs, through `forge/review/ChangeReview.tsx`, which `forge/NodeCard.tsx` mounts too. The node comes from `GET /api/forge/node`; a PR the Forge has not synced says so.
- **Phone:** three screens, PRs → graph → detail, and **one header row**: the workspace's `view-row` holds the view picker, then (below the PR list) a compact `‹` Back (`aria-label="Back"`), then the screen's title (ellipsis: "Pull requests", the repo name(s), the commit subject or "#N Title"), then on the PR screen the Review / Graph diff tabs (on a commit screen the diff's split/unified toggle). `ReviewView` publishes it (`setPhoneHeader`), `PhoneHeader.tsx`'s `PhoneHeaderContent` draws it in `MobileWorkspace`; the PR tab lives there too (`prTab`). `PrReview` and `CommitDetail` drop their own header (`narrow` / `bare`) and the graph its repo label on the phone; desktop keeps them. The wind-tunnel script checks the row is one line.
- Real layout is checked only in a browser: `./wind-tunnel/run.sh --ui --ui-script review-view-shots`.

## Layout: the workspace/chat split (`features/workspace/split.ts`, `ChatSplit.tsx`)

One split model serves both layouts (`createDesktopLayout`, 768 px): the desktop shows the workspace left of the chat, the phone shows it above the chat. Each width mounts one layout and one `ChatPane`. `createDesktopLayout` holds its value while an element is in full screen and applies the latest width on `fullscreenchange` (`watchDesktopLayout`): a phone turned to landscape crosses 768 px, the swap would unmount the file viewer, and removing the full screen element from the DOM ends full screen.

- **States** (`SplitState`): `chat` (workspace closed), `split`, `ide` (chat closed). `split.ts` holds every decision and is pure; `ChatSplit.tsx` draws it. Put new rules in `split.ts`: `createEffect` and `onMount` never run under vitest.
- **Snap zones:** each end has a zone of `SNAP_FRACTION` (a fifth) of the room the panes share, held within `DESKTOP_SNAP` (240–320 px) or `PHONE_SNAP` (200–240 px). A drag follows the pointer between the zones, and a pane dragged smaller than its zone closes. There is no maximum chat size apart from that.
- **The phone minimum holds the focused chat input** (about 180 px: its buttons stack). Lower it and the input leaves the screen when the on-screen keyboard shortens the viewport (`--app-height`).
- **Remembered size:** the desktop stores the chat width in pixels, the phone the chat's share of the height, so the keyboard shrinks both panes. Only a rest in `split` stores it. `fitChat` fits it to the present room without overwriting it, so a wider window gets the old width back. State and sizes persist per thread (`split`, `chatPanelWidth`, `chatPanelRatio`); `storedSplit` reads the `chatExpanded`/`chatCollapsed` flags of older builds.
- **Controls:** the header button and Cmd/Ctrl+Shift+E call `toggleSplit` (`split` to `chat`; either end back to `split`); labels come from `TOGGLE_LABEL`. In `split` the phone handle adds "Hide workspace" and "Hide chat" buttons; handle and buttons drag. `showWorkspace` (opening a file) opens the workspace only when the chat covers it.
- **Workspace closed (`chat`):** no handle on either layout. The chat takes the whole container, and the header button (or the shortcut) is the way back. The handle slides away with the pane and is then hidden.
- **Chat closed (`ide`)** keeps a way to pull the chat back, by click or tap (to `split`) or by drag (same snap zones; a release in the closing zone leaves it closed):
  - Desktop: a "Show chat" tab (`edgeTabShows`) at the right edge, vertically centred. It lies over the workspace and takes no room. There is no divider at rest; during a drag the tab makes way for it.
  - Phone: the handle stays at the bottom (`handleRoom`) with its grip and a "Show chat" button, whose hit area is the whole bar. It adds the bottom safe-area inset to its height; the chat input has its own (`safe-bottom`).
- **A drag keeps its handle until release:** `handleRoom` and the bar's buttons go by the stored state. The drag's pointer capture is on the split container, as the tab leaves the page during its own drag.
- **Panes:** the chat stays mounted while closed, so its draft and scroll survive. The workspace unmounts once its pane has slid shut (`createLingering`). A drag between the zones has no transition; a snap takes `SNAP_MS`.
- **Shared:** `drag.ts` (`trackDrag`: slop, pointer capture, cursor, release) is the drag of every resizable split. The Forge's Graph diff panels use it and `split.ts` too (`features/forge/AGENTS.md`).
- Real layout is checked only in a browser: `./wind-tunnel/run.sh --ui --ui-script split-shots`.

## Pushed messages as cards (`features/chat/MessageBubble.tsx`)

A service can push a message into a thread as a user turn (an AD4M wake, a webhook). `MessageBubble` renders a user turn whose `origin.modality` is in `PUSHED_LABELS` (`ad4m` → "Coasys", `webhook` → "Webhook") as the collapsed system card that cron and subagent reports use, not as a user bubble. The server counts these origins as system turns too (`viaOf` in `packages/chat`). A live turn carries the origin from the send; a turn from history gets it from the stored `[ad4m]` or `[webhook]` tag (`stripOriginPrefix` in `store.ts`). Typed and voice messages stay user bubbles. wind-tunnel `--ui --ui-script pushed-cards-shots` checks it.

## Opening a thread (`features/chat/store.ts`, `load-timing.ts`)

`connectSSE` reads `GET /api/threads/:id/history` and opens the event stream side by side. The stream replays the live state and ends with `replay-end`.

- **A reconnect is an open that keeps the turns on screen.** `EventSource` reconnects on its own (`error`, then `open`). The client then drops its live state, because the replay is all of it, and reads the history again, which replaces the replayed work as on a first open. Without that read, a thread whose history requests all failed during an outage (4 tries in about 6 s) stayed empty until the user switched away and back. As on any refetch, a changed history drops older pages the user had scrolled back to (`mergeFetchedHistory`).
- **Timing.** Each open reports its breakdown once (`POST /api/threads/:id/load-timing`, fields in `ThreadOpenReport`), after the turns and the replay have painted. An open that has not reported when the stream returns keeps its clock and failure count. The server logs only slow or failed ones.
- `store.test.ts` drives these with a fake `EventSource`; `wind-tunnel`'s `thread-load-timing` script does it in a browser.

## Thread overview (`features/dashboard/ThreadList.tsx`)

- **The server owns every row value.** `lastActivity`, `agentStatus` and `runningSubagents` come from `GET /api/threads` and `thread.updated` patches (meaning: `packages/threads/AGENTS.md`). `applyThreadUpdate` takes a patch as sent; never keep the larger time or guess activity on the client.
- **Row state** (`features/threads/ThreadStatus.tsx`, shared with the header thread picker): "Working" while the agent works, "N agents" while subagents run. The age beside the title is only the last activity.
- **Unread dot:** a row whose server `unreadCount` is above 0 turns its status dot (left of the title) blue (`UNREAD_COLOR`, `ThreadList.tsx`), unless the agent is working (green). The server alone counts and clears it (`packages/thread-presence/src/orchestrator.ts`): it counts agent turns that end while no device has the thread focused, and clears on focus or a sent message. Muted threads and the internal presence thread get none.
- **Previews** are read for the newest 30 rows on load, then again (after 1 s, once per burst) when a patch changes that row's `lastActivity` or `agentStatus`. Responses older than the latest read are dropped, and a failed read keeps the shown text.
- **Missed events:** a restart or dropped socket loses patches, so the list and the threads store read again on `ws.reconnected` (the list also on tab return, unless a row menu or rename is open).
- Ages re-render on a `CLOCK_MS` tick. `ThreadList.render.test.tsx` covers the live behaviour in jsdom.

## File quick-open (Cmd+P / Ctrl+P)

- **Key:** `isQuickOpenKey` in `hooks/useKeyboardShortcuts.ts` — Cmd+P on macOS (Ctrl+P stays "previous line" in text fields), Ctrl+P (or Cmd/Super+P) elsewhere, never inside the terminal (`.xterm`, Ctrl+P is the shell's previous command). Cmd+K and Cmd/Ctrl+P close each other's palette.
- **Server:** `GET /api/files/search?root=<root id or path>&q=&limit=` (`packages/files/src/file-search.ts`); the root must be one of `/api/files/roots`. The file list comes from `rg --files --hidden -g '!.git' --null` (honours `.gitignore`; looked up on PATH, then `~/.local/bin`, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`), else a walk that skips `node_modules`/`.git`/`dist`/`build`/`target`/`.venv`. Lists cap at 500k files and are cached 30 s per root (stale served while a fresh one builds). Scoring: query characters in order, file-name matches first, word starts and runs score more; the top N is kept while scanning, so a one-letter query over ~300k files stays near 100 ms.
- **Client:** `features/workspace/FileQuickOpen.tsx` searches the root whose id matches the active workspace (else `_global`), lists the thread's open files (newest first) before typing, and opens the pick with `sovereign:open-file` (which also switches the main view, and the phone's view, to files).

## Open files (`features/workspace/open-files.ts`)

The tab list is the active thread's `openFiles` (server contract: `packages/threads/AGENTS.md`), so every device on the thread shows the same tabs. Nothing about it is kept in the browser.

- **Writes:** a change shows at once, then goes to the server, one PATCH per thread at a time, each change applied to the newest list heard. Two devices that change a list before hearing of each other: the last write wins. A refused write (4xx) drops the change and reads the list again. While the server is unreachable the changes wait for the next change, announcement or reconnect; a page reload loses them.
- **Reads:** `threadFiles.load` on a thread switch (`App.tsx`), `thread.updated` patches with `openFiles`, and `resync` on `ws.reconnected` (`initOpenFiles`).
- **Paths are absolute.** `openFromOutside` (file chips, quick open, a decision's source) resolves `~/` through `GET /api/files/browse` and ignores relative paths. A mounted file panel takes these opens (`takeOpens`), so it can ask about unsaved edits.
- **Unsaved edits stay on screen** (`panels/files/open-tabs.ts`). The panel follows the thread's `active` file, except while its draft is dirty. A held file the list no longer has (closed elsewhere, or another thread is now shown) keeps a tab on this page until the panel moves to another file. Opening another file, closing the held tab or leaving the phone's Files view asks first.
- The panel holds one loaded file (`panels/files/session.ts`). Put new rules in `open-files.ts`, `open-tabs.ts` or `session.ts`, which run under vitest; the panel's effects do not.

## File view header (`panels/files/FileToolbar.tsx`)

- **One row** at both widths: the drawer button, the open files in a sideways-scrolling strip (`FileTabs.tsx`, which keeps the shown tab in view; only the shown tab has a close button, the others show theirs on hover, so a tab half scrolled out shows part of its name and never a lone ✕), then the shown file's actions. Desktop: download, View/Edit and Save in the row. Phone: a "⋯" menu with the same actions.
- **Phone view picker** (`ViewPicker.tsx`): on Files it is at the right of the drawer's header; the Review view has the `view-row` (`MobileWorkspace`), shared with the Review header. There is no swipe between views.
- The drawer lies over the file on a desktop, and over the whole panel on a phone. **Opening a file keeps a desktop drawer open** (so several files can be opened in a row; its ✕, its toggle and the backdrop close it). On a phone it closes, since it covers the tabs and the file (`drawerAfterOpen` in `open-tabs.ts`).
- **Reorder the tabs:** drag a tab (mouse or pen after 5 px; a finger after a 350 ms hold, so a swipe still scrolls the strip), or Alt+Shift+Left / Right on a focused tab. A drop writes the new order to the thread's `openFiles` through `moveFile` / `withMoved` (`open-files.ts`), so it persists per thread like the list. The drop place and keys are plain functions in `panels/files/tab-drag.ts`. A middle click on a tab closes it.
- **Copy path:** a right click on a tab opens the panel's one context menu (`TreeContextMenu.tsx`, `only: 'copy'`: just "Copy path"); on a tree file the same menu lists "Copy path" first, then New File / Folder, Rename, Delete (a folder has no Copy path). A finger copies instead: on a tab, a hold that reaches `TOUCH_HOLD_MS` and is lifted without moving past the drag threshold (`releaseAction` in `tab-drag.ts`; the hold timer that arms the drag is the long-press timer, and a move after the hold is still a drag); on a tree file, a hold of the same time without moving (a scroll or a tap is no press). The click after a long press selects/opens nothing, and `contextmenu` from a touch is only `preventDefault`ed (`-webkit-touch-callout: none` and `select-none` on tabs and rows stop the browser's own menu). The path is absolute (what `openFiles` and `data-tree-path` hold). `copyPath` (`files/copy-path.tsx`) writes through `lib/copy-text.ts` (`navigator.clipboard.writeText`, else a hidden textarea and `execCommand('copy')`, since http on a LAN address is no secure context) and `PathNote` shows "Path copied" for 1.5 s ("Couldn't copy path" on failure). The client has no general toast.
- **Full screen:** an image or a video in the viewer (and in a file chip's panel, `lib/file-chip-handlers.ts`) has a "Full screen" button. It calls `requestFullscreen` on the element that holds the media (`.media-fs`, `lib/fullscreen.ts`: dark page, media fitted; Esc exits and the button turns into "Exit full screen"). A phone browser with no element full screen falls back to the video's own (`webkitEnterFullscreen`); an image there has no button. Rotating the phone keeps full screen (the layout does not swap meanwhile); `.media-fs:fullscreen` fits the media with `object-fit: contain` to the new size. `file-panel-ux` rotates 412x915 to 915x412 in full screen and checks it.
- Browser check: `./wind-tunnel/run.sh --ui --ui-script thread-files-shots`; the drawer, the tab drag, Copy path and full screen: `--ui-script file-panel-ux` (a recorder stands in for the clipboard; shots `file-panel-ux-{desktop,phone}-{tab-menu,tab-copied,tree-menu,tree-copied}.png`, and `file-panel-ux-phone-{pic,clip}-fullscreen-{landscape,portrait-again}.png`).

## File panel tree (`features/workspace/panels/files/tree-state.ts`, `file-tree.ts`)

- **Follows the open file** (as VS Code does): whenever the active file changes, the panel expands its root and every folder above it, and scrolls its row into view; opening the drawer scrolls to it again.
- **Loading follows the expanded set.** `expandedDirs` is persisted for the browser tab, so it outlives the panel, but each mounted panel loads its own `treeMaps`. An effect loads the children of any shown folder (it and every folder above it expanded) whose parent is loaded and whose own children are not — so state restored on mount fills in. Toggling a folder only changes the set.
- **A failed load** (network error) is not retried by tree updates. A change in that folder or a toggle tries again.
- **File changes** (`file.changed` → `tree.fileChanged`) matter only to the folder that lists the path. A shown folder is refetched. A hidden folder that was loaded is forgotten, with no request, and loads again when shown. Other changes do nothing. Never reload a whole root per event: agents change files all the time, and the requests exhaust the browser.
- **Refetches** collect for 300 ms and run one at a time. A change during a folder's fetch queues it once more. A refetch keeps the folders loaded below it.
- **Manual refresh** (`refreshRoot`) refetches the top level and every expanded folder together and swaps them in at once; replacing only the top level collapsed every open folder.
- Rows carry `data-tree-path` (absolute path); the scroll moves only the tree's own scroll box.

## File chips in messages (`packages/client/src/lib/markdown.ts`)

`renderMarkdown` turns file references in rendered HTML into `.file-chip` spans (click opens the file, ⧉ copies the path). `injectFileChips` runs in phases over marked's output:

| Phase | Matches | Chips when |
| --- | --- | --- |
| 0 | Markdown links `[label](href)` with a local href (`/abs`, `~/…`, `file://`, relative) | Always for absolute and `~/` hrefs; for relative or bare names, when the name is known |
| 1 | Plain-text `/abs/…` and `~/…` paths ending in `.ext` (1–10 chars); skips `<a>`, `<code>`, `<pre>` content | The path is a known file, or the server confirms it is a file |
| 2a | A whole inline code span `` `x` ``: an absolute or `~/` path (as Phase 1), else a relative path or a bare filename | Known, or (absolute/`~/`) confirmed by the server |
| 2b | Plain-text relative paths and bare filenames (longest first) | The name is known |

- **Known files** come from two lists the client loads per workspace: each project's tree (`/api/files/tree`, depth 4) and the Sovereign workspace (`/api/files/workspace`, depth 8, minus the runtime data dir). A bare filename maps to the first file with that name. An absolute or `~/` path in neither list (an org's `.specs`, another repo) is checked once with `POST /api/files/exists` (batched, files under the home dir only); the answer is cached per path and a found file re-renders as a chip (`wsFilesVersion` bump).
- `~/` expands with a home dir taken from the first known `/home/<u>/` or `/Users/<u>/` path.
- Never chipped: relative paths and bare names no list knows, absolute paths that are not files under the home dir, paths inside fenced code blocks, paths without an extension, paths with characters outside `[\w.+-]` (spaces, `@`).
- Results cache per text and workspace-list version: a message renders again once the lists arrive.
- **Uploaded files in a user message** show as the same chips (`UserText` in `MessageBubble.tsx`, `renderFileChip` in `markdown.ts`, so one chip look and one set of handlers), labelled with the original name, opening the stored upload's absolute path. No server field carries them: `InputArea` appends a `📎 name (path)` line per file to the message text (the path of its first `/api/uploads` copy), the agent reads that text, and history keeps it. After the lines the backend adds `[File attached: name — path]` for each non-image file (a second stored copy). `lib/upload-lines.ts` `splitUploadLines` takes both kinds off the end of the text (the backend's line only makes a chip for a name no `📎` line has, e.g. a file sent through the API); the optimistic bubble and the bubble from history take the same path. A `📎 name (name)` line with no absolute path (upload failed) stays text. Chips here skip the `/api/files/exists` check, since the file is known. The chips sit in a flex row (`.user-upload-chips` in `app.css`); an opened chip's panel is inserted in that row, so it takes a full row (`flex-basis: 100%`) and the chips align to the start (otherwise a chip stretches to the panel's height beside it). The data dir is closed to the file routes except its `uploads/` (`uploadsDir` option of `createFileRouter`, `packages/files/AGENTS.md`). A re-render of the bubble (the optimistic turn giving way to the stored one) closes an open chip panel, as for agent replies. `upload-chips-shots` checks it.
- **Opening a chip** (`lib/file-chip-handlers.ts`) and the **file viewer** (`FilePanel.tsx`) pick a view with `lib/file-view.ts`: HTML renders as a page in an iframe, images (png, jpg, gif, webp, svg…) as `<img>`, video (mp4, webm, mov…) and audio (mp3, wav, ogg, m4a…) as `<video controls preload="metadata">` / `<audio>`, markdown rendered, anything else as text. A binary file that is none of these (a zip, a `.wasm`) is never shown as text: `GET /api/files/read` and `/workspace/read` send `binary: true`, an empty `content` and the `size` for it (known extension, or a NUL byte in its first 8 KB), and both views show "Can't preview this file (size)". HTML, images, video and audio load from `GET /api/files/view/<absolute path>`, which answers `Range` requests (206, `Content-Range`, `Accept-Ranges: bytes`) so a player can seek (files under the home dir; `/view/~/…` expands). The path sits in the URL path so a page's relative links (`x.json`, CSS) resolve beside it. HTML and SVG responses carry `Content-Security-Policy: sandbox allow-scripts …`, and the iframe has the same `sandbox`: scripts run, but in an opaque origin with no access to Sovereign's API or storage — also when the page is opened in its own tab. A page's `fetch()` of a sibling file fails (cross-origin from the opaque origin; no CORS on purpose), so pages should embed their data. In the viewer, Edit shows the source.
- **Mermaid** (`lib/mermaid.ts`): in the file viewer and the chip preview, each ` ```mermaid ` block renders as an SVG after the HTML is in the DOM (`renderMermaidIn`). Mermaid loads by dynamic import on the first diagram (its own chunk; ELK layouts are bundled in mermaid 12), runs with `securityLevel: 'strict'`, and uses the dark theme except for Sovereign's `light` theme. A block that fails to parse keeps its source with the error above it. The file viewer re-renders on a theme change. Chat messages do not render diagrams. Labels are measured off-page, so `.mermaid-diagram foreignObject p` resets the page's paragraph styles — keep that rule if the viewer's prose classes change.

- **Sanitized output:** `sanitizeHtml` (in `lib/markdown.ts`, re-exported by `chat/MarkdownContent.tsx`) strips `<script>`, `on*` attributes and `javascript:` href/src with regexes. `processMarkdown(text)` is `sanitizeHtml(renderMarkdown(text))` — the only safe path into `innerHTML`; the file viewer's markdown preview (`FilePanel`) and remote issue bodies (`IssueDetailView`) go through it, never bare `marked`.
- **Shared helpers:** `lib/format.ts` holds the one set of formatters (`formatBytes`, `formatTokens`, `formatDuration`, `formatRelativeTime`, `formatTimestamp`, `formatUptime`); call-site variants are style options on those functions, not local copies. `lib/api.ts` holds `BASE`/`apiFetch` — new code calls `apiFetch` rather than keeping its own `import.meta.env.BASE_URL` const.

**Exception: jsdom render tests.** In a test file marked `// @vitest-environment jsdom`, `packages/client/vitest.solid.ts` resolves `solid-js`, `solid-js/web` and `solid-js/store` to their browser builds (it inlines solid-js so its own imports follow), so effects run and `render` mounts into the jsdom document. A component such a test mounts, and the test file itself if it holds JSX, must be listed in `SOLID_RENDER_TEST_FILES`. jsdom does no layout (`offsetParent` is always null); stub what the component reads. See `features/chat/VoiceDraftBubble.test.tsx`.
