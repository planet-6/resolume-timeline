import { TOUCH_LARGE } from './touch'
// Vertical metrics shared by LaneHeaders (DOM) and TimelineCanvas (canvas): both sides
// must stack rows identically or headers drift away from their lanes.
export const RULER_H = 32         // time ruler + marker strip
export const AUDIO_LANE_H = 64    // pinned audio lane under the ruler
export const TEMPO_LANE_H = 48    // steza tempa pod zvokom (ko je odprta)
export const DEFAULT_LANE_H = TOUCH_LARGE ? 72 : 56  // layer (clip) lane (touch, Large: room for a finger)
// Steza avtomatizacije: krivulja potrebuje višino (44 px je dalo ~30 px za krivuljo)
export const DEFAULT_AUTO_H = 76  // automation sub-lane (lower than its layer: it hangs under it)
export const MIN_LANE_H = 32
// Zložena vrstica layerja (dvojni klik na ime): samo ena vrstica glave
export const FOLDED_LANE_H = 32
export const MIN_AUTO_H = 48

// Zoom range (px per frame): a 3 h show fits on screen at the minimum
export const PPF_MIN = 0.004, PPF_MAX = 60
