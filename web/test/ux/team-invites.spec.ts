import { expect, test } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
});

test('inviting someone gives a link to pass on when no email went out', async ({ page, context, baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const headers = { origin: baseURL! };
  await page.request.delete('/api/team', { headers });
  expect((await page.request.post('/api/team', { headers, data: { name: 'Acme' } })).ok()).toBe(true);
  try {
    await page.goto('/app/team', { waitUntil: 'networkidle' });
    await page.getByLabel('Email address to invite').fill('bo@example.com');
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const notice = page.getByRole('status').filter({ hasText: 'no email went out' });
    await expect(notice).toBeVisible();
    await notice.getByRole('button', { name: 'Copy the link for bo@example.com' }).click();
    await expect(notice.getByText('Copied')).toBeVisible();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    expect(link).toMatch(/\/app\/team\?invite=tinv_/);

    // The inviter opening their own link is told whose it is.
    await page.goto(link, { waitUntil: 'networkidle' });
    await expect(page.getByText('This link is for bo@example.com.')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel the invitation for bo@example.com' }).click();
    await expect(page.getByRole('button', { name: 'Cancel the invitation for bo@example.com' })).toHaveCount(0);
    await expect(page.getByLabel('Email address to invite')).toBeVisible();

    // An account in no team, opening a link that isn't for it.
    await page.request.delete('/api/team', { headers });
    await page.goto(link, { waitUntil: 'networkidle' });
    await expect(page.getByText('This invitation isn’t open for test@eavesy.local.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use another account' })).toBeVisible();
  } finally {
    await page.request.delete('/api/team', { headers });
  }
});

test('an invited person sees the invitation on any page and can join from there', async ({ page }) => {
  let waiting = [{ id: 'tinv_1', teamName: 'Acme', role: 'admin', inviterEmail: 'ada@example.com' }];
  let answered: unknown = null;
  // Inviting is by address and this mode has one account, so the invitation is made up here; team.test.ts covers who may join.
  await page.route('**/api/team', (route) => route.fulfill({ json: { team: null, email: 'test@eavesy.local', invitations: waiting } }));
  await page.route('**/api/team?waiting=1', (route) => route.fulfill({ json: { invitations: waiting } }));
  await page.route('**/api/team/invites/answer', (route) => {
    answered = route.request().postDataJSON();
    waiting = [];
    return route.fulfill({ json: { ok: true } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app', { waitUntil: 'networkidle' });
  const banner = page.getByRole('region', { name: 'Team invitations' });
  await expect(banner).toContainText('Join Acme as an admin');
  await expect(banner).toContainText('Invited by ada@example.com');
  await banner.getByRole('button', { name: 'Join' }).click();
  await expect(page).toHaveURL(/\/app\/team$/);
  expect(answered).toEqual({ id: 'tinv_1', accept: true });
  await expect(banner).toHaveCount(0);
});
