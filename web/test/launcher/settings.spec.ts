import { expect, test } from '@playwright/test';

test('macOS never corrects the words a replacement or a snippet is saved for', async ({ page }) => {
  await page.goto('/settings.html?mock');
  await page.getByRole('button', { name: 'Words', exact: true }).click();
  for (const name of ['Heard as', 'Type instead', 'When you say', 'Type this']) {
    const field = page.getByRole('textbox', { name }).first();
    await expect(field).toHaveAttribute('autocorrect', 'off');
    await expect(field).toHaveAttribute('spellcheck', 'false');
  }
});

test('moving passwords and keys can be turned off where agents are set up', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' }));
  await page.goto('/settings.html?mock');
  await page.getByRole('searchbox').or(page.getByPlaceholder(/search/i)).first().fill('password');
  await page.getByRole('button', { name: 'Agent sessions' }).click();
  const move = page.getByRole('switch', { name: 'Copy passwords and keys for me' });
  await expect(move).toBeChecked();
  await move.click();
  await expect(move).not.toBeChecked();
});
