import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Dev-server recipe (§17.2 step 2): `{install, start, port, healthPath?, env}`; `command` is the start command. */
export interface DevRecipe {
  /** Shell command run in the sandbox (workspace root as cwd). */
  command: string;
  /** Port the server listens on inside the sandbox. */
  port: number;
  framework: string;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'uv' | 'poetry' | 'bundler' | 'composer' | 'maven' | 'gradle' | 'mix' | 'go' | 'deno' | 'hugo';
  script: string;
  install?: string;
  /** `env.yaml` when read from a persisted recipe (user-confirmed recipes take precedence, §17.2 step 2). */
  source?: 'env.yaml';
}

type Pkg = { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

const read = (root: string, f: string): string | null => {
  try { return readFileSync(join(root, f), 'utf8'); } catch { return null; }
};
const has = (root: string, f: string) => existsSync(join(root, f));

/** Node frameworks by dependency signature, most specific first (meta-frameworks before the bundlers they wrap). */
const NODE: Array<{ dep: string | RegExp; framework: string; port: number; scriptHint?: RegExp }> = [
  { dep: /^@storybook\//, framework: 'storybook', port: 6006, scriptHint: /storybook\s+dev/ },
  { dep: 'next', framework: 'next', port: 3000 },
  { dep: 'nuxt', framework: 'nuxt', port: 3000 },
  { dep: '@sveltejs/kit', framework: 'sveltekit', port: 5173 },
  { dep: '@remix-run/dev', framework: 'remix', port: 5173 },
  { dep: 'astro', framework: 'astro', port: 4321 },
  { dep: 'gatsby', framework: 'gatsby', port: 8000 },
  { dep: '@angular/core', framework: 'angular', port: 4200 },
  { dep: 'expo', framework: 'expo-web', port: 8081 },
  { dep: 'react-scripts', framework: 'cra', port: 3000 },
  { dep: '@11ty/eleventy', framework: 'eleventy', port: 8080 },
  { dep: 'vite', framework: 'vite', port: 5173 },
  { dep: 'fastify', framework: 'fastify', port: 3000 },
  { dep: 'express', framework: 'express', port: 3000 },
];

const PORT_HINT = /(?:--port[ =]|-p\s+|PORT=|--listen\s+)(\d{2,5})\b/;

function envPort(root: string): number | null {
  const m = /^\s*PORT\s*=\s*"?(\d{2,5})"?\s*$/m.exec(read(root, '.env') ?? '');
  return m ? Number(m[1]) : null;
}

function nodeRecipe(root: string): DevRecipe | null {
  const raw = read(root, 'package.json');
  if (raw === null) return null;
  let pkg: Pkg;
  try { pkg = JSON.parse(raw); } catch { return null; }
  const scripts = pkg.scripts ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const names = Object.keys(deps);
  const fw = NODE.find((f) => (typeof f.dep === 'string' ? deps[f.dep] !== undefined : names.some((n) => (f.dep as RegExp).test(n))) && (!f.scriptHint || Object.values(scripts).some((s) => f.scriptHint!.test(s))));
  const script = fw?.framework === 'storybook' ? Object.keys(scripts).find((k) => /storybook\s+dev/.test(scripts[k]))!
    : fw?.framework === 'expo-web' ? (scripts.web ? 'web' : scripts.start ? 'start' : null)
    : scripts.dev ? 'dev' : scripts.start ? 'start' : scripts.serve ? 'serve' : null;
  if (!script) return null;
  const body = scripts[script];
  const hinted = PORT_HINT.exec(body);
  const port = hinted ? Number(hinted[1]) : envPort(root) ?? fw?.port ?? 3000;
  const packageManager = has(root, 'pnpm-lock.yaml') ? 'pnpm' : has(root, 'yarn.lock') ? 'yarn' : has(root, 'bun.lockb') || has(root, 'bun.lock') ? 'bun' : 'npm';
  const install = { pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile', bun: 'bun install --frozen-lockfile', npm: has(root, 'package-lock.json') ? 'npm ci' : 'npm install' }[packageManager];
  return { command: `${packageManager} run ${script}`, port, framework: fw?.framework ?? 'node', packageManager, script, install };
}

function pythonRecipe(root: string): DevRecipe | null {
  const manifest = [read(root, 'pyproject.toml'), read(root, 'requirements.txt'), read(root, 'Pipfile')].filter((x) => x !== null).join('\n').toLowerCase();
  if (!manifest && !has(root, 'manage.py')) return null;
  const packageManager: DevRecipe['packageManager'] = has(root, 'uv.lock') ? 'uv' : has(root, 'poetry.lock') ? 'poetry' : 'pip';
  const install = packageManager === 'uv' ? 'uv sync' : packageManager === 'poetry' ? 'poetry install' : has(root, 'requirements.txt') ? 'pip install -r requirements.txt' : 'pip install -e .';
  const run = packageManager === 'uv' ? 'uv run ' : packageManager === 'poetry' ? 'poetry run ' : '';
  const port = envPort(root);
  if (has(root, 'manage.py') || /\bdjango\b/.test(manifest)) {
    const p = port ?? 8000;
    return { command: `${run}python manage.py runserver 127.0.0.1:${p}`, port: p, framework: 'django', packageManager, script: 'runserver', install };
  }
  const entry = ['main.py', 'app.py', 'app/main.py', 'src/main.py', 'server.py'].find((f) => has(root, f));
  const module = (entry ?? 'main.py').replace(/\.py$/, '').replace(/\//g, '.');
  const source = entry ? read(root, entry) ?? '' : '';
  const appVar = /^(\w+)\s*=\s*(?:FastAPI|Flask)\(/m.exec(source)?.[1] ?? 'app';
  if (/\bfastapi\b/.test(manifest) || /FastAPI\(/.test(source)) {
    const p = port ?? 8000;
    return { command: `${run}uvicorn ${module}:${appVar} --reload --host 127.0.0.1 --port ${p}`, port: p, framework: 'fastapi', packageManager, script: 'uvicorn', install };
  }
  if (/\bflask\b/.test(manifest) || /Flask\(/.test(source)) {
    const p = port ?? 5000;
    return { command: `${run}flask --app ${module} run --debug --host 127.0.0.1 --port ${p}`, port: p, framework: 'flask', packageManager, script: 'flask', install };
  }
  return null;
}

function rubyRecipe(root: string): DevRecipe | null {
  const gemfile = read(root, 'Gemfile');
  if (gemfile === null && !has(root, '_config.yml')) return null;
  const port = envPort(root);
  if (gemfile && /gem\s+['"]rails['"]/.test(gemfile)) {
    const p = port ?? 3000;
    return { command: `bin/rails server -b 127.0.0.1 -p ${p}`, port: p, framework: 'rails', packageManager: 'bundler', script: 'rails server', install: 'bundle install' };
  }
  if ((gemfile && /gem\s+['"]jekyll['"]/.test(gemfile)) || has(root, '_config.yml')) {
    const p = port ?? 4000;
    return { command: `bundle exec jekyll serve --livereload --host 127.0.0.1 --port ${p}`, port: p, framework: 'jekyll', packageManager: 'bundler', script: 'jekyll serve', install: 'bundle install' };
  }
  return null;
}

function phpRecipe(root: string): DevRecipe | null {
  const composer = read(root, 'composer.json');
  if (composer === null || !/"laravel\/framework"/.test(composer)) return null;
  const p = envPort(root) ?? 8000;
  return { command: `php artisan serve --host=127.0.0.1 --port=${p}`, port: p, framework: 'laravel', packageManager: 'composer', script: 'artisan serve', install: 'composer install' };
}

function jvmRecipe(root: string): DevRecipe | null {
  const pom = read(root, 'pom.xml');
  const gradle = read(root, 'build.gradle') ?? read(root, 'build.gradle.kts');
  if (!(pom && /spring-boot/.test(pom)) && !(gradle && /org\.springframework\.boot/.test(gradle))) return null;
  const props = read(root, 'src/main/resources/application.properties') ?? '';
  const p = Number(/^server\.port\s*=\s*(\d+)/m.exec(props)?.[1] ?? envPort(root) ?? 8080);
  if (pom) {
    const mvn = has(root, 'mvnw') ? './mvnw' : 'mvn';
    return { command: `${mvn} spring-boot:run`, port: p, framework: 'spring-boot', packageManager: 'maven', script: 'spring-boot:run', install: `${mvn} -q dependency:go-offline` };
  }
  const gw = has(root, 'gradlew') ? './gradlew' : 'gradle';
  return { command: `${gw} bootRun`, port: p, framework: 'spring-boot', packageManager: 'gradle', script: 'bootRun', install: `${gw} dependencies` };
}

function elixirRecipe(root: string): DevRecipe | null {
  const mix = read(root, 'mix.exs');
  if (mix === null || !/:phoenix\b/.test(mix)) return null;
  const p = envPort(root) ?? 4000;
  return { command: 'mix phx.server', port: p, framework: 'phoenix', packageManager: 'mix', script: 'phx.server', install: 'mix deps.get' };
}

function goRecipe(root: string): DevRecipe | null {
  if (!has(root, 'go.mod')) return null;
  const sources = readdirSync(root).filter((f) => f.endsWith('.go')).map((f) => read(root, f) ?? '').join('\n');
  if (!/net\/http/.test(sources)) return null;
  const hinted = /ListenAndServe\(\s*"[^"]*:(\d{2,5})"/.exec(sources) ?? /Getenv\("PORT"\)[\s\S]{0,200}?"(\d{2,5})"/.exec(sources);
  const p = envPort(root) ?? (hinted ? Number(hinted[1]) : 8080);
  return { command: 'go run .', port: p, framework: 'go-net-http', packageManager: 'go', script: 'go run', install: 'go mod download' };
}

function hugoRecipe(root: string): DevRecipe | null {
  const cfg = ['hugo.toml', 'hugo.yaml', 'hugo.json'].find((f) => has(root, f)) ?? (has(root, 'config.toml') && (has(root, 'archetypes') || has(root, 'layouts')) ? 'config.toml' : null);
  if (!cfg) return null;
  return { command: 'hugo server --bind 127.0.0.1 --port 1313', port: 1313, framework: 'hugo', packageManager: 'hugo', script: 'hugo server' };
}

function denoRecipe(root: string): DevRecipe | null {
  const cfg = read(root, 'deno.json') ?? read(root, 'deno.jsonc');
  if (cfg === null) return null;
  const fresh = /\$fresh\/|jsr:@fresh\//.test(cfg);
  const tasks = (() => { try { return (JSON.parse(cfg) as { tasks?: Record<string, string> }).tasks ?? {}; } catch { return {}; } })();
  const task = tasks.start ? 'start' : tasks.dev ? 'dev' : null;
  if (!task) return null;
  const hinted = PORT_HINT.exec(tasks[task]);
  return { command: `deno task ${task}`, port: hinted ? Number(hinted[1]) : envPort(root) ?? 8000, framework: fresh ? 'deno-fresh' : 'deno', packageManager: 'deno', script: task };
}

/** Deterministic dev-server detection from manifests and lockfiles (F-PRV-1, §17.2 steps 1–2). */
export function detectFramework(root: string): DevRecipe | null {
  return denoRecipe(root) ?? hugoRecipe(root) ?? phpRecipe(root) ?? rubyRecipe(root) ?? elixirRecipe(root) ?? jvmRecipe(root) ?? pythonRecipe(root) ?? goRecipe(root) ?? nodeRecipe(root);
}

export const ENV_YAML = '.helix/env.yaml';
const FIELDS = ['framework', 'packageManager', 'install', 'start', 'port', 'script'] as const;

/** Reads a persisted `.helix/env.yaml` recipe (flat `key: value`); invalid or incomplete files are ignored. */
export function readRecipe(root: string): DevRecipe | null {
  const raw = read(root, ENV_YAML);
  if (raw === null) return null;
  const kv: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const m = /^([A-Za-z]+):\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.startsWith('"')) { try { v = JSON.parse(v); } catch { continue; } }
    kv[m[1]] = v;
  }
  const port = Number(kv.port);
  if (!kv.start || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { command: kv.start, port, framework: kv.framework || 'custom', packageManager: (kv.packageManager || 'npm') as DevRecipe['packageManager'], script: kv.script || kv.start, ...(kv.install ? { install: kv.install } : {}), source: 'env.yaml' };
}

/** Persists a working recipe to `.helix/env.yaml` (§17.2 step 5); never overwrites an existing file. Returns whether it wrote. */
export function persistRecipe(root: string, recipe: DevRecipe): boolean {
  if (has(root, ENV_YAML)) return false;
  mkdirSync(join(root, '.helix'), { recursive: true });
  const values: Record<(typeof FIELDS)[number], string | number | undefined> = { framework: recipe.framework, packageManager: recipe.packageManager, install: recipe.install, start: recipe.command, port: recipe.port, script: recipe.script };
  const body = FIELDS.filter((k) => values[k] !== undefined).map((k) => `${k}: ${typeof values[k] === 'number' ? values[k] : JSON.stringify(values[k])}`).join('\n');
  writeFileSync(join(root, ENV_YAML), `# Helix dev-server recipe (F-PRV-1). Detected and verified healthy over TCP; edit to override.\n${body}\n`);
  return true;
}

/** Recipe for a workspace: a persisted `.helix/env.yaml` wins over detection. */
export function detectDevServer(root: string): DevRecipe | null {
  return readRecipe(root) ?? detectFramework(root);
}
