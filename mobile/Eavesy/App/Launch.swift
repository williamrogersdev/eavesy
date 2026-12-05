import Darwin
import Foundation
import os

/// How long the app takes to become usable, written to the log and to
/// Instruments (Points of Interest). The budget is in `docs/plans/mobile.md`.
@MainActor
enum Launch {
    static let signposter = OSSignposter(subsystem: "com.eavesy.mobile", category: .pointsOfInterest)
    private static let log = Logger(subsystem: "com.eavesy.mobile", category: "launch")
    private static var sawFirstScreen = false
    private static var sawLibrary = false

    /// The capture dock is on screen and can be tapped.
    static func firstScreen() {
        guard !sawFirstScreen else { return }
        sawFirstScreen = true
        signposter.emitEvent("first screen")
        report("first screen")
    }

    /// What was kept on this phone has been read from disk and is in the list.
    static func libraryReady() {
        guard !sawLibrary else { return }
        sawLibrary = true
        signposter.emitEvent("library ready")
        report("library ready")
    }

    private static func report(_ what: String) {
        // iOS may start the process long before the user opens the app; time
        // since then says nothing about a launch.
        guard ProcessInfo.processInfo.environment["ActivePrewarm"] != "1", let started = processStart else { return }
        let ms = Int(Date().timeIntervalSince(started) * 1_000)
        log.notice("\(what, privacy: .public) after \(ms) ms")
    }

    /// When the kernel started this process.
    private static let processStart: Date? = {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&name, 4, &info, &size, nil, 0) == 0 else { return nil }
        let at = info.kp_proc.p_starttime
        return Date(timeIntervalSince1970: Double(at.tv_sec) + Double(at.tv_usec) / 1_000_000)
    }()
}
