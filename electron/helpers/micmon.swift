// micmon — prints "on" / "off" (one line, flushed) whenever any REAL input
// device (built-in / USB / Bluetooth mic — aggregate & virtual devices are
// ignored) starts or stops being used by some process on this Mac.
//
// This is how Granola detects a call: a meeting app opening the microphone is
// the one signal that fires for Zoom, Teams, Meet, FaceTime, Slack huddles,
// WhatsApp, Discord, Webex… regardless of window titles, and it needs NO
// permission (kAudioDevicePropertyDeviceIsRunningSomewhere is a public,
// unrestricted CoreAudio property). electron/main.cjs spawns this and floats
// the "Call detected" prompt on "on".
//
// Exits when stdin closes (the parent Electron process died), so it can never
// outlive the app. Build: scripts/build-micmon.sh → electron/bin/micmon
import Foundation
import CoreAudio
import CoreGraphics

func prop(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func u32(_ id: AudioObjectID, _ addr: inout AudioObjectPropertyAddress) -> UInt32? {
  var v: UInt32 = 0
  var size = UInt32(MemoryLayout<UInt32>.size)
  return AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &v) == noErr ? v : nil
}

func inputDevices() -> [AudioObjectID] {
  var addr = prop(kAudioHardwarePropertyDevices)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return [] }
  return ids.filter { id in
    // Has at least one input stream?
    var streams = prop(kAudioDevicePropertyStreams, kAudioDevicePropertyScopeInput)
    var ssize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &streams, 0, nil, &ssize) == noErr, ssize > 0 else { return false }
    // Skip aggregate/virtual devices (BlackHole, Krisp, Loopback…) — they can
    // sit "running" all day and would pin the signal on.
    var tt = prop(kAudioDevicePropertyTransportType)
    if let t = u32(id, &tt), t == kAudioDeviceTransportTypeAggregate || t == kAudioDeviceTransportTypeVirtual { return false }
    return true
  }
}

func anyMicRunning() -> Bool {
  for id in inputDevices() {
    var addr = prop(kAudioDevicePropertyDeviceIsRunningSomewhere)
    if let v = u32(id, &addr), v != 0 { return true }
  }
  return false
}

// Parent gone → stdin EOF → exit. Never outlive Electron.
Thread.detachNewThread {
  while readLine() != nil {}
  exit(0)
}

// --- Call-window bounds (for docking the coaching HUD next to the call) --------
// CGWindowListCopyWindowInfo returns on-screen window bounds + owner/name in the
// same global point coordinate space Electron uses, WITHOUT any extra permission
// (window NAMES need Screen Recording, which the app already has; bounds+owner do
// not). We find the largest normal window belonging to a call app (native owner
// match) or whose title reads like a call (browser tabs), and emit its rect.
func isCallOwner(_ o: String) -> Bool {
  let n = o.lowercased()
  return n.contains("zoom") || n.contains("microsoft teams") || n.contains("webex") || n.contains("facetime") || n.contains("google meet")
}
func isCallName(_ raw: String) -> Bool {
  let n = raw.lowercased()
  if n.isEmpty { return false }
  if n.contains("poyse") { return false }
  if n.hasPrefix("zoom meeting") || n.hasPrefix("zoom webinar") { return true }
  if n.contains("google meet") { return false }               // the landing tab, not a call
  if n.range(of: "meet\\s*[–—-]\\s", options: .regularExpression) != nil { return true }
  if n.contains("microsoft teams") { return true }
  return false
}
func callWindowRect() -> CGRect? {
  let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return nil }
  var best: CGRect? = nil
  var bestArea: CGFloat = 0
  for w in list {
    guard let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0 else { continue }
    let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
    let name = (w[kCGWindowName as String] as? String) ?? ""
    if owner.lowercased().contains("poyse") { continue }
    if !(isCallOwner(owner) || isCallName(name)) { continue }
    guard let b = w[kCGWindowBounds as String] as? [String: Any],
          let x = (b["X"] as? NSNumber)?.doubleValue,
          let y = (b["Y"] as? NSNumber)?.doubleValue,
          let ww = (b["Width"] as? NSNumber)?.doubleValue,
          let hh = (b["Height"] as? NSNumber)?.doubleValue else { continue }
    if ww < 240 || hh < 160 { continue }   // skip Zoom's tiny floating panel etc.
    let area = CGFloat(ww * hh)
    if area > bestArea { bestArea = area; best = CGRect(x: x, y: y, width: ww, height: hh) }
  }
  return best
}

var last: Bool? = nil
var lastRect: CGRect? = nil
func near(_ a: CGFloat, _ b: CGFloat) -> Bool { abs(a - b) < 8 }
while true {
  let now = anyMicRunning()
  if now != last {
    last = now
    print(now ? "on" : "off")
    fflush(stdout)
  }
  // Emit the call-window rect when it appears/moves so the app can dock the HUD.
  if let r = callWindowRect() {
    if lastRect == nil || !(near(r.origin.x, lastRect!.origin.x) && near(r.origin.y, lastRect!.origin.y) && near(r.width, lastRect!.width) && near(r.height, lastRect!.height)) {
      lastRect = r
      print("rect \(Int(r.origin.x)) \(Int(r.origin.y)) \(Int(r.width)) \(Int(r.height))")
      fflush(stdout)
    }
  } else if lastRect != nil {
    lastRect = nil
    print("rect none")
    fflush(stdout)
  }
  Thread.sleep(forTimeInterval: 2.0)
}
