// @real-time: pomocnik za LTC je svoj proces s svojo uro
// Offset vhoda SMPTE (Rig settings): razbiranje, premik, cela pot pomocnik (ltc-rig.ts) -> dekoder -> engine -> clip v lazni
// Areni; offset med predvajanjem, druga frekvenca kartice. Follow TC in kartica: ltc-follow.ts, ltc-card.ts.
import fs from 'fs'
import os from 'os'
import path from 'path'
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { ltcRig, songs } from '../ltc-rig'
import { LtcFollower, ltcBase, ltcOffsetShort, ltcOffsetText, ltcText, parseLtcOffset, shiftLtc } from '@tree/shared/ltcFollow'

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
  await scenario('ltc-offset/pred 00:00:00:00 ne tece nic, tudi zadnja pesem ne', async () => {
    const { B, rundown } = songs(), f = new LtcFollower(), c: any = { rundown, activeId: '1', activeShow: B, input: 'a', fps: 25, freewheelFrames: 5, followTc: true, detached: false, recArmedIdle: false, now: 0 }
    const d = f.frame(0, 30, 0, 0, { ...c, offset: '-01:00:00:00' }), e = f.frame(2, 0, 1, 0, { ...c, offset: '+00:00:00:05' }), n = new LtcFollower().frame(2, 0, 1, 0, c)
    return { ok: d.owner === null && d.follow === null && d.frame === null && d.tc === '-00:30:00:00' && e.frame === n.frame! + 5 && e.tc === '02:00:01:05', detail: `${d.tc} ${e.tc} ${e.frame} / ${n.frame}` }
  })

  const { arena, api, eng, tcs, errors, settings, end } = await ltcRig()
  const phase = () => eng.transport.exactFrame() - performance.now() / 1000 * 25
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
  await end(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
