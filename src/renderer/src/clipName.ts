// Berljivo ime clipa: Resolume ime datoteke pogosto nosi kodek in nastavitve izvoza
// ("01_Intro_800x1200_without_text_DXV Normal Quality No Alpha"). Na časovnici je ime brez
// tega repa in z presledki namesto podčrtajev; polno ime ostane v tooltipu in inšpektorju.
// Podčrtaj je v regex "besedni" znak, zato meje določa lookahead, ne \b
// Kodek samo, ko mu sledijo podatki izvoza ("DXV Normal Quality", "HAP Q", "ProRes 422"),
// da "Happy Hap" ali "Concert HEVC test" ostaneta cela
const CODEC_TAIL = /[ _-]+(DXV|HAP|ProRes|H\.?264|H\.?265|HEVC|NotchLC)[ _-]+(Normal|High|Low|Quality|Q|QA|Alpha|No|HQ|LQ|Chunks|422|444|4444|\d)(?=[ _-]|$).*$/i
const SIZE_TAIL = /[ _-]+\d{3,5}x\d{3,5}(?=[ _-]|$)/g

export function cleanClipName(name: string): string {
  const s = name.replace(CODEC_TAIL, '').replace(SIZE_TAIL, '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()
  return s || name
}
