import { expect, test, type Page } from '@playwright/test';

type Opened = { wasVisible: boolean; mode?: 'note' | 'talk'; query?: string };
type Stub = { open: (opened: Opened) => void; emit: (name: string, payload: unknown) => void; calls: { name: string; args?: Record<string, unknown> }[] };

/** The search window's page with its native side stood in for: what it calls, and being opened. */
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const listeners = new Map<string, ((event: { payload: unknown }) => void)[]>();
    const calls: Stub['calls'] = [];
    let capture: unknown = null;
    (window as unknown as { __stub: Stub }).__stub = {
      calls,
      open: (payload) => listeners.get('spotlight:opened')?.forEach((handler) => handler({ payload })),
      emit: (name, payload) => {
        if (name === 'capture:state') capture = payload;
        listeners.get(name)?.forEach((handler) => handler({ payload }));
      },
    };
    (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
      core: {
        invoke: (name: string, args?: Record<string, unknown>) => { calls.push({ name, args }); return Promise.resolve(name === 'save_note' ? 'note-1' : name === 'spotlight_search_files' || name === 'live_transcript' ? [] : name === 'get_hud_state' ? capture : null); },
      },
      event: {
        listen: (name: string, handler: (event: { payload: unknown }) => void) => {
          listeners.set(name, [...(listeners.get(name) ?? []), handler]);
          return Promise.resolve(() => { listeners.set(name, (listeners.get(name) ?? []).filter((h) => h !== handler)); });
        },
      },
    };
  });
  await page.goto('/spotlight.html');
  await expect(search(page)).toBeFocused();
});

const search = (page: Page) => page.getByRole('combobox', { name: 'Search your captures, apps and files, or ask Eavesy' });
const note = (page: Page) => page.getByRole('combobox', { name: 'Write a note' });
const open = (page: Page, opened: Opened) => page.evaluate((value) => (window as unknown as { __stub: Stub }).__stub.open(value), opened);
const called = (page: Page, name: string) => page.evaluate((of) => (window as unknown as { __stub: Stub }).__stub.calls.filter((call) => call.name === of).length, name);

test('Esc closes a quick note and keeps its words for the next one', async ({ page }) => {
  await open(page, { wasVisible: false, mode: 'note' });
  await expect(note(page)).toBeFocused();
  await page.keyboard.type('Pump and lights');
  await page.keyboard.press('Escape');
  await expect.poll(() => called(page, 'spotlight_hide')).toBe(1);
  // A search in between neither shows the note nor loses it.
  await open(page, { wasVisible: false });
  await expect(search(page)).toHaveValue('');
  await page.keyboard.type('deck');
  await open(page, { wasVisible: false, mode: 'note' });
  await expect(note(page)).toHaveValue('Pump and lights');
  await expect(note(page)).toBeFocused();
  await page.keyboard.type(', and heater');
  await expect(note(page)).toHaveValue('Pump and lights, and heater');
});

test('a quick note opened again goes on at its end, even when the caret was lost with the window', async ({ page }) => {
  await open(page, { wasVisible: false, mode: 'note' });
  await page.keyboard.type('Pump and lights');
  await page.keyboard.press('Escape');
  // What the Mac's web view does as its window hides.
  await note(page).evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(0, 0));
  await open(page, { wasVisible: false, mode: 'note' });
  await page.keyboard.type(', and heater');
  await expect(note(page)).toHaveValue('Pump and lights, and heater');
});

test('the note shortcut pressed again keeps the words, the caret and the keyboard', async ({ page }) => {
  await open(page, { wasVisible: false, mode: 'note' });
  await page.keyboard.type('Pump and lights');
  await page.keyboard.press('Home');
  await open(page, { wasVisible: true, mode: 'note' });
  // Past the frame that puts the keys back.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.keyboard.type('Buy: ');
  await expect(note(page)).toHaveValue('Buy: Pump and lights');
});

test('Esc closes an empty quick note', async ({ page }) => {
  await open(page, { wasVisible: false, mode: 'note' });
  await expect(note(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect.poll(() => called(page, 'spotlight_hide')).toBe(1);
});

test('saving from the actions leaves the keyboard in the note', async ({ page }) => {
  await open(page, { wasVisible: false, mode: 'note' });
  await page.keyboard.type('Pump and lights');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  await expect(page.getByText('Note saved')).toBeVisible();
  await page.keyboard.type('deck');
  await expect(note(page)).toHaveValue('deck');
});

test('a saved or cleared quick note does not come back', async ({ page }) => {
  await open(page, { wasVisible: false, mode: 'note' });
  await page.keyboard.type('Pump and lights');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Note saved')).toBeVisible();
  await open(page, { wasVisible: false, mode: 'note' });
  await expect(note(page)).toHaveValue('');
  await page.keyboard.type('Never mind');
  await page.getByRole('button', { name: 'Clear note' }).click();
  await open(page, { wasVisible: false, mode: 'note' });
  await expect(note(page)).toHaveValue('');
});

const emit = (page: Page, name: string, payload: unknown) => page.evaluate(([of, value]) => (window as unknown as { __stub: Stub }).__stub.emit(of as string, value), [name, payload]);
const sent = (page: Page) => page.evaluate(() => (window as unknown as { __stub: Stub }).__stub.calls.filter((call) => call.name === 'assistant_send').map((call) => call.args?.text));
const turn = (id: number, who: 'you' | 'eavesy', text: string) => ({ id, who, spoken: false, at_ms: id, text, steps: [] });
const followUp = (page: Page) => page.getByRole('textbox', { name: 'Ask Eavesy' });

test('a question is answered under the bar, and a follow-up goes on from it', async ({ page }) => {
  await page.keyboard.type('what did Sam say about pricing');
  await expect(page.getByRole('option', { selected: true })).toContainText('Ask Eavesy');
  await page.keyboard.press('Enter');
  await expect(followUp(page)).toBeFocused();
  expect(await sent(page)).toEqual(['what did Sam say about pricing']);
  await emit(page, 'assistant:thread', { busy: true, turns: [turn(0, 'you', 'what did Sam say about pricing')] });
  await expect(page.getByRole('img', { name: 'Eavesy is working on it' })).toBeVisible();
  // Still answering: what you type stays until it can be sent.
  await page.keyboard.type('and Ann?');
  await page.keyboard.press('Enter');
  await expect(followUp(page)).toHaveValue('and Ann?');
  await emit(page, 'assistant:thread', { busy: false, turns: [turn(0, 'you', 'what did Sam say about pricing'), turn(1, 'eavesy', 'Sam wants it under $20.')] });
  await expect(page.getByText('Sam wants it under $20.')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect.poll(() => sent(page)).toEqual(['what did Sam say about pricing', 'and Ann?']);
  // Nothing sent you to another window.
  expect(await called(page, 'spotlight_hide')).toBe(0);
});

test('Return pressed the moment the answer shows sends the follow-up', async ({ page }) => {
  await page.keyboard.type('what did Sam say about pricing');
  await page.keyboard.press('Enter');
  await emit(page, 'assistant:thread', { busy: true, turns: [turn(0, 'you', 'what did Sam say about pricing')] });
  await expect(page.getByRole('img', { name: 'Eavesy is working on it' })).toBeVisible();
  await followUp(page).fill('and Ann?');
  // Pressed from inside the page, as soon as the answer is in it: a key sent from here arrives too late to tell.
  await followUp(page).evaluate((box) => {
    new MutationObserver((_, watch) => {
      if (!document.body.textContent?.includes('Sam wants it under $20.')) return;
      watch.disconnect();
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await emit(page, 'assistant:thread', { busy: false, turns: [turn(0, 'you', 'what did Sam say about pricing'), turn(1, 'eavesy', 'Sam wants it under $20.')] });
  await expect.poll(() => sent(page)).toEqual(['what did Sam say about pricing', 'and Ann?']);
});

test('Return on a word or two never sends it to Eavesy', async ({ page }) => {
  await page.keyboard.type('pricing');
  await expect(page.getByRole('option').first()).toBeVisible();
  await expect(page.getByRole('option', { selected: true })).not.toContainText('Ask Eavesy');
  await page.keyboard.press('Enter');
  expect(await sent(page)).toEqual([]);
});

test('Talk opens it listening, shows your words, and Esc throws them away', async ({ page }) => {
  await emit(page, 'capture:state', { phase: 'recording', sessionId: 's1', mode: 'assistant', startedAtMs: 1 });
  await open(page, { wasVisible: false, mode: 'talk' });
  await expect(page.getByRole('button', { name: 'Done talking' })).toBeVisible();
  await emit(page, 'recording:caption', { sessionId: 's1', track: 'mic', startMs: 0, endMs: 900, text: 'Which sessions are stuck', isFinal: false });
  await expect(page.getByText('Which sessions are stuck')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect.poll(() => called(page, 'cancel_capture')).toBe(1);
  expect(await called(page, 'spotlight_hide')).toBe(0);
});

test('Return finishes talking', async ({ page }) => {
  await emit(page, 'capture:state', { phase: 'recording', sessionId: 's1', mode: 'assistant', startedAtMs: 1 });
  await open(page, { wasVisible: false, mode: 'talk' });
  await page.keyboard.press('Enter');
  await expect.poll(() => called(page, 'assistant_talk')).toBe(1);
});

test('it says what Eavesy is doing in your apps, and Stop ends it', async ({ page }) => {
  await page.keyboard.type('make a note called groceries');
  await page.keyboard.press('Enter');
  const asked = turn(0, 'you', 'make a note called groceries');
  const step = (id: number, line: string) => ({ ...turn(id, 'eavesy', ''), steps: [{ tool: 'app_act', line, ok: true, app: 'Notes' }] });
  await emit(page, 'assistant:thread', { busy: true, turns: [asked, step(1, 'Press “New Note”'), step(2, 'Type “groceries”')], apps: [{ name: 'Notes', state: 'working', doing: 'Type “groceries”' }] });
  await expect(page.getByText('Notes: Type “groceries”')).toBeVisible();
  // The steps are one line until you open it.
  await expect(page.getByText('Press “New Note”')).toBeHidden();
  await page.getByText('Worked in Notes · 2 steps').click();
  await expect(page.getByText('Press “New Note”')).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.poll(() => called(page, 'assistant_stop')).toBe(1);
  await emit(page, 'assistant:thread', { busy: false, turns: [asked, step(1, 'Press “New Note”'), turn(3, 'eavesy', 'Stopped.')], apps: [] });
  await expect(page.getByText('Stopped.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden();
});

test('when Eavesy starts before you’re done talking, you can stop it or finish', async ({ page }) => {
  await emit(page, 'capture:state', { phase: 'recording', sessionId: 's1', mode: 'assistant', startedAtMs: 1 });
  await open(page, { wasVisible: false, mode: 'talk' });
  await emit(page, 'recording:caption', { sessionId: 's1', track: 'mic', startMs: 0, endMs: 900, text: 'Open Notes and', isFinal: false });
  const apps = [{ name: 'Notes', state: 'working', doing: 'Press “New Note”' }];
  // Work on something else isn't this one's.
  await emit(page, 'assistant:thread', { busy: true, turns: [], apps, hearing: null });
  await expect(page.getByText('Open Notes and')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden();
  await emit(page, 'assistant:thread', { busy: true, turns: [], apps, hearing: 's1' });
  await expect(page.getByText('Open Notes and')).toBeVisible();
  await expect(page.getByText('Notes: Press “New Note”')).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.poll(() => called(page, 'assistant_stop')).toBe(1);
  await page.getByRole('button', { name: 'Done talking' }).click();
  await expect.poll(() => called(page, 'assistant_talk')).toBe(1);
});

test('the other tools are one menu away and Esc comes back', async ({ page }) => {
  await page.getByRole('button', { name: /^More/ }).click();
  await page.getByRole('menuitem', { name: 'Capture', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Capture' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(search(page)).toBeFocused();
});

test('the window fits the answer, and gets its own height back with the search', async ({ page }) => {
  const heights = () => page.evaluate(() => (window as unknown as { __stub: Stub }).__stub.calls.filter((call) => call.name === 'spotlight_fit').map((call) => call.args?.height as number | null));
  await page.keyboard.type('what did Sam say about pricing');
  await page.keyboard.press('Enter');
  await emit(page, 'assistant:thread', { busy: false, turns: [turn(0, 'you', 'what did Sam say about pricing'), turn(1, 'eavesy', 'Under $20.')] });
  await expect(page.getByText('Under $20.')).toBeVisible();
  // What's on the page needs this much; the panel's border is the 2.
  const needed = () => page.evaluate(() => ['header', 'footer', '.sp-answer > div'].reduce((sum, part) => sum + (document.querySelector(part)?.getBoundingClientRect().height ?? NaN), 2));
  await expect.poll(async () => Math.abs(((await heights()).at(-1) ?? 0) - await needed())).toBeLessThan(2);
  const short = (await heights()).at(-1) ?? 0;
  await emit(page, 'assistant:thread', { busy: false, turns: [turn(0, 'you', 'what did Sam say about pricing'), turn(1, 'eavesy', 'Line\n'.repeat(30))] });
  await expect.poll(async () => (await heights()).at(-1)).toBeGreaterThan(short + 300);
  await page.getByRole('button', { name: 'Back to search' }).click();
  await expect.poll(async () => (await heights()).at(-1)).toBe(null);
});

test('a prepared request keeps its words while Eavesy is still answering', async ({ page }) => {
  await emit(page, 'assistant:thread', { busy: true, turns: [turn(0, 'you', 'first')] });
  await page.getByRole('button', { name: /^More/ }).click();
  await page.getByRole('menuitem', { name: 'Prepare a request', exact: true }).click();
  await page.getByLabel('Review text').fill('a long prepared request');
  await page.getByRole('button', { name: 'Send to Ask · cloud' }).click();
  await expect(page.getByText('Eavesy is still answering. Your text is still here.')).toBeVisible();
  await expect(page.getByLabel('Review text')).toHaveValue('a long prepared request');
  expect(await called(page, 'assistant_send')).toBe(0);
  await emit(page, 'assistant:thread', { busy: false, turns: [turn(0, 'you', 'first')] });
  await page.getByRole('button', { name: 'Send to Ask · cloud' }).click();
  await expect.poll(() => called(page, 'assistant_send')).toBe(1);
  await expect(page.getByRole('button', { name: 'Back to search' })).toBeVisible();
});
