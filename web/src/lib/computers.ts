/** What `connect.sh` can set up, by the id it sends. */
export const COMPUTER_APPS = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  cursor: 'Cursor',
  cli: 'Eavesy command line',
} as const;
export type ComputerApp = keyof typeof COMPUTER_APPS;
export const isComputerApp = (value: string): value is ComputerApp => Object.hasOwn(COMPUTER_APPS, value);
export const appName = (app: string): string => (isComputerApp(app) ? COMPUTER_APPS[app] : app);

/** The one step: finds the agents on a computer and connects them all. */
export const CONNECT_COMMAND = 'curl -fsSL https://eavesy.com/connect.sh | sh';

/** What a person can let a computer's agents do. */
export const COMPUTER_ACCESS = ['notes', 'write', 'read'] as const;
export type ComputerAccess = (typeof COMPUTER_ACCESS)[number];
