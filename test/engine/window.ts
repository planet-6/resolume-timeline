// Del okna, ki ga engine potrebuje (sinhronizacija layerjev, razresevanje tarc), skupen vsem testom.
// Pravi EngineHost + resolver + syncLayers (izrezan iz App.tsx s plugin-om v run.mjs), kot v oknu:
// kompozicija -> syncLayers -> loadShowDirect; resolveShow -> setTargets; engine:clip -> rememberClip.
import { EngineHost } from '@tree/main/engine-host'
import { resolveShow, rememberClip } from '@tree/renderer/src/resolver'
import { syncLayers } from '@sync'
import { frameKeyframes } from '@tree/shared/automation'
import { smpteToFrames } from '@tree/main/transport'
import { sleep } from './lib'
import fs from 'fs'
import os from 'os'
import path from 'path'

// Kopija laneCovers iz App.tsx: ali steza ob sliciki T nastavlja svoj parameter (hold: vedno)
function laneCovers(a: any, T: number, fps: number): boolean {
  if (!a.keyframes.length) return false
  if (a.outside === 'hold') return true
  const kf = frameKeyframes(a.keyframes, fps, (t: string) => smpteToFrames(t, fps))
  return T >= kf[0].frame && T <= kf[kf.length - 1].frame
}

export interface Win {
  eng: any; api: any; shows: any[]; active: number; comp: any; over: Record<string, number>
  manual: { at: number; id: string; tl: number }[]; relinks: number; relinkLog: string[]; status: any; targets: any
  release: boolean; go(n: number): void; setShow(n: number, f: (s: any) => any): void
  ltcStart(frame: number): void; ltcStop(): void; dispose(): void
}

export async function openWindow(shows: any[], settleMs = 1500): Promise<Win> {
  // Seja z naslovom lazne Arene: brez nje bi EngineHost ob zagonu bral privzeti 127.0.0.1:8080 (prava Arena)
  const dir = path.join(os.homedir(), 'Library', 'Application Support', 'Resolume Timeline'), r = shows[0].resolume
  if (!process.env.TEST_HOME || os.homedir() !== process.env.TEST_HOME) throw new Error('test ne tece v izoliranem HOME')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ rundown: [{ id: 'e0', type: 'show', show: shows[0] }], activeId: 'e0', showfile: { name: 'test', path: null, settings: { resolume: r } } }))
  const eng: any = new EngineHost()
  if (eng.rest.port !== r.restPort) throw new Error('engine ne gleda lazne Arene')
  const api = eng.methods
  const w: Win = { eng, api, shows, active: 0, comp: null, over: {}, manual: [], relinks: 0, relinkLog: [], status: {}, targets: {}, release: true, go, setShow, ltcStart, ltcStop, dispose }
  const T0 = Date.now()
  let sent = ''; const fetched = new Map<number, number>()
  const refs = (s: any) => JSON.stringify(s.tracks.map((t: any) => [(t.clips ?? []).map((c: any) => c.clipId), (t.automations ?? []).map((a: any) => a.ref?.clipId)]))
  const resolve = () => {
    const r = resolveShow(w.shows[w.active], w.comp); w.status = r.status; w.targets = r.targets
    // lane na clipu, ki je v drugem decku: okno prebere clip po id-ju (engine ga pozna, dokler igra)
    const elsewhere = new Set<number>()
    for (const t of w.shows[w.active].tracks) for (const a of t.automations ?? []) if ((r.status as any)[a.id]?.state === 'elsewhere' && a.ref?.clipId != null) elsewhere.add(a.ref.clipId)
    for (const id of elsewhere) { if (Date.now() - (fetched.get(id) ?? 0) < 2000) continue; fetched.set(id, Date.now()); void api.getClipById(id).then((j: any) => { if (j?.id === id) { rememberClip(j); resolve() } }) }
    const key = JSON.stringify(r.targets); if (key !== sent) { sent = key; api.setTargets(r.targets) }
  }
  const sync = () => {
    const p = w.shows[w.active], n = syncLayers(p, w.comp)
    if (n !== p) { if (refs(p) !== refs(n)) { w.relinks++; w.relinkLog.push(`${Date.now() - T0}ms timeline ${w.active}`) } w.shows[w.active] = n; api.loadShowDirect(n) }
  }
  eng.addSink((ch: string, p: any) => {
    if (ch === 'resolume:compositionUpdate') { w.comp = JSON.parse(JSON.stringify(p)); sync(); resolve() }
    if (ch === 'engine:clip') { rememberClip(JSON.parse(JSON.stringify(p))); resolve() }
    if (ch === 'engine:overrides') { for (const id of Object.keys(p)) if (!(id in w.over)) w.manual.push({ at: Date.now() - T0, id, tl: w.active }); w.over = p }
  })
  // Kot App.tsx (releaseRef): ob menjavi timelina gredo parametri, ki jih je prejsnji avtomatiziral, na default, razen tistih,
  // ki jih novi nastavi na zacetku; clip skritega decka (status 'elsewhere') gre z id 0 in ref (engine vrne dolg, ko je deck nalozen)
  function releaseOnSwitch(prev: any, status: any, now: any) {
    const sent = (sh: any) => sh.tracks.filter((t: any) => (t.type === 'layer' || t.type === 'group') && !t.muted).flatMap((t: any) => (t.automations ?? []).filter((a: any) => a.enabled !== false))
    const targets = resolveShow(now, w.comp).targets as any
    const held = new Set(sent(now).filter((a: any) => laneCovers(a, 0, now.frameRate)).map((a: any) => targets[a.id]?.paramId))
    const ids: number[] = [], refs: any[] = [], done = new Set<number>()
    for (const a of sent(prev)) {
      const st = status[a.id], paramId = st?.state === 'ok' ? st.info?.id : (st?.state === 'elsewhere' && a.ref?.scope === 'clip' ? 0 : undefined)
      if (paramId === undefined || (paramId && (held.has(paramId) || done.has(paramId)))) continue
      done.add(paramId); ids.push(paramId); refs.push(a.ref?.scope === 'clip' ? a.ref : null)
    }
    if (ids.length) void api.resetParams(ids, refs)
  }
  function go(n: number) {
    const was = w.active, prev = w.shows[was], status = w.status
    api.selectShow(w.shows[n], String(n)); w.active = n; if (w.comp) { sync(); resolve() }
    if (was !== n && w.comp && w.release) releaseOnSwitch(prev, status, w.shows[n])
  }
  function setShow(n: number, f: (s: any) => any) { w.shows[n] = f(w.shows[n]); if (n === w.active) api.loadShowDirect(w.shows[n]) }
  let ltc: any = null
  function ltcStart(f: number) { const fps = w.shows[w.active].frameRate, t0 = performance.now(); ltcStop(); ltc = setInterval(() => eng.transport.setLtcFrame(f + Math.floor((performance.now() - t0) / 1000 * fps)), 33) }
  function ltcStop() { if (ltc) { clearInterval(ltc); ltc = null; eng.transport.clearLtc() } }
  function dispose() { ltcStop(); try { api.stop() } catch {} eng.dispose() }
  eng.loadShow(shows[0]); await sleep(settleMs)
  go(0); await sleep(300)   // kot izbira timelina v oknu (brez tega engine pri prvem Play-u clipov ne sprozi)
  return w
}
