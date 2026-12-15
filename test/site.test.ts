import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { layouts, render } from "../site/build";

const site = (file: string) => readFileSync(join(import.meta.dir, "../site", file), "utf8");

for (const layout of layouts) {
  const html = render(layout);

  test(`site/${layout}.html is current (run bun site/build.ts)`, () => {
    expect(site(layout + ".html")).toBe(html);
    expect(site("compare.html")).toContain(`href="${layout}.html"`);
  });

  test(`${layout} loads nothing remote`, () => {
    expect(html).not.toMatch(/<link[^>]+href="https?:/);
    expect(html).not.toMatch(/src="https?:/);
    expect(html).not.toMatch(/@import\s|url\(["']?(?:https?:)?\/\//i);
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  test(`${layout} uses the local Docker port and has valid navigation targets`, () => {
    expect(html).toContain("docker compose up --build");
    expect(html).toContain("curl -X POST localhost:8080/v1/tenants/acme/query");
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [, id] of html.matchAll(/(?:href="#|aria-controls=")([^"]+)"/g)) expect(ids).toContain(id);
  });
}
