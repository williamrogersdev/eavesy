import { expect, test } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
});

/** What connect.sh sends and reads. */
async function script(request: import('@playwright/test').APIRequestContext, form: Record<string, string>) {
  const text = await (await request.post('/api/computers/link', { form })).text();
  return Object.fromEntries(text.trimEnd().split('\n').map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)])) as Record<string, string>;
}

test('a computer connects with one Allow, is listed, and can be disconnected', async ({ page, request }) => {
  const name = `Studio ${Date.now() % 1e6}`;
  const link = await script(request, { computer_id: crypto.randomUUID(), name: 'studio.lan', platform: 'macos', apps: 'claude-code codex cli' });
  await page.goto(link.url, { waitUntil: 'networkidle' });
  await expect(page.getByText(link.code)).toBeVisible();
  await expect(page.getByText('Claude Code, Codex, Eavesy command line')).toBeVisible();
  await expect(page.getByRole('radio', { name: /take notes/ })).toBeChecked();
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect(page.getByRole('heading', { name: `Finishing on ${name}` })).toBeVisible();
  expect(await script(request, { secret: link.secret })).toMatchObject({ status: 'done', 'key-codex': expect.stringMatching(/^nt_/) });
  await expect(page.getByRole('heading', { name: `${name} is connected` })).toBeVisible();

  await page.getByRole('link', { name: 'See your computers' }).click();
  const row = page.getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('Connected');
  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: 'Disconnect' }).click();
  await expect(row).toContainText('Not connected');
  // Open by itself when no computer is connected.
  const add = page.getByRole('button', { name: 'Connect a computer' });
  if (await add.isVisible()) await add.click();
  await expect(page.getByText('connect.sh | sh')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('cancelling connects nothing, and an old link says what to do', async ({ page, request }) => {
  const link = await script(request, { computer_id: crypto.randomUUID(), name: 'studio.lan', platform: 'linux', apps: 'codex' });
  await page.goto(link.url, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('heading', { name: 'Not connected' })).toBeVisible();
  expect(await script(request, { secret: link.secret })).toEqual({ status: 'denied' });
  await page.goto('/connect/computer?code=ABCD-2345', { waitUntil: 'networkidle' });
  await expect(page.getByRole('alert')).toContainText('Run the command on that computer again');
});
