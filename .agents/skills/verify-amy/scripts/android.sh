#!/usr/bin/env sh
# Builds a test APK of this checkout without gradle: this checkout's JavaScript inside the last released APK.
# Usage: android.sh [out.apk]    (default .artifacts/verify/amy-test.apk; macOS or Linux)
# The release APK supplies the native code, so the script stops when anything native changed since that
# release. AMY_BASE_APK=<apk> repacks one you built with gradle instead, and skips that check.
# The result is signed with a throwaway key: for emulators only, never for a release.
set -eu

ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/amy-verify"
OUT="${1:-$ROOT/.artifacts/verify/amy-test.apk}"
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
fail() { echo "$*" >&2; exit 1; }

BUILD_TOOLS="$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1)"
[ -n "$BUILD_TOOLS" ] || fail "no Android build-tools under $SDK; set ANDROID_HOME"
if [ -z "${JAVA_HOME:-}" ] && [ -d /opt/homebrew/opt/openjdk@17 ]; then export JAVA_HOME=/opt/homebrew/opt/openjdk@17; fi
KEYTOOL="${JAVA_HOME:+$JAVA_HOME/bin/}keytool"
case "$(uname -s)" in Darwin) HOST=osx-bin ;; *) HOST=linux64-bin ;; esac
HERMESC="$ROOT/node_modules/hermes-compiler/hermesc/$HOST/hermesc"
[ -x "$HERMESC" ] || fail "no Hermes compiler at $HERMESC; run npm ci"
cd "$ROOT"
mkdir -p "$CACHE" "$(dirname "$OUT")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

BASE="${AMY_BASE_APK:-}"
if [ -z "$BASE" ]; then
  TAG="$(git describe --tags --abbrev=0 --match 'v*')"
  node - "$TAG" <<'JS' || exit 1
const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const tag = process.argv[2];
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
const changed = git("diff", "--name-only", tag, "--", "app.json", "plugins", "assets").split("\n").filter(Boolean);
changed.push(...git("ls-files", "--others", "--exclude-standard", "plugins", "assets").split("\n").filter(Boolean));
const before = JSON.parse(git("show", `${tag}:package-lock.json`)).packages;
const after = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
const native = (dir) => ["android", "expo-module.config.json", "react-native.config.js"].some((file) => existsSync(`${dir}/${file}`));
for (const dir of new Set([...Object.keys(before), ...Object.keys(after)])) {
  const [from, to] = [before[dir]?.version, after[dir]?.version];
  // A removed package has no folder left to look into, so it counts as native.
  if (dir && from !== to && !(after[dir] ?? before[dir]).dev && (!to || native(dir))) changed.push(`${dir} ${from ?? "none"} -> ${to ?? "removed"}`);
}
if (changed.length) {
  console.error(`Native inputs differ from ${tag}, so its APK is the wrong shell:\n  ${changed.join("\n  ")}\nBuild one with gradle, then rerun with AMY_BASE_APK=<that apk> for later JavaScript changes.`);
  process.exit(1);
}
JS
  BASE="$CACHE/$TAG.apk"
  if [ ! -f "$BASE" ]; then
    echo "downloading the $TAG release APK into $CACHE (one time per release)"
    curl -fsSL -o "$BASE.$$" "https://github.com/kausthubh-coder/amy/releases/download/$TAG/amy-${TAG#v}-arm64-v8a-release.apk"
    mv "$BASE.$$" "$BASE"
  fi
fi

KEY="$CACHE/test.keystore"
[ -f "$KEY" ] || "$KEYTOOL" -genkeypair -keystore "$KEY" -storepass testtest -keypass testtest -alias test -keyalg RSA -validity 10000 -dname CN=amy-test 2>/dev/null

# The same two steps gradle runs for a release: Metro without minifying, then Hermes bytecode.
mkdir -p "$WORK/assets"
EXPO_NO_TELEMETRY=1 NODE_ENV=production node node_modules/expo/bin/cli export:embed --platform android --dev false --minify false \
  --entry-file index.ts --bundle-output "$WORK/index.js" --assets-dest "$WORK/res" > "$WORK/metro.log" 2>&1 || { cat "$WORK/metro.log" >&2; exit 1; }
# -output-source-map moves the debug info out of the bundle, as in a release; the map itself is thrown away.
"$HERMESC" -w -emit-binary -O -output-source-map -out "$WORK/assets/index.android.bundle" "$WORK/index.js"
rm -f "$WORK/assets/index.android.bundle.map"

cp "$BASE" "$WORK/a.apk"
(cd "$WORK" && zip -qd a.apk 'META-INF/*.SF' 'META-INF/*.RSA' 'META-INF/*.EC' META-INF/MANIFEST.MF > /dev/null 2>&1) || true
(cd "$WORK" && zip -q0 a.apk assets/index.android.bundle)
"$BUILD_TOOLS/zipalign" -f -P 16 4 "$WORK/a.apk" "$WORK/b.apk"
"$BUILD_TOOLS/apksigner" sign --ks "$KEY" --ks-pass pass:testtest --out "$OUT" "$WORK/b.apk"
rm -f "$OUT.idsig"
echo "ready: $OUT"
