import { expect, test } from '@playwright/test';

test('a note keeps its files, links and earlier versions, and the log says what happened', async ({ context, baseURL, page }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
  const key = `Vault${Date.now()}`;
  const headers = { origin: baseURL! };
  const create = async (title: string, text: string) => {
    const response = await page.request.post('/api/captures', { headers, data: { title, text } });
    expect(response.ok(), await response.text()).toBe(true);
    return ((await response.json()) as { id: string }).id;
  };
  const target = await create(`${key} target`, 'The place it leads to.');
  const id = await create(`${key} source`, `First text. See [[${key} target]] and [[${key} missing]].`);
  const opened = (await (await page.request.get(`/api/captures/${id}`)).json()) as { updatedAt?: number };
  const edited = await page.request.patch(`/api/captures/${id}`, { headers, data: { text: `Second text. See [[${key} target]] and [[${key} missing]].`, ifUpdatedAt: opened.updatedAt } });
  expect(edited.ok(), await edited.text()).toBe(true);

  await page.goto('/app/vault', { waitUntil: 'networkidle' });
  await page.getByPlaceholder('Search notes in every project').fill(`${key} source`);
  await page.getByRole('link', { name: `${key} source` }).first().click();
  await expect(page.getByText('Second text.')).toBeVisible();

  await page.getByLabel('Add files').setInputFiles({ name: 'result.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2\n') });
  await expect(page.getByText('result.csv').first()).toBeVisible();
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download result.csv' }).click();
  expect((await pending).suggestedFilename()).toBe('result.csv');
  await expect(page.getByText(`${key} missing`).first()).toBeVisible();

  await page.getByRole('button', { name: 'See before' }).first().click();
  await expect(page.getByText('First text.')).toBeVisible();
  await page.getByRole('button', { name: 'Bring this version back' }).click();
  await expect(page.getByText('Second text.')).toHaveCount(0);
  await expect(page.getByText('First text.')).toBeVisible();

  await page.getByRole('link', { name: `${key} target` }).first().click();
  await expect(page).toHaveURL(new RegExp(`/app/captures/${target}$`));
  await expect(page.getByText('Linked from')).toContainText(`${key} source`);

  await page.goto('/app/vault?view=log&project=general', { waitUntil: 'networkidle' });
  const log = page.getByRole('region', { name: 'Log' });
  await expect(log.getByRole('listitem').filter({ hasText: 'result.csv' }).first()).toContainText('You');
  // An address from before projects had pages leads to the same place.
  await expect(page).toHaveURL(/\/app\/projects\/general\?view=log$/);
  await page.goto('/app/projects', { waitUntil: 'networkidle' });
  await page.getByRole('link', { name: 'Review memory' }).click();
  await expect(page).toHaveURL(/\/app\/memory$/);
});
