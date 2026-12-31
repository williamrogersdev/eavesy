import { expect, test } from '@playwright/test';

test('a project has everything on one page, and a note in General moves into it', async ({ context, baseURL, page }) => {
  await context.addCookies([{ name: 'eavesy_local_test', value: '1', url: baseURL! }]);
  await page.setViewportSize({ width: 1280, height: 900 });
  const headers = { origin: baseURL! };
  const name = `Repack ${Date.now()}`;
  const post = async (path: string, data: object) => {
    const response = await page.request.post(path, { headers, data });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as { id: string; project?: { id: string } };
  };
  const project = (await post('/api/projects', { name })).project!.id;
  await post('/api/captures', { title: `${name} loose`, text: 'Not filed yet.' });

  await page.goto('/app/projects/general', { waitUntil: 'networkidle' });
  await page.getByPlaceholder('Search notes in General').fill(`${name} loose`);
  await expect(page.getByRole('region', { name: 'Notes' }).getByRole('listitem')).toHaveCount(1);
  // The note names the project, so the page offers it first.
  await page.getByRole('button', { name: `Move to ${name}` }).click();
  await expect(page.getByText('No note here has all of those words.')).toBeVisible();

  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Projects' }).click();
  // The log beside the list links to the note, which has the project's name in its own.
  await page.getByRole('main').locator(`a[href="/app/projects/${project}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/app/projects/${project}$`));
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: `${name} loose` }).first()).toBeVisible();
  await expect(page.getByText('Only you. Nobody else sees anything here.')).toBeVisible();

  await page.getByLabel('Message the agents here').fill('Start with the labels.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Messages' })).toContainText('Start with the labels.');

  await page.getByRole('button', { name: 'New task' }).click();
  await page.getByLabel('Task', { exact: true }).fill(`${name} task`);
  await page.getByLabel('Details').fill('What finished looks like.');
  await page.getByRole('button', { name: 'Add task' }).click();
  await expect(page.getByRole('heading', { name: `${name} task` })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('list', { name: 'Tasks' })).toContainText(`${name} task`);

  await page.goto('/app/projects/general', { waitUntil: 'networkidle' });
  await expect(page.getByText('Start with the labels.')).toHaveCount(0);
  await page.goto('/app/projects/proj_not_there', { waitUntil: 'networkidle' });
  await expect(page.getByText('This project isn’t here')).toBeVisible();
});
