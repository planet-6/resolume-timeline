// Show-safety alarms, one list for every view: the desktop's health bar and the show view's top
// band show the same conditions with the same words. Shown while playing or in SHOW mode, when a
// silent failure would otherwise go unnoticed from FOH; a manual takeover, Arena recording and
// what the timeline expects in Arena and Arena doesn't have (lanes, clips, layers) are shown
// always, so the programmer sees them the night before.

export type ArenaRecState = { armed: boolean; state: 'idle' | 'starting' | 'recording'; file?: string | null; error: string | null; waiting?: boolean }

/** The clock as the app window sees it (it decodes LTC); tablets get it published. */
export interface ClockStatus {
  ltcSelected: boolean         // the timeline's clock is LTC
  ltcActive: boolean           // timecode is arriving
  ltcNotHere: string | null    // it arrives but belongs to another timeline / none
}

export interface HealthInput extends ClockStatus {
  active: boolean              // playing or SHOW mode
  detached: boolean            // UNLINK pressed: the timeline let go of Arena (engine setDetached)
  ltcOff: boolean              // PLAY after UNLINK: runs on the internal clock, LTC waits for RELINK
  resolumeConnected: boolean
  brokenLanes: string[]        // lanes whose parameter is gone: "L2 Blur"
  missingClips: string[]       // cues on an empty slot: "L1 Intro loop"
  movedClips: string[]         // clips moved to another layer in Arena, their cues weren't: "Chorus: Layer 2 → Layer 3"
  changedClips: string[]       // cues whose slot holds another clip: "L1 Intro → Logo"
  missingTracks: string[]      // timeline layers / groups Arena doesn't have
  foreignComposition: string | null   // Arena has another composition open (its name)
  manual: { id: string; name: string }[]   // automated parameters the operator took over in Resolume
  arenaRec: ArenaRecState
}

export type AlarmId = 'unlinked' | 'recording' | 'rec-armed' | 'rec-error' | 'rec-waiting' | 'offline' | 'no-ltc' | 'ltc-off' | 'ltc-not-here' | 'manual' | 'broken'
  | 'missing-clips' | 'missing-tracks' | 'changed-clips' | 'moved-clips' | 'other-composition'

export interface Alarm {
  id: AlarmId
  level: 'danger' | 'warn' | 'rec'
  title: string                // short, uppercase: what the band shows
  detail: string               // one line more: what the health bar adds
}

export function alarmsOf(h: HealthInput): Alarm[] {
  const out: Alarm[] = []
  // First: it explains why nothing else on the timeline moves
  if (h.detached) out.push({ id: 'unlinked', level: 'danger', title: 'UNLINKED', detail: 'the timeline let go of Arena: its clips play on, nothing is sent and timecode is ignored · PLAY takes Arena back on the internal clock, GO selects the next timeline as usual' })
  const r = h.arenaRec
  if (r.state === 'recording') out.push({ id: 'recording', level: 'rec', title: 'RECORDING IN ARENA', detail: r.file ? r.file.split('/').pop()! : '' })
  if (r.state === 'recording' && r.waiting) out.push({ id: 'rec-waiting', level: 'warn', title: 'ARENA IS NOT RECORDING YET', detail: 'no picture in the file so far: Arena is probably waiting for the next clip. For the whole timeline set Arm to Immediate in Arena\'s Recording panel' })
  if (r.state === 'idle' && r.armed && !r.error) out.push({ id: 'rec-armed', level: 'rec', title: 'ARENA REC ARMED', detail: 'the next Play records from the timeline start until its end' })
  if (r.error) out.push({ id: 'rec-error', level: 'danger', title: 'ARENA REC', detail: r.error })
  const noLtc = h.ltcSelected && !h.ltcActive
  if (h.active && !h.resolumeConnected) out.push({ id: 'offline', level: 'danger', title: 'RESOLUME OFFLINE', detail: 'cues and automation are not reaching Arena' })
  if (h.active && noLtc && !h.detached && !h.ltcOff) out.push({ id: 'no-ltc', level: 'danger', title: 'NO LTC', detail: 'no timecode comes in: a timeline that was running goes on by its own clock, PLAY and STOP work' })
  if (h.active && h.ltcNotHere && !noLtc && !h.detached && !h.ltcOff) out.push({ id: 'ltc-not-here', level: 'warn', title: 'TIMELINE NOT RUNNING', detail: h.ltcNotHere })
  if (h.ltcOff) out.push({ id: 'ltc-off', level: 'warn', title: 'LTC OFF', detail: 'unlinked: this timeline runs on the internal clock, timecode is ignored · RELINK (\u2318.) follows it again once it comes in' })
  if (h.manual.length) out.push({ id: 'manual', level: 'warn', title: `MANUAL · ${h.manual.length}`, detail: h.manual.map(m => m.name).join(', ') })
  const n = h.missingTracks.length, c = h.missingClips.length, b = h.brokenLanes.length
  if (h.foreignComposition) out.push({
    id: 'other-composition', level: 'warn', title: 'OTHER COMPOSITION IN ARENA',
    detail: `Arena has "${h.foreignComposition}" open and none of this timeline's layers are in it: nothing is sent, no layers are added`,
  })
  if (n) out.push({
    id: 'missing-tracks', level: 'warn', title: `${n} ${n === 1 ? 'LAYER' : 'LAYERS'} NOT IN ARENA`,
    detail: `${names(h.missingTracks)}: their clips and lanes send nothing`,
  })
  if (c) out.push({
    id: 'missing-clips', level: 'warn', title: `${c} ${c === 1 ? 'CLIP' : 'CLIPS'} MISSING IN ARENA`,
    detail: `${names(h.missingClips)}: the slot is empty, the cue fires nothing`,
  })
  const mv = h.movedClips.length
  if (mv) out.push({
    id: 'moved-clips', level: 'warn', title: `${mv} ${mv === 1 ? 'CLIP' : 'CLIPS'} MOVED IN ARENA`,
    detail: `${names(h.movedClips)}: the cues are still in the old place and fire nothing`,
  })
  const ch = h.changedClips.length
  if (ch) out.push({
    id: 'changed-clips', level: 'warn', title: `${ch} ${ch === 1 ? 'CLIP' : 'CLIPS'} CHANGED IN ARENA`,
    detail: `${names(h.changedClips)}: the slot holds another clip now, the cue fires that one`,
  })
  if (b) out.push({
    id: 'broken', level: 'warn', title: `${b} ${b === 1 ? 'LANE' : 'LANES'} WITHOUT TARGET`,
    detail: `${names(h.brokenLanes)}: the parameter no longer exists in Resolume, the lane sends nothing`,
  })
  return out
}

/** The first few by name, then how many more. */
const names = (list: string[]) => list.length > 3 ? `${list.slice(0, 3).join(', ')} +${list.length - 3} more` : list.join(', ')
