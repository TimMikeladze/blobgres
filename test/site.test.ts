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
  expect(html.match(/<script/g)).toHaveLength(1);
});
