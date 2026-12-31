import { isRecord } from '@/lib/json';
import { OPENROUTER_MODELS } from '@/lib/providers/openrouter-chat';
import { MODELS } from './client';
import { ASSISTANT_MODEL_CATALOG, MODEL_CHOICES } from './model-choice';
import { WORKERS_AI_MODELS } from './workers-ai';

/**
 * Whether the models Eavesy offers are still the current ones, judged against
 * OpenRouter's public list: it needs no key and carries every vendor. The ones
 * Cloudflare runs are judged against its public model index and changelog.
 * `.github/workflows/model-freshness.yml` runs this each week.
 */

/** When someone last compared Eavesy's models with the vendors'. Move it on each time that's done. */
export const MODELS_CHECKED_ON = '2026-12-30';

const VENDORS = ['anthropic', 'openai', 'google'];

interface ListedModel {
  id: string;
  created: number;
  expires: string | null;
  chatsWithTools: boolean;
}

export interface ModelReport {
  /** Offered or used by Eavesy, and not on the list. */
  missing: string[];
  /** Offered or used by Eavesy, with a date it stops. */
  expiring: { id: string; on: string }[];
  /** Released since the last check, newest first. */
  added: { id: string; on: string }[];
}

/** A model's id on OpenRouter: Claude's own ids write 5.6 as 5-6. */
export function openRouterId(provider: string, model: string): string {
  switch (provider) {
    case 'openrouter':
      return model;
    case 'gemini':
      return `google/${model}`;
    case 'anthropic':
      return `anthropic/${model.replace(/-(\d+)-(\d+)$/, '-$1.$2')}`;
    default:
      return `${provider}/${model}`;
  }
}

/** Every chat model Eavesy offers or uses, by its id on OpenRouter. */
export function modelsInUse(): string[] {
  return [...new Set([
    ...ASSISTANT_MODEL_CATALOG.map((spec) => openRouterId(spec.provider, spec.model)),
    ...MODEL_CHOICES.map((choice) => openRouterId('anthropic', choice.id)),
    // `MODELS` also names an embedding model, which OpenRouter doesn't list.
    ...Object.values(MODELS).filter((id) => id.startsWith('claude-')).map((id) => openRouterId('anthropic', id)),
    ...Object.values(OPENROUTER_MODELS),
  ])].sort();
}

export function parseModelList(json: unknown): ListedModel[] {
  const rows = isRecord(json) && Array.isArray(json.data) ? json.data.filter(isRecord) : [];
  return rows.flatMap((row) => {
    if (typeof row.id !== 'string') return [];
    const output = isRecord(row.architecture) ? row.architecture.output_modalities : undefined;
    return [{
      id: row.id,
      created: typeof row.created === 'number' ? row.created : 0,
      expires: typeof row.expiration_date === 'string' ? row.expiration_date.slice(0, 10) : null,
      chatsWithTools: Array.isArray(output) && output.length === 1 && output[0] === 'text'
        && Array.isArray(row.supported_parameters) && row.supported_parameters.includes('tools'),
    }];
  });
}

export function checkModels(listed: ListedModel[], inUse: string[], checkedOn: string): ModelReport {
  const byId = new Map(listed.map((model) => [model.id, model]));
  const day = (model: ListedModel) => new Date(model.created * 1000).toISOString().slice(0, 10);
  return {
    missing: inUse.filter((id) => !byId.has(id)),
    expiring: inUse.flatMap((id) => {
      const on = byId.get(id)?.expires;
      return on ? [{ id, on }] : [];
    }),
    added: listed
      // `~vendor/name` is an alias and `name:batch` a way of running the same model.
      .filter((model) => VENDORS.includes(model.id.split('/')[0]) && !model.id.includes(':') && model.chatsWithTools)
      .filter((model) => day(model) > checkedOn && !inUse.includes(model.id))
      .sort((a, b) => b.created - a.created)
      .map((model) => ({ id: model.id, on: day(model) })),
  };
}

/** A post in Cloudflare's Workers AI changelog that names a model. */
export interface ChangelogPost {
  title: string;
  link: string;
  on: string;
}

/** The model names in Cloudflare's index page, without the `@cf/vendor/` part. */
export function parseWorkersAiIndex(page: string): string[] {
  return [...new Set([...page.matchAll(/\/workers-ai\/models\/([\w.-]+)\//g)].map((match) => match[1]))];
}

export function parseWorkersAiChangelog(rss: string): ChangelogPost[] {
  return [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].flatMap(([, item]) => {
    const field = (name: string) => item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1].trim() ?? '';
    const published = Date.parse(field('pubDate'));
    const link = field('link');
    if (Number.isNaN(published) || !link.startsWith('https://developers.cloudflare.com/')) return [];
    if (!/@cf\/|\/workers-ai\/models\/[\w.-]/.test(item)) return [];
    const title = field('title').replaceAll('&apos;', "'").replaceAll('&quot;', '"').replaceAll('&amp;', '&').replace(/[[\]\\]/g, '\\$&');
    return [{ title, link, on: new Date(published).toISOString().slice(0, 10) }];
  });
}

export interface CloudflareReport {
  missing: string[];
  posts: ChangelogPost[];
  /** Why Cloudflare's models could not be checked this time. */
  failed?: string;
}

/** Whether a post retires a model Eavesy uses is left to the reader: it also names the replacements. */
export function checkWorkersAi(index: string[], posts: ChangelogPost[], checkedOn: string, inUse: string[] = Object.values(WORKERS_AI_MODELS)): CloudflareReport {
  return {
    missing: [...new Set(inUse)].filter((id) => !index.includes(id.split('/').at(-1) ?? id)),
    posts: posts.filter((post) => post.on > checkedOn),
  };
}

/** The issue to open, in Markdown, or null when there is nothing to do. */
export function reportIssue(report: ModelReport, checkedOn: string, cloudflare: CloudflareReport = { missing: [], posts: [] }): string | null {
  const sections: [string, string[]][] = [
    ['No longer listed', [...report.missing, ...cloudflare.missing].map((id) => `\`${id}\``)],
    ['Being retired', report.expiring.map(({ id, on }) => `\`${id}\` stops on ${on}`)],
    [`Released since ${checkedOn}`, report.added.map(({ id, on }) => `\`${id}\` (${on})`)],
    [`Cloudflare model news since ${checkedOn}`, cloudflare.posts.map(({ title, link, on }) => `[${title}](${link}) (${on})`)],
    ['Not checked this week', cloudflare.failed ? [`Cloudflare's models: ${cloudflare.failed}`] : []],
  ];
  const filled = sections.filter(([, lines]) => lines.length);
  if (!filled.length) return null;
  return [
    'Eavesy should run on current models. This compares the ones it offers with [OpenRouter\'s list](https://openrouter.ai/models) and [Cloudflare\'s](https://developers.cloudflare.com/workers-ai/models/).',
    ...filled.map(([title, lines]) => `## ${title}\n\n${lines.map((line) => `- ${line}`).join('\n')}`),
    'What to do: see "Updating the AI models" in [CONTRIBUTING.md](../blob/main/CONTRIBUTING.md#updating-the-ai-models).',
  ].join('\n\n');
}
