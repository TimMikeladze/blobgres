#!/usr/bin/env node
// The CLI and the local server run on Bun. npx starts this file with Node, which finds Bun and hands over.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/manage/cli.ts");

function findBun() {
  if (process.versions.bun) return process.execPath;
  const candidates = [];
  // `npm install bun` in the project (npx also puts it on PATH), then Bun installed on its own.
  try {
    candidates.push(createRequire(pathToFileURL(join(process.cwd(), "x.js"))).resolve("bun/bin/bun.exe"));
  } catch {}
  candidates.push("bun");
  return candidates.find((c) => spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0);
}

const bun = findBun();
if (!bun) {
  console.error("blobgres runs on Bun, which isn't installed. Add it with:\n\n  npm install bun\n");
  process.exit(1);
}
const child = spawn(bun, [cli, ...process.argv.slice(2)], { stdio: "inherit" });
// Ctrl-C reaches the child too. Stay until it has saved its work and exited.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code, signal) => process.exit(code ?? (signal === "SIGINT" ? 130 : 1)));
