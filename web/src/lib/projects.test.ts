import { describe, expect, test } from 'bun:test';
import { cleanList, combinedContext, matchProject, PROJECT_LIMITS, projectsNamedIn, projectTerms, projectWords, wordsToFields } from './projects';

const eavesy = { name: 'eavesy', match: [] as string[] };
const desktop = { name: 'Desktop app', match: ['eavesy-desktop'] };
const pallet = { name: 'pallet-site', match: ['repackify'] };

describe('matchProject', () => {
  test('matches the name as a whole word in the window title', () => {
    expect(matchProject([eavesy, pallet], { app: 'Cursor', title: 'summarize.ts — eavesy' })).toBe(eavesy);
  });

  test('does not match inside another word', () => {
    expect(matchProject([eavesy], { app: 'Cursor', title: 'eavesydrop — notes' })).toBeNull();
  });

  test('the longest matching term wins', () => {
    expect(matchProject([eavesy, desktop], { app: 'Terminal', title: '~/code/eavesy-desktop' })).toBe(desktop);
  });

  test('uses match terms instead of the name when set', () => {
    expect(matchProject([pallet], { app: 'Code', title: 'repackify/api' })).toBe(pallet);
    expect(matchProject([pallet], { app: 'Code', title: 'pallet-site' })).toBeNull();
  });

  test('falls back to the app name, and handles no window', () => {
    expect(matchProject([{ name: 'Figma', match: [] }], { app: 'Figma', title: null })?.name).toBe('Figma');
    expect(matchProject([eavesy], null)).toBeNull();
    expect(matchProject([eavesy], { app: null, title: '  ' })).toBeNull();
  });
});

test('combinedContext adds the user\'s custom words after the project', () => {
  expect(combinedContext('Standup.', null, ['Kubernetes'])).toBe('More terms (spell exactly like this): Kubernetes\n\nStandup.');
  expect(combinedContext(null, null, [])).toBeNull();
});

test('projectTerms lists the vocabulary, then the names in the people line', () => {
  expect(projectTerms({ vocabulary: ['Tauri', 'D1'], people: 'Maya (design), Alex' })).toEqual(['Tauri', 'D1', 'Maya', 'Alex']);
  expect(projectTerms(null)).toEqual([]);
});

test('cleanList trims and drops duplicates regardless of case', () => {
  expect(cleanList([' Tauri ', 'tauri', '', 'D1'])).toEqual(['Tauri', 'D1']);
});

test('combinedContext joins the project and the note', () => {
  const project = { id: 'p', name: 'eavesy', about: 'Mac recorder.', vocabulary: ['D1'], people: null, match: [] };
  expect(combinedContext('Focus on sync.', project)).toBe(
    'Project: eavesy\nAbout: Mac recorder.\nTerms (spell exactly like this): D1\n\nFocus on sync.',
  );
  expect(combinedContext(null, null)).toBeNull();
});

test('projectWords merges the people line into the words without duplicates', () => {
  expect(projectWords({ vocabulary: ['Tauri', 'Maya'], people: 'maya (design), Alex' })).toEqual(['Tauri', 'Maya', 'Alex']);
  expect(projectWords({ vocabulary: [], people: null })).toEqual([]);
});

test('wordsToFields stores words as vocabulary and clears the people line', () => {
  expect(wordsToFields(['Tauri', 'tauri', 'Alex'])).toEqual({ vocabulary: ['Tauri', 'Alex'], people: null });
});

test('wordsToFields keeps every word exactly as typed, up to the limit', () => {
  const odd = ['Acme (EU)', 'a;b', 'x'.repeat(PROJECT_LIMITS.term)];
  expect(projectWords(wordsToFields(odd))).toEqual(odd);
  const words = Array.from({ length: PROJECT_LIMITS.vocabulary + 2 }, (_, index) => `w${index}`);
  expect(wordsToFields(words)).toEqual({ vocabulary: words.slice(0, PROJECT_LIMITS.vocabulary), people: null });
});

describe('projectsNamedIn', () => {
  test('finds the one project a text names, with the word that matched', () => {
    expect(projectsNamedIn([eavesy, pallet], 'repo ~/dev/Repackify')).toEqual([{ project: pallet, term: 'repackify' }]);
  });

  test('keeps only the longer word when one matched word contains another', () => {
    expect(projectsNamedIn([eavesy, desktop], 'cwd eavesy-desktop/src')).toEqual([{ project: desktop, term: 'eavesy-desktop' }]);
  });

  test('returns every project when the text names unrelated ones', () => {
    expect(projectsNamedIn([eavesy, desktop, pallet], 'eavesy and repackify').map((match) => match.project)).toEqual([eavesy, pallet]);
  });

  test('returns both of two projects that answer to the same word', () => {
    const twin = { name: 'EAVESY', match: [] as string[] };
    expect(projectsNamedIn([eavesy, twin], 'eavesy')).toHaveLength(2);
  });

  test('matches nothing in part of a word or an empty text', () => {
    expect(projectsNamedIn([eavesy], 'eavesydropping')).toEqual([]);
    expect(projectsNamedIn([eavesy], '   ')).toEqual([]);
  });
});

describe('a mention inside a longer one, and one standing on its own', () => {
  const p = (name: string, match: string[] = []) => ({ name, match });
  const projects = [p('Eavesy', ['eavesy']), p('Mac app', ['eavesy-desktop']), p('Web'), p('Notes')];
  const named = (text: string) => projectsNamedIn(projects, text).map((m) => `${m.project.name}:${m.term}`);

  test('a word inside a longer project word is that project’s only', () => {
    expect(named('working in eavesy-desktop')).toEqual(['Mac app:eavesy-desktop']);
  });

  test('the same word on its own elsewhere still names its project, so the text is ambiguous', () => {
    expect(named('eavesy and eavesy-desktop')).toEqual(['Eavesy:eavesy', 'Mac app:eavesy-desktop']);
    expect(named('eavesy web and eavesy-desktop')).toEqual(['Eavesy:eavesy', 'Mac app:eavesy-desktop', 'Web:Web']);
  });

  test('a bare folder name that is a project name matches it', () => {
    expect(named('web')).toEqual(['Web:Web']);
    expect(named('notes')).toEqual(['Notes:Notes']);
  });
});

