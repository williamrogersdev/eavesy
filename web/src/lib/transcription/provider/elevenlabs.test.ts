import { afterEach, describe, expect, test } from 'bun:test';
import { ElevenLabsSegmentTranscriber, scribeForm, scribeKeyTerms, scribeSender, scribeTranscription, withFallback } from './elevenlabs';

const word = (text: string, start: number, end: number, speaker_id?: string) => ({ type: 'word', text, start, end, ...(speaker_id ? { speaker_id } : {}) });
const space = { type: 'spacing', text: ' ' };
const reply = (words: unknown[], more: object = {}) => ({ language_code: 'en', language_probability: 0.98, text: 'x', words, ...more });
const lines = (words: unknown[]) => scribeTranscription(reply(words)).segments.map((s) => s.text);

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('Scribe request', () => {
  test('asks for plain timed words in the fixed language, with the user’s words', () => {
    const form = scribeForm({ audio: new Uint8Array([1, 2]), language: 'en', vocabulary: ['Kubernetes'] });
    expect(form.get('model_id')).toBe('scribe_v3');
    expect(form.get('language_code')).toBe('en');
    expect(form.get('tag_audio_events')).toBe('false');
    expect(form.get('diarize')).toBe('false');
    expect(form.getAll('keyterms')).toEqual(['Eavesy', 'Kubernetes']);
    expect((form.get('file') as Blob).size).toBe(2);
    expect(scribeForm({ audio: new Uint8Array(1), language: 'auto' }).has('language_code')).toBe(false);
  });

  test('leaves out key terms Scribe would refuse', () => {
    const many = Array.from({ length: 200 }, (_, i) => `term${i}`);
    expect(scribeKeyTerms(['a <b>', 'one two three four five six', 'x'.repeat(55), 'fine'])).toEqual(['Eavesy', 'fine']);
    expect(scribeKeyTerms(many)).toHaveLength(100);
  });

  test('a refused call reports the status and nothing from the reply', async () => {
    globalThis.fetch = (async () => new Response('private words', { status: 401 })) as unknown as typeof fetch;
    await expect(scribeSender('k')(new FormData())).rejects.toThrow(/^ElevenLabs speech to text answered 401$/);
  });

  test('deletes the audio and transcript at ElevenLabs once the words are here', async () => {
    const calls: string[] = [];
    const answer = (deletes: (number | 'offline')[]) => {
      calls.length = 0;
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${url}`);
        if (init.method === 'POST') return Response.json({ text: 'hi', transcription_id: 'a/b' });
        const status = deletes.shift();
        if (typeof status !== 'number') throw new Error('offline');
        return new Response(null, { status });
      }) as unknown as typeof fetch;
    };
    const url = 'https://api.elevenlabs.io/v1/speech-to-text';
    const realError = console.error;
    const logged: string[] = [];
    console.error = (line: string) => logged.push(line);
    try {
      answer([500, 200]);
      expect(await scribeSender('k')(new FormData())).toMatchObject({ text: 'hi' });
      expect(calls).toEqual([`POST ${url}`, `DELETE ${url}/transcripts/a%2Fb`, `DELETE ${url}/transcripts/a%2Fb`]);
      answer(['offline', 404]);
      await scribeSender('k')(new FormData());
      expect(calls).toHaveLength(3);
      expect(logged).toEqual([]);

      answer([500, 500, 500]);
      expect(await scribeSender('k')(new FormData())).toMatchObject({ text: 'hi' });
      expect(calls).toHaveLength(4);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain('answered 500');
      expect(logged[0]).not.toContain('hi"');

      answer([403]);
      await scribeSender('k')(new FormData());
      expect(calls).toHaveLength(2);
      expect(logged[1]).toContain('answered 403');
    } finally {
      console.error = realError;
    }
  });
});

describe('Scribe transcript', () => {
  test('makes a timed line of each sentence', () => {
    const result = scribeTranscription(reply(
      [word('Hello', 0.25, 0.6), space, word('there.', 0.7, 1), space, word('Ship', 1.1, 1.3), space, word('it.', 1.4, 1.75)],
      { language_code: 'eng', audio_duration_secs: 2.5 },
    ));
    expect(result.segments).toEqual([
      { startMs: 250, endMs: 1000, text: 'Hello there.', isFinal: true },
      { startMs: 1100, endMs: 1750, text: 'Ship it.', isFinal: true },
    ]);
    expect(result).toMatchObject({ language: 'en', languageProbability: 0.98, durationSec: 2.5 });
  });

  test('breaks at pauses, speakers and thirty seconds, not at abbreviations', () => {
    expect(lines([word('one', 0, 1), space, word('two', 2.5, 3)])).toEqual(['one', 'two']);
    expect(lines([word('Yes', 0, 1, 'speaker_0'), space, word('no', 1, 2, 'speaker_1')])).toEqual(['Yes', 'no']);
    expect(lines(Array.from({ length: 40 }, (_, i) => [word('go', i, i + 1), space]).flat())).toHaveLength(2);
    expect(lines([word('Ask', 0, 1), space, word('Dr.', 1, 2), space, word('Lee.', 2, 3)])).toEqual(['Ask Dr. Lee.']);
    expect(lines([word('好。', 0, 1), word('走。', 1, 2)])).toEqual(['好。', '走。']);
  });

  test('skips sound events and fixes the app’s name', () => {
    expect(lines([{ type: 'audio_event', text: '(laughter)', start: 0, end: 1 }, word('Open', 1, 2), space, word('Evesy.', 2, 3)])).toEqual(['Open Eavesy.']);
  });

  test('keeps the text when no word is timed, and nothing for silence', () => {
    expect(scribeTranscription({ text: 'Hi', words: [], audio_duration_secs: 3 }, 'en')).toMatchObject({ language: 'en', segments: [{ startMs: 0, endMs: 3000, text: 'Hi' }] });
    expect(scribeTranscription({ text: '', words: [] }).segments).toEqual([]);
    expect(() => scribeTranscription({ detail: 'nope' })).toThrow('invalid transcription response');
  });

  test('Whisper takes over when Scribe fails', async () => {
    const backup = { transcribe: async () => ({ text: 'whisper', segments: [] }) };
    const broken = new ElevenLabsSegmentTranscriber(async () => { throw new Error('down'); });
    const working = new ElevenLabsSegmentTranscriber(async () => reply([], { text: 'scribe' }));
    const args = { audio: new Uint8Array(1) };
    expect((await withFallback(broken, backup).transcribe(args)).text).toBe('whisper');
    expect((await withFallback(working, backup).transcribe(args)).text).toBe('scribe');
    expect((await withFallback(working, backup).transcribe({ ...args, vadFilter: false })).text).toBe('whisper');
  });
});
