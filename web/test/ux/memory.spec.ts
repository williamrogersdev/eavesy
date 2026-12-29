import { expect, test } from '@playwright/test';
import JSZip from 'jszip';
import { readFile } from 'node:fs/promises';

test('review, share, export, restrict and forget a conversation handoff', async ({
  context,
  baseURL,
  page,
}) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
  const key = 'Tulip' + Date.now();
  await page.goto('/app/memory', { waitUntil: 'networkidle' });
  await page.getByText('Import conversation or handoff').click();
  await page.getByLabel('Assistant', { exact: true }).selectOption('Gemini');
  await page.getByLabel('Conversation topic').fill(key);
  await page.getByLabel('Conversation excerpt').fill('We decided to launch ' + key + ' on Friday.');
  await page.getByRole('button', { name: 'Create proposals' }).click();
  const card = page.getByRole('article').filter({ hasText: key });
  await expect(card).toContainText('proposed');
  await card.getByText('Share with agents').click();
  await expect(card).toContainText('shared');
  await page.reload({ waitUntil: 'networkidle' });
  const pending = page.waitForEvent('download');
  await page.getByText('Export shared Markdown').click();
  const zip = await JSZip.loadAsync(await readFile(await (await pending).path()));
  expect(await zip.file('Projects/Memory.md')?.async('text')).toContain(key);
  await card.getByText('Edit or forget').click();
  await card.getByText('Keep private').click();
  await expect(card).toContainText('· private ·');
  await card.getByText('Edit or forget').click();
  page.once('dialog', (dialog) => dialog.accept());
  await card.getByRole('button', { name: 'Forget' }).click();
  await expect(card).toHaveCount(0);
});
