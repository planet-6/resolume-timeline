// LTC dekoder (AudioWorklet procesor) kot besedilo: isto kodo izvaja okno (AudioWorklet, vhod prek
// getUserMedia, največ 2 kanala) in engine (ltc-native.ts: vhod prek CoreAudio pomočnika, vsak kanal
// kartice). Preverja jo npm run test:ltc.
export const LTC_WORKLET_CODE = `
class LTCProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    // Input conditioning: a ~20 Hz DC tracker removes offsets, and a peak envelope
    // (~50 ms release) sets a Schmitt-trigger threshold relative to the signal level,
    // so low levels, DC and noise don't produce false or missing transitions.
    this.dcCoef = 1 - Math.exp(-2 * Math.PI * 20 / sampleRate)
    this.envRelease = Math.exp(-1 / (0.05 * sampleRate))
    this.dc = 0
    this.env = 0
    this.level = 0           // comparator output: +1 / -1, 0 = not known yet

    this.totalSamples = 0
    this.lastTransAt = -1

    // Bi-phase mark decode state: 0=IDLE, 1=GOT_HALF (inside a 1-bit)
    this.bpState = 0

    // 80-element sliding bit buffer; bits[79] = most recently received
    this.bits = new Uint8Array(80)
    this.bitsFilled = 0       // valid bits since the last resync
    this.lastSyncAt = -1
    this.measured = false     // bitLen has been measured from the signal

    // Izguba signala se zazna tu, po zvočni uri: ustavljena glavna nit okna (dolga naloga) ne
    // more sprožiti lažne izgube, ker sporočilo "lost" pride za vsemi sličicami pred njim
    this.sinceFrame = 0       // vzorcev od zadnje dekodirane sličice
    this.hadFrame = false     // "lost" samo po signalu, ki je bil
    this.lostSent = false
    this.lostAfter = Math.round(0.4 * sampleRate)

    this.setFps(25)
    this.port.onmessage = (e) => {
      if (e.data && e.data.fps) this.setFps(e.data.fps)
      if (e.data && e.data.lostMs > 0) this.lostAfter = Math.round(e.data.lostMs / 1000 * sampleRate)
    }
  }

  // The configured rate only seeds the bit clock; it is then measured from the signal.
  // 50/60 fps projects are fed 25/30 fps LTC (LTC tops out at 30).
  setFps(fps) {
    const ltcFps = fps > 30 ? fps / 2 : fps
    this.bitLen = sampleRate / (ltcFps * 80)
    this.measured = false
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    this.sinceFrame += ch ? ch.length : 128
    if (this.hadFrame && !this.lostSent && this.sinceFrame > this.lostAfter) {
      this.lostSent = true
      this.port.postMessage({ lost: true })
    }
    if (!ch) return true
    for (let i = 0; i < ch.length; i++) {
      this.dc += (ch[i] - this.dc) * this.dcCoef
      const x = ch[i] - this.dc
      const a = x < 0 ? -x : x
      this.env = a > this.env ? a : this.env * this.envRelease
      const th = Math.max(this.env * 0.3, 0.001)   // floor: ignore anything under -60 dBFS
      let lvl = this.level
      if (x > th) lvl = 1
      else if (x < -th) lvl = -1
      if (lvl !== this.level) {
        const pos = this.totalSamples + i
        if (this.level !== 0) this.onTransition(pos - this.lastTransAt, pos)
        this.lastTransAt = pos
        this.level = lvl
      }
    }
    this.totalSamples += ch.length
    return true
  }

  resync() {
    this.bpState = 0
    this.bitsFilled = 0
  }

  onTransition(interval, pos) {
    // Half bit ~0.5*bitLen, full bit ~1.0*bitLen. Margins tolerate a +-20 % rate error.
    const bl = this.bitLen
    if (interval < bl * 0.25 || interval > bl * 1.5) { this.resync(); return }  // glitch / dropout
    const isShort = interval < bl * 0.75

    if (this.bpState === 0) {        // IDLE: waiting for bit start
      if (isShort) this.bpState = 1  // first half of a '1' bit
      else this.pushBit(0, pos)      // full period, no mid-transition -> '0'
    } else {                         // GOT_HALF: saw first half of a 1 bit
      this.bpState = 0
      if (isShort) this.pushBit(1, pos)
      else { this.bitsFilled = 0; this.pushBit(0, pos) }  // phase slip: realign on this '0'
    }
  }

  pushBit(bit, pos) {
    const b = this.bits
    b.copyWithin(0, 1)
    b[79] = bit
    if (this.bitsFilled < 80) this.bitsFilled++
    if (this.bitsFilled < 80) return

    // LTC sync word occupies bits[64..79] of the 80-bit frame:
    // 0011 1111 1111 1101 in transmission order (bit64=0, bit65=0, ..., bit78=0, bit79=1)
    if (b[64]===0 && b[65]===0 && b[66]===1 && b[67]===1 &&
        b[68]===1 && b[69]===1 && b[70]===1 && b[71]===1 &&
        b[72]===1 && b[73]===1 && b[74]===1 && b[75]===1 &&
        b[76]===1 && b[77]===1 && b[78]===0 && b[79]===1) {
      this.decodeFrame(pos)
    }
  }

  decodeFrame(pos) {
    const b = this.bits
    const get = (lo, len) => { let v=0; for(let i=0;i<len;i++) if(b[lo+i]) v|=(1<<i); return v }
    const fu = get(0,4), su = get(16,4), mu = get(32,4), hu = get(48,4)
    if (fu > 9 || su > 9 || mu > 9 || hu > 9) return    // not BCD: corrupt frame
    const hh = get(56,2)*10 + hu
    const mm = get(40,3)*10 + mu  // tens of minutes/seconds are 3 bits
    const ss = get(24,3)*10 + su
    const ff = get(8,2)*10  + fu
    if (ff > 29 || ss > 59 || mm > 59 || hh > 23) return

    // Track the real bit clock from the spacing of consecutive sync words
    if (this.lastSyncAt >= 0) {
      const bl = (pos - this.lastSyncAt) / 80
      if (bl > this.bitLen * 0.7 && bl < this.bitLen * 1.4) {
        this.bitLen += (bl - this.bitLen) * (this.measured ? 0.2 : 1)
        this.measured = true
      }
    }
    this.lastSyncAt = pos

    // at: kdaj je dekodirana (ura racunalnika); okno, ki zastane, jo dobi pozneje
    const msg = { hh, mm, ss, ff, df: b[10] === 1, at: Date.now() }
    if (this.measured) {
      const rate = sampleRate / (80 * this.bitLen)
      msg.fps = rate < 24.5 ? 24 : rate < 27.5 ? 25 : 30   // 29.97 reports 30 (+ df flag)
    }
    this.sinceFrame = 0; this.hadFrame = true; this.lostSent = false
    this.port.postMessage(msg)
  }
}
registerProcessor('ltc-processor', LTCProcessor)
`
