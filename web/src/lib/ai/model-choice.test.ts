import { describe, expect, it } from 'bun:test';
import {
  ASSISTANT_EFFORTS,
  ASSISTANT_MODEL_CATALOG,
  assistantModelInfo,
  chosenAssistantModel,
  chosenEffort,
  chosenModel,
  DEFAULT_ASSISTANT_EFFORT,
  DEFAULT_ASSISTANT_MODEL,
  DEFAULT_NOTES_MODEL,
  isAssistantEffort,
  isAssistantModelId,
  isModelChoice,
  MODEL_CHOICES,
  modelNote,
  modelOptions,
  providerForModel,
  rawProviderModel,
} from './model-choice';

describe('model choice', () => {
  it('offers the defaults', () => {
    expect(isModelChoice(DEFAULT_NOTES_MODEL)).toBe(true);
    expect(isModelChoice(DEFAULT_ASSISTANT_MODEL)).toBe(true);
    expect(new Set(MODEL_CHOICES.map((choice) => choice.id)).size).toBe(MODEL_CHOICES.length);
  });

  it('uses what the account chose', () => {
    expect(chosenModel('claude-opus-5-5', DEFAULT_NOTES_MODEL)).toBe('claude-opus-5-5');
  });

  it('falls back to the default for no choice, or one no longer offered', () => {
    expect(chosenModel(null, DEFAULT_NOTES_MODEL)).toBe(DEFAULT_NOTES_MODEL);
    expect(chosenModel(undefined, DEFAULT_NOTES_MODEL)).toBe(DEFAULT_NOTES_MODEL);
    expect(chosenModel('claude-sonnet-4-6', DEFAULT_NOTES_MODEL)).toBe(DEFAULT_NOTES_MODEL);
    expect(chosenModel('gpt-something', DEFAULT_NOTES_MODEL)).toBe(DEFAULT_NOTES_MODEL);
  });

  it('lists the default first, named, then every model', () => {
    const options = modelOptions('claude-sonnet-5-5');
    expect(options[0]).toEqual({ value: '', label: 'Default (Sonnet 5.5)' });
    expect(options.slice(1).map((option) => option.value)).toEqual(MODEL_CHOICES.map((choice) => choice.id));
  });

  it('describes the model in use, chosen or default', () => {
    expect(modelNote('claude-opus-5-5', 'claude-sonnet-5-5')).toContain('Most thorough');
    expect(modelNote(null, 'claude-sonnet-5-5')).toContain('Balanced');
  });

  it('validates multi-provider assistant models, custom OpenRouter ids, and reasoning efforts', () => {
    expect(ASSISTANT_EFFORTS).toEqual(['low', 'medium', 'high']);
    expect(isAssistantEffort(DEFAULT_ASSISTANT_EFFORT)).toBe(true);
    expect(isAssistantEffort('max')).toBe(false);
    expect(chosenEffort('high')).toBe('high');
    expect(chosenEffort('invalid')).toBe('medium');

    for (const spec of ASSISTANT_MODEL_CATALOG) {
      expect(isAssistantModelId(spec.id)).toBe(true);
    }
    expect(isAssistantModelId('openai:gpt-5.4')).toBe(true);
    expect(isAssistantModelId('gemini:gemini-2.5-pro')).toBe(true);
    expect(isAssistantModelId('openrouter:qwen/qwen3-coder:free')).toBe(true);
    expect(isAssistantModelId('openrouter:not valid/id')).toBe(false);

    expect(providerForModel('claude-opus-5-5')).toBe('anthropic');
    expect(providerForModel('openai:gpt-5.4')).toBe('openai');
    expect(providerForModel('gemini:gemini-2.5-flash')).toBe('gemini');
    expect(providerForModel('openrouter:anthropic/claude-sonnet-4.6')).toBe('openrouter');
    expect(rawProviderModel('openai:gpt-5.4')).toBe('gpt-5.4');
    expect(assistantModelInfo('openrouter:meta/llama-4').name).toBe('meta/llama-4');

    expect(chosenAssistantModel('openai:gpt-5.4', { openai: true })).toBe('openai:gpt-5.4');
    expect(chosenAssistantModel('openai:gpt-5.4', { openai: false })).toBe(DEFAULT_ASSISTANT_MODEL);
    expect(chosenAssistantModel('claude-opus-5-5', { openai: false })).toBe('claude-opus-5-5');
  });
});
