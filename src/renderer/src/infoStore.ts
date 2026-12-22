// Info View (F9): namig o tem, kar je pod kazalcem, v spodnji vrstici (kot Info View v Abletonu).
// Platno ga nastavlja ob premiku miške; drugje vrstica bere data-hint ali title elementa. Ločena
// shramba kot frameStore: premik miške ne riše Appa.
type Fn = () => void
let text = ''
// Sporočilo o tem, kar se je pravkar zgodilo (⌘V: kam je šlo; zavrnjen vpis): nekaj sekund ima
// prednost pred namigom pod kazalcem, ki ga sicer prvi premik miške takoj zamenja
let notice = ''
let noticeTimer: ReturnType<typeof setTimeout> | null = null
const subs = new Set<Fn>()
export const infoStore = {
  get: () => text,
  set(t: string) { if (t === text) return; text = t; subs.forEach(f => f()) },
  notice: () => notice,
  flash(t: string, ms = 4000) {
    if (noticeTimer) clearTimeout(noticeTimer)
    notice = t; subs.forEach(f => f())
    noticeTimer = setTimeout(() => { noticeTimer = null; notice = ''; subs.forEach(f => f()) }, ms)
  },
  subscribe(f: Fn) { subs.add(f); return () => { subs.delete(f) } },
}
