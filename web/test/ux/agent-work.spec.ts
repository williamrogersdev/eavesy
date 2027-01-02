import { expect, type Page, test } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
});

test('a person can add, steer and clear a ticket', async ({ page }) => {
  const title = `Migrate billing ${Date.now()}`;
  await page.goto('/app', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'New ticket' }).click();
  await page.getByLabel('Title').fill(title);
  await page.getByLabel('Details').fill('Move invoices to the new table.');
  await page.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'November launch' });
  await page.getByLabel('Agent (optional)').fill('Codex');
  await page.getByRole('button', { name: 'Add ticket' }).click();

  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByText('For Codex')).toBeVisible();
  await page.getByLabel('Comment').fill('Refunds first, please.');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByRole('listitem').filter({ hasText: 'Refunds first, please.' })).toBeVisible();

  // It is listed under its project, and not under another.
  await page.goto('/app', { waitUntil: 'networkidle' });
  const projects = page.getByRole('group', { name: 'Project' });
  await projects.getByRole('button', { name: 'November launch' }).click();
  await expect(page.getByRole('list', { name: 'Open' }).getByRole('link', { name: new RegExp(title) })).toBeVisible();

  // The address is the ticket's, so a reload stays on it.
  await page.getByRole('link', { name: new RegExp(title) }).first().click();
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel ticket' }).click();
  await page.getByRole('group', { name: 'Confirm' }).getByRole('button', { name: 'Cancel ticket' }).click();
  await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
  await page.goto('/app', { waitUntil: 'networkidle' });
  await expect(page.getByRole('list', { name: 'Open' }).getByRole('link', { name: new RegExp(title) })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show closed' }).click();
  await page.getByRole('list', { name: 'Closed' }).getByRole('link', { name: new RegExp(title) }).click();
  await page.getByRole('button', { name: 'Reopen' }).click();
  await expect(page.getByText('Open', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Cancel ticket' }).click();
  await page.getByRole('group', { name: 'Confirm' }).getByRole('button', { name: 'Cancel ticket' }).click();
  await page.getByRole('button', { name: 'Delete ticket' }).click();
  await page.getByRole('button', { name: 'Delete for good' }).click();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show closed' }).click();
  await expect(page.getByRole('list', { name: 'Closed' }).getByRole('link', { name: new RegExp(title) })).toHaveCount(0);
});

test('the sidebar leads back from a task, and every part of it is in reach in a short window', async ({ page, context }) => {
  await page.setViewportSize({ width: 1024, height: 640 });
  const headers = { origin: 'http://127.0.0.1:4173' };
  const add = async (task: object) => ((await (await context.request.post('/api/agent-tasks', { headers, data: { action: 'create', ...task } })).json()) as { id: string }).id;
  const title = `Long one ${Date.now()}`;
  const id = await add({ title, brief: Array.from({ length: 60 }, (_, i) => `Line ${i}`).join('\n\n') });

  await page.goto('/app', { waitUntil: 'networkidle' });
  const content = page.locator('#app-content');
  await page.getByRole('list', { name: 'Open' }).getByRole('link', { name: new RegExp(title) }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#${id}$`));
  await content.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeInViewport();
  await page.goBack();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeAttached();

  // Nothing is pushed out of the sidebar or drawn over its neighbour.
  const sidebar = page.getByRole('complementary').first();
  await expect(sidebar.getByRole('button', { name: /Local Tester/ })).toBeInViewport({ ratio: 1 });
  const projects = sidebar.getByRole('navigation', { name: 'Projects' }).getByRole('link').last();
  await projects.scrollIntoViewIfNeeded();
  await expect(projects).toBeInViewport();
  await sidebar.getByRole('button', { name: /Local Tester/ }).click();
  await expect(sidebar.getByRole('link', { name: 'Open source on GitHub' })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');

  // The same from the menu of a narrow window, and one press of Back undoes it.
  await page.setViewportSize({ width: 390, height: 640 });
  await page.getByRole('list', { name: 'Open' }).getByRole('link', { name: new RegExp(title) }).click();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  const menu = page.getByRole('dialog', { name: 'Main navigation' });
  await expect(menu.getByRole('button', { name: /Local Tester/ })).toBeInViewport({ ratio: 1 });
  await menu.getByRole('link', { name: 'Home', exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeInViewport();
  await page.goBack();
  await expect(page.getByRole('heading', { name: title })).toBeInViewport();

  await context.request.post('/api/agent-tasks', { headers, data: { action: 'cancel', id } });
  await context.request.post('/api/agent-tasks', { headers, data: { action: 'delete', id } });
});

/** A place in the list, under the computers, agents and messages, where this task is on screen: pressing one that is not would scroll. */
const placeShowing = (page: Page, title: string) =>
  page.getByRole('list', { name: 'Open' }).getByRole('link', { name: title }).evaluate((button) => {
    const content = document.querySelector('#app-content')!;
    return Math.round(content.scrollTop + button.getBoundingClientRect().top - content.getBoundingClientRect().top - 150);
  });

test('a page followed to opens at its top, and Back returns to where it was', async ({ page, context }) => {
  await page.setViewportSize({ width: 1024, height: 400 });
  const headers = { origin: 'http://127.0.0.1:4173' };
  const brief = Array.from({ length: 60 }, (_, i) => `Line ${i}`).join('\n\n');
  const ids: string[] = [];
  const stamp = Date.now();
  for (let i = 0; i < 12; i++) {
    const made = await context.request.post('/api/agent-tasks', { headers, data: { action: 'create', title: `Scroll ${stamp} ${i}.`, brief } });
    ids.push(((await made.json()) as { id: string }).id);
  }
  const content = page.locator('#app-content');
  const top = () => content.evaluate((element) => Math.round(element.scrollTop));
  const scrollTo = async (y: number) => {
    await content.evaluate((element, to) => element.scrollTo(0, to), y);
    await expect.poll(top).toBe(y);
  };
  const workspace = page.getByRole('navigation', { name: 'Workspace' });
  const list = page.getByRole('heading', { name: 'Home', exact: true });
  const task = page.getByRole('heading', { name: `Scroll ${stamp} 6.` });

  await page.goto('/app', { waitUntil: 'networkidle' });
  const listPlace = await placeShowing(page, `Scroll ${stamp} 6.`);
  await scrollTo(listPlace);
  await page.getByRole('list', { name: 'Open' }).getByRole('link', { name: `Scroll ${stamp} 6.` }).click();
  await expect(task).toBeInViewport();
  await expect.poll(top).toBe(0);
  await scrollTo(700);

  // The sidebar starts afresh, on this page and on others.
  await workspace.getByRole('link', { name: 'Home', exact: true }).click();
  await expect(list).toBeInViewport();
  await expect.poll(top).toBe(0);
  await page.goBack();
  await expect(task).toBeAttached();
  await expect.poll(top).toBe(700);

  // The task's own way back, which is at its top, returns to the place in the list.
  await page.getByRole('main').getByRole('link', { name: 'Back' }).click();
  await expect(list).toBeAttached();
  await expect.poll(top).toBe(listPlace);
  // Pressing Back had scrolled the ticket to its top.
  await page.goForward();
  await expect(task).toBeInViewport();
  await scrollTo(700);

  // Another page starts at its top as well, and does not cost the task its place.
  await workspace.getByRole('link', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/settings/);
  await expect.poll(top).toBe(0);
  await page.goBack();
  await expect(task).toBeAttached();
  await expect.poll(top).toBe(700);
  await page.goBack();
  await expect(list).toBeAttached();
  await expect.poll(top).toBe(listPlace);

  // A reload keeps the place on the page, and the ones behind it.
  await page.goForward();
  await expect(task).toBeAttached();
  await expect.poll(top).toBe(700);
  await page.reload({ waitUntil: 'networkidle' });
  await expect(task).toBeAttached();
  await expect.poll(top).toBe(700);
  await page.goBack();
  await expect(list).toBeAttached();
  await expect.poll(top).toBe(listPlace);

  for (const id of ids) for (const action of ['cancel', 'delete']) await context.request.post('/api/agent-tasks', { headers, data: { action, id } });
});

test('ordinary pages open at their top, and Back, Forward and a reload return to where they were', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 400 });
  const content = page.locator('#app-content');
  const top = () => content.evaluate((element) => Math.round(element.scrollTop));
  const scrollTo = async (y: number) => {
    await expect.poll(() => content.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(y);
    await content.evaluate((element, to) => element.scrollTo(0, to), y);
    await expect.poll(top).toBe(y);
  };
  const follow = async (name: string, within = 'Workspace') => {
    await page.getByRole('navigation', { name: within }).getByRole('link', { name }).click();
    await expect(page.getByRole('main').getByRole('heading', { name: name === 'Integrations' ? 'Settings' : name, level: 1 })).toBeAttached();
    await expect(page).toHaveURL(new RegExp(`/app/${name.toLowerCase()}$`));
  };

  await page.goto('/app/integrations', { waitUntil: 'networkidle' });
  await scrollTo(250);
  await follow('Settings');
  await expect.poll(top).toBe(0);
  await follow('Integrations', 'Settings');
  // The same page followed to again is a new visit.
  await expect.poll(top).toBe(0);
  await scrollTo(120);
  await follow('Agents');
  await expect.poll(top).toBe(0);

  await page.goBack();
  await expect.poll(top).toBe(120);
  await page.goBack();
  await expect(page).toHaveURL(/settings/);
  await expect.poll(top).toBe(0);
  await page.goBack();
  await expect(page).toHaveURL(/integrations/);
  await expect.poll(top).toBe(250);
  await page.reload({ waitUntil: 'networkidle' });
  await expect.poll(top).toBe(250);
  await page.goForward();
  await expect(page).toHaveURL(/settings/);
  await page.goForward();
  await expect(page).toHaveURL(/integrations/);
  await expect.poll(top).toBe(120);
});

test('a change within a page does not move it', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 400 });
  await page.goto('/app/library', { waitUntil: 'networkidle' });
  const content = page.locator('#app-content');
  // Tall whatever the library holds.
  await content.evaluate((element) => ((element.firstElementChild as HTMLElement).style.minHeight = '2000px'));
  await content.evaluate((element) => element.scrollTo(0, 60));
  const notes = page.getByRole('main').getByRole('button', { name: /^Notes/ }).first();
  await notes.evaluate((element) => (element as HTMLElement).click());
  await expect(page).toHaveURL(/filter=note/);
  await page.waitForTimeout(300);
  expect(await content.evaluate((element) => Math.round(element.scrollTop))).toBe(60);
});

test('Skip to content moves the keyboard there and leaves Agent work open', async ({ page }) => {
  await page.goto('/app/agents', { waitUntil: 'networkidle' });
  await page.getByRole('link', { name: 'Skip to content' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#app-content')).toBeFocused();
  await expect(page).toHaveURL(/\/app\/agents$/);
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  // A link to a place in the page is not a task either.
  await page.goto('/app/agents#app-content', { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  await expect(page.getByText('No ticket has the id')).toHaveCount(0);
});

test('Agent work keeps its places over a slow connection', async ({ page, context }) => {
  await page.setViewportSize({ width: 1024, height: 400 });
  const headers = { origin: 'http://127.0.0.1:4173' };
  const stamp = Date.now();
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const brief = Array.from({ length: 60 }, (_, line) => `Line ${line}`).join('\n\n');
    const made = await context.request.post('/api/agent-tasks', { headers, data: { action: 'create', title: `Slow ${stamp} ${i}.`, brief } });
    ids.push(((await made.json()) as { id: string }).id);
  }
  const content = page.locator('#app-content');
  const top = () => content.evaluate((element) => Math.round(element.scrollTop));
  const scrollTo = async (y: number) => {
    await content.evaluate((element, to) => element.scrollTo(0, to), y);
    await expect.poll(top).toBe(y);
  };
  const workspace = page.getByRole('navigation', { name: 'Workspace' });
  const list = page.getByRole('heading', { name: 'Home', exact: true });
  const task = page.getByRole('heading', { name: `Slow ${stamp} 6.` });

  // The list arriving does not take a person away from the task they are writing.
  let slowList = true;
  await page.route('**/api/agent-tasks?view=overview', async (route) => {
    if (slowList) await new Promise((resolve) => setTimeout(resolve, 4_000));
    await route.continue();
  });
  await page.goto('/app');
  // Until the page is live, a press does nothing.
  await expect(async () => {
    await page.getByRole('button', { name: 'New ticket' }).click({ timeout: 500 });
    await expect(page.getByLabel('Details')).toBeVisible({ timeout: 500 });
  }).toPass();
  await scrollTo(100);
  await expect(page.getByRole('list', { name: 'Open' }).getByRole('link', { name: `Slow ${stamp} 6.` })).toBeAttached();
  expect(await top()).toBe(100);
  slowList = false;
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  const listPlace = await placeShowing(page, `Slow ${stamp} 6.`);
  await scrollTo(listPlace);
  await page.getByRole('list', { name: 'Open' }).getByRole('link', { name: `Slow ${stamp} 6.` }).click();
  await expect(task).toBeAttached();
  await expect.poll(top).toBe(0);
  await scrollTo(700);
  await workspace.getByRole('link', { name: 'Home', exact: true }).click();
  await expect(list).toBeAttached();
  await expect.poll(top).toBe(0);
  await page.waitForLoadState('networkidle');

  // The page changes before the router has settled. A second Back in between must not mix two places up.
  await page.route('**/_serverFn/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await route.continue();
  });
  await page.goBack({ waitUntil: 'commit' });
  await expect(task).toBeAttached();
  await expect.poll(top).toBe(700);
  await page.goBack({ waitUntil: 'commit' });
  await expect(list).toBeAttached();
  await expect.poll(top).toBe(listPlace);
  await page.waitForTimeout(1_500);
  await page.goForward();
  await expect(task).toBeAttached();
  await expect.poll(top).toBe(700);
  await page.waitForTimeout(1_500);
  await page.goForward();
  await expect(list).toBeAttached();
  await expect.poll(top).toBe(0);
  await page.waitForTimeout(1_500);

  // From one visit of the list straight to another, past the task between them.
  await page.evaluate(() => history.go(-2));
  await expect.poll(top).toBe(listPlace);
  await page.waitForTimeout(1_500);
  await page.goForward();
  await expect(task).toBeAttached();
  await expect.poll(top).toBe(700);
  await page.waitForTimeout(1_500);

  // An open task stays open until the next page is there.
  await workspace.getByRole('link', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/settings/);
  await expect(task).toBeAttached();
  await expect(page.getByRole('main').getByRole('heading', { name: 'Settings', level: 1 })).toBeAttached();
  await expect.poll(top).toBe(0);

  for (const id of ids) for (const action of ['cancel', 'delete']) await context.request.post('/api/agent-tasks', { headers, data: { action, id } });
});

test('a person sees who is at work and can write to them', async ({ page }) => {
  await page.goto('/app/agents', { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  const text = `Freeze deploys ${Date.now()}`;
  // On a phone the messages take the list's place.
  await page.getByRole('button', { name: 'Messages' }).first().click();
  await page.getByLabel('Message your agents').fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const message = page.getByRole('list', { name: 'Messages' }).getByRole('listitem').filter({ hasText: text });
  await expect(message).toContainText('You to everyone');
  await expect(message).toContainText('Not read yet');
  await expect(message).toBeInViewport();
  await expect(page.getByLabel('Message your agents')).toHaveValue('');
  await expect(page.getByLabel('Message your agents')).toBeInViewport({ ratio: 1 });
  page.once('dialog', (dialog) => void dialog.accept());
  await message.hover();
  await message.getByRole('button', { name: 'Delete' }).click();
  await expect(message).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to agents' }).click();
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
});

test('agents are listed on their computers, and choosing one shows and sends only its messages', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const now = new Date().toISOString();
  const agent = (name: string, more: object = {}) => ({ agent: name, label: name, connection: 'Claude', computer: null, computer_id: null, doing: null, project: null, workspace: null, active: false, last_seen: now, tasks: [], unread: 0, ...more });
  const message = (id: number, from: string, to: string, text: string, more: object = {}) => ({ id, from, to, text, at: now, connection: 'Claude', read_by: [], waiting_for: [to], ...more });
  const mini = 'Claude Code · billing · Mac mini';
  const codex = 'Codex · Linux laptop';
  const sent: unknown[] = [];
  await page.route('**/api/agent-room', async (route) => {
    if (route.request().method() === 'POST') { sent.push(route.request().postDataJSON()); return route.fulfill({ status: 201, json: {} }); }
    return route.fulfill({ json: {
      agents: [agent(mini, { computer: 'Mac mini', active: true, doing: 'Moving invoices', tasks: [{ id: 'tsk_1', title: 'Migrate billing' }] }), agent(codex, { computer: 'Linux laptop', computer_id: 'c2', doing: 'Writing tests', unread: 1 }), agent('Claude · cloud', { computer: 'cloud' })],
      messages: [message(2, mini, codex, 'Test two writers.'), message(1, mini, 'Claude · cloud', 'Publish the notes.')],
    } });
  });
  const computer = (id: string, name: string, connected = true) => ({ id, name, connected, last_used: null, agents: [{ agent: 'Codex', connected, can_write: true }], eavesy_app: false });
  await page.route('**/api/computers', (route) => route.fulfill({ json: [computer('c1', 'Will’s Mac mini'), computer('c2', 'Linux laptop'), computer('c3', 'MacBook Pro', false)] }));
  await page.goto('/app/agents', { waitUntil: 'networkidle' });

  await expect(page.getByText('1 at work · 2 computers connected')).toBeVisible();
  const billing = page.getByRole('list', { name: 'Agents on Will’s Mac mini' }).getByRole('button');
  await expect(billing).toContainText('Moving invoices');
  await expect(billing).toContainText('Migrate billing');
  const messages = page.getByRole('list', { name: 'Messages' }).getByRole('listitem');
  await expect(messages).toHaveText([/Publish the notes/, /Test two writers/]);

  const linux = page.getByRole('list', { name: 'Agents on Linux laptop' }).getByRole('button');
  await linux.click();
  await expect(linux).toHaveAttribute('aria-pressed', 'true');
  await expect(messages).toHaveText([/Test two writers/]);
  await expect(page.getByText('Not at work now. It reads this when it next starts.')).toBeVisible();
  const field = page.getByLabel(`Message ${codex}`);
  await field.fill('Start with refunds.');
  await field.press('Enter');
  await expect(field).toHaveValue('');
  expect(sent).toEqual([{ action: 'send', text: 'Start with refunds.', to: codex }]);
  await page.keyboard.press('Escape');
  await expect(messages).toHaveCount(2);

  const gone = page.getByRole('region', { name: 'MacBook Pro' });
  await expect(gone).toContainText('Not connected');
  await gone.getByRole('button', { name: 'Reconnect' }).click();
  await expect(gone).toContainText('connect.sh');
});

test('people are added to one project with a level each, and taken out again', async ({ page, context }) => {
  const headers = { origin: 'http://127.0.0.1:4173' };
  const name = `Launch ${Date.now()}`;
  expect((await context.request.post('/api/projects', { headers, data: { name } })).ok()).toBe(true);
  // The teammate is made up here; who may change what is covered in test/workers/project-people.test.ts.
  let role: string | null = null;
  await page.route('**/api/projects/*/people', async (route) => {
    if (route.request().method() === 'PUT') {
      role = (route.request().postDataJSON() as { role: string | null }).role;
      return route.fulfill({ json: { ok: true } });
    }
    const people = [
      { userId: 'me', name: 'Local tester', email: 'me@example.com', role: role ? 'manage' : null, owner: true },
      { userId: 'sam', name: 'Sam Lee', email: 'sam@example.com', role, owner: false },
    ];
    return route.fulfill({ json: { me: 'me', manages: true, people } });
  });
  await page.goto('/app/projects', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: `Options for ${name}` }).click();
  await page.getByRole('menuitem', { name: 'People' }).click();
  const panel = page.getByRole('region', { name: `People in ${name}` });
  await expect(panel.getByText('Owner', { exact: true })).toBeVisible();
  const level = panel.getByLabel('What Sam Lee can do');
  await expect(level).toHaveValue('');
  await level.selectOption({ label: 'Can work' });
  await expect(level).toBeEnabled();
  await expect(level).toHaveValue('work');
  expect(role).toBe('work');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await level.selectOption({ label: 'No access' });
  await expect(level).toHaveValue('');
  await panel.getByRole('button', { name: 'Done' }).click();
  await expect(panel).toHaveCount(0);
});

test('a person answers an agent’s question, and their words stand on it', async ({ page, context }) => {
  const headers = { origin: 'http://127.0.0.1:4173' };
  const title = `Ship on Friday? ${Date.now()}`;
  const { id } = (await (await context.request.post('/api/agent-tasks', { headers, data: { action: 'create', kind: 'question', title, brief: 'It is ready.', forAgent: 'user' } })).json()) as { id: string };
  await page.goto(`/app/agents#${id}`, { waitUntil: 'networkidle' });
  await expect(page.getByText('Waiting for you', { exact: true })).toBeVisible();
  await page.getByLabel('Your answer').fill('Yes, after QA.');
  await page.getByRole('button', { name: 'Answer', exact: true }).click();
  await expect(page.getByText('Answered', { exact: true })).toBeVisible();
  await expect(page.locator('blockquote', { hasText: 'Yes, after QA.' })).toBeVisible();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await context.request.post('/api/agent-tasks', { headers, data: { action: 'delete', id } });
});

test('a note is put on a ticket from its own page', async ({ page, context }) => {
  const headers = { origin: 'http://127.0.0.1:4173' };
  const title = `Fix the export ${Date.now()}`;
  await context.request.post('/api/agent-tasks', { headers, data: { action: 'create', title, brief: 'Last row is missing.' } });
  const { id } = (await (await context.request.post('/api/captures', { headers, data: { text: 'The CSV stops at row 99.', title: 'Export notes' } })).json()) as { id: string };
  await page.goto(`/app/captures/${id}`, { waitUntil: 'networkidle' });
  const open = page.getByRole('button', { name: 'Add to ticket' });
  await open.click();
  const picker = page.getByRole('dialog', { name: 'Add to ticket' });
  await picker.getByRole('textbox').fill(title);
  await picker.getByRole('textbox').press('Enter');
  await page.getByRole('status').getByRole('link', { name: title }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Export notes' }).first()).toBeVisible();

  // The same at a phone's width, naming a new ticket.
  await page.setViewportSize({ width: 390, height: 740 });
  await page.goto(`/app/captures/${id}`, { waitUntil: 'networkidle' });
  await open.click();
  await picker.getByRole('textbox').fill('Say why the export stopped');
  await expect(picker).toBeInViewport({ ratio: 1 });
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await picker.getByRole('button', { name: /New ticket/ }).click();
  await expect(page.getByRole('status').getByRole('link', { name: 'Say why the export stopped' })).toBeVisible();
});
