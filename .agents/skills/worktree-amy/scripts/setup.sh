#!/usr/bin/env sh
# Gives this checkout its node_modules. Usage: setup.sh
# On a Mac it clones the folder from another Amy worktree whose install matches this package-lock.json:
# the files share disk blocks until one side changes them. Anywhere else, or with no match, it runs npm ci.
set -eu

ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
cd "$ROOT"

# npm records what it installed in node_modules/.package-lock.json. Optional packages for other
# platforms are absent there, so a match means: everything it lists is what this lockfile asks for,
# and nothing this lockfile needs is missing.
matches() {
  node - "$1" <<'JS'
const { readFileSync } = require("node:fs");
try {
  const installed = JSON.parse(readFileSync(`${process.argv[2]}/node_modules/.package-lock.json`, "utf8")).packages;
  const wanted = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
  const same = Object.keys(installed).every((dir) => wanted[dir] && installed[dir].integrity === wanted[dir].integrity);
  const complete = Object.keys(wanted).every((dir) => dir === "" || installed[dir] || wanted[dir].optional);
  process.exit(same && complete ? 0 : 1);
} catch {
  process.exit(1);
}
JS
}

if matches .; then
  echo "ready: node_modules already matches package-lock.json"
  exit 0
fi

if [ "$(uname -s)" = Darwin ] && [ ! -e node_modules ]; then
  git worktree list --porcelain | sed -n 's/^worktree //p' > "${TMPDIR:-/tmp}/amy-worktrees.$$"
  while IFS= read -r from; do
    [ "$from" != "$ROOT" ] && matches "$from" || continue
    # A gradle build leaves its output inside node_modules, with that checkout's paths in it. This is the first folder it makes.
    [ ! -e "$from/node_modules/@react-native/gradle-plugin/.gradle" ] || continue
    # clonefile copies the whole tree in one call; cp -c clones the 50,000 files one at a time.
    if /usr/bin/python3 -c 'import ctypes, sys; sys.exit(ctypes.CDLL(None).clonefile(sys.argv[1].encode(), sys.argv[2].encode(), 0) != 0)' "$from/node_modules" "$ROOT/node_modules"; then
      rm -f "${TMPDIR:-/tmp}/amy-worktrees.$$"
      echo "ready: node_modules cloned from $from"
      exit 0
    fi
  done < "${TMPDIR:-/tmp}/amy-worktrees.$$"
  rm -f "${TMPDIR:-/tmp}/amy-worktrees.$$"
fi

npm ci --no-audit --no-fund
echo "ready: node_modules installed by npm ci"
