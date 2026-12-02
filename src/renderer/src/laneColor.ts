// Colour of an automation lane: the colour of what owns it — the clip for clip parameters, the
// layer / group otherwise (its Resolume colour tag, else the colour the app gave it) — so a lane
// reads as part of its layer, in the header and on the canvas alike. Curves and keys use it
// lifted towards white (readable on the dark lanes). The lane's own stored colour (old scope
// colours) only counts when its owner has none.
import type { AutomationSubTrack, ClipCue, GroupTrack, LayerTrack } from '../../shared/show'

/** Resolume colour tag of a layer / group track (synced from Arena), or undefined. */
export function trackTag(t: Pick<LayerTrack | GroupTrack, 'color' | 'appColor'> | null | undefined): string | undefined {
  // withTagColor (App.tsx) keeps the app colour aside in appColor while a tag is applied
  return t && t.appColor !== undefined ? t.color : undefined
}

/** Resolume colour tag of the owner of a lane's parameter, or undefined. */
export function laneTag(auto: AutomationSubTrack, track: LayerTrack | GroupTrack | null | undefined): string | undefined {
  if (auto.ref?.scope === 'clip') {
    const cue: ClipCue | undefined = (track as LayerTrack | undefined)?.clips?.find(c => c.clipId === auto.ref?.clipId)
    return cue?.resolumeColor
  }
  return trackTag(track)
}

/** The owner's colour: the clip's for clip parameters, else the layer's / group's. */
export function laneBase(auto: AutomationSubTrack, track: LayerTrack | GroupTrack | null | undefined, fallback: string): string {
  if (auto.ref?.scope === 'clip') {
    const cue: ClipCue | undefined = (track as LayerTrack | undefined)?.clips?.find(c => c.clipId === auto.ref?.clipId)
    const c = cue?.resolumeColor ?? cue?.color
    if (c) return c
  }
  return track?.color ?? auto.color ?? fallback
}

/** Curve and keyframe colour of a lane: its owner's colour lifted towards white. */
export function laneColor(auto: AutomationSubTrack, track: LayerTrack | GroupTrack | null | undefined, fallback: string): string {
  return lift(laneBase(auto, track, fallback))
}

const lifted = new Map<string, string>()
/** A #rrggbb colour mixed 35 % towards white (≥ 7:1 on the lanes); other strings unchanged. */
export function lift(hex: string, f = 0.35): string {
  const key = `${hex}|${f}`
  let out = lifted.get(key)
  if (out) return out
  if (!/^#[0-9a-f]{6}$/i.test(hex)) out = hex
  else {
    const n = parseInt(hex.slice(1), 16)
    const ch = (s: number) => { const c = (n >> s) & 255; return Math.round(c + (255 - c) * f).toString(16).padStart(2, '0') }
    out = `#${ch(16)}${ch(8)}${ch(0)}`
  }
  lifted.set(key, out)
  return out
}

/** Darker shade of a #rrggbb colour (slider fills). */
export function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1, 7), 16)
  const ch = (s: number) => Math.round(((n >> s) & 255) * f).toString(16).padStart(2, '0')
  return `#${ch(16)}${ch(8)}${ch(0)}`
}
