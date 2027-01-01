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
  await expect(page.getByText('Making one private does not take back copies')).toBeVisible();
  await page.getByLabel('Search memories').fill(key + ' nothing');
  await expect(page.getByText('No memories match.')).toBeVisible();
  await page.getByLabel('Search memories').fill('');
  await card.getByText('Share with agents').click();
  await expect(card).toContainText('shared');
  await page.reload({ waitUntil: 'networkidle' });
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export shared', exact: true }).click();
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

test('large vault pauses after four pages and never exports a partial archive', async ({
  context,
  baseURL,
  page,
}) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
  await page.route('**/api/memory?*', async (route) => {
    const n = Number(new URL(route.request().url()).searchParams.get('card')) + 1;
    await route.fulfill({
      json: {
        cards: [
          {
            id: String(n),
            body: 'example ' + n,
            state: 'shared',
            section: 'Projects',
            source: 'test',
            topic: 'Fixture ' + n,
            updated: n,
            created: n,
          },
        ],
        notes: [],
        review: null,
        more: n < 6,
      },
    });
  });
  await page.goto('/app/memory');
  const exportButton = page.getByRole('button', { name: 'Export shared', exact: true });
  const more = page.getByRole('button', { name: 'Load next batch' });
  await expect(more).toBeEnabled();
  await expect(exportButton).toBeDisabled();
  await more.click();
  await expect(exportButton).toBeEnabled();
  await expect(page.getByText('Fixture 6', { exact: true })).toBeVisible();
  await expect(page.getByText('Fixture 1', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Refresh', exact: true }).first().click();
  await expect(page.getByRole('status').filter({ hasText: 'Refreshed.' })).toBeVisible();
  await expect(exportButton).toBeEnabled();
  await expect(page.getByText('Fixture 6', { exact: true })).toBeVisible();
});
