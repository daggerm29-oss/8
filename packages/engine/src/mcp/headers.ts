type Binding = { path: string[]; header: string; type: 'integer' | 'string' | 'boolean' };
export function headerValue(value: string) {
  return /[^\t\x20-\x7e]/.test(value) || value !== value.trim() || value.startsWith('=?base64?')
    ? `=?base64?${Buffer.from(value).toString('base64')}?=` : value;
}

/** A null result rejects this tool only; an empty list is a valid schema with no bindings. */
export function headerBindings(schema: unknown): Binding[] | null {
  const seen = new Set<string>();
  const bindings: Binding[] = [];
  let nodes = 0;
  const visit = (v: unknown, path: string[] | null, depth: number): boolean => {
    if (!v || typeof v !== 'object') return true;
    if (++nodes > 50_000 || depth > 64) return false;
    const obj = v as Record<string, unknown>;
    if (Object.hasOwn(obj, 'x-mcp-header')) {
      const name = obj['x-mcp-header'], type = obj.type;
      if (!path?.length || typeof name !== 'string' || !/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(name)
        || seen.has(name.toLowerCase()) || !(type === 'integer' || type === 'string' || type === 'boolean')) return false;
      seen.add(name.toLowerCase()); bindings.push({path, header: 'mcp-param-' + name, type});
    }
    for (const [key, child] of Object.entries(obj)) {
      if (key === 'properties' && path && child && typeof child === 'object' && !Array.isArray(child)) {
        for (const [k, property] of Object.entries(child)) if (!visit(property, [...path, k], depth + 1)) return false;
      } else if (!visit(child, null, depth + 1)) return false;
    }
    return true;
  };
  return visit(schema, [], 0) ? bindings : null;
}

export function mirrorParameters(headers: Headers, bindings: Binding[], args: unknown) {
  for (const b of bindings) {
    let value: unknown = args;
    for (const key of b.path) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) { value = undefined; break; }
      value = (value as Record<string, unknown>)[key];
    }
    if (value === undefined) continue;
    if (b.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== b.type) throw new Error(`Invalid value for ${b.header}`);
    headers.set(b.header, headerValue(String(value)));
  }
}
