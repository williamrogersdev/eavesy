import { expect, test, type Page } from '@playwright/test';

const go = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();

/** Signs in and allows the microphone, which is all the Permissions step asks for. */
async function pastPermissions(page: Page): Promise<void> {
  await go(page, 'Sign in at eavesy.com');
  await expect(page.getByRole('heading', { name: 'Let Eavesy help' })).toBeVisible();
  await page.getByRole('button', { name: /^Allow/ }).first().click();
  await go(page, 'Skip the rest');
}

test('setup connects the agents on this Mac in one press', async ({ page }) => {
  await page.goto('/?mock&setup');
  await expect(page.getByRole('img', { name: 'Step 1 of 4: Sign in' })).toBeVisible();
  await pastPermissions(page);
  await expect(page.getByRole('heading', { name: 'Connect your agents' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Not now' })).toBeVisible();
  await go(page, 'Set up all');
  await expect(page.getByRole('heading', { name: 'Your agents are connected' })).toBeVisible();
  await expect(page.getByText(/^Quit and reopen Codex and the Claude app\./)).toBeVisible();
  await go(page, 'Continue');
  await expect(page.getByRole('heading', { name: 'You’re ready' })).toBeVisible();
  await go(page, 'Back');
  await expect(page.getByRole('heading', { name: 'Your agents are connected' })).toBeVisible();
});

test('with no agents on this Mac, setup never mentions them', async ({ page }) => {
  await page.goto('/?mock&setup&noagents');
  await expect(page.getByRole('img', { name: 'Step 1 of 3: Sign in' })).toBeVisible();
  await pastPermissions(page);
  await expect(page.getByRole('heading', { name: 'You’re ready' })).toBeVisible();
  await go(page, 'Back');
  await expect(page.getByRole('heading', { name: 'Let Eavesy help' })).toBeVisible();
});
