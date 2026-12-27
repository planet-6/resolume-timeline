// Premik stez gor / dol (renderer/src/laneOrder.ts): nakljucni layerji (vrstica pade, kamor treba, nic se ne izgubi,
// zdruzene vrstice ostanejo skupaj) in cel engine: vrstni red stez ne spremeni, kaj gre v Areno.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'
import { laneRows, moveLaneRow } from '@tree/renderer/src/laneOrder'
import { laneIndexAt, laneLeaders } from '@tree/renderer/src/laneMerge'
import { aLaneIndex } from '@tree/renderer/src/autoLook'

let seed = 1
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
const int = (n: number) => Math.floor(rnd() * n)

async function main() {
  await scenario('lane-order/nakljucni layerji (20000)', async () => {
    let moved = 0, mergedRows = 0
    for (let n = 1; n <= 20000; n++) {
      seed = n * 7919
      const automations: any[] = Array.from({ length: int(9) }, (_, i) => {
        const clip = rnd() < .6, p = ['Opacity', 'Amount', 'Size'][int(3)]
        return { id: `a${i}`, name: p, kind: 'range', target: '', keyframes: rnd() < .8 ? [{ time: '00:00:01:00', value: 1 }] : [], ...(rnd() < .2 ? { visible: false } : {}), ...(rnd() < .1 ? { enabled: false } : {}),
          ...(rnd() < .1 ? {} : { ref: clip ? { scope: 'clip', clipId: 1 + int(3), path: ['video', p], label: p } : { scope: 'layer', path: ['video', p], label: p } }) }
      })
      const t: any = { id: 'L', automations, ...(rnd() < .3 && automations.length ? { aLane: automations[int(automations.length)].id } : {}) }
      const rows = laneRows(t), lead = laneLeaders(t)
      if ([...lead].some(([a, l]) => a !== l)) mergedRows++
      if (!rows.length) continue
      const row = rows[int(rows.length)], before = [...rows, null][int(rows.length + 1)]
      const r = moveLaneRow(t, row, before)
      const want = rows.filter(x => x !== row); want.splice(before === null || before === row ? want.length : want.indexOf(before), 0, row)
      const expect = before === row ? rows : want
      const bad = laneRows(r).join() !== expect.join() ? `vrstice ${laneRows(r)} namesto ${expect}`
        : (r === t) !== (expect.join() === rows.join()) ? 'isti objekt samo brez spremembe'
        : r.automations.length !== automations.length || r.automations.some((a: any) => !automations.includes(a)) || new Set(r.automations).size !== automations.length ? 'steze niso iste'
        : [...laneLeaders(r)].some(([a, l]) => lead.get(a) !== l) ? 'vodja vrstice se je zamenjal'
        : t.automations[aLaneIndex(t)] !== r.automations[aLaneIndex(r)] ? 'krivulja nacina A se je zamenjala' : ''
      if (bad) return { ok: false, detail: `seme ${n}: ${bad}` }
      if (r !== t) moved++
    }
    return { ok: moved > 5000 && mergedRows > 5000, detail: `${moved} premikov, ${mergedRows} layerjev z zdruzenimi vrsticami` }
  })

  const arena = await mock.start({ layerEffect: 'Blur' })
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const id = mock.clipId(1, 2, 1)
  // Dve fiksni stezi istega parametra z istim razponom (izenaceno), steza clipa in druga steza
  const base = makeShow('order', rig, [{ layer: 2, slot: 1, deck: 1, start: 2, dur: 30 }], [
    { layer: 2, slot: 1, deck: 1, param: 'opacity', keys: [[2, .2], [12, .9]] }, { layer: 2, slot: 1, deck: 1, param: 'Amount', keys: [[2, .3], [12, .3]] },
    { layer: 2, slot: 1, deck: 1, param: 'Amount', keys: [[2, .7], [12, .7]] }])
  // Id-ji kot v aplikaciji: stevec se ob ponovnem nalaganju zacne znova, starejsa steza ima lahko daljsi id
  base.tracks[0].automations.forEach((a: any, i: number) => { a.id = ['auto-1766000000000-3', 'auto-1766000000000-12', 'auto-1766900000000-3'][i] })
  const w = await openWindow([base]), { api } = w
  const got: number[][] = []
  await scenario('lane-order/podvojen parameter: okno pise v stezo, ki igra (starejso)', async () => {
    const lanes = base.tracks[0].automations, clips = base.tracks[0].clips
    const hit = [[0, 1, 2], [2, 1, 0], [2, 0, 1]].map(o => { const automations = o.map(i => lanes[i]); return automations[laneIndexAt({ automations, clips }, lanes[1].ref, sec(7), 25)]?.id })
    return { ok: hit.every(x => x === lanes[1].id), detail: hit.join(' ') }
  })
  await scenario('lane-order/engine: vsak vrstni red poslje isto', async () => {
    const lanes = base.tracks[0].automations
    for (const o of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]]) {
      api.stop(); w.setShow(0, s => ({ ...s, tracks: s.tracks.map((t: any) => ({ ...t, automations: o.map(i => lanes[i]) })) })); await sleep(400)
      api.locate(sec(7)); await sleep(700)
      got.push([arena.playingValue(id, 'opacity'), arena.playingValue(id, 'Amount')])
    }
    return { ok: got.every(v => v.every((x, i) => Math.abs(x - got[0][i]) < .005)) && Math.abs(got[0][0] - .55) < .02 && Math.abs(got[0][1] - .3) < .005, detail: got.map(v => v.map(x => x?.toFixed(3)).join('/')).join(' ') }
  })
  await scenario('lane-order/premik steze med predvajanjem: clip igra naprej, vrednost tece', async () => {
    api.stop(); w.setShow(0, () => base); await sleep(400); api.locate(sec(1)); api.play(); await sleep(3000)
    const n = arena.connects(id).length, v0 = arena.playingValue(id, 'opacity')
    w.setShow(0, s => ({ ...s, tracks: s.tracks.map((t: any) => t.automations?.length > 1 ? moveLaneRow(t, t.automations[0].id, null) : t) })); await sleep(2000)
    const v1 = arena.playingValue(id, 'opacity')
    return { ok: arena.isPlaying(id) && arena.connects(id).length === n && v1 > v0 + .08 && v1 < v0 + .25, detail: `opacity ${v0.toFixed(2)} -> ${v1.toFixed(2)}, novih connectov ${arena.connects(id).length - n}` }
  })
  // Kot Copy lane / Paste lane: ista steza layer efekta na dveh layerjih, vsaka poslje v svoj efekt
  await scenario('lane-order/layer efekt na dveh layerjih: vsak dobi svojo vrednost', async () => {
    const fx = (l: number, v: number) => ({ id: `auto-1766000000000-${20 + l}`, name: 'Blur Amount', enabled: true, kind: 'range', min: 0, max: 1, layerBound: true, outside: 'hold', target: '',
      ref: { scope: 'layer', path: ['video', 'effects', { effect: 'Blur', instance: 1 }, 'params', 'Amount'], label: 'Blur Amount' }, keyframes: [{ time: '00:00:02:00', value: v, ease: 'linear' }, { time: '00:00:12:00', value: v, ease: 'linear' }] })
    api.stop(); w.setShow(0, s => ({ ...s, tracks: s.tracks.map((t: any) => t.resolumeLayerIndex >= 2 ? { ...t, automations: [fx(t.resolumeLayerIndex, t.resolumeLayerIndex / 10)] } : t) })); await sleep(600)
    api.locate(sec(8)); await sleep(700)
    const v = arena.comp().layers.map((l: any) => l.video.effects[0].params.Amount.value)
    return { ok: Math.abs(v[1] - .2) < .001 && Math.abs(v[2] - .3) < .001 && v[0] === 0, detail: v.join(' / ') }
  })
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
