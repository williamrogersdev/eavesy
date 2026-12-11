import CoreGraphics
import Foundation

enum EventEmitter {
    private static let lock = NSLock()

    /// One protocol line: sorted-key JSON and a newline.
    static func line(_ object: [String: Any]) -> Data? {
        // Foundation can raise an Objective-C exception for NaN, bypassing try?.
        guard
            JSONSerialization.isValidJSONObject(object),
            var data = try? JSONSerialization.data(
                withJSONObject: object, options: [.sortedKeys])
        else { return nil }
        data.append(0x0A)
        return data
    }

    static func emit(_ object: [String: Any]) {
        guard let line = line(object) else { return }
        lock.lock()
        defer { lock.unlock() }
        FileHandle.standardOutput.write(line)
    }

    /// The first audio buffer arrived, `firstBufferMs` after the capture was
    /// asked for (see `StartClock`); its audio begins `audioFromMs` after.
    static func ready(firstBufferMs: Int64? = nil, audioFromMs: Int64? = nil) {
        captureIsLive = true
        liveAtLock.lock()
        if liveAt == nil { liveAt = Date() }
        liveAtLock.unlock()
        var event: [String: Any] = ["event": "ready"]
        if let firstBufferMs { event["firstBufferMs"] = firstBufferMs }
        if let audioFromMs { event["audioFromMs"] = audioFromMs }
        emit(event)
    }

    /// The screen video's first frame: when it was, and the display it shows,
    /// in global points with the origin at the top left of the main display.
    static func videoStart(epochMs: Int64, display: CGRect) {
        emit([
            "event": "video_start", "epochMs": epochMs,
            "displayX": display.minX, "displayY": display.minY,
            "displayWidth": display.width, "displayHeight": display.height,
        ])
    }

    static func warning(_ message: String) {
        emit(["event": "warning", "message": message])
    }

    static func meterValue(_ rms: Double) -> Double {
        rms.isFinite ? min(max(rms, 0.0), 1.0) : 0
    }

    static func level(_ rms: Double) {
        emit(["event": "level", "rms": meterValue(rms)])
    }

    static func error(_ message: String) {
        emit(["event": "error", "message": message])
    }

    /// A single segment could not be written. The capture and the archive carry on,
    /// so this must not be reported as `error`, which the host treats as fatal.
    static func segmentError(_ message: String) {
        emit(["event": "segment_error", "message": message])
    }

    static func segment(
        path: String, index: Int, track: String, startMs: Int64, durationMs: Int64,
        bytes: Int64, peakRms: Double, activeMs: Int64
    ) {
        let manifest: [String: Any] = [
            "path": path,
            "index": index,
            "track": track,
            "startMs": startMs,
            "durationMs": durationMs,
            "bytes": bytes,
            "peakRms": peakRms,
            "activeMs": activeMs,
        ]
        emit(segmentEvent(manifest, sidecar: URL(fileURLWithPath: path + ".json"),
            report: segmentError))
    }

    /// The host indexes the finished audio from the event. The sidecar is
    /// for recovery, so even a failed write must leave the live event intact.
    static func segmentEvent(_ manifest: [String: Any], sidecar: URL,
        report: (String) -> Void) -> [String: Any] {
        var event = manifest
        event["event"] = "segment"
        do {
            guard let data = line(manifest) else { throw CocoaError(.fileWriteUnknown) }
            try data.write(to: sidecar, options: .atomic)
        } catch {
            report("Could not save segment metadata: \(error.localizedDescription)")
            event["sidecarMissing"] = true
        }
        return event
    }

    static func done(path: String, durationSec: Double) {
        emit(["event": "done", "path": path, "durationSec": durationSec])
    }

    static func permissions(
        mic: Bool, micAsked: Bool, screen: Bool, speech: Bool, micStatus: String, speechStatus: String
    ) {
        emit([
            "event": "permissions", "mic": mic, "micAsked": micAsked, "screen": screen, "speech": speech,
            "micStatus": micStatus, "speechStatus": speechStatus,
        ])
    }

    static func snapshot(
        capturedAtMs: Int64,
        appName: String,
        bundleId: String?,
        windowTitle: String?,
        url: String?,
        selectedText: String?,
        axText: String?,
        screenshotPath: String?,
        width: Int?,
        height: Int?,
        redacted: Bool,
        screenPermission: Bool,
        accessibilityPermission: Bool
    ) {
        var payload: [String: Any] = [
            "event": "snapshot",
            "capturedAtMs": capturedAtMs,
            "appName": appName,
            "redacted": redacted,
            "permissions": [
                "screen": screenPermission,
                "accessibility": accessibilityPermission,
            ],
        ]
        if let bundleId { payload["bundleId"] = bundleId }
        if let windowTitle { payload["windowTitle"] = windowTitle }
        if let url { payload["url"] = url }
        if let selectedText { payload["selectedText"] = selectedText }
        if let axText { payload["axText"] = axText }
        if let screenshotPath { payload["screenshotPath"] = screenshotPath }
        if let width { payload["width"] = width }
        if let height { payload["height"] = height }
        emit(payload)
    }
}

var captureIsLive = false
private let liveAtLock = NSLock()
private var liveAt: Date?
/// When the first audio arrived: the zero Snapshots count their offsets from.
/// Set on the audio thread, read on the snapshot queue.
var captureLiveAt: Date? {
    liveAtLock.lock()
    defer { liveAtLock.unlock() }
    return liveAt
}
var salvageAndExit: (() -> Void)?

func fail(_ message: String) -> Never {
    if captureIsLive, let salvage = salvageAndExit {
        EventEmitter.warning(message)
        DispatchQueue.global().asyncAfter(deadline: .now() + 15) { exit(1) }
        if Thread.isMainThread {
            salvage()
            while true { RunLoop.main.run(until: Date().addingTimeInterval(1)) }
        }
        DispatchQueue.main.async { salvage() }
        while true { sleep(1) }
    }
    EventEmitter.error(message)
    fflush(stdout)
    exit(1)
}
