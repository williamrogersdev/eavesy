/**
 * What an MCP connection may do. Every MCP tool declares the scope it needs; a
 * connection only sees and can only call tools within its scopes. No imports:
 * the MCP Worker uses this module directly.
 */

/** `mac` lets a connection reach the user's Mac. No other scope brings it along; like write, it comes with read. */
export const MCP_SCOPES = ['read', 'write', 'workspace', 'mac'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

function isScope(value: unknown): value is McpScope {
  return typeof value === 'string' && (MCP_SCOPES as readonly string[]).includes(value);
}

/**
 * Scopes from a stored `scopes_json`. Unknown entries are dropped, and anything
 * unreadable falls back to read-only: a bad row never grants more.
 */
export function parseMcpScopes(json: string | null | undefined): McpScope[] {
  let value: unknown;
  try {
    value = JSON.parse(json ?? '');
  } catch {
    return ['read'];
  }
  if (!Array.isArray(value)) return ['read'];
  if (value.includes('workspace')) return ['workspace'];
  const scopes = MCP_SCOPES.filter((scope) => value.some((entry: unknown) => isScope(entry) && entry === scope));
  return scopes.length ? scopes : ['read'];
}

/** Scopes a user asked for when creating a connection. Library grants include read. Workspace grants are exclusive. */
export function normalizeMcpScopes(requested: readonly unknown[] | undefined): McpScope[] {
  if (requested?.includes('workspace')) return ['workspace'];
  return MCP_SCOPES.filter((scope) => scope === 'read' || (requested ?? []).includes(scope));
}

const workspaceTools = new Set([
  'find_freight_companies', 'cloud_browser_propose', 'cloud_browser_status', 'cloud_browser_stop',
  'cloud_research_propose', 'cloud_computer_propose', 'cloud_computer_status', 'cloud_computer_withdraw',
]);

type ScopedTool = { name: string; scope: McpScope };

export function canUseTool(tool: ScopedTool, scopes: readonly McpScope[]) {
  return scopes.includes('workspace') ? workspaceTools.has(tool.name) : scopes.includes(tool.scope);
}

export function toolsForScopes<T extends ScopedTool>(tools: readonly T[], scopes: readonly McpScope[]): T[] {
  return tools.filter((tool) => canUseTool(tool, scopes));
}
