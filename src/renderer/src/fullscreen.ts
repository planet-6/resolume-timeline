// Full screen for the show view on a tablet or phone: no browser bars or status bar, and an edge
// swipe only brings the system bars back instead of leaving the page. The Fullscreen API works on
// plain HTTP (the tablet link) but only from a tap: the band's FULL SCREEN button, VIEW › Full
// screen, or any tap on a part of the view that isn't a control (after a reload, or when Android
// took full screen away). The orientation is locked while it lasts, so a tablet lifted off the
// desk doesn't turn the layout mid-show.
import { useEffect, useSyncExternalStore } from 'react'

type Doc = Document & {
  webkitFullscreenEnabled?: boolean
  webkitFullscreenElement?: Element | null
  webkitExitFullscreen?: () => Promise<void> | void
}
type Root = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }
type Orientation = ScreenOrientation & { lock?: (o: string) => Promise<void> }

const doc = document as Doc

/** A browser that can go full screen (Electron has its own: View › Enter Full Screen). */
export const FULLSCREEN_SUPPORTED: boolean = !!(window as any).timeline?.__web && !!(doc.fullscreenEnabled || doc.webkitFullscreenEnabled)

const isFull = () => !!(doc.fullscreenElement ?? doc.webkitFullscreenElement)
const subscribe = (cb: () => void) => {
  document.addEventListener('fullscreenchange', cb)
  document.addEventListener('webkitfullscreenchange', cb)
  return () => {
    document.removeEventListener('fullscreenchange', cb)
    document.removeEventListener('webkitfullscreenchange', cb)
  }
}

export function useFullscreen(): boolean {
  return useSyncExternalStore(subscribe, isFull)
}

export async function enterFullscreen() {
  if (!FULLSCREEN_SUPPORTED || isFull()) return
  const root = document.documentElement as Root
  try {
    if (root.requestFullscreen) await root.requestFullscreen({ navigationUI: 'hide' })
    else await root.webkitRequestFullscreen?.()
  } catch { return }   // refused (no tap): the FULL SCREEN button stays
  // Android only (iPadOS has no lock): the way it is held now
  const o = screen.orientation as Orientation | undefined
  try { await o?.lock?.(o.type) } catch { /* not supported */ }
}

export async function exitFullscreen() {
  try { screen.orientation?.unlock?.() } catch { /* not locked */ }
  try { await (doc.exitFullscreen ?? doc.webkitExitFullscreen)?.call(doc) } catch { /* not full screen */ }
}

// A tap on these does what it says: going full screen on the same tap would move the layout
// under the finger (and the next tap would land on something else)
const CONTROLS = 'button, a, input, select, textarea, [role="tab"], .menu-anchor, .dropdown, .sv-secs'

/** Show view on a tablet or phone: any tap on a part of the view that isn't a control goes full
 *  screen, and Android's Back (an edge swipe) stays in the view instead of leaving the page. */
export function useShowDevice(active: boolean) {
  useEffect(() => {
    if (!active) return
    // Chrome skips history entries made without a tap when going Back: the guard is set on a
    // tap, and set again on the next tap after Back used it
    let guarded = false
    const onClick = (e: MouseEvent) => {
      if (!guarded) { history.pushState({ showView: true }, ''); guarded = true }
      const t = e.target instanceof Element ? e.target : null
      if (!isFull() && !t?.closest(CONTROLS)) enterFullscreen()
    }
    const onPop = () => { guarded = false; history.pushState({ showView: true }, '') }
    document.addEventListener('click', onClick, true)
    window.addEventListener('popstate', onPop)
    return () => {
      document.removeEventListener('click', onClick, true)
      window.removeEventListener('popstate', onPop)
    }
  }, [active])
}
