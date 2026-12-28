// ltc-capture: bere en vhodni kanal zvočne kartice prek CoreAudio za LTC dekoder v enginu.
// Chromium (getUserMedia) odpre največ 2 kanala; tu je na voljo vsak vhod kartice.
//
//   ltc-capture --list
//       JSON na stdout: [{"uid": "...", "name": "...", "channels": 8}, ...] (samo naprave z vhodi)
//   ltc-capture --device <UID> --channel <N, od 0>
//       stderr, prva vrstica: {"rate": 48000, "channels": 8} (znova, ko se frekvenca naprave spremeni)
//       stdout: vzorci izbranega kanala kot Float32 (little endian), dokler proces teče
//       Konec: zaprt stdin ali stdout (engine se je ustavil) ali SIGTERM.
import Foundation
import CoreAudio
import AVFoundation

func fail(_ msg: String) -> Never {
  FileHandle.standardError.write(("{\"error\": \"" + msg.replacingOccurrences(of: "\"", with: "'") + "\"}\n").data(using: .utf8)!)
  exit(1)
}

func allDevices() -> [AudioDeviceID] {
  var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return [] }
  var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return [] }
  return ids
}

func stringProp(_ id: AudioDeviceID, _ sel: AudioObjectPropertySelector) -> String {
  var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var value: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &value) == noErr, let v = value else { return "" }
  return v.takeRetainedValue() as String
}

func inputChannels(_ id: AudioDeviceID) -> Int {
  var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: kAudioDevicePropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(id, &addr, 0, nil, &size) == noErr, size > 0 else { return 0 }
  let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
  defer { raw.deallocate() }
  guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, raw) == noErr else { return 0 }
  let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
  return list.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func jsonString(_ s: String) -> String {
  let data = try! JSONSerialization.data(withJSONObject: [s], options: [])
  let arr = String(data: data, encoding: .utf8)!
  return String(arr.dropFirst().dropLast())
}

let args = CommandLine.arguments
if args.contains("--list") {
  let items = allDevices().compactMap { id -> String? in
    let ch = inputChannels(id)
    guard ch > 0 else { return nil }
    return "{\"uid\": \(jsonString(stringProp(id, kAudioDevicePropertyDeviceUID))), \"name\": \(jsonString(stringProp(id, kAudioObjectPropertyName))), \"channels\": \(ch)}"
  }
  print("[" + items.joined(separator: ", ") + "]")
  exit(0)
}

func arg(_ name: String) -> String? {
  guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
  return args[i + 1]
}
guard let uid = arg("--device"), let chStr = arg("--channel"), let channel = Int(chStr), channel >= 0 else {
  fail("usage: ltc-capture --list | --device <UID> --channel <N>")
}
guard let deviceID = allDevices().first(where: { stringProp($0, kAudioDevicePropertyDeviceUID) == uid }) else {
  fail("audio input not found")
}
let total = inputChannels(deviceID)
guard channel < total else { fail("the input has \(total) channels, channel \(channel + 1) does not exist") }

// Brez dovoljenja za mikrofon macOS vrne samo tišino: raje jasna napaka (dovoljenje ima app, ki je
// zagnal pomočnika). Ob prvem zagonu macOS vpraša.
switch AVCaptureDevice.authorizationStatus(for: .audio) {
case .authorized: break
case .notDetermined:
  let sem = DispatchSemaphore(value: 0)
  var granted = false
  AVCaptureDevice.requestAccess(for: .audio) { ok in granted = ok; sem.signal() }
  sem.wait()
  if !granted { fail("microphone permission was not given: System Settings > Privacy & Security > Microphone") }
default:
  fail("microphone permission is off: System Settings > Privacy & Security > Microphone, allow Resolume Timeline")
}

// Neposredno z naprave (IOProc), ne prek AVAudioEngine: ta je vhod s 3 ali več kanali odprl samo z 2,
// zato vhod 3+ ni delal (izmerjeno 27. 12. 2026), vzorce pa je dajal po 100 ms namesto po ~10 ms.
func nominalRate(_ id: AudioDeviceID) -> Double {
  var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyNominalSampleRate, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var rate: Float64 = 0
  var size = UInt32(MemoryLayout<Float64>.size)
  return AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &rate) == noErr ? rate : 0
}

/// Vzorci enega kanala: naprava da en medpomnilnik na tok (stream), kanali toka so v njem prepleteni.
/// nil = kanala v podatkih ni (nikoli drug kanal namesto izbranega: napačen signal je hujši kot noben).
func samples(_ list: UnsafeMutableAudioBufferListPointer, channel: Int) -> [Float]? {
  var first = 0
  for b in list {
    let n = Int(b.mNumberChannels)
    if channel < first + n {
      guard let raw = b.mData, n > 0 else { return nil }
      let frames = Int(b.mDataByteSize) / (n * MemoryLayout<Float>.size)
      let p = raw.assumingMemoryBound(to: Float.self), c = channel - first
      return (0..<frames).map { p[$0 * n + c] }
    }
    first += n
  }
  return nil
}

func header() {
  let rate = nominalRate(deviceID)
  guard rate > 0 else { fail("could not open the input (no sample rate)") }
  FileHandle.standardError.write("{\"rate\": \(Int(rate)), \"channels\": \(total)}\n".data(using: .utf8)!)
}

signal(SIGPIPE, SIG_DFL)   // stdout zaprt (engine končan): proces se konča
let out = FileHandle.standardOutput
// Pisanje v cev je ločeno od zvoka: engine, ki za hip ne bere, ne sme ustaviti zajema
let audioQueue = DispatchQueue(label: "ltc.audio", qos: .userInteractive)
let writeQueue = DispatchQueue(label: "ltc.write", qos: .userInteractive)
var procID: AudioDeviceIOProcID?
let made = AudioDeviceCreateIOProcIDWithBlock(&procID, deviceID, audioQueue) { _, input, _, _, _ in
  let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
  guard let v = samples(list, channel: channel), !v.isEmpty else { return }
  let data = v.withUnsafeBufferPointer { Data(buffer: $0) }
  writeQueue.async { out.write(data) }
}
guard made == noErr, let proc = procID else { fail("could not open the input (\(made))") }

// Druga frekvenca naprave: nova glava, dekoder začne znova. Odklopljena naprava: napaka takoj
var rateAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyNominalSampleRate, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
AudioObjectAddPropertyListenerBlock(deviceID, &rateAddr, writeQueue) { _, _ in header() }
var aliveAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsAlive, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
AudioObjectAddPropertyListenerBlock(deviceID, &aliveAddr, writeQueue) { _, _ in
  var alive: UInt32 = 0
  var size = UInt32(MemoryLayout<UInt32>.size)
  if AudioObjectGetPropertyData(deviceID, &aliveAddr, 0, nil, &size, &alive) != noErr || alive == 0 { fail("audio input not found (disconnected)") }
}
header()
let started = AudioDeviceStart(deviceID, proc)
guard started == noErr else { fail("could not open the input (\(started))") }

// Konec, ko engine zapre stdin (tudi ob sesutju enginea)
DispatchQueue.global().async {
  while true {
    let d = FileHandle.standardInput.availableData
    if d.isEmpty { exit(0) }
  }
}
RunLoop.main.run()
