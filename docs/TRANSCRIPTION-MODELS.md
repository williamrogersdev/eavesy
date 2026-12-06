# Transcription and summary models

What Eavesy uses to turn audio into text and notes, why, and what the next
step up would be. Written 2026-12-06; prices and benchmark figures are from
the vendors' own pages and the Artificial Analysis speech-to-text leaderboard
as read that day, so check them again before acting on them.

## What runs today

| Job | Model | Where |
|---|---|---|
| Words | `@cf/openai/whisper-large-v3-turbo` | Workers AI, the `AI` binding |
| Who spoke (one-track recordings) | `@cf/deepgram/nova-3` with `diarize` | Workers AI, the `AI` binding |
| Notes | Claude Sonnet 5.5 by default; the user can pick Opus 5.5 or Haiku 5.5 in Settings | Anthropic |

Every recording takes the same path whether it comes from the Mac, the
browser, the phone or an upload at `/app/import`. Model ids live in
`web/src/lib/ai/workers-ai.ts`.

### Speaker labels

The Mac records two tracks, so its transcripts already say "You" and "Them".
A one-track recording (a browser recording, an import) used to have no
speakers at all. Now, before the final notes are written,
`web/src/server/processing/speakers.ts` sends the whole audio file to Nova-3
once and gives each transcript line the voice that fills most of it:
"Speaker 1", "Speaker 2", renamed in the transcript like a notetaker's
speakers. The words stay Whisper's.

It needs one file that covers the whole recording, because a voice only keeps
its number within one file. So it covers:

- uploads at `/app/import` (the original file, up to 60 minutes);
- browser recordings;
- any one-track recording that is a single segment.

It does not cover:

- **Phone recordings longer than about a minute.** The phone uploads
  one-minute AAC segments and there is no single file. Fixing this means
  joining the segments on the server (rewriting each `.m4a` as an ADTS stream
  and sending them as one) or having the phone upload the whole file at the
  end.
- **A room recorded on the Mac's microphone alone.** That track is labelled
  "You" throughout. Telling the room apart is the same pass run on the mic
  track, but it changes what counts as a voice note, so it was left alone.

A recording with one voice, a failed or slow call, or a file over 100 MiB
leaves the transcript as it was. Labels never stop a recording finishing.

### Measured on our own sample

One of the four sample recordings in `scripts/sample-library` (117 seconds,
four synthetic voices, one track), through the Workers AI REST API on
2026-12-06:

| Model | Time | Words | Speakers |
|---|---|---|---|
| Whisper large v3 turbo | 9.5 s | 2 small slips ("supply-yard delay", "there's a between") | none |
| Nova-3, `diarize` | 4.0 s | 4 small slips ("supply are delay", "break jobs", "We raised", "harbor bikes" uncapitalised) | 4 found, every turn given to the right voice, one turn boundary a word late |

Synthetic voices are clean and easy to tell apart, so read this as "the call
works and is fast", not as an accuracy verdict. `web/bench/engines` scores
engines against hand-written references from real recordings; that is the
test to run before changing the model that writes the words.

## The alternatives

Batch transcription with speaker labels, list prices per hour of audio:

| Option | Accuracy evidence | Speed | Speakers | Languages | Price / hour | What it would take |
|---|---|---|---|---|---|---|
| Whisper large v3 turbo on Workers AI (today's words) | not in the leaderboard's top 12 | about 12x real time measured | none | about 100 | $0.03 | nothing |
| Nova-3 on Workers AI (today's speakers) | Deepgram's own figure: 5.3% median batch WER | about 30x measured | yes, per word | 55 | $0.31 | nothing: same account, same binding |
| ElevenLabs Scribe v3 | 1.95% on Artificial Analysis, joint best | 61x | yes, up to 32, per word | 90+ | $0.20 | new vendor account and key |
| AssemblyAI STT-3.7 | 2.51% on Artificial Analysis | 110x | yes; can also name known speakers | 32, older model for the rest | about $0.23 | new vendor account and key; submit-then-poll API |
| Deepgram Nova-3 direct | same model as on Workers AI | seconds | yes | 55 | $0.26 to $0.31 | new vendor account; no gain over the binding |
| OpenAI `gpt-4o-transcribe-diarize` | — | — | yes | — | $0.36 | do not build on it: shuts down 2027-02-26 |

No independent 2026 comparison of speaker accuracy was found; the only
figures are AssemblyAI's own (10.7% speaker error for STT-3.7 against 12.0%
for Scribe v3 on English conversations).

## Recommendation

1. **Now, done:** keep Whisper for the words and add Nova-3 for speakers, both
   on the account Eavesy already runs on. No new vendor, no key, and
   one-track recordings get speaker names.
2. **Next, for the best transcript available:** move the words to ElevenLabs
   Scribe v3. It is at the top of the independent accuracy ranking, returns a
   speaker for every word in the same call, handles 90+ languages and takes a
   file URL with a webhook, which fits the queue. AssemblyAI STT-3.7 is the
   runner-up: faster, slightly behind on accuracy, and the only one that can
   put a known person's name on a voice. Either replaces both Whisper and the
   Nova-3 pass for one-file recordings. Run `web/bench/engines` on ten real
   recordings with hand-checked references first; a leaderboard is not our
   audio.
3. **Notes:** stay on Claude Sonnet 5.5 as the default. Summary quality is
   limited by the transcript and its speaker labels more than by the model,
   and Opus 5.5 is one setting away for anyone who wants it.

### What step 2 needs from the owner

Nothing was signed up for or keyed in. To go ahead:

1. Create an ElevenLabs account at elevenlabs.io and choose a paid API plan
   (speech to text is billed per hour of audio).
2. Create an API key limited to speech to text.
3. Add it as the secret `ELEVENLABS_API_KEY` on the `eavesy-processing` and
   `eavesy` Workers (Cloudflare dashboard → Workers → Settings → Variables and
   Secrets, or `wrangler secret put`).
4. Ask for the engine to be wired in: a `SegmentTranscriber` next to
   `web/src/lib/transcription/provider/workers-ai.ts`, a bench engine in
   `web/bench/engines`, and the comparison run. Whisper stays as the fallback
   when the vendor is down.

Sending audio to a new vendor also means adding it to the privacy page and
the subprocessor list before it is switched on.
