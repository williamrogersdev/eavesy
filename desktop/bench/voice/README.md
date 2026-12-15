# Eavesy Bench · Voice

Use a Mac with Apple silicon, the Samantha system voice, Python 3.12 and the
[desktop build prerequisites](../../../CONTRIBUTING.md). The runner synthesizes
the English examples in cases.json. It never scans personal recordings, logs
or dictionaries. Downloads from Hugging Face are needed on the first run.

## Reproduce

From this directory, after building the desktop sidecar and launcher:

```sh
uv venv --python 3.12 out/env
source out/env/bin/activate
uv pip install -r requirements.txt
(cd ../../src-tauri && cargo test --locked export_voice_bench -- --ignored)
for engine in raw desktop whisper parakeet qwen; do
  python bench.py "$engine" > "out/$engine.json"
done
python train.py
python bench.py qwen --adapter out/refine-v2 > out/refine-v2.json
```

The base model is [Qwen3 0.6B MLX 4-bit](https://huggingface.co/mlx-community/Qwen3-0.6B-4bit).
The adapter is an experiment. Training uses generated examples with exact
benchmark inputs excluded. The benchmark informs training design, so it is a
development set. Check generalization on independent examples before release.
Do not use customer recordings for training without explicit consent.

## Read the scores

* Speech recognition compares the same synthetic utterances to their spoken
  scripts. Word error rate lowercases and counts Unicode word tokens. Digits
  and spoken numbers can differ. Timings include file decoding and model
  inference after one warm-up, excluding synthesis and initial model load.
* Text cleanup compares the raw script to a target sentence. Exact match
  counts capitalization, punctuation and every identifier. Inspect individual
  outputs too. A small wording change can reverse a request. The desktop
  baseline uses the Rust filler filter, spoken day corrections and Clean
  formatter without user spellings or snippets. Its first sample includes
  regex initialization. No benchmark invokes a paste.
* To check the 500 ms target on a supported Mac, choose Clean and dictate
  into an accessible text field with the shortcut held for up to five seconds.
  Use `../../scripts/dictation-scorecard.sh --since YYYY-MM-DDTHH:MM:SS`
  with the UTC start of an isolated run. Record both the number of delivery
  finishes and the number of field observations. Only observations count in
  the under-500 ms fraction. The app checks for matching text every 150 ms,
  so this measures when it detected the words, not the first painted frame.
  A missing observation has unknown latency. The counts are independent and
  can cross log boundaries. Older builds, tap toggles and releases while
  the microphone is still opening do not qualify and are excluded
  from the Clean subset. Model inference and delivery worker time alone
  cannot establish the full interval.

Keep generated data and weights under ignored `out/`. Compare the adapter
against the desktop baseline on negation, self-corrections, technical tokens,
names, amounts and multi-sentence constraints. Any observed intent reversal
blocks automatic application. Review licensing, held-out results and resource
costs before publishing an adapter. Preserve raw text for recovery.

## Results on December 14, 2026

The first 24 sentences were used for development. The other 24 in
`holdout.json` were excluded from the v2 adapter training data. The same single synthetic voice
was used for both recognition engines on the development set. This small
English sample does not represent accents, background noise or live capture.

The raw adapter and base model were evaluated before inspecting the holdout outputs.
The desktop formatter and guard were revised after seeing them. Their scores
are regression results on known examples.

| Local recognition | Word error rate | Median | p90 |
| --- | ---: | ---: | ---: |
| Whisper tiny.en MLX | 16.06% | 43 ms | 68 ms |
| Parakeet TDT 0.6B v3 MLX | 9.49% | 56 ms | 75 ms |

| Model before inspecting the holdout | Development exact | Holdout exact | Holdout median | Holdout p90 |
| --- | ---: | ---: | ---: | ---: |
| Qwen3 0.6B 4-bit | 3/24 | 3/24 | 39 ms | 50 ms |
| Refine v2 adapter | 24/24 | 20/24 | 50 ms | 68 ms |

The rules below were tuned after reviewing these examples. The input is the
written script, before speech recognition can introduce errors. These counts
track regressions only. Do not compare them to unseen model performance.

| Tuned formatter | Development exact | Known regression cases | Regression median | Regression p90 |
| --- | ---: | ---: | ---: | ---: |
| Desktop Clean with day changes | 22/24 | 24/24 | <1 ms | <1 ms |
| Refine with local fallback | 22/24 | 24/24 | — | — |

Refine v2 uses 2,048 synthetic training pairs with 48 additional validation
pairs. The adapter produced an unrelated sentence, lost two initial clauses
and retained a canceled room count on the holdout set. The conservative
guard rejects those edits. The updated desktop formatter resolves repeated booking units. Review
quantities before sending, especially if the two units differ.
Adding the guarded adapter did not improve the tuned formatter on these cases. The app
therefore keeps its local rule-based path and does not download weights.

Run these checks after the commands above:

```sh
python bench.py desktop --holdout > out/desktop-test.json
python bench.py qwen --holdout > out/base-test.json
python bench.py qwen --adapter out/refine-v2 --holdout > out/refine-test.json
python -m unittest test_guard
python report.py
```

The preview scripts use a temporary loopback Vite server on port 15748 and
Playwright Chromium. Check the port is free first or set VOICE_PREVIEW_PORT. Run `node review.mjs` to
exercise settings and reference selection. Run `node demo.mjs` with ffmpeg
available to render the 30-second replay to `out/demo/voice.mp4`.
Set CHROMIUM_BIN and FFMPEG for alternate executable locations.
See [Studio](studio/) for the actual project files, the role of synthetic
speech and the desktop and mobile checks.

## Apple speech finalization on a physical Mac

Run `python native/run.py` from this directory with Xcode, macOS 26 or
later and the US English speech model already installed. The runner builds
an isolated copy of SwiftAudio and adds a test-only factory. It feeds the
24 holdout scripts as Samantha audio in real time, using 20 ms buffers of
48 kHz mono audio and the preview and accurate transcribers. It uses no
personal vocabulary, microphone, live clipboard or customer recordings.
Read individual results in `out/native.json`.

[Sample results](native/sample.json) come from the 0.24.0 speech code on
Apple silicon with macOS 27.2.1. The clip IDs index holdout.json from zero.
Each sample's `text` is the joined recognition result. The second field in
the corresponding holdout row is the target. Run
`cargo test --locked replay_native_speech_sample` in desktop/src-tauri to
check the two exact counts and replay all stored speech inputs. The original
outputs are frozen snapshots, and the current Clean outputs are recomputed.
All 24 clips (1.51 to 3.50 seconds) finished without a reported drop, timeout
or engine failure. The median finalization time was 42 ms, p90 was 59 ms
and the maximum was 118 ms. The clock starts at the call to LiveCaptions.finish
after feeding the final buffer. The measurement includes draining results
and excludes key handling, microphone shutdown, formatting and delivery.
It cannot establish a 500 ms shortcut-to-visible-text time.

For each joined final transcript, we applied the same formatter as the
desktop benchmark above. The original 0.24.0 formatter (`previous`) matched
9 of the 24 edited targets exactly. With the new sentence boundary and
quantity rules (`clean`), 12 matched. Two more corrections kept the right
numbers in digits where the targets used words. The speech engine also
misheard identifiers and changed punctuation. These are regression figures
on a single synthetic voice. The application may deliver partial results
before finalization, so actual pasted text can differ.

## Paired corrections and preservation

Each of 24 synthetic corrections has a related sentence that should retain
its wording. For example, “Delete the recording. Actually, no. Keep it.”
should yield “Keep the recording.” A report of what somebody said must
remain a report. A trailing condition or a different unit can also change
the meaning. The formatter leaves those requests intact.

Run `cargo test --locked replay_paired_corrections` from `desktop/src-tauri`.
The test replays 144 inputs without audio devices or model downloads.
Each row of `paired.json` contains the source script, target, category,
Parakeet TDT 0.6B v3 transcript, Whisper tiny.en transcript and the two
expected formatter outputs in that order. Both engines heard the same
scripts read by macOS Samantha. These are tuned regression cases.

| Input | Corrections matching script target | Controls with wording preserved |
| --- | ---: | ---: |
| Script | 24/24 | 24/24 |
| Parakeet | 22/24 | 24/24 |
| Whisper | 16/24 | 24/24 |

The control comparison uses the words received by Clean. Recognition errors
can still change the original meaning. Both engines missed two opening verbs,
so Clean preserved those transcripts. Whisper also used digits in six
corrections whose targets spelled out the number. Those six count as exact
match failures. Check the final text before acting on a quantity.
