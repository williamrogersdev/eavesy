import { describe, expect, mock, test } from 'bun:test';

mock.module('cloudflare:workers', () => ({ env: {}, waitUntil: () => undefined }));

const { mapWhisperResult, transcribeAudioFile } = await import('./transcribe-file');

describe('Workers AI file transcription', () => {
  test('steers the other engine to a language the user speaks when it is unsure', async () => {
    const asked: (string | undefined)[] = [];
    const primary = {
      transcribe: async ({ language }: { language?: string }) => {
        asked.push(language);
        const text = language ? 'vale' : 'bale';
        return { text, segments: [{ startMs: 0, endMs: 1000, text, isFinal: true }], language: language ?? 'gl', languageProbability: 0.3 };
      },
    };
    const ai = { run: async () => { throw new Error('Whisper is not needed'); } };
    expect(await transcribeAudioFile({ audio: new Uint8Array(1), language: 'auto', spoken: ['es'], ai, primary })).toMatchObject({ text: 'vale', language: 'es' });
    expect(asked).toEqual(['auto', 'es']);
  });

  test('gets Whisper’s opinion when the other engine heard nothing worth keeping', async () => {
    const ai = { run: async () => ({ text: 'whisper', segments: [{ start: 0, end: 1, text: 'whisper' }] }) };
    const hears = (text: string) => ({ transcribe: async () => ({ text, segments: text ? [{ startMs: 0, endMs: 1000, text, isFinal: true }] : [] }) });
    const run = (text: string, more: object = {}) => transcribeAudioFile({ audio: new Uint8Array(1), voiceNote: true, ai, primary: hears(text), ...more });
    expect((await run('')).text).toBe('whisper');
    expect((await run('Thank you.')).text).toBe('Thank you.');
    expect((await run('Thank you.', { heardOnDevice: false })).text).toBe('whisper');
  });

  test('asks the other engine first, and Whisper only when it fails', async () => {
    let whisper = 0;
    const ai = { run: async () => { whisper += 1; return { text: 'whisper', segments: [{ start: 0, end: 1, text: 'whisper' }] }; } };
    const heard = { text: 'scribe', segments: [{ startMs: 0, endMs: 1000, text: 'scribe', isFinal: true }], language: 'en' };
    const audio = new Uint8Array(1);
    expect(await transcribeAudioFile({ audio, ai, primary: { transcribe: async () => heard } })).toMatchObject({ text: 'scribe', language: 'en' });
    expect(whisper).toBe(0);
    expect((await transcribeAudioFile({ audio, ai, primary: { transcribe: async () => { throw new Error('down'); } } })).text).toBe('whisper');
  });

  test('maps the documented turbo response and ignores malformed segments', () => {
    expect(
      mapWhisperResult({
        text: 'Hello world',
        transcription_info: { language: 'en', duration: 1.25 },
        segments: [
          { start: 0.1, end: 0.8, text: ' Hello ' },
          null,
          { start: 'bad', end: Number.NaN, text: 'world' },
        ],
      }),
    ).toEqual({
      text: 'Hello world',
      timestampSource: 'unavailable',
      languageProbability: undefined,
      language: 'en',
      durationSec: 1.25,
      segments: [
        { startMs: 100, endMs: 800, text: 'Hello', isFinal: true },
        { startMs: 0, endMs: 0, text: 'world', isFinal: true },
      ],
    });
  });

  test('falls back to a single timed segment for word-only responses', () => {
    expect(
      mapWhisperResult(
        {
          text: ' Hello world ',
          words: [
            { word: 'Hello', start: 0.2, end: 0.5 },
            { word: 'world', start: 0.6, end: 1.1 },
          ],
        },
        'fr',
      ),
    ).toMatchObject({
      text: ' Hello world ',
      language: 'fr',
      segments: [{ startMs: 200, endMs: 1100, text: 'Hello world', isFinal: true }],
    });
  });

  test('rejects a malformed provider response instead of recording false success', () => {
    expect(() => mapWhisperResult({ error: 'upstream failure' })).toThrow(
      'invalid transcription response',
    );
  });

  test('passes encoded audio to the configured runner', async () => {
    let received: { model: string; input: unknown } | undefined;
    const result = await transcribeAudioFile({
      audio: new Uint8Array([1, 2, 3]),
      language: 'es',
      ai: {
        run(model, input) {
          received = { model, input };
          return Promise.resolve({ text: '' });
        },
      },
    });

    expect(received).toEqual({
      model: '@cf/openai/whisper-large-v3-turbo',
      input: {
        audio: 'AQID',
        task: 'transcribe',
        language: 'es',
        vad_filter: true,
        condition_on_previous_text: false,
        initial_prompt: 'Eavesy.',
      },
    });
    expect(result.segments).toEqual([]);
  });

  test('a dictation Whisper only read its prompt back to comes out empty, sign-off and all', async () => {
    const result = await transcribeAudioFile({
      audio: new Uint8Array([1]),
      vocabulary: ['Repackify', 'Rust', 'Gaylord Boxes', '1db', 'pallet', 'box', 'ui'],
      voiceNote: true,
      ai: {
        run: () =>
          Promise.resolve({
            text: 'Eavesy, Repackify, Rust, Gaylord Boxes, 1db, pallet, box, dc, ui, ui, ui, ui, ui, Thank you.',
            segments: [
              { start: 1.42, end: 5.78, text: 'Eavesy, Repackify, Rust, Gaylord Boxes, 1db, pallet, box, dc, ui, ui, ui, ui, ui,' },
              { start: 5.78, end: 5.82, text: 'Thank you.' },
            ],
          }),
      },
    });
    expect(result.text).toBe('');
  });

  test('a real "thank you" after real words is kept', async () => {
    const result = await transcribeAudioFile({
      audio: new Uint8Array([1]),
      vocabulary: ['Repackify'],
      voiceNote: true,
      ai: {
        run: () =>
          Promise.resolve({
            text: 'Send the Repackify quote to Dana. Thank you.',
            segments: [
              { start: 0, end: 3, text: 'Send the Repackify quote to Dana.', no_speech_prob: 0.05 },
              { start: 3, end: 4, text: 'Thank you.', no_speech_prob: 0.1 },
            ],
          }),
      },
    });
    expect(result.text).toBe('Send the Repackify quote to Dana. Thank you.');
  });

  test('lets Whisper detect the language when set to auto', async () => {
    let input: Record<string, unknown> = {};
    await transcribeAudioFile({
      audio: new Uint8Array([1]),
      language: 'auto',
      contextBlurb: 'Weekly sync with Priya',
      vocabulary: ['Priya Raman'],
      ai: {
        run(_model, value) {
          input = value as Record<string, unknown>;
          return Promise.resolve({ text: '' });
        },
      },
    });
    expect('language' in input).toBe(false);
    expect(input.initial_prompt).toBe('Weekly sync with Priya Eavesy, Priya Raman.');
  });

  test('an unsure detection outside the languages the user speaks is redone in theirs', async () => {
    const asked: unknown[] = [];
    const result = await transcribeAudioFile({
      audio: new Uint8Array([1]),
      language: 'auto',
      spoken: ['en', 'es'],
      ai: {
        run(_model, value) {
          const language = (value as { language?: string }).language;
          asked.push(language);
          return Promise.resolve(
            language === 'en'
              ? { text: 'Send me the deck', segments: [{ start: 0, end: 1, text: 'Send me the deck' }] }
              : {
                  text: 'Sendt mi ze dek',
                  transcription_info: { language: 'nl', language_probability: 0.64 },
                  segments: [{ start: 0, end: 1, text: 'Sendt mi ze dek' }],
                },
          );
        },
      },
    });
    expect(asked).toEqual([undefined, 'en']);
    expect(result).toMatchObject({ text: 'Send me the deck', language: 'en' });
  });

  test('drops lines Whisper invents on silence and rebuilds the text from what is left', async () => {
    const result = await transcribeAudioFile({
      audio: new Uint8Array([1]),
      ai: {
        run: () =>
          Promise.resolve({
            text: 'Ship it on Friday. Thank you.',
            segments: [
              { start: 0, end: 2, text: ' Ship it on Friday.', no_speech_prob: 0.02 },
              { start: 2, end: 3, text: ' Thank you.', no_speech_prob: 0.6 },
              { start: 3, end: 4, text: ' la la la la la la', compression_ratio: 3.1 },
            ],
          }),
      },
    });
    expect(result.text).toBe('Ship it on Friday.');
    expect(result.segments.map((segment) => segment.text)).toEqual(['Ship it on Friday.']);
  });

  test('a voice note keeps a real short reply and retries without VAD when it hears nothing', async () => {
    const vad: unknown[] = [];
    const result = await transcribeAudioFile({
      audio: new Uint8Array([1]),
      voiceNote: true,
      ai: {
        run(_model, value) {
          const input = value as { vad_filter: boolean };
          vad.push(input.vad_filter);
          return Promise.resolve(
            input.vad_filter
              ? { text: '', segments: [] }
              : { text: 'call mom', segments: [{ start: 0, end: 1, text: 'call mom', no_speech_prob: 0.4 }] },
          );
        },
      },
    });
    expect(vad).toEqual([true, false]);
    expect(result.text).toBe('call mom');

    const thanks = await transcribeAudioFile({
      audio: new Uint8Array([1]),
      voiceNote: true,
      ai: { run: () => Promise.resolve({ text: 'Thank you.', segments: [{ start: 0, end: 1, text: 'Thank you.', no_speech_prob: 0.2 }] }) },
    });
    expect(thanks.text).toBe('Thank you.');
  });

  test('a voice note the Mac heard no words in gets no benefit of the doubt', async () => {
    const said = (text: string, noSpeechProb?: number) => ({
      run: () => Promise.resolve({ text, segments: [{ start: 0, end: 1, text, ...(noSpeechProb === undefined ? {} : { no_speech_prob: noSpeechProb }) }] }),
    });
    for (const text of ['Thank you. Thank you', 'Thank you. Here we go', 'Hope you enjoyed it.']) {
      const result = await transcribeAudioFile({ audio: new Uint8Array([1]), voiceNote: true, heardOnDevice: false, ai: said(text) });
      expect(result.text).toBe('');
    }
    // Whisper sure of real words still wins.
    const sure = await transcribeAudioFile({ audio: new Uint8Array([1]), voiceNote: true, heardOnDevice: false, ai: said('Thank you.', 0.05) });
    expect(sure.text).toBe('Thank you.');
    const words = await transcribeAudioFile({ audio: new Uint8Array([1]), voiceNote: true, heardOnDevice: false, ai: said('Call mom.') });
    expect(words.text).toBe('Call mom.');
  });
});


test('walkthroughs never label untimed speech as aligned to the screen', () => {
  expect(mapWhisperResult({ text: 'untimed speech' }).timestampSource).toBe('unavailable');
  expect(mapWhisperResult({ text: 'timed speech', segments: [{text:'timed speech',start:18.125,end:20.25}] })).toMatchObject({
    timestampSource:'segments', segments:[{startMs:18125,endMs:20250,text:'timed speech'}],
  });
});
