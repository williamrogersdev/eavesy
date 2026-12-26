/**
 * The Claude models an account can choose between, in Settings on the web
 * and in the Mac app. Stored as the model id, or null for "Eavesy's default",
 * so a better default later reaches everyone who never chose.
 *
 * Only models that take the same requests are listed: adaptive thinking,
 * structured output, no sampling parameters. Adding one means checking the
 * calls in `summarize.ts`, `meeting-summary.ts`, `chat-meeting.ts` and
 * `server/assistant.ts` against it.
 */
export const MODEL_CHOICES = [
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'Fastest, and the least thorough.' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', note: 'Balanced: quick and thorough.' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', note: 'Most thorough, and slower.' },
] as const;

export type ModelChoice = (typeof MODEL_CHOICES)[number]['id'];

/** What writes a meeting's notes and answers questions about it, unless the account chose. */
export const DEFAULT_NOTES_MODEL: ModelChoice = 'claude-sonnet-5-5';
/** What Eavesy's assistant runs on, unless the account chose. */
export const DEFAULT_ASSISTANT_MODEL: ModelChoice = 'claude-sonnet-5-5';

export function isModelChoice(value: unknown): value is ModelChoice {
  return typeof value === 'string' && MODEL_CHOICES.some((choice) => choice.id === value);
}

/**
 * The model to use for a stored choice. A choice that is no longer offered
 * (a retired model) falls back to the default rather than failing the call.
 */
export function chosenModel(stored: string | null | undefined, fallback: ModelChoice): ModelChoice {
  return isModelChoice(stored) ? stored : fallback;
}

/** The model's name as Settings shows it, for an id that may no longer be offered. */
export function modelName(id: ModelChoice): string {
  return MODEL_CHOICES.find((choice) => choice.id === id)?.name ?? id;
}

/** The choices for a settings menu: the default first (value ''), then each model. */
export function modelOptions(fallback: ModelChoice): { value: string; label: string }[] {
  return [
    { value: '', label: `Default (${modelName(fallback).replace('Claude ', '')})` },
    ...MODEL_CHOICES.map((choice) => ({ value: choice.id, label: choice.name })),
  ];
}

/** What to say under the menu about the model in use. */
export function modelNote(stored: string | null | undefined, fallback: ModelChoice): string {
  const id = chosenModel(stored, fallback);
  return MODEL_CHOICES.find((choice) => choice.id === id)?.note ?? '';
}

export const AI_PROVIDERS = ['anthropic', 'openai', 'gemini', 'openrouter'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const ASSISTANT_EFFORTS = ['low', 'medium', 'high'] as const;
export type AssistantEffort = (typeof ASSISTANT_EFFORTS)[number];
export const DEFAULT_ASSISTANT_EFFORT: AssistantEffort = 'medium';

export function isAssistantEffort(value: unknown): value is AssistantEffort {
  return typeof value === 'string' && ASSISTANT_EFFORTS.includes(value as AssistantEffort);
}

export function chosenEffort(stored: string | null | undefined, fallback: AssistantEffort = DEFAULT_ASSISTANT_EFFORT): AssistantEffort {
  return isAssistantEffort(stored) ? stored : fallback;
}

export interface AssistantModelSpec {
  id: string;
  provider: AiProvider;
  /** Model identifier sent to that provider (e.g. `claude-sonnet-5-5`, `gpt-5.4`, `anthropic/claude-sonnet-4.6`). */
  model: string;
  name: string;
  badge: string;
  note: string;
  /** Provider key required when not built-in. Anthropic models run on platform credits or BYO Anthropic key. */
  requiresKey?: Exclude<AiProvider, 'anthropic'>;
  supportsThinking: boolean;
}

export const ASSISTANT_MODEL_CATALOG: readonly AssistantModelSpec[] = [
  {
    id: 'claude-sonnet-5-5',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    badge: 'Balanced',
    note: 'Balanced: smart tool use and adaptive thinking.',
    supportsThinking: true,
  },
  {
    id: 'claude-opus-5-5',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    badge: 'Deepest',
    note: 'Most thorough, for questions that span many meetings.',
    supportsThinking: true,
  },
  {
    id: 'claude-haiku-5-5',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    badge: 'Fast',
    note: 'Fastest built-in model for quick lookups.',
    supportsThinking: false,
  },
  {
    id: 'openai:gpt-5.4',
    provider: 'openai',
    model: 'gpt-5.4',
    name: 'GPT-5.4',
    badge: 'Flagship',
    note: 'OpenAI flagship reasoning and tool use.',
    requiresKey: 'openai',
    supportsThinking: true,
  },
  {
    id: 'openai:gpt-5.4-mini',
    provider: 'openai',
    model: 'gpt-5.4-mini',
    name: 'GPT-5.4 mini',
    badge: 'Fast',
    note: 'Fast OpenAI model with reasoning support.',
    requiresKey: 'openai',
    supportsThinking: true,
  },
  {
    id: 'openai:o3',
    provider: 'openai',
    model: 'o3',
    name: 'OpenAI o3',
    badge: 'Reasoning',
    note: 'Deep multi-step analytical reasoning.',
    requiresKey: 'openai',
    supportsThinking: true,
  },
  {
    id: 'openai:gpt-4.1',
    provider: 'openai',
    model: 'gpt-4.1',
    name: 'GPT-4.1',
    badge: 'Reliable',
    note: 'Fast non-reasoning OpenAI model.',
    requiresKey: 'openai',
    supportsThinking: false,
  },
  {
    id: 'gemini:gemini-2.5-pro',
    provider: 'gemini',
    model: 'gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    badge: 'Deep',
    note: 'Long-context Google Gemini reasoning model.',
    requiresKey: 'gemini',
    supportsThinking: true,
  },
  {
    id: 'gemini:gemini-2.5-flash',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    badge: 'Fast',
    note: 'High-speed Google Gemini model.',
    requiresKey: 'gemini',
    supportsThinking: true,
  },
  {
    id: 'openrouter:anthropic/claude-sonnet-4.6',
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-4.6',
    name: 'Claude Sonnet 4.6 (OR)',
    badge: 'OpenRouter',
    note: 'Anthropic Sonnet billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: false,
  },
  {
    id: 'openrouter:openai/gpt-5.4',
    provider: 'openrouter',
    model: 'openai/gpt-5.4',
    name: 'GPT-5.4 (OR)',
    badge: 'OpenRouter',
    note: 'OpenAI GPT-5.4 billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: true,
  },
  {
    id: 'openrouter:google/gemini-2.5-pro',
    provider: 'openrouter',
    model: 'google/gemini-2.5-pro',
    name: 'Gemini 2.5 Pro (OR)',
    badge: 'OpenRouter',
    note: 'Google Gemini 2.5 Pro billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: false,
  },
  {
    id: 'openrouter:deepseek/deepseek-r1',
    provider: 'openrouter',
    model: 'deepseek/deepseek-r1',
    name: 'DeepSeek R1 (OR)',
    badge: 'OpenRouter',
    note: 'DeepSeek R1 reasoning billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: false,
  },
];

const CUSTOM_OPENROUTER_RE = /^openrouter:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i;

export function isAssistantModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (ASSISTANT_MODEL_CATALOG.some((entry) => entry.id === trimmed)) return true;
  return CUSTOM_OPENROUTER_RE.test(trimmed);
}

export function providerForModel(modelId: string): AiProvider {
  if (modelId.startsWith('openai:')) return 'openai';
  if (modelId.startsWith('gemini:')) return 'gemini';
  if (modelId.startsWith('openrouter:')) return 'openrouter';
  return 'anthropic';
}

export function rawProviderModel(modelId: string): string {
  const known = ASSISTANT_MODEL_CATALOG.find((entry) => entry.id === modelId);
  if (known) return known.model;
  const colon = modelId.indexOf(':');
  return colon > 0 ? modelId.slice(colon + 1) : modelId;
}

export function assistantModelInfo(modelId: string | null | undefined): AssistantModelSpec {
  const effective = modelId && isAssistantModelId(modelId) ? modelId : DEFAULT_ASSISTANT_MODEL;
  const known = ASSISTANT_MODEL_CATALOG.find((entry) => entry.id === effective);
  if (known) return known;
  return {
    id: effective,
    provider: 'openrouter',
    model: rawProviderModel(effective),
    name: rawProviderModel(effective),
    badge: 'Custom',
    note: 'Custom OpenRouter model.',
    requiresKey: 'openrouter',
    supportsThinking: false,
  };
}

export interface ConnectedProviders {
  anthropic?: boolean;
  openai?: boolean;
  gemini?: boolean;
  openrouter?: boolean;
}

export function hasProviderKeyForModel(modelId: string, connected: ConnectedProviders): boolean {
  const info = assistantModelInfo(modelId);
  if (!info.requiresKey) return true;
  return Boolean(connected[info.requiresKey]);
}

export function chosenAssistantModel(
  stored: string | null | undefined,
  connected?: ConnectedProviders,
  fallback: string = DEFAULT_ASSISTANT_MODEL,
): string {
  if (!isAssistantModelId(stored)) return fallback;
  if (connected && !hasProviderKeyForModel(stored, connected)) return fallback;
  return stored;
}
