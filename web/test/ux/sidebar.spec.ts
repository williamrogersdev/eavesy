import { expect, test } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
});

test('the sidebar has four places, and Settings leads to everything it took in', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/app', { waitUntil: 'networkidle' });
  const workspace = page.getByRole('navigation', { name: 'Workspace' });
  await expect(workspace.getByRole('link')).toHaveText(['Projects', 'Library', 'Agents', 'Settings']);

  await workspace.getByRole('link', { name: 'Settings' }).click();
  const tabs = page.getByRole('navigation', { name: 'Settings' });
  await expect(tabs.locator('[aria-current]')).toHaveText('General');
  for (const name of ['Integrations', 'Notetaker', 'Team']) {
    await tabs.getByRole('link', { name }).click();
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
    await expect(tabs.locator('[aria-current]')).toHaveText(name);
    await expect(workspace.locator('[aria-current]')).toHaveText('Settings');
  }
  // From another page straight to a part of Settings, and between its parts.
  await tabs.getByRole('link', { name: 'Notes and email' }).click();
  await expect(page).toHaveURL(/settings#notes$/);
  await expect(tabs.locator('[aria-current]')).toHaveText('Notes and email');
  await tabs.getByRole('link', { name: 'Transcription' }).click();
  await expect(page.getByRole('heading', { name: 'Languages' })).toBeVisible();
  await page.goBack();
  await expect(tabs.locator('[aria-current]')).toHaveText('Notes and email');

  // The address in recap emails.
  await page.goto('/app/settings#email', { waitUntil: 'networkidle' });
  await expect(tabs.locator('[aria-current]')).toHaveText('Notes and email');

  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/app/team', { waitUntil: 'networkidle' });
  await expect(tabs.getByRole('link', { name: 'Team' })).toBeInViewport({ ratio: 0.9 });
});
