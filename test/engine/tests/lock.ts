// Zaklep layerja in skupine (shared/lock.ts): urejanje zaklenjenih stez ne pride skozi, pogled in ostalo pa pride.
import { isLocked, keepLocked } from '@tree/shared/lock'
import { scenario, finish } from '../lib'

const lane = (id: string, v = 0) => ({ id, name: id, target: '', enabled: true, keyframes: [{ time: '00:00:01:00', value: v, ease: 'linear' }] })
const layer = (id: string, x: any = {}) => ({ id, name: id, type: 'layer', resolumeLayerId: 1, resolumeLayerIndex: 1, expanded: true, clips: [{ id: 'c' + id, time: '00:00:01:00' }], automations: [lane('a' + id)], ...x })
const group = (x: any = {}) => ({ id: 'g', name: 'g', type: 'group', resolumeGroupId: 7, resolumeGroupIndex: 1, expanded: true, automations: [lane('ag')], ...x })
const show = (tracks: any[]) => ({ version: 1, name: 's', frameRate: 25, tracks, markers: [] }) as any
const edit = (s: any, id: string, f: (t: any) => any) => ({ ...s, tracks: s.tracks.map((t: any) => t.id === id ? f(t) : t) })
const key = (t: any) => ({ ...t, automations: t.automations.map((a: any) => ({ ...a, keyframes: [...a.keyframes, { time: '00:00:02:00', value: 1, ease: 'linear' }] })) })

async function main() {
  const own = show([layer('L', { locked: true }), layer('M')]), grp = show([group({ locked: true }), layer('L', { groupId: 7 }), layer('M')])
  await scenario('lock/zaklep skupine velja za njene layerje', async () => {
    const r = [isLocked(grp.tracks[1], grp.tracks), isLocked(grp.tracks[0], grp.tracks), isLocked(grp.tracks[2], grp.tracks), isLocked(own.tracks[0], own.tracks)]
    return { ok: r.join() === 'true,true,false,true', detail: r.join() }
  })
  for (const [name, s] of [['layerja', own], ['skupine', grp]] as [string, any][]) await scenario(`lock/zaklep ${name}: kljuc, clip in steza ostanejo`, async () => {
    const before = JSON.stringify(s.tracks.find((t: any) => t.id === 'L')), bad: string[] = []
    const edits: Record<string, (t: any) => any> = { kljuc: key, clip: t => ({ ...t, clips: [] }), steza: t => ({ ...t, automations: [] }), izklop: t => ({ ...t, automations: t.automations.map((a: any) => ({ ...a, enabled: false })) }) }
    for (const [n, f] of Object.entries(edits)) { const r = keepLocked(s, edit(s, 'L', f)); if (r.blocked !== 'L' || JSON.stringify(r.show.tracks.find((t: any) => t.id === 'L')) !== before) bad.push(n) }
    return { ok: !bad.length, detail: bad.join() || 'vse zavrnjeno' }
  })
  await scenario('lock/odklenjen layer, mute, skrita steza, odklep in fps gredo skozi', async () => {
    const free = (n: any, s = own) => { const r = keepLocked(s, n); return r.blocked === null && r.show === n }
    const r = [free(edit(own, 'M', key)), free(edit(own, 'L', t => ({ ...t, muted: true }))), free(edit(own, 'L', t => ({ ...t, locked: false }))),
      free(edit(own, 'L', t => ({ ...t, automations: t.automations.map((a: any) => ({ ...a, visible: false })) }))), free({ ...edit(own, 'L', key), frameRate: 50 })]
    return { ok: r.every(Boolean), detail: r.join() }
  })
  await scenario('lock/v istem urejanju se zaklenjen layer ohrani, odklenjen spremeni', async () => {
    const n = edit(edit(own, 'L', key), 'M', key), r = keepLocked(own, n).show as any
    return { ok: r.tracks[0].automations[0].keyframes.length === 1 && r.tracks[1].automations[0].keyframes.length === 2, detail: r.tracks.map((t: any) => t.automations[0].keyframes.length).join() }
  })
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
