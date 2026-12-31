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
  storedAssistantModel,
  storedNotesModel,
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
    expect(chosenModel('claude-opus-5-6', DEFAULT_NOTES_MODEL)).toBe('claude-opus-5-6');
  });

  it('falls back to the default for no choice, or one no longer offered', () => {
    expect(chosenModel(null, DEFAULT_NOTES_MODEL)).toBe(DEFAULT_NOTES_MODEL);
    expect(chosenModel(undefined, DEFAULT_NOTES_MODEL)).toBe(DEFAULT_NOTES_MODEL);
    expect(chosenModel('claude-sonnet-4-6', DEFAULT_NOTES_MODEL)).toBe(DEFAULT_NOTES_MODEL);
    expect(chosenModel('gpt-something', DEFAULT_NOTES_MODEL)).toBe(DEFAULT_NOTES_MODEL);
  });

  it('moves an account from a replaced model to its successor, not to the default', () => {
    expect(chosenModel('claude-opus-5-5', DEFAULT_NOTES_MODEL)).toBe('claude-opus-5-6');
    expect(storedNotesModel('claude-opus-5-5')).toBe('claude-opus-5-6');
    expect(storedNotesModel('claude-sonnet-4-6')).toBeNull();

    // Every assistant model offered before 2026-12-30 still leads to one from the same provider.
    const old = [
      'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5',
      'openai:gpt-5.4', 'openai:gpt-5.4-mini', 'openai:o3', 'openai:gpt-4.1',
      'gemini:gemini-2.5-pro', 'gemini:gemini-2.5-flash',
      'openrouter:anthropic/claude-sonnet-4.6', 'openrouter:openai/gpt-5.4',
      'openrouter:google/gemini-2.5-pro', 'openrouter:deepseek/deepseek-r1',
    ];
    const connected = { openai: true, gemini: true, openrouter: true };
    for (const id of old) {
      const now = chosenAssistantModel(id, connected);
      expect(ASSISTANT_MODEL_CATALOG.map((spec) => spec.id)).toContain(now);
      expect(providerForModel(now)).toBe(providerForModel(id));
      expect(storedAssistantModel(id)).toBe(now);
    }
    expect(chosenAssistantModel('openai:gpt-5.4', {})).toBe(DEFAULT_ASSISTANT_MODEL);
  });

  it('lists the default first, named, then every model', () => {
    const options = modelOptions('claude-sonnet-5-6');
    expect(options[0]).toEqual({ value: '', label: 'Default (Sonnet 5.6)' });
    expect(options.slice(1).map((option) => option.value)).toEqual(MODEL_CHOICES.map((choice) => choice.id));
  });

  it('describes the model in use, chosen or default', () => {
    expect(modelNote('claude-opus-5-6', 'claude-sonnet-5-6')).toContain('Most thorough');
    expect(modelNote(null, 'claude-sonnet-5-6')).toContain('Balanced');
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
    expect(isAssistantModelId('openai:gpt-6.2-sol')).toBe(true);
    expect(isAssistantModelId('gemini:gemini-helium')).toBe(true);
    expect(isAssistantModelId('openrouter:qwen/qwen3-coder:free')).toBe(true);
    expect(isAssistantModelId('openrouter:not valid/id')).toBe(false);

    expect(providerForModel('claude-opus-5-6')).toBe('anthropic');
    expect(providerForModel('openai:gpt-6.2-sol')).toBe('openai');
    expect(providerForModel('gemini:gemini-3.5-flash-lite')).toBe('gemini');
    expect(providerForModel('openrouter:anthropic/claude-sonnet-5.6')).toBe('openrouter');
    expect(rawProviderModel('openai:gpt-6.2-sol')).toBe('gpt-6.2-sol');
    expect(assistantModelInfo('openrouter:meta/llama-4').name).toBe('meta/llama-4');

    expect(chosenAssistantModel('openai:gpt-6.2-sol', { openai: true })).toBe('openai:gpt-6.2-sol');
    expect(chosenAssistantModel('openai:gpt-6.2-sol', { openai: false })).toBe(DEFAULT_ASSISTANT_MODEL);
    expect(chosenAssistantModel('claude-opus-5-6', { openai: false })).toBe('claude-opus-5-6');
  });
});
