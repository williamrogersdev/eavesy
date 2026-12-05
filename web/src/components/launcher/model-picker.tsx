'use client';

import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Brain, Check, ChevronDown, KeyRound } from 'lucide-react';
import {
  ASSISTANT_EFFORTS,
  ASSISTANT_MODEL_CATALOG,
  assistantModelInfo,
  chosenAssistantModel,
  chosenEffort,
  hasProviderKeyForModel,
  type AiProvider,
  type AssistantEffort,
  type AssistantModelSpec,
} from '@/lib/ai/model-choice';

export interface ConnectedProviders {
  anthropic: boolean;
  openai: boolean;
  gemini: boolean;
  openrouter: boolean;
}

export interface ModelPickerProps {
  /** Stored assistant model id (or null for platform default). */
  model: string | null;
  /** Which AI providers currently have usable keys on the account. */
  connected: ConnectedProviders;
  /** Called when the user selects a model (pass null to return to platform default). */
  onSelect: (modelId: string | null) => void;
  /** Opens Settings -> Connections so the user can add or manage provider API keys. */
  onManageKeys: () => void;
  disabled?: boolean;
}

const PROVIDER_SECTIONS: readonly { id: AiProvider; label: string; keyNote?: string }[] = [
  { id: 'anthropic', label: 'Built-in · Anthropic' },
  { id: 'openai', label: 'OpenAI', keyNote: 'BYO key' },
  { id: 'gemini', label: 'Google Gemini', keyNote: 'BYO key' },
  { id: 'openrouter', label: 'OpenRouter', keyNote: 'BYO key' },
];

const EFFORT_META: Record<AssistantEffort, { label: string; hint: string }> = {
  low: { label: 'Fast', hint: 'Minimal thinking — quickest replies' },
  medium: { label: 'Balanced', hint: 'Adaptive thinking — everyday sweet spot' },
  high: { label: 'Deep', hint: 'Maximum reasoning across transcripts' },
};

function shortModelName(info: AssistantModelSpec): string {
  return info.name.replace(/^Claude\s+/, '').replace(/^OpenAI\s+/, '');
}

/**
 * Compact pill button + upward-opening Radix menu for switching the assistant's
 * active AI model right inside the chat composer bar.
 */
export function ModelPicker({ model, connected, onSelect, onManageKeys, disabled = false }: ModelPickerProps) {
  const effectiveId = chosenAssistantModel(model, connected);
  const activeInfo = assistantModelInfo(effectiveId);
  const customActive = !ASSISTANT_MODEL_CATALOG.some((entry) => entry.id === activeInfo.id);

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild disabled={disabled}>
        <button
          type="button"
          className="ev-model-pill"
          aria-label={`Model: ${activeInfo.name}. Switch AI model`}
          title={`${activeInfo.name} — ${activeInfo.note}`}
        >
          <span className="ev-provider-dot" data-provider={activeInfo.provider} aria-hidden="true" />
          <span className="ev-model-pill-name">{shortModelName(activeInfo)}</span>
          <ChevronDown size={11} strokeWidth={2.2} aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="ev-menu ev-model-menu"
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={8}
        >
          <DropdownMenu.RadioGroup
            value={effectiveId}
            onValueChange={(nextId) => {
              onSelect(nextId);
            }}
          >
            {customActive ? (
              <>
                <DropdownMenu.Label className="ev-model-group-label">Custom · OpenRouter</DropdownMenu.Label>
                <DropdownMenu.RadioItem value={activeInfo.id} className="ev-menu-item ev-model-item">
                  <DropdownMenu.ItemIndicator className="ev-model-check">
                    <Check size={12} strokeWidth={2.4} aria-hidden="true" />
                  </DropdownMenu.ItemIndicator>
                  <span className="ev-provider-dot" data-provider="openrouter" aria-hidden="true" />
                  <span className="ev-model-item-main">
                    <span className="ev-model-item-name">{activeInfo.name}</span>
                  </span>
                  <span className="ev-model-badge">{activeInfo.badge}</span>
                </DropdownMenu.RadioItem>
                <DropdownMenu.Separator className="ev-menu-sep" />
              </>
            ) : null}

            {PROVIDER_SECTIONS.map((section, idx) => {
              const entries = ASSISTANT_MODEL_CATALOG.filter((entry) => entry.provider === section.id);
              if (entries.length === 0) return null;
              const providerReady = section.id === 'anthropic' || connected[section.id];
              return (
                <div key={section.id}>
                  {idx > 0 ? <DropdownMenu.Separator className="ev-menu-sep" /> : null}
                  <DropdownMenu.Label className="ev-model-group-label">
                    <span>{section.label}</span>
                    {section.keyNote && !providerReady ? (
                      <span className="ev-model-group-note">Add key</span>
                    ) : null}
                  </DropdownMenu.Label>
                  {entries.map((entry) => {
                    const usable = hasProviderKeyForModel(entry.id, connected);
                    if (!usable) {
                      return (
                        <DropdownMenu.Item
                          key={entry.id}
                          className="ev-menu-item ev-model-item is-locked"
                          onSelect={onManageKeys}
                        >
                          <span className="ev-model-check" aria-hidden="true" />
                          <span className="ev-provider-dot" data-provider={entry.provider} aria-hidden="true" />
                          <span className="ev-model-item-main">
                            <span className="ev-model-item-name">{entry.name}</span>
                          </span>
                          <span className="ev-model-badge is-key">
                            <KeyRound size={10} strokeWidth={2} aria-hidden="true" />
                            <span>Connect</span>
                          </span>
                        </DropdownMenu.Item>
                      );
                    }
                    return (
                      <DropdownMenu.RadioItem key={entry.id} value={entry.id} className="ev-menu-item ev-model-item">
                        <DropdownMenu.ItemIndicator className="ev-model-check">
                          <Check size={12} strokeWidth={2.4} aria-hidden="true" />
                        </DropdownMenu.ItemIndicator>
                        <span className="ev-provider-dot" data-provider={entry.provider} aria-hidden="true" />
                        <span className="ev-model-item-main">
                          <span className="ev-model-item-name">{entry.name}</span>
                        </span>
                        <span className="ev-model-badge">{entry.badge}</span>
                      </DropdownMenu.RadioItem>
                    );
                  })}
                </div>
              );
            })}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="ev-menu-sep" />
          {model !== null ? (
            <DropdownMenu.Item className="ev-menu-item" onSelect={() => onSelect(null)}>
              <span className="ev-model-check" aria-hidden="true" />
              <span className="ev-model-item-main">
                <span className="ev-model-item-name">Reset to platform default</span>
              </span>
            </DropdownMenu.Item>
          ) : null}
          <DropdownMenu.Item className="ev-menu-item ev-model-manage" onSelect={onManageKeys}>
            <KeyRound size={12} strokeWidth={1.9} aria-hidden="true" />
            <span>Manage API keys &amp; custom models…</span>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export interface EffortPickerProps {
  /** Stored assistant effort (or null for default). */
  effort: AssistantEffort | null;
  onSelect: (effort: AssistantEffort) => void;
  disabled?: boolean;
}

/**
 * Compact reasoning-depth selector (`Fast` / `Balanced` / `Deep`) shown alongside
 * `ModelPicker` when the active model supports adaptive/extended thinking.
 */
export function EffortPicker({ effort, onSelect, disabled = false }: EffortPickerProps) {
  const active = chosenEffort(effort);
  const meta = EFFORT_META[active];

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild disabled={disabled}>
        <button
          type="button"
          className="ev-model-pill ev-effort-pill"
          aria-label={`Thinking depth: ${meta.label}. Change thinking depth`}
          title={`Thinking: ${meta.label} — ${meta.hint}`}
        >
          <Brain size={11} strokeWidth={2} aria-hidden="true" />
          <span>{meta.label}</span>
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="ev-menu ev-effort-menu"
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={8}
        >
          <DropdownMenu.Label className="ev-model-group-label">Thinking depth</DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={active}
            onValueChange={(value) => {
              if (value === 'low' || value === 'medium' || value === 'high') onSelect(value);
            }}
          >
            {ASSISTANT_EFFORTS.map((level) => {
              const info = EFFORT_META[level];
              return (
                <DropdownMenu.RadioItem key={level} value={level} className="ev-menu-item ev-model-item">
                  <DropdownMenu.ItemIndicator className="ev-model-check">
                    <Check size={12} strokeWidth={2.4} aria-hidden="true" />
                  </DropdownMenu.ItemIndicator>
                  <span className="ev-model-item-main">
                    <span className="ev-model-item-name">{info.label}</span>
                    <span className="ev-model-item-hint">{info.hint}</span>
                  </span>
                </DropdownMenu.RadioItem>
              );
            })}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
