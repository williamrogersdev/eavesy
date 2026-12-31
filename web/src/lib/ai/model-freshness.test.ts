import { describe, expect, test } from 'bun:test';
import { checkModels, modelsInUse, openRouterId, parseModelList, reportIssue } from './model-freshness';

const row = (id: string, day: string, extra: Record<string, unknown> = {}) => ({
  id,
  created: Date.parse(`${day}T12:00:00Z`) / 1000,
  expiration_date: null,
  architecture: { output_modalities: ['text'] },
  supported_parameters: ['tools'],
  ...extra,
});

describe('model freshness', () => {
  test('names models as OpenRouter does', () => {
    expect(openRouterId('anthropic', 'claude-sonnet-5-6')).toBe('anthropic/claude-sonnet-5.6');
    expect(openRouterId('anthropic', 'claude-sonnet-5')).toBe('anthropic/claude-sonnet-5');
    expect(openRouterId('gemini', 'gemini-helium')).toBe('google/gemini-helium');
    expect(openRouterId('openai', 'gpt-6.2-sol')).toBe('openai/gpt-6.2-sol');
    for (const id of modelsInUse()) expect(id).toMatch(/^[a-z]+\/[a-z0-9.-]+$/);
  });

  test('reports models that are gone, going, or new since the last check', () => {
    const listed = parseModelList({
      data: [
        row('anthropic/claude-sonnet-5.6', '2026-12-21'),
        row('openai/gpt-6.2-sol', '2026-11-17', { expiration_date: '2027-06-01' }),
        row('anthropic/claude-sonnet-5.7', '2027-01-20'),
        row('openai/gpt-7', '2027-01-25'),
        // Not candidates: a variant, an alias, a picture model, one without tools, another vendor.
        row('anthropic/claude-sonnet-5.7:batch', '2027-01-20'),
        row('~anthropic/claude-sonnet-latest', '2027-01-20'),
        row('google/gemini-image', '2027-01-20', { architecture: { output_modalities: ['image', 'text'] } }),
        row('openai/gpt-7-cyber', '2027-01-20', { supported_parameters: [] }),
        row('someone/else', '2027-01-20'),
      ],
    });
    const report = checkModels(listed, ['anthropic/claude-sonnet-5.6', 'google/gemini-helium', 'openai/gpt-6.2-sol'], '2026-12-30');
    expect(report).toEqual({
      missing: ['google/gemini-helium'],
      expiring: [{ id: 'openai/gpt-6.2-sol', on: '2027-06-01' }],
      added: [{ id: 'openai/gpt-7', on: '2027-01-25' }, { id: 'anthropic/claude-sonnet-5.7', on: '2027-01-20' }],
    });
    expect(reportIssue(report, '2026-12-30')).toContain('`anthropic/claude-sonnet-5.7` (2027-01-20)');
  });

  test('says nothing when everything is current', () => {
    const listed = parseModelList({ data: [row('anthropic/claude-sonnet-5.6', '2026-12-21')] });
    expect(reportIssue(checkModels(listed, ['anthropic/claude-sonnet-5.6'], '2026-12-30'), '2026-12-30')).toBeNull();
  });
});
