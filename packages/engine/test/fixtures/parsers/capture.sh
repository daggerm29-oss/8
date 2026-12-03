#!/usr/bin/env bash
# Regenerates the R1.26 parser corpus: builds tiny projects with known errors and records each
# tool's real output into <tool>.txt. Expected diagnostics live in corpus.json (hand-checked).
# Tools: TOOLS=/path/with/node_modules (tsc eslint jest vitest vite webpack), PYBIN (mypy, pytest),
# GO, CARGO, docker daemon, NEXT_NODE_MODULES (react + next). Missing tools are skipped.
set -u
OUT=${OUT:-$(cd "$(dirname "$0")" && pwd)}
TOOLS=${TOOLS:-/tmp/corp/node_modules}; B=$TOOLS/.bin
PYBIN=${PYBIN:-/tmp/corp/.venv/bin}
GO=${GO:-/tmp/go/bin/go}; CARGO=${CARGO:-$HOME/.cargo/bin/cargo}
NEXT_NODE_MODULES=${NEXT_NODE_MODULES:-$TOOLS}
W=${W:-$(dirname "$TOOLS")/w}; rm -rf "$W"; mkdir -p "$W"; cd "$W"   # inside TOOLS root so Turbopack resolves next
rec() { local name=$1; shift; "$@" > "$OUT/$name.txt" 2>&1; echo "$name exit=$?"; }

mkdir -p ts/src && cd ts
cat > src/a.ts <<'EOF'
export const n: number = 'one';
export function f(x: string) {
  return x.toFixedd();
}
let unused = missingName;
EOF
echo '{"compilerOptions":{"strict":true,"noEmit":true,"pretty":false},"include":["src"]}' > tsconfig.json
rec tsc "$B/tsc" -p .; rec tsc-pretty "$B/tsc" -p . --pretty true; cd ..

mkdir -p es/src && cd es && ln -s "$TOOLS" node_modules
echo 'import js from "@eslint/js"; export default [js.configs.recommended, { rules: { eqeqeq: "warn" } }];' > eslint.config.mjs
cat > src/b.js <<'EOF'
const unusedVar = 1;
if (window == null) {
  undefinedFn();
}
EOF
rec eslint "$B/eslint" src; cd ..

mkdir -p jest && cd jest && echo '{"name":"j"}' > package.json
cat > sum.test.js <<'EOF'
const sum = (a, b) => a + b;
test('adds numbers', () => {
  expect(sum(1, 2)).toBe(4);
});
test('throws', () => {
  throw new TypeError('bad input');
});
EOF
rec jest "$B/jest" --ci --rootDir .; cd ..

mkdir -p vt && cd vt && ln -s "$TOOLS" node_modules && echo '{"name":"v","type":"module"}' > package.json
cat > math.test.ts <<'EOF'
import { test, expect } from 'vitest';
test('multiplies', () => {
  const r = 2 * 3;
  expect(r).toBe(7);
});
EOF
rec vitest "$B/vitest" run; cd ..

mkdir -p py && cd py
cat > test_calc.py <<'EOF'
def add(a, b):
    return a + b

def test_add():
    assert add(1, 2) == 4

def test_div():
    x = 1 / 0
EOF
cat > typed.py <<'EOF'
def greet(name: str) -> str:
    return name

count: int = "three"
greet(42)
EOF
[ -x "$PYBIN/pytest" ] && rec pytest "$PYBIN/pytest" -q test_calc.py
[ -x "$PYBIN/mypy" ] && rec mypy "$PYBIN/mypy" typed.py; cd ..

mkdir -p wp/src && cd wp && ln -s "$TOOLS" node_modules
cat > src/index.js <<'EOF'
import { helper } from './missing-module';
const x = 1;
const y = ;
EOF
rec webpack "$B/webpack" --mode development --entry ./src/index.js; cd ..

mkdir -p vi/src && cd vi && ln -s "$TOOLS" node_modules && echo '{"name":"vi","type":"module"}' > package.json
echo '<script type="module" src="/src/main.ts"></script>' > index.html
printf 'const a = 1;\nconst b = 2;\nconst c = ;\nconsole.log(a, b, c);\n' > src/main.ts
rec vite "$B/vite" build
printf "import { x } from './nope';\nconsole.log(x);\n" > src/main.ts
rec vite-resolve "$B/vite" build; cd ..

if [ -n "$NEXT_NODE_MODULES" ]; then
  mkdir -p nx/app && cd nx && ln -s "$NEXT_NODE_MODULES" node_modules
  echo '{"name":"nx","private":true}' > package.json
  echo '{"compilerOptions":{"strict":true,"jsx":"preserve","module":"esnext","moduleResolution":"bundler","noEmit":true,"esModuleInterop":true,"skipLibCheck":true,"lib":["dom","esnext"]},"include":["**/*.ts","**/*.tsx"]}' > tsconfig.json
  printf 'export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return <html><body>{children}</body></html>;\n}\n' > app/layout.tsx
  printf 'export default function Page() {\n  const total: number = "ten";\n  return <main>{total}</main>;\n}\n' > app/page.tsx
  rec next-type node "$NEXT_NODE_MODULES/next/dist/bin/next" build
  printf 'export default function Page() {\n  const broken = ;\n  return <main>hi</main>;\n}\n' > app/page.tsx
  rec next-syntax node "$NEXT_NODE_MODULES/next/dist/bin/next" build; cd ..
fi

if [ -x "$GO" ]; then
  mkdir -p gop && cd gop && "$GO" mod init example.com/m >/dev/null 2>&1
  printf 'package main\n\nimport "fmt"\n\nfunc main() {\n\tvar s string = 5\n\tfmt.Println(undefinedThing)\n}\n' > main.go
  rec go-build "$GO" build ./...
  printf 'package main\n\nfunc main() {}\n' > main.go
  printf 'package main\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif 1+1 != 3 {\n\t\tt.Errorf("got %%d want %%d", 2, 3)\n\t}\n}\n' > calc_test.go
  rec go-test "$GO" test ./...; cd ..
fi

if [ -x "$CARGO" ]; then
  "$CARGO" new -q rs && cd rs
  printf 'fn main() {\n    let x: i32 = "hello";\n    let unused = 3;\n    println!("{}", y);\n}\n' > src/main.rs
  rec cargo "$CARGO" build
  "$CARGO" build --message-format=json > "$OUT/cargo-json.txt" 2>/dev/null; cd ..
fi

if docker info >/dev/null 2>&1; then
  mkdir -p dk && cd dk
  printf 'FROM alpine:3.20\nWORKDIR /app\nRUNN echo hi\n' > Dockerfile
  rec docker-parse docker build .
  printf 'FROM alpine:3.20\nWORKDIR /app\nRUN echo building && exit 3\n' > Dockerfile
  rec docker-run docker build --progress=plain .; cd ..
fi
