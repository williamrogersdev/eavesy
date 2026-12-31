import { expect, test } from '@playwright/test';

for (const [device, width] of [['desktop', 1280], ['phone', 390]] as const) {
  test(`with no projects, the page says what one is for and makes it, on a ${device}`, async ({ context, baseURL, page }) => {
    await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL! });
    await page.setViewportSize({ width, height: 900 });
    let none = true;
    // Other tests share the account, so its projects are left out until one is made here.
    await page.route('**/api/projects', async (route) => {
      if (route.request().method() === 'GET' && none) return route.fulfill({ json: { items: [] } });
      if (route.request().method() === 'POST') none = false;
      return route.continue();
    });

    await page.goto('/app/projects', { waitUntil: 'networkidle' });
    const first = page.getByRole('region', { name: 'Make your first project' });
    await expect(first).toBeVisible();
    await expect(page.getByRole('main').getByRole('link', { name: /^General/ })).toBeVisible();
    await first.getByRole('button', { name: 'Copy' }).click();
    await expect(first.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('Make an Eavesy project');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/first-${device}.png` });

    const name = `First ${device} ${Date.now()}`;
    await first.getByLabel('Name it yourself').fill('General');
    await first.getByRole('button', { name: 'Create project' }).click();
    await expect(first.getByText(/Could not create the project/)).toBeVisible();
    await first.getByLabel('Name it yourself').fill(name);
    none = true;
    await first.getByRole('button', { name: 'Create project' }).click();
    await expect(page).toHaveURL(/\/app\/projects\/(?!general)[^/]+$/);
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
  });
}

test('a project an agent makes shows up when you come back to the page', async ({ context, baseURL, page }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
  const name = `By an agent ${Date.now()}`;
  let none = true;
  await page.route('**/api/projects', (route) => (none ? route.fulfill({ json: { items: [] } }) : route.continue()));
  await page.goto('/app/projects', { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: 'Make your first project' })).toBeVisible();
  const made = await page.request.post('/api/projects', { headers: { origin: baseURL! }, data: { name } });
  expect(made.ok(), await made.text()).toBe(true);
  none = false;
  const back = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  // Not while a name is being typed.
  await page.getByLabel('Name it yourself').fill('Half a na');
  await back();
  await page.waitForLoadState('networkidle');
  await expect(page.getByLabel('Name it yourself')).toHaveValue('Half a na');
  await page.getByLabel('Name it yourself').fill('');
  await back();
  await expect(page.getByRole('main').getByRole('link', { name: new RegExp(name) })).toBeVisible();
});
