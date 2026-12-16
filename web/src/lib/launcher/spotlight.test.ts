import { describe, expect, test } from 'bun:test';
import { evaluateCalculation } from './calculator';
import { EAVESY_ACTIONS } from './eavesy-actions';
import { fuzzyMatch, looksLikeQuestion, parseQuickUrl, queryAffinityBonus } from './fuzzy';

describe('evaluateCalculation', () => {
  test('evaluates arithmetic, operator precedence, unary powers, and function args', () => {
    expect(evaluateCalculation('24 * 17')?.value).toBe(408);
    expect(evaluateCalculation('(1500 / 12) + 45')?.value).toBe(170);
    expect(evaluateCalculation('2^10')?.value).toBe(1024);
    expect(evaluateCalculation('-2^2')?.value).toBe(-4);
    expect(evaluateCalculation('(-2)^2')?.value).toBe(4);
    expect(evaluateCalculation('2^-3')?.value).toBeCloseTo(0.125, 6);
    expect(evaluateCalculation('1,500 * 2')?.value).toBe(3000);
    expect(evaluateCalculation('min(1,200)')?.value).toBe(1);
    expect(evaluateCalculation('max(3,100)')?.value).toBe(100);
    expect(evaluateCalculation('sqrt(144) + 8')?.value).toBe(20);
  });

  test('supports natural percentage expressions', () => {
    expect(evaluateCalculation('15% of 240')?.value).toBe(36);
    expect(evaluateCalculation('200 + 15%')?.value).toBeCloseTo(230, 6);
    expect(evaluateCalculation('200 - 25%')?.value).toBeCloseTo(150, 6);
  });

  test('ignores plain words, bare numbers, and division by zero', () => {
    expect(evaluateCalculation('Slack')).toBeNull();
    expect(evaluateCalculation('2026')).toBeNull();
    expect(evaluateCalculation('1password')).toBeNull();
    expect(evaluateCalculation('10 / 0')).toBeNull();
  });
});

describe('fuzzyMatch & ranking helpers', () => {
  test('ranks exact > prefix > acronym > word boundary > subsequence', () => {
    const exact = fuzzyMatch('slack', 'Slack');
    const prefix = fuzzyMatch('sl', 'Slack');
    const acronym = fuzzyMatch('gc', 'Google Chrome');
    const word = fuzzyMatch('chrome', 'Google Chrome');
    const subseq = fuzzyMatch('slk', 'Slack');

    expect(exact).not.toBeNull();
    expect(prefix).not.toBeNull();
    expect(acronym).not.toBeNull();
    expect(word).not.toBeNull();
    expect(subseq).not.toBeNull();

    expect(exact!.score).toBeGreaterThan(prefix!.score);
    expect(acronym!.indices).toEqual([0, 7]);
    expect(word!.indices).toEqual([7, 8, 9, 10, 11, 12]);
    expect(subseq!.indices).toEqual([0, 1, 4]);
    expect(fuzzyMatch('zzz', 'Slack')).toBeNull();
  });

  test('boosts learned query affinities for exact and prefix queries', () => {
    const affinities = { s: 2, sl: 3 };
    expect(queryAffinityBonus('s', affinities)).toBeGreaterThan(400);
    expect(queryAffinityBonus('sl', affinities)).toBe(600);
    expect(queryAffinityBonus('x', affinities)).toBe(0);
  });

  test('detects quick navigable URLs while ignoring plain search terms and filenames', () => {
    expect(parseQuickUrl('github.com/eavesy')).toBe('https://github.com/eavesy');
    expect(parseQuickUrl('https://eavesy.com')).toBe('https://eavesy.com');
    expect(parseQuickUrl('meeting notes')).toBeNull();
    expect(parseQuickUrl('slack')).toBeNull();
    expect(parseQuickUrl('report.pdf')).toBeNull();
    expect(parseQuickUrl('notes.txt')).toBeNull();
  });
});

describe('an app name typed with different spacing', () => {
  test('"chat gpt" finds ChatGPT, "vscode" finds VS Code, and the letters are highlighted', () => {
    expect(fuzzyMatch('chat gpt', 'ChatGPT')).toEqual({ score: 980, indices: [0, 1, 2, 3, 4, 5, 6] });
    expect(fuzzyMatch('chatgpt', 'Chat GPT')?.score).toBe(980);
    expect(fuzzyMatch('vscode', 'VS Code')).toEqual({ score: 980, indices: [0, 1, 3, 4, 5, 6] });
    expect(fuzzyMatch('visual studio c', 'Visual Studio Code')!.score).toBeGreaterThan(830);
  });

  test('it never beats the exact name, and two letters are too few to go on', () => {
    expect(fuzzyMatch('chatgpt', 'ChatGPT')?.score).toBe(1000);
    expect(fuzzyMatch('c g', 'ChatGPT')?.score ?? 0).toBeLessThan(600);
    // Among apps, the spaced name ranks the one it spells first.
    const apps = ['Chatty', 'ChatGPT', 'GPT Tools', 'Google Chat'];
    const ranked = apps.map((name) => ({ name, score: fuzzyMatch('chat gpt', name)?.score ?? 0 })).sort((a, b) => b.score - a.score);
    expect(ranked[0].name).toBe('ChatGPT');
  });
});

describe('the one search box', () => {
  test('a question or a sentence goes to Ask Eavesy first; a few words search', () => {
    expect(looksLikeQuestion('what did Sam say about pricing')).toBe(true);
    expect(looksLikeQuestion('what did sam say')).toBe(true);
    expect(looksLikeQuestion('pricing?')).toBe(true);
    expect(looksLikeQuestion('what sam said')).toBe(false);
    expect(looksLikeQuestion('screenshots')).toBe(false);
    expect(looksLikeQuestion('record meeting')).toBe(false);
  });

  const rank = (q: string) =>
    Object.entries(EAVESY_ACTIONS)
      .map(([id, a]) => ({ id, hit: fuzzyMatch(q, a.title, `${a.subtitle} ${a.keywords}`) }))
      .filter((r) => r.hit)
      .sort((a, b) => b.hit!.score - a.hit!.score)
      .map((r) => r.id);

  test('"screenshots" puts Your screenshots first, with Take screenshot found too', () => {
    expect(rank('screenshots')[0]).toBe('cmd:screenshot-history');
    expect(rank('screenshots')).toContain('cmd:screenshot');
  });

  test('"downloads" puts Your downloads first', () => {
    expect(rank('downloads')[0]).toBe('cmd:downloads');
  });

  test('"screenshot" puts Take screenshot first', () => {
    expect(rank('screenshot')[0]).toBe('cmd:screenshot');
    expect(rank('screenshot')).toContain('cmd:screenshot-history');
  });

  test('each capture action is found by its own name', () => {
    for (const [id, a] of Object.entries(EAVESY_ACTIONS)) expect(rank(a.title.toLowerCase())[0]).toBe(id);
  });
});
