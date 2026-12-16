// Filing by context and note titles: the cases that are easy to get wrong.
import { describe, expect, test } from 'bun:test';
import { projectsNamedIn } from './projects';
import { noteTitleAfterEdit, noteTitleFromText } from './captures/note-title';

const projects = [
  { name: 'Eavesy', match: ['eavesy'] },
  { name: 'Mac app', match: ['eavesy-desktop'] },
  { name: 'Web', match: [] as string[] },
  { name: 'Notes', match: [] as string[] },
];
const names = (text: string) => projectsNamedIn(projects, text).map((m) => m.project.name).sort();

describe('projectsNamedIn', () => {
  test('one specific term files under that project', () => expect(names('repo eavesy-desktop')).toEqual(['Mac app']));
  test('two independent terms are both reported (so save_note leaves the note unfiled)', () => expect(names('eavesy web')).toEqual(['Eavesy', 'Web']));
  test('a standalone "eavesy" next to "eavesy-desktop" is an independent mention, not part of the longer term', () =>
    expect(names('eavesy and eavesy-desktop')).toEqual(['Eavesy', 'Mac app']));
  test('"eavesy-desktop" alone does not also name "Eavesy"', () => expect(names('eavesy-desktop')).toEqual(['Mac app']));
  test('a project with no match words is matched by its bare name, so common words file notes', () => {
    expect(names('my-web-app')).toEqual(['Web']);
    expect(names('release notes')).toEqual(['Notes']);
  });
  test('empty context names nothing', () => expect(names('   ')).toEqual([]));
});

describe('note titles after an edit', () => {
  test('an automatic title follows the first line', () =>
    expect(noteTitleAfterEdit({ current: noteTitleFromText('Old line\nbody'), before: 'Old line\nbody', after: 'New line\nbody' })).toBe(noteTitleFromText('New line\nbody')));
  test('a title the user chose is kept', () =>
    expect(noteTitleAfterEdit({ current: 'Chosen', before: 'Old line', after: 'New line' })).toBeUndefined());
});
