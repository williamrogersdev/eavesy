import { expect, test, type Page } from '@playwright/test';

type Opened = { wasVisible: boolean; mode?: 'note'; query?: string };
type Stub = { open: (opened: Opened) => void; calls: { name: string; args?: Record<string, unknown> }[] };

/** The search window's page with its native side stood in for: what it calls, and being opened. */
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const listeners = new Map<string, ((event: { payload: unknown }) => void)[]>();
    const calls: Stub['calls'] = [];
    (window as unknown as { __stub: Stub }).__stub = {
      calls,
      open: (payload) => listeners.get('spotlight:opened')?.forEach((handler) => handler({ payload })),
    };
    (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
      core: {
        invoke: (name: string, args?: Record<string, unknown>) => { calls.push({ name, args }); return Promise.resolve(name === 'save_note' ? 'note-1' : null); },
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

const search = (page: Page) => page.getByRole('combobox', { name: 'Search your captures, apps and files' });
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
