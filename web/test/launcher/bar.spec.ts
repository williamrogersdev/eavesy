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
