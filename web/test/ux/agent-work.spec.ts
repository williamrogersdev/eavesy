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
