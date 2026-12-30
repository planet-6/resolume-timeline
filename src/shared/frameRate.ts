// Menjava fps timelinea: vsi shranjeni časi so v sličicah (hh:mm:ss:ff), zato gredo skozi sekunde. Brez tega bi ff
// ostal ista številka v drugi enoti: rez na 10:49 pri 50 fps bi pri 25 fps padel na 11,96 s namesto na 10,98 s.
import type { AudioTrack, ClipCue, Keyframe, Show, Track } from './show'

const TIME = /^(\d+):(\d+):(\d+):(\d+)$/
const pad = (n: number) => String(n).padStart(2, '0')

const framesOf = (t: string, fps: number): number | null => {
  const m = typeof t === 'string' ? TIME.exec(t) : null
  return m && Math.round((+m[1] * 3600 + +m[2] * 60 + +m[3]) * fps + +m[4])
}
const timeOf = (f: number, fps: number) => {
  const s = Math.floor(f / fps)
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(Math.floor(f % fps))}`
}

/** Čas pri drugem fps: ista sekunda, najbližja sličica. Kar ni čas, ostane, kot je. */
export function retime(t: string, from: number, to: number): string {
  const f = framesOf(t, from)
  return f === null ? t : timeOf(Math.round(f * to / from), to)
}

/** Timeline z drugim fps, vse na istih sekundah kot prej (clipi, točke, markerji, tempo, zvok, začetni TC). */
export function withFrameRate(show: Show, to: number): Show {
  const from = show.frameRate
  if (from === to || !(from > 0) || !(to > 0)) return show
  const t = (s: string) => retime(s, from, to)
  const n = (f: number) => Math.round(f * to / from)

  const keys = (kfs: Keyframe[], step = false): Keyframe[] => {
    const out: Keyframe[] = []
    // Pri nižjem fps pade več točk na isto sličico: ostaneta največ dve (par = skok), na stopničasti stezi zadnja
    for (const k of kfs.map(k => ({ ...k, time: t(k.time) }))) {
      const same = out.length > (step ? 0 : 1) && out[out.length - (step ? 1 : 2)].time === k.time
      if (same) out[out.length - 1] = k; else out.push(k)
    }
    return out
  }
  const clip = (c: ClipCue): ClipCue => {
    const a = framesOf(c.time, from), d = framesOf(c.duration, from)
    // Dolžina iz pretvorjenega začetka in konca: clipa, ki se stikata, se stikata tudi potem
    const dur = a === null || d === null ? c.duration : timeOf(d === 0 ? 0 : Math.max(1, n(a + d) - n(a)), to)
    return { ...c, time: t(c.time), duration: dur,
      ...(c.mediaStart != null ? { mediaStart: n(c.mediaStart) } : {}), ...(c.mediaLength != null ? { mediaLength: n(c.mediaLength) } : {}),
      ...(c.xfade != null ? { xfade: c.xfade > 0 ? Math.max(1, n(c.xfade)) : c.xfade } : {}) }
  }
  const track = (x: Track): Track => {
    if (x.type === 'trigger') return { ...x, events: x.events.map(e => ({ ...e, time: t(e.time) })) }
    if (x.type === 'automation') return { ...x, keyframes: keys(x.keyframes) }
    const automations = x.automations.map(a => ({ ...a, keyframes: keys(a.keyframes, (a.kind ?? 'range') !== 'range') }))
    return x.type === 'layer' ? { ...x, clips: x.clips.map(clip), automations } : { ...x, automations }
  }
  const audio = (a: AudioTrack): AudioTrack => ({ ...a, startOffset: t(a.startOffset) })

  return {
    ...show, frameRate: to, duration: t(show.duration),
    clock: { ...show.clock, offset: t(show.clock.offset) },
    markers: show.markers.map(m => ({ ...m, time: t(m.time) })),
    tracks: show.tracks.map(track),
    ...(show.downbeat !== undefined ? { downbeat: t(show.downbeat) } : {}),
    ...(show.tempoMap ? { tempoMap: show.tempoMap.map(p => ({ ...p, time: t(p.time) })) } : {}),
    ...(show.audioTrack ? { audioTrack: audio(show.audioTrack) } : {}),
  }
}
