// REC ARENA na timelineu z LTC: ukaz za snemanje caka do 1 s na zacetni TC. Kar v tem casu preklice snemanje ali timeline
// (REC ARENA / Stop, UNLINK, drug timeline), mora preklicati tudi ukaz: sicer Arena snema, aplikacija pa kaze, da ne.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish } from '../lib'
import { openWindow } from '../window'
import { makeShow } from '../fixtures'
import { withFrameRate } from '@tree/shared/frameRate'

async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const shows = ['a', 'b'].map(n => makeShow(n, rig, [{ layer: 1, slot: 1, deck: 1, start: 2, dur: 60 }], [], { clock: { source: 'ltc-a', offset: '01:00:00:00', freewheelFrames: 5 } }))
  const w = await openWindow(shows), { api, eng } = w
  const rec: number[] = [], phases: string[] = [], send = eng.osc.send.bind(eng.osc)
  eng.osc.send = (a: string, ...v: any[]) => { if (a.endsWith('/recorder/record')) rec.push(v[0]); return send(a, ...v) }
  eng.addSink((ch: string, p: any) => { if (ch === 'ltc:rec') phases.push(p.phase) })
  const run = async (name: string, cancel: (() => void) | null, want: { starts: number; phases: string }) => scenario(`rec-cancel/${name}`, async () => {
    rec.length = 0; phases.length = 0; eng.recFiredAt = -Infinity
    api.arenaRecPublish({ armed: true, state: 'idle', file: null, error: null })
    eng.startRecOnLtc(800); await sleep(300); cancel?.(); await sleep(1200)
    const starts = rec.filter(v => v === 1).length, state = eng.arenaRec.state; api.recordStop(); await sleep(400)
    return { ok: starts === want.starts && phases.slice(0, 2).join() === want.phases && (!cancel || state === 'idle'), detail: `ukazov za snemanje ${starts}, ${phases.join()}, stanje ${state}` }
  })
  await run('brez preklica snemanje stece', null, { starts: 1, phases: 'starting,started' })
  await run('REC ARENA ali Stop', () => api.recordStop(), { starts: 0, phases: 'starting,cancelled' })
  await scenario('rec-cancel/po preklicu naslednja slicica LTC snemanja ne sprozi znova', async () => {
    api.arenaRecPublish({ armed: true, state: 'idle', file: null, error: null }); eng.startRecOnLtc(800); await sleep(100); api.recordStop()
    return { ok: eng.arenaRec.armed === false && eng.arenaRec.state === 'idle', detail: JSON.stringify(eng.arenaRec) }
  })
  await run('UNLINK', () => { api.setDetached(true); eng.scheduler.attach() }, { starts: 0, phases: 'starting,cancelled' })
  await run('drug timeline', () => w.go(1), { starts: 0, phases: 'starting,cancelled' })
  await scenario('rec-cancel/skok pred zacetek med predvajanjem ostane na 0', async () => {
    api.selectShow(shows[0], '0'); eng.transport.play(100); api.locate(-500); const at = eng.transport.now(); api.stop()
    return { ok: at >= 0 && at < 5, detail: `${at}` }
  })
  await scenario('rec-cancel/fps ustavljenega timelinea: okno izve za novo slicico', async () => {
    api.locate(250); await sleep(200); let seen = -1; const off = eng.addSink((ch: string, p: any) => { if (ch === 'engine:tick') seen = p.frame })
    api.loadShowDirect(withFrameRate(shows[0], 50)); await sleep(200); const at = eng.transport.now(); off(); api.loadShowDirect(shows[0])
    return { ok: at === 500 && seen === 500, detail: `engine ${at}, okno ${seen}` }
  })
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
