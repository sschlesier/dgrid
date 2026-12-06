// Watches a macOS E2E run in background mode: the app under test must never be the frontmost
// application and its windows must never sit above another app's windows.
//
// usage: e2e-focus-watch <app-executable-path>
// Samples until SIGTERM or SIGINT, then prints one JSON line with the counts.
import AppKit
import Darwin

let appPath = CommandLine.arguments[1]

func executablePath(_ pid: pid_t) -> String {
    var buffer = [CChar](repeating: 0, count: 4096)
    return proc_pidpath(pid, &buffer, 4096) > 0 ? String(cString: buffer) : ""
}

var stopRequested = false
let stopSources = [SIGINT, SIGTERM].map { signalNumber -> DispatchSourceSignal in
    signal(signalNumber, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .main)
    source.setEventHandler { stopRequested = true }
    source.resume()
    return source
}

var samples = 0
var windowSamples = 0
var frontmostSamples = 0
var coverSamples = 0
var appPids = Set<pid_t>()

while !stopRequested {
    RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    samples += 1

    if let front = NSWorkspace.shared.frontmostApplication,
        executablePath(front.processIdentifier) == appPath
    {
        frontmostSamples += 1
    }

    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]
    else { continue }

    // The list is ordered front to back, so another app's window found after one of ours is
    // underneath it.
    var ourFrames: [CGRect] = []
    var covering = false
    for window in windows {
        guard let pid = window[kCGWindowOwnerPID as String] as? pid_t,
            let layer = window[kCGWindowLayer as String] as? Int,
            let bounds = window[kCGWindowBounds as String] as? NSDictionary,
            let frame = CGRect(dictionaryRepresentation: bounds)
        else { continue }

        if executablePath(pid) == appPath {
            appPids.insert(pid)
            if frame.height > 100 {
                windowSamples += 1
                ourFrames.append(frame)
            }
        } else if layer >= 0 && ourFrames.contains(where: { $0.intersects(frame) }) {
            covering = true
        }
    }
    if covering { coverSamples += 1 }
}

print(
    "{\"samples\":\(samples),\"appProcesses\":\(appPids.count),\"windowSamples\":\(windowSamples),"
        + "\"frontmostSamples\":\(frontmostSamples),\"coverSamples\":\(coverSamples)}")
