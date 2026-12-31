'use client';

import { KeyRound, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { isDesktop } from '@/lib/desktop/bridge';
import type { AccountPrefsState, ProviderKeyField } from './account-settings';
import { Button, Card, Fold, Row } from './ui';

interface ProviderSpec {
  id: 'anthropic' | 'openai' | 'gemini' | 'openrouter';
  name: string;
  placeholder: string;
  field: ProviderKeyField;
  hasKey: (prefs: NonNullable<AccountPrefsState['prefs']>) => boolean;
  hint: (prefs: NonNullable<AccountPrefsState['prefs']>) => string | null;
  defaultBlurb: string;
}

const PROVIDERS: readonly ProviderSpec[] = [
  {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    placeholder: 'sk-ant-…',
    field: 'byoAnthropicKey',
    hasKey: (p) => p.hasAnthropicKey,
    hint: (p) => p.anthropicKeyHint,
    defaultBlurb: 'Built in. Add a key to be billed by Anthropic directly.',
  },
  {
    id: 'openai',
    name: 'OpenAI (GPT-6)',
    placeholder: 'sk-…',
    field: 'byoOpenAiKey',
    hasKey: (p) => p.hasOpenAiKey,
    hint: (p) => p.openAiKeyHint,
    defaultBlurb: 'Adds GPT-6.2 Sol, GPT-6.3 Astra, GPT-6.1 Terra and GPT-6 Luna.',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    placeholder: 'AIza…',
    field: 'byoGeminiKey',
    hasKey: (p) => p.hasGeminiKey,
    hint: (p) => p.geminiKeyHint,
    defaultBlurb: 'Adds Gemini Helium, Carbon, Neon and 3.5 Flash-Lite.',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    placeholder: 'sk-or-v1-…',
    field: 'byoOpenRouterKey',
    hasKey: (p) => p.hasOpenRouterKey,
    hint: (p) => p.openRouterKeyHint,
    defaultBlurb: 'One key for many models, including custom ones.',
  },
];

/** Settings card for connecting Anthropic, OpenAI, Google Gemini, and OpenRouter API keys. */
export function AiProvidersCard({ account }: { account: AccountPrefsState }) {
  const { prefs, error, saveProviderKey, retry } = account;
  const [editing, setEditing] = useState<ProviderSpec['id'] | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const added = prefs ? PROVIDERS.filter((spec) => spec.hasKey(prefs)).length : 0;
  const submit = async (spec: ProviderSpec, next: string | null) => {
    setSaving(true);
    try {
      const ok = await saveProviderKey(spec.field, next);
      if (ok) {
        setEditing(null);
        setDraft('');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      {!prefs ? (
        <div className="ev-set-body">
          {error ? (
            <div role="alert" className="ev-settings-feedback">
              <p>{error}</p>
              <Button variant="outline" size="sm" onClick={retry}>Retry</Button>
            </div>
          ) : (
            <p className="ev-set-hint">Sign in to connect your own OpenAI, Gemini, Anthropic, or OpenRouter API keys.</p>
          )}
        </div>
      ) : (
        <Fold
          label="Use your own API keys"
          hint="Optional. Claude is built in; a key adds other models, billed to you."
          value={added ? `${added} added` : 'None'}
        >
          {PROVIDERS.map((spec) => {
            const connected = spec.hasKey(prefs);
            const masked = spec.hint(prefs);
            const isEditing = editing === spec.id;
            const hint = connected
              ? `Key ${masked ?? 'saved'}`
              : spec.defaultBlurb;

            return (
              <div key={spec.id} className="ev-set-body">
                <Row label={spec.name} hint={hint}>
                  <div className="flex items-center gap-2">
                    {connected ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--ev-leaf-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--ev-leaf)]">
                        <Sparkles size={11} aria-hidden /> Connected
                      </span>
                    ) : null}
                    {!isEditing && (
                      <>
                        {connected && (
                          <Button
                            variant="quiet"
                            size="sm"
                            disabled={saving}
                            onClick={() => void submit(spec, null)}
                          >
                            Remove
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          icon={KeyRound}
                          disabled={saving}
                          onClick={() => {
                            setEditing(spec.id);
                            setDraft('');
                          }}
                        >
                          {connected ? 'Replace key' : 'Add key'}
                        </Button>
                        {!isDesktop() && spec.id === 'openrouter' && !connected && (
                          <a href="/api/connections/openrouter" className="ev-btn" data-variant="ghost" data-size="sm">
                            OAuth
                          </a>
                        )}
                      </>
                    )}
                  </div>
                </Row>
                {isEditing && (
                  <form
                    className="mt-2.5 flex items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (draft.trim() && !saving) void submit(spec, draft.trim());
                    }}
                  >
                    <input
                      type="password"
                      aria-label={`${spec.name} API key`}
                      placeholder={spec.placeholder}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      autoComplete="off"
                      autoFocus
                      className="ev-field-input flex-1"
                    />
                    <Button variant="primary" size="sm" type="submit" disabled={!draft.trim() || saving}>
                      {saving ? 'Saving…' : 'Save'}
                    </Button>
                    <Button
                      variant="quiet"
                      size="sm"
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        setEditing(null);
                        setDraft('');
                      }}
                    >
                      Cancel
                    </Button>
                  </form>
                )}
              </div>
            );
          })}
          {error && (
            <div className="ev-set-body pt-0">
              <p role="alert" className="ev-set-hint text-[var(--ev-warn-ink)]">{error}</p>
            </div>
          )}
          <p className="ev-set-hint">Keys are encrypted on the server and never shown again.</p>
        </Fold>
      )}
    </Card>
  );
}
