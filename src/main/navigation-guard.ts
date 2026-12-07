import type { WebContents } from 'electron'

/**
 * Varnost showa: okno appa nikoli ne zapusti svoje strani. Datoteka, spuščena na okno
 * (ali klik na povezavo), bi sicer stran zamenjala z datoteko: izgubili bi UI, LTC
 * dekoder in zvok. Dovoljena je samo ista stran (touch.ts jo naloži znova z drugimi
 * parametri); ponovno nalaganje (reload) ne gre skozi will-navigate.
 */
export function guardNavigation(wc: WebContents) {
  wc.on('will-navigate', (e, url) => {
    try {
      const to = new URL(url), here = new URL(wc.getURL())
      if (to.protocol === here.protocol && to.host === here.host && to.pathname === here.pathname) return
    } catch { /* neveljaven URL: zavrni */ }
    e.preventDefault()
    console.warn('[NAV] blocked navigation to', url)
  })
}
