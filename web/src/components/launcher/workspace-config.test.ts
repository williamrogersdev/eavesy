import { expect, test } from 'bun:test';
import { workspaceConfig } from './workspace-config';

const path = '/Applications/Eavesy Work.app/Contents/MacOS/eavesy';

test('Claude and Gemini receive only the local workspace command', () => {
  for (const client of ['claude', 'gemini', 'cursor'] as const) {
    expect(JSON.parse(workspaceConfig(path, client))).toEqual({
      mcpServers: { 'eavesy-workspaces': { command: path, args: ['--workspace-mcp'] } },
    });
  }
});

test('Codex receives one TOML entry with the executable quoted', () => {
  const command = path.replace('Work', '"Work"');
  expect(Bun.TOML.parse(workspaceConfig(command, 'codex'))).toEqual({
    mcp_servers: { 'eavesy-workspaces': { command, args: ['--workspace-mcp'] } },
  });
  expect(() => workspaceConfig('eavesy', 'codex')).toThrow();
  expect(() => workspaceConfig(path + '\n', 'codex')).toThrow();
});

test('OpenClaw uses mcp.servers without a secret', () => {
  expect(JSON.parse(workspaceConfig(path, 'openclaw'))).toEqual({
    mcp: { servers: { 'eavesy-workspaces': { command: path, args: ['--workspace-mcp'] } } },
  });
});
