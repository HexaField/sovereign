// How the file panel's one loaded file (the session) and the thread's list of open files go together.
//
// Plain functions over both, so they run (and are tested) outside a component.
// - The session follows the thread's shown file, unless it holds unsaved edits: those stay on screen.
// - A file on screen that the list no longer has keeps a tab until the panel moves on.

import type { OpenFiles } from '../../open-files.js'
import type { FileSession } from './session.js'

export interface OpenList {
  files: () => OpenFiles
  /** Open `path` and make it the shown file. */
  open: (path: string) => void
  close: (path: string) => void
}

type Session = Pick<FileSession, 'path' | 'dirty' | 'error' | 'load' | 'clear' | 'confirmLeave'>

/**
 * Whether the file drawer is open after a file was opened from it (or from a chip, quick open, a tab). On a
 * desktop it stays as it was, so several files can be opened one after the other. On a phone it lies over the
 * whole panel, tabs and file included, so it closes to show the file.
 */
export function drawerAfterOpen(desktop: boolean, wasOpen: boolean): boolean {
  return desktop ? wasOpen : false
}

export function createOpenTabs(session: Session, list: OpenList) {
  /** Show the list's active file. Call it when that changes (a switch here, elsewhere, or of thread). */
  function follow(): void {
    const { active } = list.files()
    if (session.dirty() || active === session.path()) return
    if (active) void session.load(active)
    else session.clear()
  }

  return {
    follow,
    /** The tabs: the list's files, and the one on screen when the list lacks it. */
    paths(): string[] {
      const { paths } = list.files()
      const shown = session.path()
      return shown && !paths.includes(shown) ? [...paths, shown] : paths
    },
    /** Open and show a file. False when the user chose to stay with unsaved edits. */
    show(path: string): boolean {
      const onScreen = path === session.path()
      if (!onScreen && !session.confirmLeave()) return false
      // Loaded before the list changes, so following the list finds it already here. A file already on
      // screen is read again only after a failed read.
      if (!onScreen || (session.error() && !session.dirty())) void session.load(path)
      list.open(path)
      return true
    },
    /** Close a tab, asking first when it holds unsaved edits. */
    close(path: string): void {
      const onScreen = path === session.path()
      if (onScreen) {
        if (!session.confirmLeave()) return
        session.clear()
      }
      list.close(path)
      if (onScreen) follow()
    }
  }
}
