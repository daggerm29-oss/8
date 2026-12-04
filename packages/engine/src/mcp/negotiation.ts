export const MODERN_VERSION = '2026-07-28';
const supported = {
  'io.modelcontextprotocol/tasks': {},
  'io.modelcontextprotocol/skills': {},
  'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
};

export class Negotiation {
  extensions: Record<string, object> = {};
  private discovered = false;

  accept(capabilities: Record<string, unknown>) {
    const offered = capabilities.extensions;
    this.extensions = Object.fromEntries(Object.keys(supported).flatMap(id => {
      const settings = offered && typeof offered === 'object' && Object.hasOwn(offered, id) ? (offered as Record<string, unknown>)[id] : undefined;
      return settings && typeof settings === 'object' && !Array.isArray(settings) ? [[id, settings]] : [];
    }));
    this.discovered = true;
  }

  params(input: unknown) {
    const fields = (input ?? {}) as Record<string, unknown>;
    const extensions = Object.fromEntries(Object.entries(supported).filter(([id]) => !this.discovered || Object.hasOwn(this.extensions, id)));
    return { ...fields, _meta: { ...(fields._meta as object),
      'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
      'io.modelcontextprotocol/clientInfo': { name: 'helix-engine', version: '0.1.0' },
      'io.modelcontextprotocol/clientCapabilities': Object.keys(extensions).length ? { extensions } : {},
    } };
  }
}
