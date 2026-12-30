import AVFoundation
import CoreMedia
import Foundation

extension AudioRecorder {

    static let mixFormat: AVAudioFormat = {
        var asbd = AudioStreamBasicDescription(
            mSampleRate: 48_000,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 4,
            mFramesPerPacket: 1,
            mBytesPerFrame: 4,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 32,
            mReserved: 0)
        return AVAudioFormat(streamDescription: &asbd)!
    }()

    func appendMixed(systemBuffer: CMSampleBuffer) {
        guard let sysPCM = Self.toFloatBuffer(systemBuffer), let sysCh = sysPCM.floatChannelData else {
            appendAudio(archive: systemBuffer, tracks: [(.system, systemBuffer, [])])
            return
        }
        let sysCount = Int(sysPCM.frameLength)
        let system = Array(UnsafeBufferPointer(start: sysCh[0], count: sysCount))

        let mic = echo.process(reference: system, mic: takeMicSamples(sysCount))
        let chunk = splitChunk(system: systemDelay.push(system), mic: mic)

        let pts = CMSampleBufferGetPresentationTimeStamp(systemBuffer)
        guard let mixBuffer = Self.sampleBuffer(chunk.mix, pts: pts) else {
            appendAudio(archive: systemBuffer, tracks: [(.system, systemBuffer, system)])
            return
        }
        var tracks: [(Track, CMSampleBuffer, [Float])] = []
        if let mic = Self.sampleBuffer(chunk.mic, pts: pts) { tracks.append((.mic, mic, chunk.mic)) }
        if let sys = Self.sampleBuffer(chunk.system, pts: pts) { tracks.append((.system, sys, chunk.system)) }
        appendAudio(archive: mixBuffer, tracks: tracks)
    }

    static func sampleBuffer(_ samples: [Float], pts: CMTime) -> CMSampleBuffer? {
        guard !samples.isEmpty,
            let pcm = AVAudioPCMBuffer(pcmFormat: mixFormat, frameCapacity: AVAudioFrameCount(samples.count)),
            let ch = pcm.floatChannelData
        else { return nil }
        pcm.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { src in
            ch[0].update(from: src.baseAddress!, count: samples.count)
        }
        return toCMSampleBuffer(pcm, pts: pts)
    }

    static func toFloatBuffer(_ sampleBuffer: CMSampleBuffer) -> AVAudioPCMBuffer? {
        guard let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer) else {
            return nil
        }
        let srcFormat = AVAudioFormat(cmAudioFormatDescription: fmtDesc)

        let frameCount = CMSampleBufferGetNumSamples(sampleBuffer)
        guard frameCount > 0,
            let srcBuffer = AVAudioPCMBuffer(
                pcmFormat: srcFormat, frameCapacity: AVAudioFrameCount(frameCount))
        else { return nil }
        srcBuffer.frameLength = AVAudioFrameCount(frameCount)

        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer, at: 0, frameCount: Int32(frameCount),
            into: srcBuffer.mutableAudioBufferList)
        guard status == noErr else { return nil }
        return toMixFormat(oneChannel(srcBuffer) ?? srcBuffer)
    }

    /// The average of a buffer's channels. AVAudioConverter only mixes channels it knows
    /// the place of (left, right): from an audio interface or a virtual mic, whose channels
    /// are only numbered, it gives silence. Nil when there's nothing to mix, or the samples
    /// aren't plain ones.
    static func oneChannel(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let channels = Int(buffer.format.channelCount)
        guard channels > 1,
            let format = AVAudioFormat(
                commonFormat: .pcmFormatFloat32, sampleRate: buffer.format.sampleRate, channels: 1, interleaved: false),
            let mono = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: buffer.frameLength),
            let out = mono.floatChannelData?[0]
        else { return nil }
        let frames = Int(buffer.frameLength)
        let stride = buffer.stride
        mono.frameLength = buffer.frameLength
        out.update(repeating: 0, count: frames)

        func add<Sample>(_ data: UnsafePointer<UnsafeMutablePointer<Sample>>, _ value: (Sample) -> Float) {
            for channel in 0..<channels {
                let samples = data[channel]
                for frame in 0..<frames { out[frame] += value(samples[frame * stride]) / Float(channels) }
            }
        }
        if let data = buffer.floatChannelData {
            add(data) { $0 }
        } else if let data = buffer.int16ChannelData {
            add(data) { Float($0) / 32_768 }
        } else if let data = buffer.int32ChannelData {
            add(data) { Float($0) / 2_147_483_648 }
        } else {
            return nil
        }
        return mono
    }

    private static func toMixFormat(_ srcBuffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let srcFormat = srcBuffer.format
        if srcFormat.sampleRate == mixFormat.sampleRate
            && srcFormat.channelCount == 1
            && srcFormat.commonFormat == .pcmFormatFloat32
        {
            return srcBuffer
        }

        guard let converter = AVAudioConverter(from: srcFormat, to: mixFormat) else {
            return nil
        }
        let ratio = mixFormat.sampleRate / srcFormat.sampleRate
        let outCapacity = AVAudioFrameCount(Double(srcBuffer.frameLength) * ratio + 1)
        guard
            let outBuffer = AVAudioPCMBuffer(
                pcmFormat: mixFormat, frameCapacity: outCapacity)
        else { return nil }

        var fed = false
        var convError: NSError?
        let inputBlock: AVAudioConverterInputBlock = { _, outStatus in
            if fed {
                outStatus.pointee = .noDataNow
                return nil
            }
            fed = true
            outStatus.pointee = .haveData
            return srcBuffer
        }
        let outStatus = converter.convert(
            to: outBuffer, error: &convError, withInputFrom: inputBlock)
        guard outStatus != .error, convError == nil else { return nil }
        return outBuffer
    }

    /// `format` describes `pcm` where the caller already has it, with any
    /// channel layout; otherwise one is made from the buffer.
    static func toCMSampleBuffer(
        _ pcm: AVAudioPCMBuffer, pts: CMTime, format: CMAudioFormatDescription? = nil
    ) -> CMSampleBuffer? {
        var asbd = pcm.format.streamDescription.pointee

        var formatDesc = format
        guard
            formatDesc != nil || CMAudioFormatDescriptionCreate(
                allocator: kCFAllocatorDefault, asbd: &asbd, layoutSize: 0, layout: nil,
                magicCookieSize: 0, magicCookie: nil, extensions: nil,
                formatDescriptionOut: &formatDesc) == noErr,
            let formatDesc
        else { return nil }

        let frameCount = Int(pcm.frameLength)
        var sampleBuffer: CMSampleBuffer?
        var timing = CMSampleTimingInfo(
            duration: CMTime(value: 1, timescale: CMTimeScale(asbd.mSampleRate)),
            presentationTimeStamp: pts,
            decodeTimeStamp: .invalid)

        guard
            CMSampleBufferCreate(
                allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
                makeDataReadyCallback: nil, refcon: nil, formatDescription: formatDesc,
                sampleCount: frameCount, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
                sampleSizeEntryCount: 0, sampleSizeArray: nil, sampleBufferOut: &sampleBuffer)
                == noErr,
            let sampleBuffer
        else { return nil }

        guard
            CMSampleBufferSetDataBufferFromAudioBufferList(
                sampleBuffer, blockBufferAllocator: kCFAllocatorDefault,
                blockBufferMemoryAllocator: kCFAllocatorDefault,
                flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
                bufferList: pcm.audioBufferList) == noErr
        else { return nil }

        return sampleBuffer
    }
}
