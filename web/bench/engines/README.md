# Transcription engine comparison

Runs the same recordings through Whisper (what Eavesy uses), ElevenLabs
Scribe v3 and NVIDIA Nemotron 3.5 Transcribe, and scores each against a
reference transcript. It
answers "would switching engines make transcripts better?" with numbers
from our own kind of audio, not the vendor's leaderboard.

| Engine | How it runs here |
|---|---|
| `whisper` | The production call (`WorkersAiSegmentTranscriber`, Whisper Large v3 Turbo on Workers AI) on 4-minute pieces, as the app uploads them, with the production hallucination filter. |
| `whisper?…` | The production call with settings changed, to try an idea: `whisper?vad_filter=false&piece=60` turns the voice filter off and sends one-minute pieces. Any Workers AI input field works; `null` leaves it out. |
| `nova` | Deepgram Nova-3 on Workers AI, the model that already labels speakers, on the same 4-minute pieces and with the same filter. $0.31 an hour of audio; keeps nothing. It is not sent `terms.txt`. |
| `scribe` | ElevenLabs Scribe v3 through `ElevenLabsSegmentTranscriber`, on the same 4-minute pieces and with the same filter. Compare this one with `whisper`. Needs `ELEVENLABS_API_KEY`; $0.20 an hour of audio, $0.25 with key terms, which it always sends. |
| `scribe-whole` | The same model on the whole file at once with speaker labels, as a one-file recording could use it. |
| `nemotron` | `nvidia/NVIDIA-Nemotron-3.5-Transcribe-30B-A4B` through any OpenAI-compatible chat completions server, whole file at once (it takes up to an hour), with the model card's speaker-tag prompt. |
| `nemotron-deepinfra` | The same model on DeepInfra's own inference endpoint ($0.002 a minute), which takes the audio as a form upload and the speaker-tag prompt as `initial_prompt`. Needs `DEEPINFRA_API_KEY`. |

## Recordings

- **Scripted calls**: the two-track bench's scenarios (`bun bench/generate.ts`),
  mic and computer audio mixed into one file, as a single-mic room or the
  meeting bot hears them. Synthetic `say` voices, so treat them as a smoke
  test, not a verdict.
- **Public**: `bun bench/engines/public.ts <folder>` fetches recordings that
  come with human transcripts: ten minutes each of four AMI meetings, from the
  headsets and from one microphone across the room, and of FLEURS read
  sentences in English, Spanish, French, German and Portuguese. Pass the
  folder as `--cases`. The **Speech model bench** workflow does both on
  GitHub, so nobody's own recordings or keys are needed:
  `gh workflow run speech-bench.yml`.
- **Your own**: `--cases <folder>` with one folder per recording holding
  `audio.*` (anything `afconvert` or `ffmpeg` reads), `reference.txt`, and
  optionally `terms.txt` (vocabulary, one per line, sent to every engine) and
  `language.txt` (`es`; otherwise `--language`).
  Write `reference.txt` by hand: a model's transcript is not ground truth.
  Put `Name: words` on every line to score speakers too. Keep this folder,
  its audio and the saved responses out of Git.

## Running it

```bash
cd web
bun bench/generate.ts
CLOUDFLARE_ACCOUNT_ID=… ELEVENLABS_API_KEY=… NEMOTRON_BASE_URL=https://…/v1 NEMOTRON_API_KEY=… \
  ../scripts/cf bun bench/engines/compare.ts --cases ~/eavesy-eval
```

`NEMOTRON_BASE_URL` is the `/v1` root of a server that takes the model card's
request: a self-hosted vLLM (`http://127.0.0.1:8000/v1`, one 80 GB H100 for
BF16) or a hosted provider that serves the model. Set `NEMOTRON_MODEL` if the
provider names it differently. An engine with no credentials is skipped. An
API key is only sent over https, or to this machine. The whole recording goes
in one request as a 16 kHz WAV (about 110 MiB for an hour); the model card's
server takes up to 180 MiB, but a hosted provider or proxy may cap requests
lower, so try a short recording first.

DeepInfra does not document an OpenAI-style route for this model, so use
`nemotron-deepinfra` there rather than pointing `NEMOTRON_BASE_URL` at it.
Whether its `initial_prompt` carries the speaker-tag instruction is not
documented either: if the report shows one speaker found, it did not.

Flags: `--engines whisper,nova,scribe,scribe-whole,nemotron,nemotron-deepinfra`, `--only <recording>`, `--language en`
(Whisper, Nova-3 and Scribe), and `--replay`, which re-scores the saved responses without
any network or spend.

Every response is saved in `bench/out/engines/` (ignored by Git) as soon as
it arrives, in `<engine>.json.partial` until the recording finishes, so a
failure halfway through keeps what was already paid for and never replaces
the last complete run; `report.md` goes there too. Each saved file records a
hash of the audio and settings it came from, and replaying it against
anything else fails and names the file to record again.

## Scores

- **WER**: word error rate over the whole recording, after lowercasing,
  dropping punctuation and thousands separators and spelling out 0 to 99, so
  "5" and "five" match. "Um", "uh" and "mm-hmm" are ignored in English. Bigger numbers and decimals are not spelled out, so
  write them in `reference.txt` the way the engines will. Silence reports the
  words invented instead.
- **cpWER**: speaker-attributed WER. Each reference speaker's words are
  paired with one recognized speaker's, picking the pairing with the fewest
  errors, so words given to the wrong person count, and a transcript with no
  speaker tags scores as one speaker. Only Nemotron and
  `scribe-whole` label speakers on one track; Whisper's "you" and "them" come from the two-track
  split, which `bench/score.ts` measures.
- **Speed**: audio length over the time the calls took, including the
  network. `whisper?…` engines run side by side, so
  don't read much into theirs.

`bun test bench/engines` checks the scoring and Nemotron parsing.
