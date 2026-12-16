export type WorkspaceClient = 'codex' | 'claude' | 'gemini';

export function workspaceConfig(command: string, client: WorkspaceClient): string {
  if (!command.startsWith('/') || /[\p{Cc}]/u.test(command)) {
    throw new Error('Choose an installed Eavesy app with a valid path.');
  }
  const args = ['--workspace-mcp'];
  if (client === 'codex') {
    return [
      '[mcp_servers.eavesy-workspaces]',
      'command = ' + JSON.stringify(command),
      'args = ' + JSON.stringify(args),
    ].join('\n');
  }
  return JSON.stringify({ mcpServers: { 'eavesy-workspaces': { command, args } } }, null, 2);
}
