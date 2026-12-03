/** MCP trust tiers (F-MCP-3, SEC-5, FR-27, Arch §14.6): each tier fixes auto-approval, network scope and credential access. */
export type McpTier = 'verified' | 'org-approved' | 'user-added' | 'untrusted';
export const MCP_TIERS: readonly McpTier[] = ['verified', 'org-approved', 'user-added', 'untrusted'];

/** A secret the server may use: its env var receives only a sentinel, swapped by the egress proxy for `hosts`. */
export interface McpCredential { secret: string; hosts: string[] }

export interface TierInput {
  tier?: McpTier;
  /** Legacy v0 flag: `trusted` keeps annotation trust inside the `user-added` tier. */
  trust?: 'trusted' | 'untrusted';
  pinnedHash?: string;
  /** Declared domains the server needs. */
  network?: string[];
  credentials?: Record<string, McpCredential>;
}

export interface TierAuthority {
  /** Registration scope the config came from (`org` = org admin). Undefined for inline configs. */
  scope?: 'user' | 'workspace' | 'org';
  /** Helix curated manifest: server name → pinned `sha256:` digest of the curated build. */
  verifiedManifest?: Record<string, string>;
  /** Org egress allowlist that org-approved servers may also reach. */
  orgNetwork?: string[];
}

export interface TierScope {
  tier: McpTier;
  /** Requested tier was not authorised and the server was demoted. */
  demoted?: string;
  enabled: boolean;
  /** Exclusive network scope enforced at the egress proxy. */
  hosts: string[];
  /** Env names that receive sentinels (values never enter the sandbox). */
  credentials: Array<{ env: string; secret: string; hosts: string[] }>;
  /** Credentials refused because they target hosts outside the tier's network scope. */
  refused: string[];
  /** Tool annotations (readOnlyHint) are honoured; untrusted annotations never are. */
  annotationsTrusted: boolean;
  /** Read-only tools run without asking (verified only); everything else asks on first use. */
  autoAllowReadOnly: boolean;
}

const host = (h: string) => h.trim().toLowerCase();
const uniq = (xs: string[]) => [...new Set(xs.map(host).filter(Boolean))];

/** Resolve the effective tier: a tier above `user-added` needs its authority, else the server is demoted (§14.6 "who sets it"). */
export function resolveTier(name: string, c: TierInput, a: TierAuthority = {}): TierScope {
  let tier: McpTier = c.tier && MCP_TIERS.includes(c.tier) ? c.tier : 'user-added';
  let demoted: string | undefined;
  if (tier === 'verified') {
    const pin = a.verifiedManifest?.[name];
    if (!pin || c.pinnedHash !== pin) { demoted = 'verified requires a Helix curated manifest entry matching pinnedHash'; tier = 'user-added'; }
  }
  if (tier === 'org-approved' && a.scope !== 'org') { demoted = 'org-approved can only be set by an org registration'; tier = 'user-added'; }
  const declared = uniq(c.network ?? []);
  const hosts = tier === 'untrusted' ? [] : tier === 'org-approved' ? uniq([...declared, ...(a.orgNetwork ?? [])]) : declared;
  const credentials: TierScope['credentials'] = [];
  const refused: string[] = [];
  if (tier !== 'untrusted') {
    for (const [env, cred] of Object.entries(c.credentials ?? {})) {
      const bound = uniq(cred?.hosts ?? []);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env) || !cred?.secret || !bound.length || bound.some((h) => !hosts.includes(h))) refused.push(env);
      else credentials.push({ env, secret: cred.secret, hosts: bound });
    }
  } else refused.push(...Object.keys(c.credentials ?? {}));
  const annotationsTrusted = tier === 'verified' || tier === 'org-approved' || (tier === 'user-added' && c.trust === 'trusted');
  return { tier, ...(demoted ? { demoted } : {}), enabled: tier !== 'untrusted', hosts, credentials, refused, annotationsTrusted, autoAllowReadOnly: tier === 'verified' };
}
