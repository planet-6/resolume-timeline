// Menjava fps timelinea (shared/frameRate.ts): vse ostane na istih sekundah, clipi, ki se stikata, se stikata tudi potem.
import { withFrameRate, retime } from '@tree/shared/frameRate'
import { isValidShow } from '@tree/shared/concert'
import { Transport } from '@tree/main/transport'
import { scenario, finish } from '../lib'

const sec = (t: string, fps: number) => { const [h, m, s, f] = t.split(':').map(Number); return h * 3600 + m * 60 + s + f / fps }
const k = (time: string, value = 0) => ({ time, value, ease: 'linear' })
const base = {
  version: 1, name: 's', frameRate: 50, duration: '00:10:00:49', bpm: 120, downbeat: '00:00:02:25',
  tempoMap: [{ time: '00:00:00:00', bpm: 120 }, { time: '00:01:00:37', bpm: 140 }],
  resolume: { host: '127.0.0.1', oscPort: 7000, restPort: 8080, feedbackPort: 7001 }, clock: { source: 'ltc-a', offset: '01:00:00:30', freewheelFrames: 5 },
  markers: [{ id: 'm', time: '00:00:10:49', name: 'm', color: '' }], audioTrack: { id: 'a', type: 'audio', name: 'a', filePath: '/a.wav', gain: 1, color: '', startOffset: '00:00:03:33' },
  tracks: [
    { id: 'L', name: 'L', type: 'layer', resolumeLayerId: 1, resolumeLayerIndex: 1, expanded: true,
      clips: [
        { id: 'c1', time: '00:00:10:49', duration: '00:00:05:13', clipIndex: 1, clipId: 1, clipName: 'c1', release: false, trim: 'edit', mediaStart: 101, mediaLength: 1001, xfade: 25 },
        { id: 'c2', time: '00:00:16:12', duration: '00:00:00:01', clipIndex: 2, clipId: 2, clipName: 'c2', release: false, xfade: 0 },
        { id: 'c3', time: '00:00:20:00', duration: '00:00:00:00', clipIndex: 3, clipId: 3, clipName: 'c3', release: false }],
      automations: [{ id: 'a1', name: 'a1', target: '', keyframes: [k('00:00:01:00', 0), k('00:00:01:01', 0.2), k('00:00:01:02', 0.4), k('00:00:01:03', 0.6), k('00:00:02:00', 1)] },
        { id: 'a2', name: 'a2', target: '', kind: 'boolean', keyframes: [k('00:00:01:01', 0), k('00:00:01:02', 1)] }] },
    { id: 'g', name: 'g', type: 'group', resolumeGroupId: 1, resolumeGroupIndex: 1, expanded: true, automations: [{ id: 'a3', name: 'a3', target: '', keyframes: [k('00:00:04:44')] }] },
    { id: 't', name: 't', type: 'trigger', resolumeLayer: 1, events: [{ id: 'e', kind: 'cue', time: '00:00:07:47', action: 'connectClip' }] },
  ],
} as any
// Vsi casi timelinea po vrsti (brez dolzin in stez a1 / a2, kjer tocke smejo pasti skupaj)
const times = (s: any) => [s.duration, s.downbeat, s.clock.offset, s.markers[0].time, s.audioTrack.startOffset, ...s.tempoMap.map((p: any) => p.time),
  ...s.tracks[0].clips.map((c: any) => c.time), s.tracks[1].automations[0].keyframes[0].time, s.tracks[2].events[0].time] as string[]

async function main() {
  for (const to of [24, 25, 30, 60]) await scenario(`frame-rate/50 na ${to} fps: vsi casi ostanejo na isti sekundi`, async () => {
    const s = withFrameRate(base, to) as any, a = times(base), b = times(s)
    const worst = Math.max(...a.map((t, i) => Math.abs(sec(t, 50) - sec(b[i], to))))
    return { ok: isValidShow(s) && s.frameRate === to && worst <= 0.5 / to + 1e-9, detail: `najvec ${(worst * 1000).toFixed(1)} ms` }
  })
  await scenario('frame-rate/clipi: rez ostane tesen, slicice medija in prehod v novi fps', async () => {
    const [c1, c2, c3] = (withFrameRate(base, 25) as any).tracks[0].clips
    const gap = sec(c2.time, 25) - sec(c1.time, 25) - sec(c1.duration, 25)
    const got = [Math.round(Math.abs(gap) * 1000), c1.mediaStart, c1.mediaLength, c1.xfade, c2.duration, c2.xfade, c3.duration].join(' ')
    return { ok: got === '0 51 501 13 00:00:00:01 0 00:00:00:00', detail: got }
  })
  await scenario('frame-rate/tocke: na slicici najvec dve, na stopnicasti stezi ena', async () => {
    const [a1, a2] = (withFrameRate(base, 25) as any).tracks[0].automations
    const got = [a1, a2].map((a: any) => a.keyframes.map((x: any) => `${x.time.slice(6)}=${x.value}`).join(' ')).join(' | ')
    return { ok: got === '01:00=0 01:01=0.2 01:01=0.4 01:02=0.6 02:00=1 | 01:01=1', detail: got }
  })
  await scenario('frame-rate/25 na 50 in nazaj je enako', async () => {
    const low = withFrameRate(base, 25), back = withFrameRate(withFrameRate(low, 50), 25)
    return { ok: JSON.stringify(back) === JSON.stringify(low) && retime('ni cas', 25, 50) === 'ni cas' && withFrameRate(base, 50) === base, detail: '' }
  })
  await scenario('frame-rate/playhead ostane na isti sekundi', async () => {
    const t = new Transport(50); t.locate(1000); t.setFps(25); const stopped = t.now()
    const l = new Transport(50); l.setLtcFrame(1000); l.setFps(25); const ltc = l.now()
    return { ok: stopped === 500 && ltc >= 500 && ltc <= 502, detail: `ustavljen ${stopped}, LTC ${ltc}` }
  })
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
