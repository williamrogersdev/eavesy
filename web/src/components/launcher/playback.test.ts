import { expect, test } from 'bun:test';
import { Playback } from './playback';
import { localTitle, passages, timedPhrases } from './note-model';
import { plainTranscript } from './history-model';

const track = { id: 'one', title: 'Voice', duration: 9 };

test('closing or cancelling before media resolves prevents late playback', async () => {
  for (const cancel of ['close', 'toggle']) {
    const url = Promise.withResolvers<string>();
    let opened = false;
    const player = new Playback(() => url.promise, () => { opened = true; throw Error(); });
    const pending = player.toggle(track);
    if (cancel === 'close') player.close();
    else await player.toggle(track);
    url.resolve('late');
    await pending;
    expect(opened).toBe(false);
    expect(player.snapshot()).toBeNull();
  }
});

test('the latest track wins, playback rate and seek survive a delayed URL, failure can retry', async () => {
  const first = Promise.withResolvers<string>();
  const audio = {
    currentTime: 0, playbackRate: 1, paused: true, duration: 9,
    play() { this.paused = false; }, pause() { this.paused = true; },
    removeAttribute() {}, load() {},
  };
  let calls = 0;
  const player = new Playback(id => id === 'one' ? first.promise : ++calls === 1 ? Promise.reject(Error()) : Promise.resolve('two'),
    () => audio as unknown as HTMLAudioElement);
  const pending = player.toggle(track);
  const other = { ...track, id: 'two' };
  await player.toggle(other);
  expect(player.snapshot()?.status).toBe('failed');
  player.setSpeed(1.5);
  const retry = player.toggle(other, 3);
  player.seek(5);
  await retry;
  first.resolve('old');
  await pending;
  expect(player.snapshot()).toMatchObject({ id: 'two', status: 'playing', speed: 1.5, position: 5 });
  expect(audio.playbackRate).toBe(1.5);
  player.close();
  expect(audio.paused).toBe(true);
});

test('only aligned saved passages link to playback', () => {
  const raw = '# My note\n\n## Transcript\n\n[00:00:02] Hello\n\n**[00:01:01] Pat:** Next';
  expect(passages(raw, plainTranscript(raw), 75)).toEqual([{ at: 2, text: 'Hello' }, { at: 61, text: 'Pat: Next' }]);
  expect(passages(raw, 'Translated', 75)).toEqual([{ at: null, text: 'Translated' }]);
  expect(passages(raw, plainTranscript(raw), 20)[0].at).toBeNull();
  expect(passages('Untimed', 'Untimed', 10)[0].at).toBeNull();
  expect(localTitle('Okay, ask Pat about Eavesy. Then do the review.')).toBe('ask Pat about Eavesy');
});

test('pausing a pending play promise is not a media failure', async () => {
  const pending = Promise.withResolvers<void>();
  const audio = {
    paused: true, duration: 10, currentTime: 0, onplaying: () => {},
    play() { this.paused = false; this.onplaying(); return pending.promise; },
    pause() { this.paused = true; pending.reject(new DOMException('paused', 'AbortError')); },
  };
  const player = new Playback(async () => 'clip', () => audio as unknown as HTMLAudioElement);
  const playing = player.toggle(track);
  await Promise.resolve();
  await player.toggle(track);
  await playing;
  expect(player.snapshot()?.status).toBe('paused');
});

test('on-device phrase offsets use milliseconds and UTF-16 positions', () => {
  expect(timedPhrases('Hi 👋 Next', [[0, 0], [2400, 6]], 3)).toEqual([{ at: 0, text: 'Hi 👋' }, { at: 2.4, text: 'Next' }]);
  expect(timedPhrases('Hi', [[0, 0], [200, 8]], 3)).toBeNull();
});

test('a rejected play request offers retry', async () => {
  const audio = { currentTime: 0, play: async () => { throw new Error('decode failed'); } };
  const player = new Playback(async () => 'clip', () => audio as unknown as HTMLAudioElement);
  await player.toggle(track);
  expect(player.snapshot()?.status).toBe('failed');
});
