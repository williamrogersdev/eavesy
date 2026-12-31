import { describe, expect, test } from 'bun:test';
import { LIBRARY_MODEL } from './workers-ai';
import { checkModels, checkWorkersAi, modelsInUse, openRouterId, parseModelList, parseWorkersAiChangelog, parseWorkersAiIndex, reportIssue } from './model-freshness';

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

  test('reports Cloudflare models that are gone, and news about its models', () => {
    const index = parseWorkersAiIndex('[a](/workers-ai/models/qwen3.8-27b/) [b](https://developers.cloudflare.com/workers-ai/models/nova-3/) [c](/workers-ai/models/)');
    expect(index).toEqual(['qwen3.8-27b', 'nova-3']);
    const item = (title: string, day: string, body: string) =>
      `<item><title>${title}</title><link>https://developers.cloudflare.com/changelog/post/x/</link><description>${body}</description><pubDate>${new Date(`${day}T00:00:00Z`).toUTCString()}</pubDate></item>`;
    const posts = parseWorkersAiChangelog([
      item('Workers AI - Cloudflare&apos;s planned deprecations', '2027-01-08', '&lt;code&gt;@cf/deepgram/nova-3&lt;/code&gt;'),
      item('Workers AI - Dashboard changes', '2027-01-07', 'Nothing about models'),
      item('Workers AI - Old news', '2026-12-14', '@cf/qwen/qwen3.8-27b'),
    ].join(''));
    const cloudflare = checkWorkersAi(index, posts, '2026-12-30', ['@cf/qwen/qwen3.8-27b', '@cf/deepgram/nova-3', '@cf/openai/whisper']);
    expect(cloudflare.missing).toEqual(['@cf/openai/whisper']);
    expect(cloudflare.posts.map((post) => post.title)).toEqual(["Workers AI - Cloudflare's planned deprecations"]);
    const none = { missing: [], expiring: [], added: [] };
    expect(reportIssue(none, '2026-12-30', cloudflare)).toContain("- [Workers AI - Cloudflare's planned deprecations](https://developers.cloudflare.com/changelog/post/x/) (2027-01-08)");
    expect(reportIssue(none, '2026-12-30', { missing: [], posts: [] })).toBeNull();
    expect(reportIssue(none, '2026-12-30', { missing: [], posts: [], failed: 'it answered 503' })).toContain("- Cloudflare's models: it answered 503");
    // By default it checks the models Eavesy runs on.
    expect(checkWorkersAi([], [], '2026-12-30').missing).toContain(LIBRARY_MODEL);
  });

  test('says nothing when everything is current', () => {
    const listed = parseModelList({ data: [row('anthropic/claude-sonnet-5.6', '2026-12-21')] });
    expect(reportIssue(checkModels(listed, ['anthropic/claude-sonnet-5.6'], '2026-12-30'), '2026-12-30')).toBeNull();
  });
});
