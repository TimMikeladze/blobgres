/**
 * Compiles the package's entry points, local server and CLI to dist/ (or the folder given as an argument) as plain ES
 * modules that Node, browsers and bundlers can import. The sources leave extensions out of relative
 * imports, which only bundlers accept, so they are added here, in the declarations too.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(root, "dist"));
// dist/site is the landing page's.
if (existsSync(out)) for (const f of readdirSync(out)) if (f !== "site") rmSync(join(out, f), { recursive: true });
// The server and CLI, then the library, checked without the Node and Bun types its users may not have.
for (const config of ["tsconfig.node.json", "tsconfig.dist.json"])
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, config), "--outDir", out], { stdio: "inherit" });

for (const f of readdirSync(out, { recursive: true })) {
  if (f.startsWith("site") || !/\.(js|d\.ts)$/.test(f)) continue;
  const file = join(out, f);
  const text = readFileSync(file, "utf8");
  const fixed = text.replace(/((?:from|import)\s*\(?\s*")(\.\.?(?:\/[^"]*)?)(")/g, (_, a, spec, z) => {
    if (/\.(js|json)$/.test(spec)) return a + spec + z;
    const base = join(dirname(file), spec);
    if (existsSync(base + ".js")) return `${a}${spec}.js${z}`;
    if (existsSync(join(base, "index.js"))) return `${a}${spec}/index.js${z}`;
    throw new Error(`${f}: cannot resolve ${spec}`);
  });
  if (fixed !== text) writeFileSync(file, fixed);
}
