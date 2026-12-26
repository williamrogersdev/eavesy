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
