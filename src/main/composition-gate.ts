// Zapornica za kompozicije iz Arene: spusti samo ustaljene.
//
// Izmerjeno 26. 12. 2026 (Arena 7.24.1): ob preklopu decka Arena 100-280 ms vrača MEŠANICO: izbrani
// deck in imena clipov so že novi, id-ji clipov in parametri pa še od prejšnjega decka. Sinhronizacija
// okna (syncLayers) je to brala kot "isti clip pod novim id-jem", clip in njegove steze prevezala na
// clip drugega decka v isti reži in engine je vrednosti ene pesmi zapisal v clip druge.
//
// Id clipa je v kompoziciji stalen, zato vemo, čigav je: id drugega decka pod izbranim deckom =
// mešanica. Neznani id-ji (dodan clip, znova naložena kompozicija, deck, ki ga še nismo videli) veljajo
// šele, ko se enaki ponovijo čez čas, daljši od nalaganja decka.
import { rv } from '../shared/resolume'

const SETTLE_NEW_MS = 1000        // nekaj neznanih id-jev: toliko časa morajo ostati enaki
const SETTLE_CONFLICT_MS = 3000   // id-ji drugega decka ali noben znan: clip, prestavljen med decki, ali nova naložitev

export class CompositionGate {
  private deckOf = new Map<number, number>()   // id clipa (tudi prazne reže) -> id decka
  private any = false                          // kakšna kompozicija je že bila sprejeta
  private waiting: { sig: string; since: number } | null = null

  /** Ali je kompozicija ustaljena. startedAt = začetek branja (performance.now()). */
  accept(comp: unknown, startedAt: number): boolean {
    const c = comp as { decks?: unknown; layers?: unknown } | null
    const decks = (Array.isArray(c?.decks) ? c!.decks as any[] : []).filter(d => typeof d?.id === 'number')
    if (decks.length < 2) return true   // brez deckov ni preklopa
    const deck = decks.find(d => rv(d.selected, false))?.id as number | undefined
    const ids: number[] = []
    for (const l of (Array.isArray(c?.layers) ? c!.layers as any[] : []))
      for (const k of (Array.isArray(l?.clips) ? l.clips : [])) if (typeof k?.id === 'number') ids.push(k.id)

    // Izbran ni noben deck: ne vemo, čigavi so id-ji. Obvelja, če tako ostane, a se o deckih ne učimo
    if (deck === undefined) return !this.any || this.settled(`-|${ids.join()}`, startedAt, SETTLE_CONFLICT_MS)

    let known = 0, unknown = 0, foreign = 0
    const alive = new Set<number>(decks.map(d => d.id))
    for (const id of ids) {
      const d = this.deckOf.get(id)
      if (d === undefined || !alive.has(d)) unknown++
      else if (d === deck) known++
      else foreign++
    }
    if (this.any && (foreign || unknown)) {
      // Deck, ki ga še nismo videli, nima znanih id-jev: to samo po sebi ni sumljivo
      const seen = known > 0 || ![...this.deckOf.values()].includes(deck)
      if (!this.settled(`${deck}|${ids.join()}`, startedAt, foreign || !seen ? SETTLE_CONFLICT_MS : SETTLE_NEW_MS)) return false
    }
    this.waiting = null
    this.any = true
    if (!foreign && !unknown) return true
    const now = new Set(ids)
    for (const [id, d] of this.deckOf) if (!alive.has(d) || (d === deck && !now.has(id))) this.deckOf.delete(id)
    for (const id of ids) this.deckOf.set(id, deck)
    return true
  }

  // Ali se enaka kompozicija ponavlja že vsaj `ms`
  private settled(sig: string, at: number, ms: number): boolean {
    if (this.waiting?.sig !== sig) { this.waiting = { sig, since: at }; return false }
    return at - this.waiting.since >= ms
  }
}
