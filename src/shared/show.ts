/** Snap grid size. Musical sizes (bar … 1/8 beat) need a BPM; 'auto' = the finest grid lines drawn. */
export type SnapGrid = 'auto' | 'bar' | 'beat' | '1/2' | '1/4' | '1/8' | 'second' | 'frame'

export interface Show {
  version: number
  name: string
  frameRate: number
  duration: string
  bpm?: number              // tempo (20-300); none = no musical grid. Z tempoMap: BPM njene prve točke
  // Spremembe tempa (avtomatizacija tempa, shared/tempo.ts): urejene, prva na 00:00:00:00; brez = en tempo
  tempoMap?: TempoPoint[]
  beatsPerBar?: number      // time signature numerator (default 4)
  downbeat?: string         // SMPTE, timeline position of bar 1 beat 1 (timeline-relative, default 00:00:00:00)
  linkTempo?: boolean       // push bpm to Resolume's composition tempo (default true); beat: tempoResync
  // Arena's beat resynced to the bars while playing (linked tempo): 'start' once, at the first bar
  // line after Play / a jump; missing / 'off' (default) never. (Every bar made beat-synced content
  // in Arena jump each bar: the press lands up to a frame late. Both clocks keep the same tempo.)
  tempoResync?: 'start' | 'off'
  rulerMode?: 'timecode' | 'bars'  // ruler/grid view (default: 'bars' when bpm is set, else 'timecode')
  snap?: { on: boolean; grid: SnapGrid }  // snap to grid (default: on, 'auto')
  lockEnvelopes?: boolean  // Ableton Live's Lock Envelopes: automation stays put when clips move
  resolume: {
    host: string
    oscPort: number
    restPort: number
    feedbackPort: number
  }
  clock: {
    source: 'ltc-a' | 'ltc-b' | 'internal' | 'ltc' | 'mtc'  // 'ltc'/'mtc' kept for backward compat
    offset: string
    freewheelFrames: number
    ltcDevice?: string    // legacy: maps to ltcDeviceA
    ltcDeviceA?: string   // SMPTE A audio input device ID
    ltcDeviceB?: string   // SMPTE B audio input device ID
    ltcChannelA?: number  // 0-based channel index within ltcDeviceA (default 0)
    ltcChannelB?: number  // 0-based channel index within ltcDeviceB (default 0)
    audioOutputDevice?: string  // audio output device for audio track playback
    audioOutputChannelL?: number  // 0-based left output channel (default 0)
    audioOutputChannelR?: number  // 0-based right output channel (default 1)
  }
  markers: Marker[]
  tracks: Track[]
  deckReturn?: boolean  // after firing a cue from another deck, select the previous deck again (default true)
  audioTrack?: AudioTrack
}

/** Sprememba tempa: od `time` je tempo `bpm`; `ramp` = linearen prehod do BPM naslednje točke. */
export interface TempoPoint { time: string; bpm: number; ramp?: true }

// ── Audio track (one per timeline) ──────────────────────────────────────
export interface AudioTrack {
  id: string
  type: 'audio'
  name: string
  filePath: string
  gain: number       // 0..1 (effective range 0..2)
  color: string
  startOffset: string  // SMPTE when audio starts in timeline
  duration?: number    // s, the file's length when the app window last loaded it: views without the
                       // audio (tablets, the mini window) end the timeline with it too
}

export interface Marker {
  id: string
  time: string
  name: string
  color: string
}

export type Track = LayerTrack | GroupTrack | TriggerTrack | AutomationTrack

// ── Group track: mirrors one Resolume layer group (Arena) ────────────────────
// Placed in `tracks` directly before its member layers. Membership is read from Resolume
// (composition.layergroups[].layers) on every sync; the timeline only mirrors it.
export interface GroupTrack {
  id: string
  name: string
  type: 'group'
  resolumeGroupId: number
  resolumeGroupIndex: number   // 1-based OSC index: /composition/groups/{n}/…
  color?: string
  appColor?: string            // app-assigned colour, restored when the Resolume colour tag is cleared
  muted?: boolean              // mutes the group's lanes and all member layers
  locked?: boolean
  collapsed?: boolean          // member layers hidden; the group row shows their clips in summary
  expanded: boolean            // show the group's own automation lanes
  // F3b: id steze, ki jo način A (Automation) riše čez vrstico skupine (pogled, ne vsebina:
  // showfileKey jo preskoči). Brez nje prva steza s točkami.
  aLane?: string
  automations: AutomationSubTrack[]
}

// ── Layer track: mirrors one Resolume layer ──────────────────────────────────
export interface LayerTrack {
  id: string
  name: string
  type: 'layer'
  resolumeLayerId: number      // stable by-id reference
  resolumeLayerIndex: number   // 1-based OSC index (can drift if layers reordered)
  groupId?: number             // Resolume layer group this layer belongs to (from sync)
  color?: string
  appColor?: string            // app-assigned colour, restored when the Resolume colour tag is cleared
  muted?: boolean              // scheduler sends nothing for this track
  locked?: boolean             // timeline edits disabled for this track
  expanded: boolean            // show automation sub-lanes below
  // F3b: id steze, ki jo način A riše čez clipe layerja (izbira v glavi; pogled, ne vsebina)
  aLane?: string
  clips: ClipCue[]
  automations: AutomationSubTrack[]
}

export interface ClipCue {
  id: string
  time: string       // SMPTE start
  duration: string   // SMPTE length ('00:00:00:00' = trigger-only, no auto-clear)
  clipIndex: number  // 1-based Resolume slot index
  clipId: number     // stable Resolume clip ID
  clipName: string
  release: boolean
  color?: string     // override color for this clip (else Resolume clip colour, else layer colour)
  resolumeColor?: string  // colour tag of the clip in Resolume (from sync)
  // Resolume deck (tab) the clip lives in. Only the selected deck's clips can be triggered,
  // so the engine selects this deck before firing (and returns afterwards, see Show.deckReturn).
  // Cues without a deck fire on whatever deck is selected (older shows).
  deckId?: number      // runtime id (valid while the composition stays loaded)
  deckIndex?: number   // 1-based position, used when the id is gone
  deckName?: string
  // false = the clip runs free in Resolume: Stop doesn't pause it, scrubbing doesn't move it
  // (backgrounds, loops). Missing = follows the playhead.
  follow?: boolean
  // Where in its media the clip starts, in frames at the show's fps (0 / missing = the media's
  // start). trim 'edit' = like an editor: trimming the clip's start or splitting it moves this
  // with the cut, so the picture stays where it was on the timeline. 'loop' (default) = the
  // clip always starts at mediaStart, whatever is trimmed (VJ loops).
  mediaStart?: number
  trim?: 'loop' | 'edit'
  // Dolžina medija v sličicah pri fps showa, prebrana iz Resolume ob spustu clipa (manjka =
  // ni znana). Clip 'edit' se ne more raztegniti čez konec medija; 'loop' se lahko.
  mediaLength?: number
  // Lastni prehod reza v ta clip (sličice pri fps showa): kako dolgo Arena meša clip pred njim na
  // istem layerju v tega. Manjka = prehod layerja v Areni (layer.transition.duration), 0 = oster rez.
  // Velja samo, kjer je clip pred njim tik ob njem (cutBefore v shared/cues.ts) in ko playhead
  // predvaja čez rez; skok ali premik ustavljenega playheada poveže clip s prehodom layerja.
  xfade?: number
}

export interface AutomationSubTrack {
  id: string
  name: string
  target: string     // OSC address, e.g. /composition/layers/1/video/opacity (legacy / display / fallback)
  // Stable target. Parameter ids are runtime ids that change when Resolume reloads or an
  // effect is re-added, so the show stores this path and re-resolves the id on every sync.
  ref?: ParamRef
  kind?: LaneKind     // default 'range'
  options?: string[]  // ParamChoice option names (last known)
  enabled?: boolean   // false = lane draws but sends nothing (default true)
  visible?: boolean   // false = lane hidden in the view (still plays)
  // Pred prvo / za zadnjo točko: 'release' (tudi brez polja; vse steze, narejene pred 21. 12. 2026)
  // pusti parameter Areni, 'hold' pošilja robno vrednost (prva točka = cela črta, kot v Ableton
  // Live). Nove steze dobijo 'hold' (App handleAddParam); preklop je v meniju steze.
  outside?: 'release' | 'hold'
  paramId?: number   // legacy: id stored by older shows; used only to migrate them to `ref`
  // Zastarelo (F3a): id cuea, ki mu je steza pripadala (ena steza na kos clipa). Selitev ob
  // nalaganju (shared/clipLanes.ts mergeClipLanes) kose združi v eno stezo brez clipId; nova
  // koda ga ne piše več.
  clipId?: string
  // Steza je fiksna na časovnici (FIX): s clipi se premakne samo, ko je LOCK izklopljen (kot
  // druge steze layerja, Live-ov Lock Envelopes).
  layerBound?: boolean
  // F3a: parameter layerja, ki sledi clipom: ena steza na layer + parameter, njene točke pod
  // clipom gredo s clipom (premik, kopija, brisanje) ne glede na LOCK. Parameter clipa
  // (ref.scope 'clip') sledi kosom svojega clipa v Areni vedno (razen layerBound) in te
  // zastavice ne potrebuje. Starejše verzije jo prezrejo: stezo igrajo kot stezo layerja.
  followsClips?: true
  // Resolume parameter range. Keyframe values are normalized 0..1 (what Resolume's OSC
  // input expects); REST by-id needs the real value min + v * (max - min).
  min?: number
  max?: number
  color?: string
  keyframes: Keyframe[]
}

// ── Legacy types (kept for backward compat) ──────────────────────────────────
export interface TriggerTrack {
  id: string
  name: string
  type: 'trigger'
  resolumeLayer: number
  color?: string
  muted?: boolean
  events: CueEvent[]
}

export interface AutomationTrack {
  id: string
  name: string
  type: 'automation'
  target: string
  color?: string
  muted?: boolean
  keyframes: Keyframe[]
}

export interface CueEvent {
  id: string
  kind: 'cue'
  time: string
  action: 'connectClip' | 'connectColumn' | 'clearLayer'
  clip?: number
  column?: number
  release?: boolean
}

// Par (2026-12-21): steza ima lahko na eni sličici dve točki (nikoli tri) = skok, kot v Ableton
// Live. Vrstni red v seznamu je vrstni red v času: prva konča odsek do sličice, druga velja na
// njej in začne odsek naprej (sampleLane). Starejše verzije par odigrajo sličico pozneje (ob
// skoku na točno to sličico) in ob urejanju lahko eno točko para izgubijo.
export interface Keyframe {
  time: string
  value: number      // normalized 0..1 (choice: index / (n - 1), boolean: 0 | 1)
  ease: Curve | string  // curve of the segment from this keyframe to the next; unknown strings = linear
  option?: string    // choice lanes: the option name (survives Resolume adding/removing options)
  // Curvature of the segment to the next keyframe, -1..1 (Option-drag on the segment, as in
  // Ableton Live): replaces the named curve with a power curve. 0 / absent = the named curve.
  bend?: number
  // F3a: odsek do naslednje točke je del prvotnega (rezanega) odseka, normaliziran čas s0..s1,
  // amplituda a. Rez ukrivljenega odseka (premik, kopija, brisanje časa) tako ohrani obliko.
  // Sprememba krivulje ali upogiba ga zbriše; starejše verzije ga prezrejo (cela krivulja).
  seg?: { s0: number; s1: number; a: number }
}

// Curve from a keyframe to the next one. 'easeInCubic' etc. are accepted from older shows.
export type Curve = 'linear' | 'hold' | 'easeIn' | 'easeOut' | 'easeInOut'
  | `${'quad' | 'sine' | 'circ' | 'expo' | 'elastic' | 'back' | 'bounce'}${'In' | 'Out' | 'InOut'}`

export type LaneKind = 'range' | 'choice' | 'boolean'

/** Stable path to a Resolume parameter, relative to the layer JSON (scope 'layer') or to the
 *  clip JSON (scope 'clip'). Effects are addressed by name + instance number among effects of
 *  the same name, e.g. ['video', 'effects', { effect: 'Blur', instance: 2 }, 'params', 'Blur']. */
export interface ParamRef {
  scope: 'layer' | 'clip' | 'group'   // 'group': path relative to the layer-group JSON
  clipId?: number                // Resolume clip id, scope 'clip'
  path: (string | { effect: string; instance: number })[]
  label: string                  // "Blur 2 › Blur", for display and when the target is gone
}

export interface EngineState {
  frame: number
  playing: boolean
  fps: number
  resolumeConnected: boolean
  detached?: boolean   // the emergency switch: the timeline let go of Arena (engine-host setDetached)
  ltcLed?: boolean     // LTC ta hip vodi transport: PLAY in STOP sta zaklenjena (izhod je UNLINK)
  ltcOff?: boolean     // po UNLINK in PLAY: timeline teče na notranjo uro, LTC se do RELINK ne upošteva
  relinkWaits?: boolean // odklopljen timeline na LTC, signala pa ni: RELINK ni na voljo (PLAY je)
}
