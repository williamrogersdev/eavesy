import Foundation

enum Track: String, CaseIterable {
    case mic
    case system
}

struct SplitChunk {
    let mix: [Float]
    let mic: [Float]
    let system: [Float]
}

func splitChunk(system: [Float], mic: [Float]) -> SplitChunk {
    let count = system.count
    var micTrack = Array(mic.prefix(count))
    if micTrack.count < count {
        micTrack.append(contentsOf: repeatElement(0, count: count - micTrack.count))
    }
    var mix = [Float](repeating: 0, count: count)
    for i in 0..<count {
        mix[i] = min(max(system[i] + micTrack[i], -1), 1)
    }
    return SplitChunk(mix: mix, mic: micTrack, system: system)
}

struct SamplePower {
    private var squares = 0.0
    private(set) var count = 0

    mutating func add(_ value: Double) {
        guard value.isFinite else { return }
        squares += value * value
        count += 1
    }

    var rms: Double {
        count == 0 ? 0 : (squares / Double(count)).squareRoot()
    }
}

struct TrackLevel {
    static let frameSamples = 1_440
    /// RMS above which a 30ms frame counts as active (about -48 dBFS). The
    /// server skips tracks with too little active time, so this sits below
    /// quiet speech on a built-in mic at arm's length, not just a headset.
    static let activeThreshold = 0.004

    private(set) var peakRms = 0.0
    private var activeSamples: Int64 = 0
    private var partial: [Float] = []

    var activeMs: Int64 { activeSamples / 48 }

    mutating func observe(_ samples: [Float]) {
        partial.append(contentsOf: samples)
        var offset = 0
        while partial.count - offset >= Self.frameSamples {
            var power = SamplePower()
            for i in offset..<(offset + Self.frameSamples) {
                power.add(Double(partial[i]))
            }
            let rms = power.rms
            // A peak needs at least one millisecond of usable signal at 48 kHz.
            if power.count >= 48 { peakRms = max(peakRms, rms) }
            // Count only usable audio in an active frame (48 samples per ms).
            if rms >= Self.activeThreshold { activeSamples += Int64(power.count) }
            offset += Self.frameSamples
        }
        if offset > 0 { partial.removeFirst(offset) }
    }
}
