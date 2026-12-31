import { useEffect, useState, useSyncExternalStore } from 'react'
import { infoStore } from '../infoStore'
import { TOUCH } from '../touch'

// Spodnja vrstica urejevalnika (F9): kaj naredi to, kar je pod kazalcem, z modifikatorji. Prej je
// vedno pisala "Click a layer or clip in the timeline".
const DEFAULT = `${TOUCH ? 'Tap' : 'Click'} a layer or clip in the timeline · ? shows every shortcut`

export function InfoBar() {
  const canvasHint = useSyncExternalStore(infoStore.subscribe, infoStore.get)
  const notice = useSyncExternalStore(infoStore.subscribe, infoStore.notice)
  const [domHint, setDomHint] = useState('')
  const [overCanvas, setOverCanvas] = useState(false)
  useEffect(() => {
    const over = (e: MouseEvent) => {
      const el = e.target as Element | null
      if (!el?.closest) return
      if (el.closest('.timeline-canvas-container')) { setOverCanvas(true); return }
      setOverCanvas(false)
      const h = el.closest('[data-hint], [title]') as HTMLElement | null
      const t = h?.dataset.hint ?? h?.getAttribute('title') ?? ''
      setDomHint(t.split('\n')[0])
    }
    document.addEventListener('mouseover', over)
    return () => document.removeEventListener('mouseover', over)
  }, [])
  const text = notice || (overCanvas ? canvasHint : domHint) || DEFAULT
  return <div className="bottom-panel empty hint-bar info-bar" aria-live="off">{text}</div>
}

/** SHOW nima vrstice z namigom: sporočilo (tipka, ki ta hip ne naredi nič) se za nekaj sekund pokaže čez sliko. */
export function ShowNotice() {
  const notice = useSyncExternalStore(infoStore.subscribe, infoStore.notice)
  return notice ? <div className="quit-hint" style={{ top: '45%' }} role="status">{notice}</div> : null
}
