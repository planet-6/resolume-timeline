import type { Track, LayerTrack, GroupTrack } from '../../shared/show'

/**
 * Vrstni red prikaza vrstic, kot v Areni: najvišji layer zgoraj, Layer 1 spodaj.
 *
 * `show.tracks` ostane v vrstnem redu Arene od spodaj navzgor (Layer 1 prvi, skupina tik pred
 * svojimi člani). To je samo prikaz: vrne indekse v `tracks` od vrha zaslona navzdol.
 * - Skupina ostane glava nad svojimi člani (zložljiv kontejner), člani znotraj nje so prav
 *   tako obrnjeni (najvišji zgoraj).
 * - Vrstice, ki jih v Areni ni več (indeks 0, offline), ostanejo na dnu v svojem vrstnem redu.
 * - Druge vrste vrstic (stari primeri: trigger, automation) ostanejo na vrhu.
 */
export function displayOrder(tracks: Track[]): number[] {
  const top: number[] = [], offline: number[] = []
  const blocks: number[][] = []
  tracks.forEach((t, i) => {
    if (t.type === 'group') {
      if ((t as GroupTrack).resolumeGroupIndex === 0) offline.push(i)
      else blocks.push([i])
      return
    }
    if (t.type !== 'layer') { top.push(i); return }
    const lt = t as LayerTrack
    if (lt.resolumeLayerIndex === 0) { offline.push(i); return }
    const last = blocks[blocks.length - 1]
    const head = last ? tracks[last[0]] : undefined
    if (lt.groupId !== undefined && head?.type === 'group' && (head as GroupTrack).resolumeGroupId === lt.groupId) last.push(i)
    else blocks.push([i])
  })
  const shown = blocks.reverse().flatMap(b => tracks[b[0]].type === 'group' ? [b[0], ...b.slice(1).reverse()] : b)
  return [...top, ...shown, ...offline]
}

/** Za vsak indeks v `tracks` njegov položaj na zaslonu (0 = zgoraj). */
export function displayPositions(order: number[]): number[] {
  const pos: number[] = []
  order.forEach((ti, p) => { pos[ti] = p })
  return pos
}
