import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(__dirname, "..");
const iconsFile = path.join(root, "src/icons.ts");

test("every icon file Amy imports exists in the installed lucide package", () => {
  const paths = Array.from(readFileSync(iconsFile, "utf8").matchAll(/from "(.+\.mjs)"/g), (match) => match[1]!);
  assert.ok(paths.length > 0);
  assert.deepEqual(paths.filter((file) => !existsSync(path.resolve(root, "src", file))), []);
});

test("no screen imports the whole icon package, which would load every icon at startup", () => {
  const sources = readdirSync(path.join(root, "src"), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".d.ts"))
    .map((file) => path.join(root, "src", file));
  const offenders = [path.join(root, "App.tsx"), ...sources].filter((file) => /from ["']lucide-react-native["']/.test(readFileSync(file, "utf8")));
  assert.deepEqual(offenders.map((file) => path.relative(root, file)), []);
});
