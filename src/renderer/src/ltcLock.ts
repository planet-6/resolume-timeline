// PLAY in STOP, ko timeline vodi LTC, in po UNLINK: isto besedilo na vseh gumbih (urejevalnik, SHOW, tablica, mini okno)
export const LTC_LOCK_TITLE = 'LTC runs this timeline: UNLINK (\u2318.) first, then PLAY and STOP work'
export const PLAY_UNLINKED_TITLE = 'Unlinked: PLAY takes Arena back and goes on from where the song would be by now, on the internal clock (from the playhead when you moved it or the timeline already stood); timecode stays ignored until RELINK'
export const LTC_OFF_TITLE = 'Timecode is ignored: this timeline runs on the internal clock. RELINK follows timecode again and jumps to it, once timecode comes in (\u2318.)'
export const RELINK_WAITS_TITLE = 'No timecode comes in: RELINK works once it is here. PLAY goes on without it'

/** Gumb UNLINK / RELINK: relink = pritisk poveže, waits = RELINK čaka na signal LTC (onemogočen). Pesem, ki po UNLINK in
 *  PLAY teče brez signala, dobi spet UNLINK: stikalo za silo mora biti na voljo, RELINK pa takrat nima česa ujeti. */
export function unlinkSwitch(s: { detached?: boolean; ltcOff?: boolean; relinkWaits?: boolean; playing: boolean }): { relink: boolean; waits: boolean } {
  const relink = !!s.detached || (!!s.ltcOff && !(s.playing && s.relinkWaits))
  return { relink, waits: relink && !!s.relinkWaits }
}
