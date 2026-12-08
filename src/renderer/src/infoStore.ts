// Info View (F9): namig o tem, kar je pod kazalcem, v spodnji vrstici (kot Info View v Abletonu).
// Platno ga nastavlja ob premiku miške; drugje vrstica bere data-hint ali title elementa. Ločena
// shramba kot frameStore: premik miške ne riše Appa.
type Fn = () => void
let text = ''
const subs = new Set<Fn>()
export const infoStore = {
  get: () => text,
  set(t: string) { if (t === text) return; text = t; subs.forEach(f => f()) },
  subscribe(f: Fn) { subs.add(f); return () => { subs.delete(f) } },
}
