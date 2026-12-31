import { expect, test, type Page } from '@playwright/test';

type Stub = { emit: (name: string, payload: unknown) => void; calls: string[] };

/** The bar's page with its native side stood in for. */
async function openBar(page: Page, settings: Record<string, unknown> = {}) {
  await page.addInitScript((saved) => {
    const listeners = new Map<string, ((event: { payload: unknown }) => void)[]>();
    const calls: string[] = [];
    (window as unknown as { __stub: Stub }).__stub = {
      calls,
      emit: (name, payload) => listeners.get(name)?.forEach((handler) => handler({ payload })),
    };
    (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
      core: {
        invoke: (name: string) => {
          calls.push(name);
          return Promise.resolve(name === 'get_settings' ? saved : name === 'hud_expand' ? true : name === 'live_transcript' ? [] : name === 'get_hud_state' ? { phase: 'idle', sessionId: null } : null);
        },
      },
      event: {
        listen: (name: string, handler: (event: { payload: unknown }) => void) => {
          listeners.set(name, [...(listeners.get(name) ?? []), handler]);
          return Promise.resolve(() => { listeners.set(name, (listeners.get(name) ?? []).filter((h) => h !== handler)); });
        },
      },
    };
  }, settings);
  await page.setViewportSize({ width: 560, height: 160 });
  await page.goto('/hud.html');
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { __stub: Stub }).__stub.calls);
const emit = (page: Page, name: string, payload: unknown) =>
  page.evaluate(([event, body]) => (window as unknown as { __stub: Stub }).__stub.emit(event as string, body), [name, payload] as const);
const doIt = (page: Page) => page.getByRole('button', { name: 'Do it: tell Eavesy what you want done' });

test('Do it is on the resting pill and the open bar, apart from dictation', async ({ page }) => {
  await openBar(page);
  await doIt(page).click();
  await expect.poll(() => calls(page)).toContain('assistant_talk');
  await page.getByRole('button', { name: 'Open the Eavesy bar' }).click();
  await expect(page.getByRole('button', { name: 'Talk to dictate' })).toBeVisible();
  await doIt(page).click();
  await expect.poll(async () => (await calls(page)).filter((name) => name === 'assistant_talk').length).toBe(2);
  // The mic, and only the mic, starts dictation.
  expect(await calls(page)).not.toContain('start_capture');
  await page.getByRole('button', { name: 'Talk to dictate' }).click();
  await expect.poll(() => calls(page)).toContain('start_capture');
});

test('while Eavesy works in an app the pill says so and can stop it', async ({ page }) => {
  await openBar(page);
  await expect(doIt(page)).toBeVisible();
  await emit(page, 'hud:state', { phase: 'transcribing', sessionId: 's1', mode: 'assistant' });
  await expect(page.getByText('Eavesy’s thinking')).toBeVisible();
  // Nothing to stop until your words reached Eavesy.
  await expect(page.getByRole('button', { name: 'Stop Eavesy' })).toHaveCount(0);
  await emit(page, 'assistant:thread', { busy: true, turns: [], apps: [{ name: 'Notes', state: 'working', doing: 'Press “New Note”' }] });
  await expect(page.getByText('Notes: Press “New Note”')).toBeVisible();
  await page.getByRole('button', { name: 'Stop Eavesy' }).click();
  await expect.poll(() => calls(page)).toContain('assistant_stop');
  await emit(page, 'assistant:thread', { busy: false, turns: [], apps: [] });
  await expect(page.getByRole('button', { name: 'Stop Eavesy' })).toHaveCount(0);
});

test('while you talk and Eavesy is already working, one button stops the work and one ends it all', async ({ page }) => {
  await openBar(page);
  const count = async (name: string) => (await calls(page)).filter((call) => call === name).length;
  await emit(page, 'hud:state', { phase: 'recording', sessionId: 's1', mode: 'assistant', startedAtMs: Date.now() - 60_000 });
  // Nothing to stop yet: Stop sends what you've said.
  await expect(page.getByRole('button', { name: 'Cancel recording' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop Eavesy' })).toHaveCount(0);
  // Nor while it's on something you asked before: this Stop still sends, and the words aren't thrown away.
  const apps = [{ name: 'Notes', state: 'working', doing: 'Press “New Note”' }];
  await emit(page, 'assistant:thread', { busy: true, turns: [], hearing: null, apps });
  await expect(page.getByText('Asking Eavesy')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop Eavesy' })).toHaveCount(0);
  await emit(page, 'assistant:thread', { busy: true, turns: [], hearing: 's1', apps });
  await page.getByRole('button', { name: 'Stop Eavesy' }).click();
  await expect.poll(() => count('assistant_stop')).toBe(1);
  // Still listening.
  expect(await count('stop_capture')).toBe(0);
  expect(await count('cancel_capture')).toBe(0);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await page.getByRole('button', { name: 'End', exact: true }).click();
  await expect.poll(() => count('cancel_capture')).toBe(1);
  expect(await count('assistant_stop')).toBe(2);
});
