import { expect, test } from '@playwright/test';

test('connecting an agent asks what it may do, starts at taking notes, and sends exactly that', async ({ context, baseURL, page }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
  const sent: unknown[] = [];
  await page.route('**/api/oauth/authorize**', async (route) => {
    if (route.request().method() === 'POST') {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ status: 400, json: {} });
    }
    return route.fulfill({ json: { clientName: 'Claude', returnsTo: { kind: 'local', label: '' }, scopes: ['read', 'write'] } });
  });
  await page.goto('/connect/mcp?client_id=x', { waitUntil: 'networkidle' });
  const allow = page.getByRole('button', { name: 'Allow access' });
  await expect(page.getByRole('radio', { name: /take notes as it works/ })).toBeChecked();
  await page.screenshot({ path: 'test-results/connect-mcp.png' });
  await allow.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('radio', { name: /make changes when I ask/ }).check();
  await allow.click();
  await expect.poll(() => sent.length).toBe(2);
  await page.getByRole('radio', { name: /Only read/ }).check();
  await page.getByRole('checkbox', { name: /Only when I mention Eavesy/ }).check();
  await allow.click();
  await expect.poll(() => sent.length).toBe(3);
  expect(sent).toMatchObject([
    { scopes: ['read', 'write'], agentMode: 'remember' },
    { scopes: ['read', 'write'], agentMode: 'recall' },
    { scopes: ['read'], agentMode: 'manual' },
  ]);
});

test('the Library asks once about an agent that waits to be asked', async ({ context, baseURL, page }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
  const token = { id: 'mcp_a', name: 'Codex', createdAt: 1, lastUsedAt: null, expiresAt: null, scopes: ['read', 'write'] };
  let mode = 'recall';
  await page.route('**/api/mcp-tokens', async (route) => {
    if (route.request().method() === 'PATCH') {
      mode = (route.request().postDataJSON() as { mode: string }).mode;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: [{ ...token, mode }, { ...token, id: 'mcp_b', name: 'Gemini', mode: 'recall', scopes: ['read'] }] });
  });
  await page.goto('/app', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Let it keep notes' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Codex keeps notes' })).toBeVisible();
  expect(mode).toBe('remember');
  await expect(page.getByText('Gemini can only read')).toBeVisible();
  await page.screenshot({ path: 'test-results/keep-notes.png' });
  await page.getByRole('button', { name: 'Got it' }).click();
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.getByText('Gemini can only read')).toHaveCount(0);
});
