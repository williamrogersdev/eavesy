import { expect, test } from '@playwright/test';

const appRoutes = [
  ['home', '/app'],
  ['home-new-ticket', '/app?new=ticket'],
  ['library', '/app/library'],
  ['library-captures', '/app?tab=captures'],
  ['meeting', '/app/meetings/mtg_local_complete'],
  ['meeting-processing', '/app/meetings/mtg_local_processing'],
  ['meeting-failed', '/app/meetings/mtg_local_failed'],
  ['capture', '/app/captures/cap_local_screenshot'],
  ['record', '/app/record'],
  ['dictation', '/app/dictation'],
  ['search', '/app/search'],
  ['agents', '/app/agents'],
  ['projects', '/app/projects'],
  ['projects-log', '/app/projects?view=log'],
  ['project', '/app/projects/fld_local_launch'],
  ['project-general', '/app/projects/general'],
  ['settings', '/app/settings'],
] as const;

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
});

for (const { name: size, width, height } of [
  { name: 'phone', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 900 },
]) {
  test(`signed-in pages render cleanly on ${size}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    for (const [name, route] of appRoutes) {
      const runtimeErrors: string[] = [];
      page.removeAllListeners('pageerror');
      page.on('pageerror', (error) => runtimeErrors.push(error.message));
      await page.goto(route, { waitUntil: 'networkidle' });

      expect(page.url(), `${route} redirected away`).not.toMatch(/sign-in|onboarding/);
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth, `${route} overflows at ${width}px`).toBeLessThanOrEqual(clientWidth);
      expect(runtimeErrors, `${route} raised a runtime error`).toEqual([]);
      await page.screenshot({ path: `test-results/app-pages/${size}-${name}.png`, fullPage: true });
    }
  });
}

test('library shows the seeded recordings and captures', async ({ page }) => {
  // The library's old address, as saved links have it.
  await page.goto('/app?filter=voice', { waitUntil: 'networkidle' });
  await expect(page).toHaveURL(/\/app\/library\?filter=voice$/);
  await expect(page.getByRole('link', { name: /^Launch review with Sarah/ })).toBeVisible();
  await page.getByRole('group', { name: 'Narrow the library' }).getByRole('button', { name: 'Screens' }).click();
  await expect(page.getByRole('link', { name: /Checkout error/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /^Launch review with Sarah/ })).toHaveCount(0);
});

test('an unknown address under /app keeps the sidebar, and asks to sign in first', async ({ page, browser, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const response = await page.goto('/app/no-such-page', { waitUntil: 'networkidle' });
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Workspace' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to Home' }).click();
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();

  const signedOut = await browser.newContext({ baseURL });
  const visitor = await signedOut.newPage();
  await visitor.goto('/app/no-such-page');
  await expect(visitor).toHaveURL(/\/sign-in\?redirect_url=%2Fapp%2Fno-such-page$/);
  await signedOut.close();
});

test('signed-in connect/mac renders pairing prompt without runtime errors', async ({ page }) => {
  const runtimeErrors: string[] = [];
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  await page.goto('/connect/mac?code=TESTCODE1', { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: 'Sign in to Eavesy for Mac' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible();
  expect(runtimeErrors).toEqual([]);
});

test('connect/mac redirects to sign-in with clean redirect_url when pair check returns 401', async ({ page }) => {
  await page.route('**/api/devices/pair*', async (route) => {
    await route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'unauthenticated' }),
    });
  });
  await page.goto('/connect/mac?code=TESTCODE1', { waitUntil: 'networkidle' });
  await expect(page).toHaveURL(/\/sign-in\?redirect_url=%2Fconnect%2Fmac%3Fcode%3DTESTCODE1$/);
});
