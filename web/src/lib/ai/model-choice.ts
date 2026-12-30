/**
 * The Claude models an account can choose between, in Settings on the web
 * and in the Mac app. Stored as the model id, or null for "Eavesy's default",
 * so a better default later reaches everyone who never chose.
 *
 * Only models that take the same requests are listed: adaptive thinking,
 * structured output, no sampling parameters. Adding one means checking the
 * calls in `summarize.ts`, `meeting-summary.ts`, `chat-meeting.ts` and
 * `server/assistant.ts` against it.
 *
 * When a model is replaced, add the old id to `REPLACED_MODELS` so accounts
 * that chose it move with it. `.github/workflows/model-freshness.yml` opens an
 * issue when a listed model is behind or gone.
 */
export const MODEL_CHOICES = [
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'Fastest, and the least thorough.' },
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', note: 'Balanced: quick and thorough.' },
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', note: 'Most thorough, and slower.' },
] as const;

export type ModelChoice = (typeof MODEL_CHOICES)[number]['id'];

/** What writes a meeting's notes and answers questions about it, unless the account chose. */
export const DEFAULT_NOTES_MODEL: ModelChoice = 'claude-sonnet-5-6';
/** What Eavesy's assistant runs on, unless the account chose. */
export const DEFAULT_ASSISTANT_MODEL: ModelChoice = 'claude-sonnet-5-6';

export function isModelChoice(value: unknown): value is ModelChoice {
  return typeof value === 'string' && MODEL_CHOICES.some((choice) => choice.id === value);
}

/**
 * Models once offered, and what took their place: the same tier, at about the
 * same price. Stored choices and Mac builds from before a change still name them.
 */
const REPLACED_MODELS: Readonly<Record<string, string>> = {
  'claude-sonnet-5-5': 'claude-sonnet-5-6',
  'claude-opus-5-5': 'claude-opus-5-6',
  'openai:gpt-5.4': 'openai:gpt-6.2-sol',
  'openai:gpt-5.4-mini': 'openai:gpt-6-luna',
  'openai:o3': 'openai:gpt-6.2-sol',
  'openai:gpt-4.1': 'openai:gpt-6.1-terra',
  'gemini:gemini-2.5-pro': 'gemini:gemini-helium',
  'gemini:gemini-2.5-flash': 'gemini:gemini-3.5-flash-lite',
  'openrouter:anthropic/claude-sonnet-4.6': 'openrouter:anthropic/claude-sonnet-5.6',
  'openrouter:openai/gpt-5.4': 'openrouter:openai/gpt-6.2-sol',
  'openrouter:google/gemini-2.5-pro': 'openrouter:google/gemini-helium',
  'openrouter:deepseek/deepseek-r1': 'openrouter:deepseek/deepseek-v4-pro-0813',
};

/** The id to use now for one that was stored or sent: its replacement, or itself. */
export function currentModelId(id: string): string {
  return Object.hasOwn(REPLACED_MODELS, id) ? REPLACED_MODELS[id] : id;
}

/**
 * The model to use for a stored choice. A replaced model becomes its
 * successor; one no longer offered at all falls back to the default rather
 * than failing the call.
 */
export function chosenModel(stored: string | null | undefined, fallback: ModelChoice): ModelChoice {
  const current = stored ? currentModelId(stored) : stored;
  return isModelChoice(current) ? current : fallback;
}

/** An account's choice of notes model as Settings shows it: null when it's the default. */
export function storedNotesModel(value: unknown): ModelChoice | null {
  const current = typeof value === 'string' ? currentModelId(value) : value;
  return isModelChoice(current) ? current : null;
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
  /** Model identifier sent to that provider (e.g. `claude-sonnet-5-6`, `gpt-6.2-sol`, `anthropic/claude-sonnet-5.6`). */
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
    id: 'claude-sonnet-5-6',
    provider: 'anthropic',
    model: 'claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    badge: 'Balanced',
    note: 'Balanced: smart tool use and adaptive thinking.',
    supportsThinking: true,
  },
  {
    id: 'claude-opus-5-6',
    provider: 'anthropic',
    model: 'claude-opus-5-6',
    name: 'Claude Opus 5.6',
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
    id: 'openai:gpt-6.2-sol',
    provider: 'openai',
    model: 'gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    badge: 'Balanced',
    note: 'OpenAI’s everyday model: strong tool use at a moderate price.',
    requiresKey: 'openai',
    supportsThinking: true,
  },
  {
    id: 'openai:gpt-6.3-astra',
    provider: 'openai',
    model: 'gpt-6.3-astra',
    name: 'GPT-6.3 Astra',
    badge: 'Deepest',
    note: 'OpenAI’s flagship, for the hardest questions. Costs four times as much as Sol.',
    requiresKey: 'openai',
    supportsThinking: true,
  },
  {
    id: 'openai:gpt-6.1-terra',
    provider: 'openai',
    model: 'gpt-6.1-terra',
    name: 'GPT-6.1 Terra',
    badge: 'Fast',
    note: 'Quick, and good at reading screens.',
    requiresKey: 'openai',
    supportsThinking: true,
  },
  {
    id: 'openai:gpt-6-luna',
    provider: 'openai',
    model: 'gpt-6-luna',
    name: 'GPT-6 Luna',
    badge: 'Cheapest',
    note: 'OpenAI’s cheapest model, for quick lookups.',
    requiresKey: 'openai',
    supportsThinking: true,
  },
  {
    id: 'gemini:gemini-helium',
    provider: 'gemini',
    model: 'gemini-helium',
    name: 'Gemini Helium',
    badge: 'Balanced',
    note: 'Google’s everyday model: quick and capable.',
    requiresKey: 'gemini',
    supportsThinking: true,
  },
  {
    id: 'gemini:gemini-4-carbon',
    provider: 'gemini',
    model: 'gemini-4-carbon',
    name: 'Gemini Carbon',
    badge: 'Deepest',
    note: 'Google’s strongest reasoning model.',
    requiresKey: 'gemini',
    supportsThinking: true,
  },
  {
    id: 'gemini:gemini-4-neon',
    provider: 'gemini',
    model: 'gemini-4-neon',
    name: 'Gemini Neon',
    badge: 'Deep',
    note: 'Close to Carbon, and quicker.',
    requiresKey: 'gemini',
    supportsThinking: true,
  },
  {
    id: 'gemini:gemini-3.5-flash-lite',
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    name: 'Gemini 3.5 Flash-Lite',
    badge: 'Cheapest',
    note: 'Google’s cheapest model, for quick lookups.',
    requiresKey: 'gemini',
    supportsThinking: true,
  },
  {
    id: 'openrouter:anthropic/claude-sonnet-5.6',
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-5.6',
    name: 'Claude Sonnet 5.6 (OR)',
    badge: 'OpenRouter',
    note: 'Claude Sonnet 5.6 billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: true,
  },
  {
    id: 'openrouter:anthropic/claude-opus-5.6',
    provider: 'openrouter',
    model: 'anthropic/claude-opus-5.6',
    name: 'Claude Opus 5.6 (OR)',
    badge: 'OpenRouter',
    note: 'Claude Opus 5.6 billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: true,
  },
  {
    id: 'openrouter:openai/gpt-6.2-sol',
    provider: 'openrouter',
    model: 'openai/gpt-6.2-sol',
    name: 'GPT-6.2 Sol (OR)',
    badge: 'OpenRouter',
    note: 'GPT-6.2 Sol billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: true,
  },
  {
    id: 'openrouter:google/gemini-helium',
    provider: 'openrouter',
    model: 'google/gemini-helium',
    name: 'Gemini Helium (OR)',
    badge: 'OpenRouter',
    note: 'Gemini Helium billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: true,
  },
  // Takes no "medium" effort, so its thinking depth isn't offered.
  {
    id: 'openrouter:deepseek/deepseek-v4-pro-0813',
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4-pro-0813',
    name: 'DeepSeek V4 Pro (OR)',
    badge: 'OpenRouter',
    note: 'DeepSeek V4 Pro billed to OpenRouter.',
    requiresKey: 'openrouter',
    supportsThinking: false,
  },
];

const CUSTOM_OPENROUTER_RE = /^openrouter:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i;

/** Whether an id can be used, counting replaced ones: `chosenAssistantModel` says what runs. */
export function isAssistantModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (ASSISTANT_MODEL_CATALOG.some((entry) => entry.id === currentModelId(trimmed))) return true;
  return CUSTOM_OPENROUTER_RE.test(trimmed);
}

/** An account's choice of assistant model as Settings shows it: null when it's the default. */
export function storedAssistantModel(value: unknown): string | null {
  return isAssistantModelId(value) ? currentModelId(value) : null;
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
  const effective = modelId && isAssistantModelId(modelId) ? currentModelId(modelId) : DEFAULT_ASSISTANT_MODEL;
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
  const current = currentModelId(stored);
  if (connected && !hasProviderKeyForModel(current, connected)) return fallback;
  return current;
}
