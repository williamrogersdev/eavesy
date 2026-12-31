# Transcription and summary models

What Eavesy uses to turn audio into text and notes, why, and what the next
step up would be. Written 2026-12-06; prices and benchmark figures are from
the vendors' own pages and the Artificial Analysis speech-to-text leaderboard
as read that day, so check them again before acting on them. The ElevenLabs
facts and the comparison under "Where step 2 stands" are from 2026-12-31.

## What runs today

| Job | Model | Where |
|---|---|---|
| Words | `@cf/openai/whisper-large-v3-turbo` | Workers AI, the `AI` binding |
| Who spoke (one-track recordings) | `@cf/deepgram/nova-3` with `diarize` | Workers AI, the `AI` binding |
| Notes | Claude Sonnet 5.6 by default; the user can pick Opus 5.6 or Haiku 5.5 in Settings | Anthropic |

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

- uploads at `/app/import` (the original file, up to 100 MiB);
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
| ElevenLabs Scribe v3 | 1.95% on Artificial Analysis, joint best | 61x | yes, up to 32, per word | 90+ | $0.20, $0.25 with key terms | new vendor account and key |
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
3. **Notes:** stay on Claude Sonnet 5.6 as the default. Summary quality is
   limited by the transcript and its speaker labels more than by the model,
   and Opus 5.6 is one setting away for anyone who wants it.

### Where step 2 stands

The owner chose to try Scribe on 2026-12-31: compare both, and switch only if
it is better. The code is in place and switched off:

- `web/src/lib/transcription/provider/elevenlabs.ts` calls Scribe behind the
  same interface as Whisper. When a call fails, Whisper transcribes that audio; a
  one-file recording Scribe hears nothing in gets Whisper's opinion too.
- `eavesy-processing` uses it for recordings only when `TRANSCRIPTION_ENGINE`
  is `elevenlabs` **and** `ELEVENLABS_API_KEY` is set. A key alone changes
  nothing. Dictations, translation and notes spoken over a screenshot stay on
  Whisper, and so do Nova-3's speaker labels.
- `web/bench/engines` has the `scribe` and `scribe-whole` engines.

What to know about the vendor (their pages, read 2026-12-31):

- [$0.20 per hour of audio](https://elevenlabs.io/pricing/api), plus $0.05 when key terms are sent. Eavesy always
  sends them (names, the user's words), so count on $0.25.
- The free plan includes 5 hours, enough for the comparison. Starter is $6 a
  month and includes 30 hours.
- They [may train on what is sent](https://help.elevenlabs.io/hc/en-us/articles/29952728805393-Is-my-data-used-to-improve-ElevenLabs-AI-models) unless the account turns that off, under
  Terms and privacy > Data use. It is not retroactive, so do it first.
- They keep audio and transcripts by default. Zero retention
  (`enable_logging=false`) is for
  [enterprise customers only](https://elevenlabs.io/docs/eleven-api/resources/zero-retention-mode).
  So Eavesy deletes each transcript as soon as it has the words. Their page
  says that removes audio and text from the database at once, that backups last
  up to 30 days, and that debugging and moderation logs may keep related data.
  A call that times out, or whose reply can't be read, leaves no id to delete
  by; it is logged as "transcription fell back to Whisper". Failed deletes are logged as
  "ElevenLabs kept a transcript".

#### The comparison, 2026-12-31

`web/bench/engines` on public audio: ten minutes each of four AMI meetings,
from the headsets and from the room microphone, and ten minutes of FLEURS in
each of five languages. Word error rate, lower is better:

| Recording | Scribe v3 | Nova-3 | Whisper (today) |
|---|---|---|---|
| ES2004a headsets | 16.2% | 18.9% | 26.4% |
| ES2004a room | 29.4% | 65.4% | 43.3% |
| IS1009a headsets | 20.8% | 20.3% | 22.0% |
| IS1009a room | 22.4% | 22.3% | 26.6% |
| TS3003a headsets | 12.5% | 10.3% | 16.5% |
| TS3003a room | 17.5% | 45.7% | 51.2% |
| EN2002a headsets | 26.0% | 23.0% | 34.7% |
| EN2002a room | 26.9% | 33.5% | 35.9% |
| FLEURS English | 3.5% | 5.6% | 27.2% |
| FLEURS Spanish | 1.8% | 4.1% | 2.9% |
| FLEURS French | 4.1% | 9.5% | 12.7% |
| FLEURS German | 3.3% | 8.6% | 10.2% |
| FLEURS Portuguese | 3.0% | 8.4% | 5.4% |
| **All** | **15.4%** | **21.3%** | **25.1%** |

Most of Whisper's errors are missing words: it leaves out whole passages. Its
settings explain only a little of that, over the same recordings:

| Whisper with | All |
|---|---|
| today's settings | 25.1% |
| `vad_filter=false` and no `initial_prompt` | 22.7% |
| `vad_filter=false` | 22.8% |
| `condition_on_previous_text=true` | 23.4% |
| no `initial_prompt` | 24.7% |
| one-minute pieces | 25.1% |

None helps on every recording (`vad_filter=false` makes French and EN2002a
worse), and the voice filter is there to stop invented text in silence, which
these recordings don't test. So production keeps its settings. This is public
audio, not Eavesy's own recordings, and it doesn't score speaker labels.

To switch it on, in this order:

1. Get the owner's decision. The owner chose public audio for the comparison
   above, so no private recording was sent to a new vendor to run it.
2. Name ElevenLabs, and what it keeps, on the privacy page and its
   subprocessor list, and deploy that.
3. Set both on the processing Worker:

   ```bash
   cd workers/processing
   bunx wrangler secret put ELEVENLABS_API_KEY
   bunx wrangler secret put TRANSCRIPTION_ENGINE   # elevenlabs
   ```

To go back to Whisper, delete `TRANSCRIPTION_ENGINE`.
