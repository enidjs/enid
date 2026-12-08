/**
 * Writes src/fonts-manifest.ts and src/fonts-data.ts from the woff2 files in fonts/<font>/, so the
 * bundled fonts are embedded in the package and served with no file system at runtime.
 *
 * Run: pnpm --filter @enidjs/react fonts            (write)
 *      pnpm --filter @enidjs/react fonts --check    (fail if the written files are out of date)
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const check = process.argv.includes("--check");

/** Every woff2 file under fonts/<font>/, by file name, sorted. */
export function fontFiles() {
  const files = new Map();
  for (const dir of readdirSync(`${root}fonts`, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    for (const name of readdirSync(`${root}fonts/${dir.name}`)) {
      if (!name.endsWith(".woff2")) continue;
      if (!/^[a-z0-9][a-z0-9.-]*\.woff2$/.test(name))
        throw new Error(`fonts/${dir.name}/${name}: name it in lowercase letters, digits, dots, and dashes`);
      if (files.has(name)) throw new Error(`fonts/${dir.name}/${name}: another font already has a file of this name`);
      files.set(name, readFileSync(`${root}fonts/${dir.name}/${name}`));
    }
  }
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
}

const header = "// Written by `pnpm --filter @enidjs/react fonts` from fonts/*.woff2. Do not edit.\n";
const files = fontFiles();
const manifest =
  header +
  "/** Each bundled font file and the first 16 hex digits of its SHA-256, its URL's ?v=. */\n" +
  "export const FONT_VERSIONS: Readonly<Record<string, string>> = {\n" +
  [...files].map(([name, bytes]) => `  "${name}": "${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}",\n`).join("") +
  "};\n";
const data =
  header +
  "/** Each bundled font file, base64. */\n" +
  "export const FONT_DATA: Readonly<Record<string, string>> = {\n" +
  [...files].map(([name, bytes]) => `  "${name}":\n    "${bytes.toString("base64")}",\n`).join("") +
  "};\n";

const out = { "src/fonts-manifest.ts": manifest, "src/fonts-data.ts": data };
let stale = [];
for (const [file, text] of Object.entries(out)) {
  if (check) {
    if (readFileSync(`${root}${file}`, "utf8") !== text) stale.push(file);
  } else writeFileSync(`${root}${file}`, text);
}
if (stale.length) {
  console.error(`${stale.join(", ")} do not match fonts/: run pnpm --filter @enidjs/react fonts and commit the result.`);
  process.exit(1);
}
console.log(
  check ? `ok  ${files.size} font files match src/fonts-*.ts` : `wrote ${Object.keys(out).join(", ")} (${files.size} font files)`,
);
