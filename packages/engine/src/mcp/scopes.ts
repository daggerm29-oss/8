import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpConfigFile, McpServerConfig } from './manager.ts';

export type Registration = { scope: 'user' | 'workspace' | 'org'; config: McpServerConfig };

function read(path: string): Record<string, McpServerConfig> {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw err; }
  const file: McpConfigFile = JSON.parse(text);
  const servers = file.servers ?? file.mcpServers ?? {};
  if (typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Invalid MCP server registrations');
  return servers;
}

/** Resolve a single workspace view. Trust comes from the host, never from the project file. */
export function registrationsFor(home: string, workspace?: { root: string; trusted: boolean }) {
  const entries = new Map<string, Registration>();
  const apply = (scope: Registration['scope'], file: string) => {
    for (const [name, config] of Object.entries(read(file))) {
      if (!/^[a-zA-Z0-9_.-]{1,40}$/.test(name) || !config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid MCP registration');
      // Replace whole registrations. A workspace URL must never inherit a user or org credential.
      entries.set(name, {scope, config});
    }
  };
  apply('user', join(home, 'mcp.json'));
  if (workspace?.trusted) apply('workspace', join(workspace.root, '.helix', 'mcp.json'));
  apply('org', join(home, 'org', 'mcp.json'));
  return entries;
}
