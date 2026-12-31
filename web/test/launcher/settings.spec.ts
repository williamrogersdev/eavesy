import { expect, test } from '@playwright/test';

test('one press connects every agent on this Mac, and they appear by themselves', async ({ page }) => {
  await page.goto('/settings.html?mock');
  await page.getByRole('button', { name: 'AI and agents', exact: true }).click();
  await page.getByRole('button', { name: /^Connect this/ }).click();
  await expect(page.getByText('Press Allow when your browser asks')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Codex on Studio: connected' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Start a new session in each agent')).toBeVisible();
});

test('a Terminal that does not open says so', async ({ page }) => {
  await page.goto('/settings.html?mock&noterminal');
  await page.getByRole('button', { name: 'AI and agents', exact: true }).click();
  await page.getByRole('button', { name: /^Connect this/ }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Terminal' })).toBeVisible();
});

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
  await page.getByRole('button', { name: 'AI and agents', exact: true }).click();
  await page.getByRole('button', { name: 'Agent sessions' }).click();
  const move = page.getByRole('switch', { name: 'Copy passwords and keys for me' });
  await expect(move).toBeChecked();
  await move.click();
  await expect(move).not.toBeChecked();
});
