import { expect, test } from '@playwright/test';

/**
 * Filtering the Library and following a link while the sign-in check is still
 * waiting used to leave the app blank until a reload: the replaced load showed
 * the new page before it had loaded, and the router then threw `undefined`.
 * CI covers the router's part of this in `src/router.test.ts`.
 */
const GATE_DELAY_MS = 800;

test.beforeEach(async ({ context, page, baseURL }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
  await page.setViewportSize({ width: 1280, height: 900 });
});

for (const gapMs of [0, 100, 400]) {
  test(`a link followed ${gapMs} ms after a Library filter opens its page`, async ({ page }) => {
    const runtimeErrors: string[] = [];
    page.on('pageerror', (error) => runtimeErrors.push(String(error)));
    await page.goto('/app/library', { waitUntil: 'networkidle' });

    let delayed = 0;
    await page.route('**/_serverFn/**', async (route) => {
      delayed += 1;
      await new Promise((resolve) => setTimeout(resolve, GATE_DELAY_MS));
      await route.continue();
    });

    await page.getByRole('button', { name: 'Meetings', exact: true }).click();
    await page.waitForTimeout(gapMs);
    await page.getByRole('link', { name: 'Projects', exact: true }).first().click();

    await expect(page).toHaveURL(/\/app\/projects$/);
    await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
    await page.waitForTimeout(GATE_DELAY_MS * 2);
    await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
    expect(delayed, 'the sign-in check was never slowed down').toBeGreaterThan(0);
    expect(runtimeErrors).toEqual([]);
  });
}
