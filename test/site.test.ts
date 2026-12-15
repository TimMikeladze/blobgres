import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "../site/build";

test("site/index.html is current with README (run: bun site/build.ts)", () => {
  expect(readFileSync(join(import.meta.dir, "../site/index.html"), "utf8")).toBe(render());
});

test("site/index.html loads nothing remote", () => {
  const html = render();
  expect(html).not.toMatch(/<link[^>]+href="https?:/);
  expect(html).not.toMatch(/src="https?:/);
  expect(html).not.toMatch(/@import\s|url\(["']?(?:https?:)?\/\//i);
  expect(html.match(/<script/g)).toHaveLength(1);
});

test("the first request uses the local Docker port", () => {
  const html = render();
  expect(html).toContain("docker compose up --build");
  expect(html).toContain("curl -X POST localhost:8080/v1/tenants/acme/query");
});

test("each walkthrough control points to its own steps", () => {
  const html = render();
  const targets = [...html.matchAll(/aria-controls="([^"]+)"/g)].map((m) => m[1]);
  expect(targets).toEqual(["save", "restore", "test"]);
  for (const id of targets) expect(html).toContain(`<ol class="steps" id="${id}"`);
});
