@available(macOS 26, *)
extension AnalyzerEngine {
  // Synthetic test only. No requests for audio hardware or language downloads.
  static func forBenchmark(preview: Bool) async throws -> AnalyzerEngine {
    guard SpeechTranscriber.isAvailable,
      let locale = await SpeechTranscriber.supportedLocale(
        equivalentTo: Locale(identifier: "en-US"))
    else { throw CaptionUnavailable(reason: "unavailable") }
    let trans = Array(transcribers(locale: locale).prefix(preview ? 2 : 1))
    guard await AssetInventory.status(forModules: trans) == .installed,
      let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: trans)
    else { throw CaptionUnavailable(reason: "English asset missing") }
    return AnalyzerEngine(
      transcriber: trans[0], previewer: trans.dropFirst().first, speller: nil, vocabulary: [],
      spell: true, format: format)
  }
}
