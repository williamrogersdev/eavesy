# Dictation, playback and library performance

## Delivery and duplicate work

The default stays Polished to preserve account and project styles. Instant uses the Mac transcript with local spellings, snippets and filler cleanup. When the recognizer cannot supply reliable words, the ordinary Instant paste is disarmed and the recording stays in History. Talk to Eavesy and agent answers retain their own routing. Balanced allows 75 ms for project selection and 900 ms for polish. Polished keeps the existing project and 4–8 second writing budgets. These bounds cover individual stages. Recognition, sealing, focus and delivery take additional time.

The Mac streams segments to the history queue before stop. A separate Whisper call can happen when on-device recognition fails to supply a reliable paste. The latter handles a whole microphone clip, silence filtering and a short deadline. History includes segmented audio, retries, speaker information and edits. Reusing arbitrary partial results would drop words or overwrite corrections. Instant skips the extra paste request on that path. Other modes keep the fallback. A future reuse path needs full coverage, final status, matching audio, language and vocabulary, and a live paste target. This change does not disable normal recording sync or assert provider savings.

Measure release-to-delivery with local log field `stop_to_delivery_ms`. On supported Mac text fields `stop_to_visible_ms` reports when the existing paste observer first finds the final words, sampled at 150 ms intervals. It is an upper estimate, not a display-frame timestamp. Unreadable fields have no visibility measurement. No transcript or target information is added to the timing fields. Test each mode on short and long clips, with and without network, and evaluate corrections alongside medians and p95.

## Local library

The launcher requests refreshes in batches of up to 100 previews while interactive pages stay at 50. Five hundred loaded items take five native requests. Local pin and favorite flags survive transcript replacement. Only the unfiltered library puts pins first. Search and agent results keep their previous order.

The reader uses the saved segment markers or local phrase times. The local file `.eavesy-offsets.json` contains a transcript digest and pairs of milliseconds and UTF-16 offsets. A mismatched digest or revision disables these jumps. Plain text remains playable without fabricated timestamps. Original text, when available, comes from `transcript.raw.md`. Use **Keep player in history** to browse without stopping playback. Back cancels pending playback.

Run the launcher Vite server and `node desktop/bench/check-reader.mjs` with Playwright Chromium installed. The test uses the development mock and generated silent audio. Set CHROMIUM_PATH to choose a local Chromium executable.

## Measurements

Mac arm64, Node 26.15.0, Bun 1.4.5. Medians of nine fresh processes per command after one warm-up, rotating order, 1,000 synthetic meeting folders with one 20,400-byte transcript, empty notes, summary and media file per folder. Timings include startup and warm filesystem caches. All JSON outputs matched the 0.20.1 Node bundle.

| Command | 0.20.1 Node | Updated Node | Updated Bun | Updated standalone |
| --- | ---: | ---: | ---: | ---: |
| recent | 120.0 ms | 88.1 ms | 36.9 ms | 29.4 ms |
| search absent | 159.6 ms | 152.3 ms | 104.3 ms | 99.1 ms |
| search example sentence | 333.2 ms | 285.2 ms | 192.9 ms | 181.5 ms |

These are CLI timings. Persistent MCP sessions pay startup once and share the folder scan and ranking code. The standalone build embeds Bun and cached bytecode. Stable 1.4.5 did not have `bun compile`. In a second experiment with the official 1.4.5-canary.20261212.1 package isolated from the project, compare `bun compile src/bin.ts --outfile dist/eavesy-aot` with the same command plus `--no-aot`. Native AoT reduced binary size from 138,751,090 to 56,603,906 bytes. With the same nine-run method, startup fell from 13.7 to 10.7 ms, recent from 54.6 to 54.3 ms, missing-term search from 180.4 to 155.6 ms and frequent two-term search from 306.1 to 256.9 ms. JSON matched Node across the sample. Stable bytecode launched in 8.4 ms on that run. Compare within each experiment because host load varied. Keep the portable Node CLI and the stable bytecode option until the AoT compiler reaches stable and passes more workloads. No desktop CPU or memory improvement is inferred.

After a web build, run `bun run typecheck:edits` from the root with no other build in progress. All three commands rejected an invalid assignment, then accepted the corrected source. For five warm edits of a leaf file, the median was 105 ms for tsrs, 259 ms for Bun with -i, and 1,221 ms for tsc. Keep tsrs as default. The optional `bun run typecheck:incremental` exercises Bun's accepted -i invocation. Its help did not document cache semantics, so these timings alone do not prove incremental cache reuse.
