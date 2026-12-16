import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSite, layouts, render } from "../site/build";

const site = (file: string) => readFileSync(join(import.meta.dir, "../site", file), "utf8");

test("the hero shows where each deployment routes requests and stores changes", () => {
  const html = render();
  const diagrams = html.split('<g id="view-').slice(1);
  expect(diagrams).toHaveLength(4);
  expect(html).toContain('aria-controls="view-cloudflare" checked');
  for (const [id, ...labels] of [
    ["cloudflare", "Worker", "Durable Objects", "Postgres + local storage", "R2 or S3", "Backups"],
    ["aws", "One EC2 instance or Fargate task", "Bun host", "S3", "Write log", "+ snapshots"],
    ["microvm", "Router", "S3 registry", "Lambda MicroVMs", "S3 Express", "Write log", "S3", "Snapshots"],
    ["fly", "One Fly Machine + volume", "Bun host", "Tigris", "Write log", "+ snapshots"],
  ]) {
    const diagram = diagrams.find(s => s.startsWith(id + '"'))!;
    expect(html).toContain(`aria-controls="view-${id}"`);
    expect(diagram).toMatch(/role="img" aria-label="[^"]+"/);
    expect(diagram).toContain(`aria-hidden="${id !== "cloudflare"}"`);
    expect(diagram.includes('class="host"')).toBe(id === "aws" || id === "fly");
    for (const label of ["Your app", "HTTP", "acme", "orbit", "northwind", ...labels]) {
      expect(diagram).toContain(`>${label}</text>`);
    }
  }
});

test("the overview shows each way to connect, with pgwire limited to the Bun host", () => {
  const html = render();
  for (const id of ["http", "drizzle", "kysely", "pgwire"]) expect(html).toContain(`aria-controls="${id}"`);
  expect(html).toContain('href="#connect"');
  expect(html).toContain("blobgres/client/kysely");
  expect(html).toContain("postgres://app:dev-token@127.0.0.1:55432/acme");
  expect(html).toContain("Cloudflare is HTTP only.");
  expect(html).toContain("over a WebSocket on Fargate and MicroVMs");
});

test("the production build ships the dark overview and its local guide", () => {
  const output = mkdtempSync(join(tmpdir(), "blobgres-site-"));
  try {
    buildSite(output);
    const files = readdirSync(output).sort();
    expect(files).toEqual(["guide.html", "index.html"]);
    for (const file of files) {
      const html = readFileSync(join(output, file), "utf8");
      expect(html).toBe(site(file));
      expect(html).toContain('data-theme="dark"');
      expect(html).toContain(file === "index.html" ? 'href="./guide.html"' : 'href="./index.html"');
      for (const [, name, id] of html.matchAll(/href="\.\/([^"#]+)(?:#([^"]+))?"/g)) {
        expect(files).toContain(name);
        if (id) expect(site(name)).toContain(`id="${id}"`);
      }
    }
  } finally {
    rmSync(output, { recursive: true });
  }
});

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
