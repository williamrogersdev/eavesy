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
  await page.goto('/?mock&setup&agents=none');
  await expect(page.getByRole('img', { name: 'Step 1 of 3: Sign in' })).toBeVisible();
  await pastPermissions(page);
  await expect(page.getByRole('img', { name: 'Step 3 of 3: Try it' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'You’re ready' })).toBeVisible();
  await go(page, 'Back');
  await expect(page.getByRole('heading', { name: 'Let Eavesy help' })).toBeVisible();
});

test('agents that are set up but not let in are one press from connected', async ({ page }) => {
  await page.goto('/?mock&setup&agents=connected');
  await pastPermissions(page);
  await expect(page.getByRole('heading', { name: 'Connect your agents' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Not now' })).toBeVisible();
  await go(page, 'Turn on');
  await expect(page.getByRole('heading', { name: 'Your agents are connected' })).toBeVisible();
});

test('an agent with a problem is never called connected, and does not hold you up', async ({ page }) => {
  await page.goto('/?mock&setup&agents=problem');
  await pastPermissions(page);
  await go(page, 'Set up Claude app');
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible();
  await expect(page.getByText('Its settings file can’t be read')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connect your agents' })).toBeVisible();
});

test('when agents can’t be looked for, the step says so and can be passed', async ({ page }) => {
  await page.goto('/?mock&setup&agents=unread');
  await pastPermissions(page);
  await expect(page.getByText(/^Couldn’t look for agents\./)).toBeVisible();
  await go(page, 'Not now');
  await expect(page.getByRole('heading', { name: 'You’re ready' })).toBeVisible();
});

test('getting to the step before the look for agents ends moves on when there are none', async ({ page }) => {
  await page.goto('/?mock&setup&agents=slow-none');
  await pastPermissions(page);
  await expect(page.getByText('Looking for agents…')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'You’re ready' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Step 3 of 3: Try it' })).toBeVisible();
});

test('when access can’t be turned on, that is what it says, with the button to try again', async ({ page }) => {
  await page.goto('/?mock&setup&agents=no-switch');
  await pastPermissions(page);
  await go(page, 'Set up Codex');
  await expect(page.getByText('Set up, but workspace access couldn’t be turned on. Try again.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set up Claude app' })).toBeVisible();
});

test('setup can be finished without an account, and says what dictation then needs', async ({ page }) => {
  await page.goto('/?mock&setup');
  await go(page, 'Use without an account');
  await expect(page.getByRole('heading', { name: 'Let Eavesy help' })).toBeVisible();
  await expect(page.getByText(/dictation works without an account/)).toBeVisible();
  await page.getByRole('button', { name: /^Allow/ }).first().click();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await page.getByRole('button', { name: /^Allow/ }).first().click();
  await go(page, 'Skip the rest');
  await go(page, 'Not now');
  await expect(page.getByRole('heading', { name: 'You’re ready' })).toBeVisible();
  await go(page, 'Start using Eavesy');
  await expect(page.getByRole('heading', { name: 'You’re ready' })).toBeHidden();
  // The preview always reopens into setup: finishing forgot the choice, so it starts over.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hi, I’m Eavesy' })).toBeVisible();
});

test('without an account, setup picks up after the sign-in screen when Eavesy reopens', async ({ page }) => {
  await page.goto('/?mock&setup');
  await go(page, 'Use without an account');
  await expect(page.getByRole('heading', { name: 'Let Eavesy help' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Let Eavesy help' })).toBeVisible();
  await go(page, 'Back');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Eavesy' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hi, I’m Eavesy' })).toBeVisible();
});
