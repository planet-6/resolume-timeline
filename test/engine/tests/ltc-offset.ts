// @real-time: pomocnik za LTC je svoj proces s svojo uro
// Offset vhoda SMPTE (Rig settings) in vhod kartice: razbiranje, premik, cela pot pomocnik (lazen, posilja pravi LTC na
// kanalu 3) -> dekoder -> engine -> clip v lazni Areni; offset med predvajanjem, Follow TC, druga frekvenca kartice.
import fs from 'fs'
import os from 'os'
import path from 'path'
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow } from '../fixtures'
import { LtcFollower, ltcBase, ltcOffsetShort, ltcOffsetText, ltcText, parseLtcOffset, shiftLtc } from '@tree/shared/ltcFollow'

const HELPER = `#!${process.execPath}
const fs = require('fs'), a = process.argv, FPS = 25
if (a.includes('--list')) { console.log(JSON.stringify([{ uid: 'KARTICA', name: 'Kartica', channels: 4 }, { uid: 'VELIKA', name: 'Velika', channels: 64 }])); process.exit(0) }
if (fs.existsSync(process.env.HOME + '/odklopljena')) { process.stderr.write('{"error": "audio input not found"}\\n'); process.exit(1) }
const ch = Number(a[a.indexOf('--channel') + 1])
let rate = 48000, level = 1, t = 0, f = (10 * 3600 + 10) * FPS   // 10:00:10:00
const bitsOf = n => { const b = new Array(80).fill(0), put = (at, w, v) => { for (let i = 0; i < w; i++) b[at + i] = (v >> i) & 1 }
  const ff = n % FPS, s = Math.floor(n / FPS), ss = s % 60, mm = Math.floor(s / 60) % 60, hh = Math.floor(s / 3600)
  put(0, 4, ff % 10); put(8, 2, ff / 10 | 0); put(16, 4, ss % 10); put(24, 3, ss / 10 | 0); put(32, 4, mm % 10); put(40, 3, mm / 10 | 0); put(48, 4, hh % 10); put(56, 2, hh / 10 | 0)
  ;[0,0,1,1,1,1,1,1,1,1,1,1,1,1,0,1].forEach((x, i) => { b[64 + i] = x }); return b }
let half = 0, bits = bitsOf(f), pos = 0
const head = () => process.stderr.write(JSON.stringify({ rate, channels: 4 }) + '\\n')
const next = () => { if (half % 2 === 0 || bits[half >> 1]) level = -level; if (++half === 160) { half = 0; bits = bitsOf(++f) } }
head(); next()
const t0 = Date.now(); let sent = 0
setInterval(() => {
  if (fs.existsSync(process.env.HOME + '/odklopljena')) { process.stderr.write('{"error": "audio input not found (disconnected)"}\\n'); process.exit(1) }
  if (rate === 48000 && fs.existsSync(process.env.HOME + '/rate')) { rate = 44100; head() }
  const due = (Date.now() - t0) / 1000, n = Math.floor((due - sent) * rate); if (n < 1) return
  sent += n / rate
  const out = new Float32Array(n), per = rate / (FPS * 160)
  for (let i = 0; i < n; i++) { out[i] = ch === (a.includes('VELIKA') ? 63 : 2) ? level * .5 : 0; if (++pos >= per) { pos -= per; next() } }
  process.stdout.write(Buffer.from(out.buffer))
}, 10)
process.stdin.on('data', () => {}).on('end', () => process.exit(0))
`

async function main() {
  await scenario('ltc-offset/vpis', async () => {
    const t: [string, number | null][] = [['', 0], ['5', 5], ['+5', 5], ['-5', -5], ['\u22125', -5], ['1:00', 25], ['-00:00:00:12', -12], ['+01:00:00:00', 90000], ['-9:00:00:00', -810000], ['40', 40],
      ['0', 0], ['-0', 0], ['24:00:00:00', null], ['abc', null], ['1.5', null], ['1::2', null], ['--5', null], ['1:2:3:4:5', null], [':5', null]]
    const bad = t.filter(([s, v]) => { const x = parseLtcOffset(s, 25); return x !== v || Object.is(x, -0) })
    const foreign = [5, null, {}, undefined].every(v => parseLtcOffset(v as any, 25) === 0 && shiftLtc({ hh: 1, mm: 0, ss: 0, ff: 0 }, v as any, 25).hh === 1)
    const round = [1, -1, 24, 25, -26, 89999, -2159999].every(f => parseLtcOffset(ltcOffsetText(f, 25), 25) === f)
    const short = [ltcOffsetShort('+00:00:00:05', 25), ltcOffsetShort('-09:00:00:00', 25), ltcOffsetShort('+00:00:02:10', 60), ltcOffsetShort(undefined, 25)].join('|')
    return { ok: !bad.length && round && foreign && short === '+5f|-9h|+2s 10f|', detail: `${bad.map(b => b[0]).join()} ${short}` }
  })
  await scenario('ltc-offset/premik: 20000 nakljucnih', async () => {
    let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
    for (let i = 0; i < 20000; i++) {
      const fps = [24, 25, 30, 50, 60][Math.floor(rnd() * 5)], b = ltcBase(fps), day = 86400 * b, f = Math.floor(rnd() * day), o = Math.floor((rnd() - .5) * 2 * (rnd() < .5 ? 60 : day))
      const at = (n: number) => { const s = Math.floor(n / b); return { hh: Math.floor(s / 3600), mm: Math.floor(s / 60) % 60, ss: s % 60, ff: n % b } }
      const r = shiftLtc(at(f), ltcOffsetText(o, b), fps), want = f + o, w = at(Math.abs(want) % day)
      if (ltcText(r) !== ltcText({ ...w, ...(want < 0 ? { neg: true } : {}) })) return { ok: false, detail: `${fps} ${f} ${o}: ${ltcText(r)}` }
    }
    return { ok: true }
  })

  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const song = (n: string, layer: number, offset: string) => makeShow(n, rig, [{ layer, slot: 1, deck: 1, start: 2, dur: 300 }], [], { clock: { source: 'ltc-a', offset, freewheelFrames: 5 } })
  const A = song('a', 1, '01:00:00:00'), B = song('b', 2, '02:00:00:00'), rundown = [A, B].map((show, i) => ({ id: String(i), type: 'show', show, filePath: null, dirty: false, color: '', notes: '' }))

  await scenario('ltc-offset/pred 00:00:00:00 ne tece nic, tudi zadnja pesem ne', async () => {
    const f = new LtcFollower(), c: any = { rundown, activeId: '1', activeShow: B, input: 'a', fps: 25, freewheelFrames: 5, followTc: true, detached: false, recArmedIdle: false, now: 0 }
    const d = f.frame(0, 30, 0, 0, { ...c, offset: '-01:00:00:00' }), e = f.frame(2, 0, 1, 0, { ...c, offset: '+00:00:00:05' }), n = new LtcFollower().frame(2, 0, 1, 0, c)
    return { ok: d.owner === null && d.follow === null && d.frame === null && d.tc === '-00:30:00:00' && e.frame === n.frame! + 5 && e.tc === '02:00:01:05', detail: `${d.tc} ${e.tc} ${e.frame} / ${n.frame}` }
  })

  process.chdir(os.homedir()); fs.mkdirSync('build/native', { recursive: true }); fs.writeFileSync(path.join('build', 'native', 'ltc-capture'), HELPER, { mode: 0o755 })
  const w = await openWindow([A, B]), { api, eng } = w
  const followed: string[] = [], tcs: string[] = [], errors: string[] = []
  eng.addSink((ch: string, p: any) => { if (ch === 'ltc:follow') { followed.push(p.id); w.active = Number(p.id) } if (ch === 'ltc:tc') tcs.push(p.tc); if (ch === 'ltc:native' && p.error) errors.push(p.error) })
  const settings = async (offset?: string, followTc = false) => { const rev = (await api.sessionGet())?.rev, r: any = await api.sessionSet({ rundown, activeId: String(w.active), showfile: { name: 't', path: null, autosave: false, settings: { resolume: { host: rig.host, oscPort: rig.oscPort, restPort: rig.restPort }, ltcA: { device: 'native:KARTICA', channel: 2, ...(offset ? { offset } : {}) }, ltcB: { channel: 0 }, audioOut: { left: 0, right: 1 }, deckReturn: true, followTc } } }, 'restore', rev); if (r && r.ok === false) throw new Error('seja ni sprejeta') }
  const phase = () => eng.transport.exactFrame() - performance.now() / 1000 * 25

  await scenario('ltc-offset/vhod kartice: seznam vseh kanalov', async () => {
    const l = await api.ltcNativeInputs(); return { ok: l.length === 2 && l[0].channels === 4 && l[1].channels === 64, detail: JSON.stringify(l) }
  })
  await scenario('ltc-offset/kanal 3, timecode 10:00, offset -9 h: pesem 01:00 tece na pravem mestu', async () => {
    await settings('-09:00:00:00'); api.ltcNativeStart('KARTICA', 2, 25, 400)
    const t = await until(() => eng.transport.playing && arena.isPlaying(mock.clipId(1, 1, 1)), 6000, 300)
    const at = eng.transport.now() / 25
    return { ok: t >= 0 && at > 10 && at < 16 && /^01:00:1/.test(tcs.at(-1) ?? ''), detail: `clip v etru po ${t} ms, playhead ${at.toFixed(2)} s, prikazan ${tcs.at(-1)}` }
  })
  let p0 = 0
  await scenario('ltc-offset/offset med predvajanjem: +5 slicic naprej, potem 5 nazaj; clip ostane v etru', async () => {
    await sleep(500); p0 = phase(); const n = arena.connects(mock.clipId(1, 1, 1)).length
    await settings('-08:59:59:20'); await sleep(900); const p1 = phase(); await settings('-09:00:00:05'); await sleep(900); const p2 = phase()
    return { ok: Math.abs(p1 - p0 - 5) < 1 && Math.abs(p2 - p0 + 5) < 1 && eng.transport.playing && arena.isPlaying(mock.clipId(1, 1, 1)) && arena.connects(mock.clipId(1, 1, 1)).length === n, detail: `${(p1 - p0).toFixed(2)} ${(p2 - p0).toFixed(2)} slicic` }
  })
  await scenario('ltc-offset/kartica zamenja frekvenco: dekoder nadaljuje', async () => {
    await settings('-09:00:00:00'); await sleep(500); fs.writeFileSync(path.join(os.homedir(), 'rate'), '1'); await sleep(1500); const a = tcs.length; await sleep(1000)
    return { ok: tcs.length - a > 20 && eng.transport.playing && Math.abs(phase() - p0) < 2 && !errors.length, detail: `${tcs.length - a} slicic / s, zamik ${(phase() - p0).toFixed(2)}, napake ${errors.join() || 'nic'}` }
  })
  await scenario('ltc-offset/Follow TC uposteva offset: -8 h izbere drugo pesem', async () => {
    await settings('-08:00:00:00', true)
    const t = await until(() => arena.isPlaying(mock.clipId(1, 2, 1)) && eng.transport.playing, 5000, 300)
    return { ok: t >= 0 && followed.join() === '1', detail: `izbran ${followed.join()}, clip v etru po ${t} ms` }
  })
  await scenario('ltc-offset/kartica odklopljena: pesem tece naprej, priklopljena: LTC spet vodi sam', async () => {
    const flag = path.join(os.homedir(), 'odklopljena'); errors.length = 0
    fs.writeFileSync(flag, '1'); const a = eng.transport.now(), off = await until(() => !eng.ltcLed, 3000); await sleep(4500); const n = errors.length, ran = eng.transport.playing && eng.transport.now() - a > 100
    fs.unlinkSync(flag); const t = await until(() => eng.ltcLed && arena.isPlaying(mock.clipId(1, 2, 1)), 6000, 300)
    return { ok: ran && off >= 0 && t >= 0 && n >= 1 && n <= 2, detail: `izguba po ${off} ms, tece naprej ${ran}, sporocil ${n}, nazaj po ${t} ms` }
  })
  await scenario('ltc-offset/kanal brez signala ne pozene nicesar', async () => {
    api.ltcNativeStop(); await sleep(1600); api.stop(); const a = tcs.length; api.ltcNativeStart('KARTICA', 0, 25, 400); await sleep(1500)
    api.ltcNativeStop(); await sleep(2600)
    return { ok: tcs.length === a && !eng.transport.playing && !eng.nativeLtc.running, detail: `${tcs.length - a} slicic` }
  })
  await scenario('ltc-offset/kartica s 64 vhodi: LTC na kanalu 64', async () => {
    const a = tcs.length; api.ltcNativeStart('VELIKA', 63, 25, 400); const t = await until(() => eng.transport.playing && tcs.length > a + 10, 5000)
    return { ok: t >= 0, detail: `po ${t} ms, ${tcs.at(-1)}` }
  })
  api.ltcNativeStop(); w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
