// Touch screens (tablets on the LAN, touch PCs): the full UI with finger gestures in place of the
// mouse-only ones (right-click, wheel, hover, keyboard). On for a coarse primary pointer, or set
// per device in the VIEW menu (kept in localStorage); ?touch=1 / ?touch=0 forces it for the tab.
// Size: Large (finger-sized buttons and rows) or Compact (desktop sizes, more on screen).
// Scale (tablets): the whole page drawn smaller through the viewport, so more fits.

const TAB_KEY = 'tl-touch'
const DEVICE_KEY = 'resolume-timeline:touch'
const SIZE_KEY = 'resolume-timeline:touch-size'
const SCALE_KEY = 'resolume-timeline:ui-scale'

const local = (key: string): string | null => { try { return localStorage.getItem(key) } catch { return null } }

function detect(): boolean {
  try {
    const forced = new URLSearchParams(location.search).get('touch')
    if (forced === '1' || forced === '0') sessionStorage.setItem(TAB_KEY, forced)
    const tab = sessionStorage.getItem(TAB_KEY)
    if (tab === '1' || tab === '0') return tab === '1'
  } catch { /* storage blocked: device setting / detection only */ }
  const device = local(DEVICE_KEY)
  if (device === 'on' || device === 'off') return device === 'on'
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
}

export const TOUCH = detect()
/** Finger-sized buttons and rows (touch mode, size Large). */
export const TOUCH_LARGE = TOUCH && local(SIZE_KEY) !== 'compact'
export const UI_SCALES = [1, 0.9, 0.8, 0.7] as const
export const UI_SCALE: number = (() => {
  const v = Number(local(SCALE_KEY))
  return (UI_SCALES as readonly number[]).includes(v) ? v : 1
})()

// UI size (F2d, okno appa): ves vmesnik večji ali manjši prek webFrame zoom (Electron). Isti ključ
// kot Scale tablic; na računalniku 'auto' ali ena od UI_SIZES. Zoom okna ohrani koordinate kazalca
// (getBoundingClientRect in clientX sta v istih enotah) in devicePixelRatio vključuje zoom, zato
// platna ostanejo ostra. Brskalnik: CSS zoom bi pokvaril računanje kazalca (izmerjeno: rect v
// povečanih, clientWidth v nepovečanih px), zato tam velja zoom brskalnika (⌘+ / ⌘-).
export const UI_SIZES = [0.9, 1, 1.15, 1.3, 1.5] as const
export type UiSize = number | 'auto'
const isMini = (() => { try { return new URLSearchParams(location.search).get('mini') === '1' } catch { return false } })()
/** UI size se da nastaviti: okno appa (ne mini okno, ne tablica). */
export const UI_SIZE_SUPPORTED = !TOUCH && !isMini && typeof (window as any).timeline?.setUiZoom === 'function'
/** Auto: 100 % pod 1700 px širine okna, 115 % do 2200, 130 % nad tem. */
export const autoUiSize = (windowW: number) => windowW < 1700 ? 1 : windowW <= 2200 ? 1.15 : 1.3
function uiSizeSetting(): UiSize {
  const raw = local(SCALE_KEY)
  const v = Number(raw)
  return raw != null && (UI_SIZES as readonly number[]).includes(v) ? v : 'auto'
}
// Širina okna v točkah zaslona: outerWidth se z zoomom ne spremeni (innerWidth se), zato Auto
// ob lastni spremembi ne niha
const windowW = () => window.outerWidth || window.innerWidth
let uiSize: UiSize = UI_SIZE_SUPPORTED ? uiSizeSetting() : 1
// NaN: prvi applyUiZoom vedno nastavi zoom (okno ga lahko ima še od prejšnjega nalaganja strani)
let uiZoom = NaN
const uiListeners = new Set<() => void>()
function applyUiZoom() {
  if (!UI_SIZE_SUPPORTED) return
  const z = uiSize === 'auto' ? autoUiSize(windowW()) : uiSize
  if (z === uiZoom) return
  uiZoom = z
  ;(window as any).timeline.setUiZoom(z)
  uiListeners.forEach(f => f())
}
/** UI size na tej napravi: nastavitev, dejanski zoom, poslušanje (VIEW meni), sprememba brez
 *  ponovnega nalaganja (LTC in zvok tečeta naprej). */
export const uiSizeStore = {
  setting: (): UiSize => uiSize,
  zoom: (): number => Number.isNaN(uiZoom) ? 1 : uiZoom,
  subscribe(f: () => void) { uiListeners.add(f); return () => { uiListeners.delete(f) } },
  set(v: UiSize) {
    if (!UI_SIZE_SUPPORTED) return
    uiSize = v
    try { if (v === 'auto') localStorage.removeItem(SCALE_KEY); else localStorage.setItem(SCALE_KEY, String(v)) } catch { /* ignore */ }
    uiListeners.forEach(f => f())
    applyUiZoom()
  },
  /** ⌘+ / ⌘-: korak od trenutne velikosti (tudi iz Auto); ⌘0 = Auto. */
  step(dir: 1 | -1) {
    const i = UI_SIZES.findIndex(v => v >= uiSizeStore.zoom() - 0.001)
    const cur = i < 0 ? UI_SIZES.length - 1 : i
    const next = UI_SIZES[Math.max(0, Math.min(UI_SIZES.length - 1, cur + dir))]
    uiSizeStore.set(next)
  },
}

/** Marks the page (html.touch, html.touch-large) and sets the viewport: the scale, and no browser
 *  pinch / double-tap page zoom (it would fight the timeline's gestures). */
export function applyTouchMode() {
  const html = document.documentElement
  if (TOUCH) html.classList.add('touch')
  if (TOUCH_LARGE) html.classList.add('touch-large')
  // Okno appa (Electron): UI size kot zoom okna; Auto se ob spremembi velikosti okna ponovno
  // izračuna. Mini okno ostane 100 % (zoom je na okno, izmerjeno v Electronu).
  if (UI_SIZE_SUPPORTED) {
    applyUiZoom()
    let t: ReturnType<typeof setTimeout> | undefined
    window.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(applyUiZoom, 120) })
    return
  }
  if (!TOUCH) return
  // Zaslon na dotik v oknu appa: Scale kot zoom okna; tablice in telefoni: viewport
  const api = (window as any).timeline
  if (api?.setUiZoom && !isMini) api.setUiZoom(UI_SCALE)
  const s = UI_SCALE
  document.querySelector('meta[name="viewport"]')?.setAttribute('content',
    `width=device-width, initial-scale=${s}, minimum-scale=${s}, maximum-scale=${s}, user-scalable=no, viewport-fit=cover`)
}

// Reload to apply a setting, without ?touch / ?view in the address (they would override it
// again); the access key and anything else stay
function reloadClean() {
  const url = new URL(location.href)
  url.searchParams.delete('touch'); url.searchParams.delete('view')
  location.replace(url.toString())
}

/** VIEW menu settings, per device; the page reloads to apply them. */
export const touchSettings = {
  /** 'auto' = on for touch screens (coarse pointer). */
  mode: (): 'auto' | 'on' | 'off' => { const v = local(DEVICE_KEY); return v === 'on' || v === 'off' ? v : 'auto' },
  setMode(v: 'auto' | 'on' | 'off') {
    try {
      if (v === 'auto') localStorage.removeItem(DEVICE_KEY); else localStorage.setItem(DEVICE_KEY, v)
      sessionStorage.removeItem(TAB_KEY)
    } catch { /* ignore */ }
    reloadClean()
  },
  size: (): 'large' | 'compact' => local(SIZE_KEY) === 'compact' ? 'compact' : 'large',
  setSize(v: 'large' | 'compact') { try { localStorage.setItem(SIZE_KEY, v) } catch { /* ignore */ } reloadClean() },
  setScale(v: number) { try { localStorage.setItem(SCALE_KEY, String(v)) } catch { /* ignore */ } reloadClean() },
}

/** Long press (ms, finger still) = what a right-click does with a mouse. */
export const LONG_PRESS_MS = 500
/** Two taps this close in time (ms) and space (px) = a double-click. */
export const DOUBLE_TAP_MS = 320
export const DOUBLE_TAP_PX = 24
