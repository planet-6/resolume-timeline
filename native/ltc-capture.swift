// ltc-capture: bere en vhodni kanal zvočne kartice prek CoreAudio za LTC dekoder v enginu.
// Chromium (getUserMedia) odpre največ 2 kanala; tu je na voljo vsak vhod kartice.
//
//   ltc-capture --list
//       JSON na stdout: [{"uid": "...", "name": "...", "channels": 8}, ...] (samo naprave z vhodi)
//   ltc-capture --device <UID> --channel <N, od 0>
//       stderr, prva vrstica: {"rate": 48000, "channels": 8}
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
guard var deviceID = allDevices().first(where: { stringProp($0, kAudioDevicePropertyDeviceUID) == uid }) else {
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

let engine = AVAudioEngine()
let input = engine.inputNode
guard let unit = input.audioUnit else { fail("no input unit") }
let status = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &deviceID, UInt32(MemoryLayout<AudioDeviceID>.size))
guard status == noErr else { fail("could not open the input (\(status))") }
engine.prepare()   // šele po tem format vhoda velja za izbrano napravo
let format = input.inputFormat(forBus: 0)
guard format.channelCount > 0 else { fail("the input gives no channels (microphone permission?)") }
// Nikoli drug kanal namesto izbranega (napačen signal je huje kot noben)
guard channel < Int(format.channelCount) else { fail("the input gives \(format.channelCount) channels, channel \(channel + 1) is not there") }
let use = channel
FileHandle.standardError.write("{\"rate\": \(Int(format.sampleRate)), \"channels\": \(format.channelCount)}\n".data(using: .utf8)!)

signal(SIGPIPE, SIG_DFL)   // stdout zaprt (engine končan): proces se konča
let out = FileHandle.standardOutput
input.installTap(onBus: 0, bufferSize: 512, format: format) { buffer, _ in
  guard let data = buffer.floatChannelData else { return }
  let n = Int(buffer.frameLength)
  out.write(Data(bytes: data[use], count: n * MemoryLayout<Float>.size))
}
do { try engine.start() } catch { fail("could not start capture: \(error.localizedDescription)") }

// Konec, ko engine zapre stdin (tudi ob sesutju enginea)
DispatchQueue.global().async {
  while true {
    let d = FileHandle.standardInput.availableData
    if d.isEmpty { exit(0) }
  }
}
RunLoop.main.run()
