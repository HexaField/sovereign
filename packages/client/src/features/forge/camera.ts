// The canvas camera, kept per membrane in localStorage: only the user moves it (pan, zoom, Fit),
// so a reload or a membrane switch comes back to where the user left it.

import { clampScale, type Viewport } from './viewport.js'

type Store = Pick<Storage, 'getItem' | 'setItem'>

export const cameraKey = (membrane: string): string => `forge.camera.${membrane}`

const store = (): Store | undefined => {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

/** The stored camera, or null when none (or a broken one) is stored. */
export function loadCamera(membrane: string, s: Store | undefined = store()): Viewport | null {
  try {
    const v = JSON.parse(s?.getItem(cameraKey(membrane)) ?? 'null') as Partial<Viewport> | null
    if (!v || ![v.tx, v.ty, v.scale].every((n) => typeof n === 'number' && Number.isFinite(n))) return null
    return { tx: v.tx!, ty: v.ty!, scale: clampScale(v.scale!) }
  } catch {
    return null
  }
}

export function saveCamera(membrane: string, vp: Viewport, s: Store | undefined = store()): void {
  try {
    s?.setItem(cameraKey(membrane), JSON.stringify({ tx: Math.round(vp.tx), ty: Math.round(vp.ty), scale: vp.scale }))
  } catch {
    /* storage full or blocked: the camera just is not kept */
  }
}
