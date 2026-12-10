import { describe, expect, it } from 'bun:test';
import {
  dropStored,
  addCaption,
  captionTail,
  EMPTY_RUNNING,
  liveView,
  runningText,
  trackLabel,
  type LiveCaption,
  type LiveLine,
} from './live-captions';

const line = (startMs: number, text: string, provisional = false): LiveLine => ({
  startMs,
  endMs: startMs + 1_000,
  track: 'mic',
  text,
  provisional,
});
const partial = (startMs: number, text: string, isFinal = false): LiveCaption => ({
  sessionId: 's',
  track: 'mic',
  text,
  isFinal,
  startMs,
  endMs: startMs + 500,
});

describe('captionTail', () => {
  it('keeps short captions whole', () => {
    expect(captionTail('  hello   there ')).toBe('hello there');
  });

  it('shows the latest words of a long caption, cut at a word', () => {
    const tail = captionTail('one two three four five six seven eight nine ten', 20);
    expect(tail.startsWith('…')).toBe(true);
    expect(tail.endsWith('nine ten')).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(21);
  });
});

describe('liveView', () => {
  it('shows the last stored lines, then what is still being heard', () => {
    const view = liveView([line(0, 'A.'), line(2_000, 'B.', true)], [partial(5_000, 'and then')]);
    expect(view).toEqual([
      { text: 'A.', provisional: false, label: 'You', startMs: 0 },
      { text: 'B.', provisional: true, label: 'You', startMs: 2_000 },
      { text: 'and then', provisional: true, label: 'You', startMs: 5_000 },
    ]);
  });

  it('keeps a final visible until its stored row arrives', () => {
    const view = liveView([line(5_000, 'Stored.')], [partial(4_000, 'old'), partial(7_000, 'final', true)]);
    expect(view).toEqual([{ text: 'Stored.', provisional: false, label: 'You', startMs: 5_000 }, { text: 'final', provisional: true, label: 'You', startMs: 7_000 }]);
  });

  it('does not hide mic captions when computer audio is further ahead', () => {
    const system = { ...line(10_000, 'Other speaker.'), track: 'system' };
    expect(liveView([system], [partial(5_000, 'My words')]).map((row) => row.text)).toEqual(['Other speaker.', 'My words']);
  });

  it('replaces the live final with its persisted row without duplicating it', () => {
    expect(liveView([line(7_000, 'Final.')], [partial(7_000, 'Final.', true)])).toEqual([{ text: 'Final.', provisional: false, label: 'You', startMs: 7_000 }]);
  });

  it('leaves out what the mic heard of the other side through the speakers', () => {
    const theirs = { ...line(10_000, 'On pricing, the annual plan comes to eighteen a seat.', true), track: 'system' };
    const echo = line(10_400, 'on pricing the annual plan comes to eighteen a seat', true);
    const mine = line(13_000, 'Let me take that to finance.', true);
    expect(liveView([theirs, echo, mine], [], 10).map((row) => `${row.label}: ${row.text}`)).toEqual([
      'Others: On pricing, the annual plan comes to eighteen a seat.',
      'You: Let me take that to finance.',
    ]);
    // Still being heard, too: the echo never shows up as yours.
    const hearing = { ...partial(10_400, 'on pricing the annual plan'), endMs: 12_000 };
    expect(liveView([theirs], [hearing], 10).map((row) => row.label)).toEqual(['Others']);
  });

  it('leaves out an echo the mic heard badly, and keeps what you said over them', () => {
    const theirs = { ...line(10_000, 'On pricing, the annual plan comes to eighteen a seat and we would hold that for two years.', true), track: 'system' };
    const garbled = line(10_600, 'on pricing annual plan come to eighteen seat and we hold that two years', true);
    const mine = line(11_000, 'Sorry, can you say that number again?', true);
    const yeah = line(12_000, 'Yeah.', true);
    expect(liveView([theirs, garbled, mine, yeah], [], 10).map((row) => `${row.label}: ${row.text}`)).toEqual([
      'Others: On pricing, the annual plan comes to eighteen a seat and we would hold that for two years.',
      'You: Sorry, can you say that number again?',
      'You: Yeah.',
    ]);
  });

  it('keeps your own words when you say the same thing much later, or the cloud has settled them', () => {
    const theirs = { ...line(10_000, 'The annual plan comes to eighteen a seat.', true), track: 'system' };
    const later = line(60_000, 'The annual plan comes to eighteen a seat.', true);
    const settled = line(10_400, 'The annual plan comes to eighteen a seat.');
    expect(liveView([theirs, settled, later], [], 10).map((row) => row.label)).toEqual(['Others', 'You', 'You']);
  });

  it('keeps only the most recent few', () => {
    const view = liveView([line(0, '1'), line(1_000, '2'), line(2_000, '3'), line(3_000, '4')], [], 2);
    expect(view.map((row) => row.text)).toEqual(['3', '4']);
  });
});

describe('a long recording', () => {
  const hour = Array.from({ length: 1_200 }, (_, i) => ({ ...line(i * 3_000, `Line ${i}.`), track: i % 2 ? 'system' : 'mic' }));

  it('lets go of settled captions once their lines are stored, and keeps the rest', () => {
    const finals = hour.map((stored) => ({ ...partial(stored.startMs, stored.text, true), endMs: stored.endMs, track: stored.track }));
    const newest = { ...partial(4_000_000, 'Not stored yet.', true), endMs: 4_002_000 };
    const state = { sessionId: 'rec', finals: [...finals, newest], partials: {} };
    const kept = dropStored(state, hour);
    expect(kept.finals).toEqual([newest]);
    expect(liveView(hour, kept.finals, Infinity)).toEqual(liveView(hour, state.finals, Infinity));
    expect(dropStored(kept, hour)).toBe(kept);
  });

  it('lets go by track, up to the last word stored', () => {
    const mic = { ...partial(8_000, 'Mine, not stored.', true), endMs: 9_000, track: 'mic' };
    const system = { ...partial(8_000, 'Theirs, stored.', true), endMs: 9_000, track: 'system' };
    const stored = [{ ...line(0, 'Hello.'), endMs: 1_000, track: 'mic' }, { ...line(8_000, 'Theirs, stored.'), endMs: 9_000, track: 'system' }];
    expect(dropStored({ sessionId: 'rec', finals: [mic, system], partials: {} }, stored).finals).toEqual([mic]);
  });

  it('keeps your words when the call said the same far from them, even with an old line of yours near it', () => {
    const words = 'The annual plan comes to eighteen a seat.';
    const stale = line(1_000, 'Something of yours the cloud never settled.', true);
    const theirs = { ...line(60_000, words, true), track: 'system' };
    const mine = line(600_000, words, true);
    expect(liveView([stale, theirs, mine], [], 10).map((row) => row.label)).toEqual(['You', 'Others', 'You']);
  });

  it('still finds an echo of what the call said just before', () => {
    const theirs = { ...line(3_700_000, 'The annual plan comes to eighteen a seat.', true), track: 'system' };
    const echo = line(3_700_400, 'the annual plan comes to eighteen a seat', true);
    expect(liveView([...hour, theirs, echo], [], 2).map((row) => row.text)).toEqual(['Line 1199.', 'The annual plan comes to eighteen a seat.']);
  });
});

describe('trackLabel', () => {
  it('names the two tracks and nothing else', () => {
    expect(trackLabel('mic')).toBe('You');
    expect(trackLabel('system')).toBe('Others');
    expect(trackLabel('speaker_2')).toBeNull();
    expect(trackLabel(null)).toBeNull();
  });
});

describe('running transcript', () => {
  const add = (captions: LiveCaption[]) => captions.reduce(addCaption, EMPTY_RUNNING);

  it('keeps every settled line and the words still being heard', () => {
    const state = add([partial(0, 'hel'), partial(0, 'Hello there.', true), partial(1_500, 'and one')]);
    expect(runningText(state)).toBe('Hello there. and one');
  });

  it('a final replaces only its own track’s partial', () => {
    const them = { ...partial(500, 'they say'), track: 'system' };
    const state = add([them, partial(0, 'I said'), partial(0, 'I said.', true)]);
    expect(runningText(state)).toBe('I said. they say');
  });

  it('replaces preview words with the accurate text, then its final, under the same start', () => {
    const fast = { ...partial(0, 'So the posters migration look fine, but'), endMs: 4_000, preview: true };
    const accurate = { ...partial(0, 'So the post migration looks fine.'), endMs: 3_900 };
    const settled = { ...partial(100, 'So the post migration looks fine.', true), endMs: 3_900 };
    const next = { ...partial(3_900, 'but Siobhan said'), endMs: 5_000, preview: true };
    expect(runningText(add([fast]))).toBe('So the posters migration look fine, but');
    expect(runningText(add([fast, accurate]))).toBe('So the post migration looks fine.');
    const state = add([fast, accurate, settled, next]);
    expect(runningText(state)).toBe('So the post migration looks fine. but Siobhan said');
    expect(Object.keys(state.partials)).toEqual(['mic:3900']);
  });

  it('starts over for a new recording', () => {
    const state = add([partial(0, 'old words', true), { ...partial(0, 'new', true), sessionId: 't' }]);
    expect(runningText(state)).toBe('new');
    expect(state.sessionId).toBe('t');
  });
});

describe('phrases awaiting finals', () => {
  it('keeps the beginning and middle when only the last phrase is still arriving', () => {
    let state = addCaption(EMPTY_RUNNING, partial(0, 'Start.'));
    state = addCaption(state, partial(2_000, 'Middle.'));
    state = addCaption(state, partial(4_000, 'Trailing end.'));
    expect(runningText(state)).toBe('Start. Middle. Trailing end.');
    state = addCaption(state, partial(0, 'Start.', true));
    state = addCaption(state, partial(2_000, 'Middle.', true));
    expect(runningText(state)).toBe('Start. Middle. Trailing end.');
    state = addCaption(state, partial(4_000, 'Trailing end.', true));
    expect(runningText(state)).toBe('Start. Middle. Trailing end.');
  });
});


it('slightly overlapping recognition windows preserve both settled phrases', () => {
  let state = addCaption(EMPTY_RUNNING, { sessionId: 'overlap', track: 'mic', text: 'First sentence.', isFinal: true, startMs: 0, endMs: 1000 });
  state = addCaption(state, { sessionId: 'overlap', track: 'mic', text: 'Next sentence.', isFinal: true, startMs: 900, endMs: 2000 });
  expect(runningText(state)).toBe('First sentence. Next sentence.');
  state = addCaption(state, { sessionId: 'overlap', track: 'mic', text: 'Corrected first sentence.', isFinal: true, startMs: 0, endMs: 1000 });
  expect(runningText(state)).toBe('Corrected first sentence. Next sentence.');
});

it('heavily overlapping windows keep substantially different final text', () => {
  let state = addCaption(EMPTY_RUNNING, { sessionId: 'heavy', track: 'mic', text: 'Please bring the red notebook.', isFinal: true, startMs: 0, endMs: 2000 });
  state = addCaption(state, { sessionId: 'heavy', track: 'mic', text: 'Then close the kitchen window.', isFinal: true, startMs: 500, endMs: 2500 });
  expect(runningText(state)).toBe('Please bring the red notebook. Then close the kitchen window.');
});

it('does not discard a contained final spoken at a different start', () => {
  let state = addCaption(EMPTY_RUNNING, { sessionId: 'contained', track: 'mic', text: 'Okay.', isFinal: true, startMs: 0, endMs: 2000 });
  state = addCaption(state, { sessionId: 'contained', track: 'mic', text: 'Okay. Then close the window.', isFinal: true, startMs: 500, endMs: 2500 });
  expect(runningText(state)).toBe('Okay. Okay. Then close the window.');
});

it('deduplicates settled sentence timestamp jitter but preserves later repetition', () => {
  let state = addCaption(EMPTY_RUNNING, { sessionId: 'jitter', track: 'mic', text: 'The blue Notebook is on the kitchen table.', isFinal: true, startMs: 1000, endMs: 4000 });
  state = addCaption(state, { sessionId: 'jitter', track: 'mic', text: 'The blue notebook is on the kitchen table.', isFinal: true, startMs: 1040, endMs: 4020 });
  expect(runningText(state)).toBe('The blue notebook is on the kitchen table.');
  state = addCaption(state, { sessionId: 'jitter', track: 'mic', text: 'The blue notebook is on the kitchen table.', isFinal: true, startMs: 5000, endMs: 8000 });
  expect(runningText(state)).toBe('The blue notebook is on the kitchen table. The blue notebook is on the kitchen table.');
});

it('replaces a volatile sentence whose range includes the silent lead-in', () => {
  const volatile = {...partial(0, 'The blue Notebook is on the kitchen table.'), endMs:23159};
  const settled = {...partial(18060, 'The blue notebook is on the kitchen table.', true), endMs:21240};
  let state = addCaption(EMPTY_RUNNING, volatile);
  state = addCaption(state, settled);
  state = addCaption(state, volatile);
  expect(runningText(state)).toBe(settled.text);
});
