import { expect, test } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
});

test('a person can add, steer and clear agent work', async ({ page }) => {
  const title = `Migrate billing ${Date.now()}`;
  await page.goto('/app/agents', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'New task' }).click();
  await page.getByLabel('Task', { exact: true }).fill(title);
  await page.getByLabel('Details').fill('Move invoices to the new table.');
  await page.getByLabel('Meant for (optional)').fill('Codex');
  await page.getByRole('button', { name: 'Add task' }).click();

  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByText('Waiting for Codex')).toBeVisible();
  await page.getByLabel('Comment for the agents').fill('Refunds first, please.');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByRole('listitem').filter({ hasText: 'Refunds first, please.' })).toBeVisible();

  // The address is the task's, so a reload stays on it and Back returns to the list.
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel task' }).click();
  await page.getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'All agent work' }).click();
  await expect(page.getByRole('button', { name: new RegExp(title) })).toHaveCount(0);
  await page.getByRole('button', { name: 'Finished', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(title) }).click();
  await page.getByRole('button', { name: 'Reopen' }).click();
  await expect(page.getByText('Waiting for an agent')).toBeVisible();

  await page.getByRole('button', { name: 'Cancel task' }).click();
  await page.getByRole('button', { name: 'Yes, cancel it' }).click();
  await page.getByRole('button', { name: 'Delete task' }).click();
  await page.getByRole('button', { name: 'Delete for good' }).click();
  await expect(page.getByRole('heading', { name: 'Agent work' })).toBeVisible();
  await page.getByRole('button', { name: 'Finished', exact: true }).click();
  await expect(page.getByRole('button', { name: new RegExp(title) })).toHaveCount(0);
});

test('the sidebar leads back from a task, and every part of it is in reach in a short window', async ({ page, context }) => {
  await page.setViewportSize({ width: 1024, height: 640 });
  const headers = { origin: 'http://127.0.0.1:4173' };
  const add = async (task: object) => ((await (await context.request.post('/api/agent-tasks', { headers, data: { action: 'create', ...task } })).json()) as { id: string }).id;
  const title = `Long one ${Date.now()}`;
  const id = await add({ title, brief: Array.from({ length: 60 }, (_, i) => `Line ${i}`).join('\n\n') });

  await page.goto('/app/agents', { waitUntil: 'networkidle' });
  const content = page.locator('#app-content');
  await page.getByRole('button', { name: new RegExp(title) }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#${id}$`));
  await content.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Agent work' }).click();
  await expect(page.getByRole('heading', { name: 'Agent work' })).toBeInViewport();
  await page.goBack();
  await expect(page.getByRole('heading', { name: title })).toBeInViewport();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Agent work' })).toBeInViewport();

  // Nothing is pushed out of the sidebar or drawn over its neighbour.
  const sidebar = page.getByRole('complementary').first();
  await expect(sidebar.getByRole('button', { name: /Local Tester/ })).toBeInViewport({ ratio: 1 });
  const github = sidebar.getByRole('link', { name: 'Open source on GitHub' });
  const middle = sidebar.getByRole('navigation', { name: 'Workspace' }).locator('..');
  const [above, below] = await Promise.all([middle.boundingBox(), github.boundingBox()]);
  expect(above!.y + above!.height).toBeLessThanOrEqual(below!.y);
  const recent = sidebar.getByRole('link', { name: 'View all' });
  await recent.scrollIntoViewIfNeeded();
  await expect(recent).toBeInViewport();

  // The same from the menu of a narrow window, and one press of Back undoes it.
  await page.setViewportSize({ width: 390, height: 640 });
  await page.getByRole('button', { name: new RegExp(title) }).click();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  const menu = page.getByRole('dialog', { name: 'Main navigation' });
  await expect(menu.getByRole('button', { name: /Local Tester/ })).toBeInViewport({ ratio: 1 });
  await menu.getByRole('link', { name: 'Agent work' }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Agent work' })).toBeInViewport();
  await page.goBack();
  await expect(page.getByRole('heading', { name: title })).toBeInViewport();

  await context.request.post('/api/agent-tasks', { headers, data: { action: 'cancel', id } });
  await context.request.post('/api/agent-tasks', { headers, data: { action: 'delete', id } });
});
