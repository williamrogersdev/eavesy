import type { SettingsSection } from '@/lib/desktop/bridge';

/**
 * What each page holds, beyond its name and description, so the search in the
 * sidebar finds a setting by the words people use for it ("mcp", "hotkey").
 */
const SECTION_KEYWORDS: Record<SettingsSection, string> = {
  capture: 'clipboard history exclusions excluded apps privacy sounds meetings record automatically auto-record calls zoom teams meet live captions recordings folder screenshots',
  pill: 'recording control capture control hud bar appearance look colour color theme tint see-through translucent transparent transparency opacity hide hidden show visible never position place live words lines type as i talk result preview',
  dictation: 'writing preferences local spelling vocabulary learn edits corrections review app style spoken day tone style format for agents dictate typing paste',
  transcription: 'languages language notes translate ai models model claude sonnet opus haiku gpt openai gemini assistant',
  dictionary: 'custom words vocabulary spelling replacements swap snippets text expansion autofill form fill email address',
  shortcuts: 'health registration override test conflict priority hotkey keybind keybinding keyboard keys spotlight search cmd space fn talk push to talk toggle panel screenshot meeting voice note record conflict',
  prompts: 'snippets templates slash commands saved text',
  projects: 'codebase client topic folder group',
  connections: 'mcp claude code chatgpt connector integration plugin token oauth api key keys openai gemini anthropic openrouter model models provider providers gateway cursor codex calendar',
  agents: 'notifications notify claude code sessions hooks say speak read aloud voice when a session finishes needs you reply card messages send_to_human ask_human instructions finished quiet',
  assistant: 'voice talk to eavesy speak memory rules actions model models thinking depth effort gpt gemini claude openrouter',
  machine: 'worktrees processes cleanup clean up disk leftover',
  permissions: 'microphone screen recording accessibility input monitoring speech privacy',
  account: 'sign in sign out login email updates version',
};

/** Every word of the query starts some word of the page, so "mic" finds microphone but "a" doesn't match everything inside other words. */
export function settingsMatch(query: string, item: { id: SettingsSection; label: string; hint: string }): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const vocabulary = `${item.label} ${item.hint} ${SECTION_KEYWORDS[item.id]}`.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean);
  return words.every((word) => vocabulary.some((known) => known.startsWith(word)));
}
