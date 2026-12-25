import type { SettingsSection } from '@/lib/desktop/bridge';

/**
 * What each page holds, beyond its name and description, so the search in the
 * sidebar finds a setting by the words people use for it ("mcp", "hotkey").
 */
const SECTION_KEYWORDS: Record<SettingsSection, string> = {
  capture: 'clipboard history exclusions excluded apps privacy sounds live captions recordings folder storage screenshots',
  meetings: 'google calendar notetaker record automatically auto-record calls zoom teams meet shared screens slides upcoming capture',
  pill: 'recording control capture control hud bar appearance look colour color theme tint see-through translucent transparent transparency opacity hide hidden show visible never position place live words lines faster battery result preview',
  dictation: 'type as i talk speed writing preferences local spelling vocabulary learn edits corrections review app style spoken day tone style format for agents dictate typing paste',
  transcription: 'languages language notes translate ai models model notes claude sonnet opus haiku',
  dictionary: 'custom words vocabulary spelling replacements swap snippets text expansion autofill form fill email address',
  shortcuts: 'health registration override test conflict priority hotkey keybind keybinding keyboard keys spotlight search cmd space fn talk push to talk toggle panel screenshot meeting voice note record conflict',
  prompts: 'snippets templates slash commands saved text',
  projects: 'codebase client topic folder group team share people organization',
  connections: 'mcp server local mac apps workspace access full access level permission ask first big steps claude code chatgpt gemini cursor codex openclaw connector integration plugin token oauth',
  agents: 'agent notifications notify claude code sessions hooks say speak read aloud voice when a session finishes needs you reply card messages send_to_human ask_human instructions finished quiet cloud access project reach awake mac_check passwords password keys key secrets copy paste arrow point guide',
  assistant: 'voice talk to eavesy speak memory rules permission mode ask auto bypass trusted folders instructions activity actions model models thinking depth effort gpt openai gemini anthropic claude openrouter api key keys provider providers',
  machine: 'this mac worktrees processes cleanup clean up disk leftover',
  permissions: 'microphone screen recording accessibility input monitoring speech privacy',
  account: 'sign in sign out login email updates version',
};

/** Every word of the query starts some word of the page, so "mic" finds microphone but "a" doesn't match everything inside other words. */
export function settingsMatch(query: string, item: { id: SettingsSection; label: string; hint: string }): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const vocabulary = `${item.label} ${item.hint} ${SECTION_KEYWORDS[item.id]}`.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean);
  return words.every((word) => vocabulary.some((known) => known.startsWith(word)));
}
