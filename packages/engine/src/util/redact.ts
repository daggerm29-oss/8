/**
 * Output secret scanner (§15.2 step 7, §25). Redacts known secret values registered by the vault
 * plus common credential shapes, so secrets never reach transcripts, logs, or the model.
 */
const PATTERNS: Array<[RegExp, string]> = [
  [/sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED:openai-key]'],
  [/AIza[0-9A-Za-z_-]{35}/g, '[REDACTED:google-key]'],
  [/gh[pousr]_[A-Za-z0-9]{36,}/g, '[REDACTED:github-token]'],
  [/github_pat_[A-Za-z0-9_]{40,}/g, '[REDACTED:github-token]'],
  [/xox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack-token]'],
  [/AKIA[0-9A-Z]{16}/g, '[REDACTED:aws-key]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:private-key]'],
];

export interface SecretFinding { file: string; line: number; kind: string }

const KINDS: Array<[RegExp, string]> = [
  ...PATTERNS.map(([re, label]) => [new RegExp(re.source), label.slice(10, -1)] as [RegExp, string]),
  [/aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+]{40}\b/i, 'aws-secret-key'],
];
const GENERIC = /(?:secret|token|passw(?:or)?d|api[_-]?key)["']?\s*[:=]\s*["']([A-Za-z0-9/+_=.-]{20,})["']/i;

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

/**
 * Secret scan over a unified diff (`git diff -U0` / `git log -p`): provider patterns plus high-entropy assignments,
 * on added lines only, with the new-file line number (SEC-7, §20.6).
 */
export function scanSecrets(diff: string): SecretFinding[] {
  const out: SecretFinding[] = [];
  let file = '';
  let line = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, ''); continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (!l.startsWith('+') || !file || file === '/dev/null') continue;
    const text = l.slice(1);
    const kind = KINDS.find(([re]) => re.test(text))?.[1] ?? (GENERIC.exec(text) && entropy(GENERIC.exec(text)![1]) >= 3.5 ? 'high-entropy-secret' : undefined);
    if (kind) out.push({ file, line, kind });
    line++;
  }
  return out;
}

export class Redactor {
  private readonly literals = new Set<string>();

  register(secret: string | undefined | null): void {
    if (secret && secret.length >= 8) this.literals.add(secret);
  }

  redact(text: string): string {
    if (!text) return text;
    let out = text;
    for (const literal of this.literals) {
      if (out.includes(literal)) out = out.split(literal).join('[REDACTED:secret]');
    }
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    return out;
  }

  redactDeep<T>(value: T): T {
    if (typeof value === 'string') return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.redactDeep(v)) as T;
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = this.redactDeep(v);
      return out as T;
    }
    return value;
  }
}

export const globalRedactor = new Redactor();
