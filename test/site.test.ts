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

test("the hero shows the call that creates a database", () => {
  const pitch = render().split('<div class="pitch">')[1].split("</div>")[0];
  expect(pitch).toContain("<h1>Serverless Postgres on object storage");
  const call = pitch.split('<code class="call">')[1].split("</code>")[0];
  expect(call).toContain('client.<span class="fn">tenant</span>(<span class="string">"acme"</span>)');
  expect(call).toContain('db.<span class="fn">create</span>()');
  expect(call).toContain('db.<span class="fn">query</span>(');
});

test("Get started leads straight to a Docker build and a first query", () => {
  const html = render();
  expect(html).toMatch(/class="primary" href="#examples">.*Get started<\/a>/);
  expect(html).not.toContain("private repository");
  const start = html.slice(html.indexOf('<section id="examples"'), html.indexOf('id="how-it-works"'));
  expect(start).not.toContain("<details");
  expect(start).toContain('aria-controls="try-curl" checked');
  expect(start).toContain('aria-controls="try-psql"');
  expect(start).toContain('<div id="try-psql" hidden>');
  const commands = [...start.matchAll(/<pre[^>]*><code>([^<]+)<\/code><\/pre>/g)].map(m => m[1]);
  expect(commands).toHaveLength(3);
  expect(commands[0]).toStartWith("docker build -t blobgres \\\n  https://github.com/TimMikeladze/blobgres.git\ndocker run -d --name blobgres");
  expect(commands[0]).toContain("-p 127.0.0.1:8080:8080 -p 127.0.0.1:55432:5432");
  expect(commands[0]).toEndWith("-v blobgres-data:/data \\\n  blobgres");
  expect(commands[1]).toContain("localhost:8080/v1/tenants/acme/query");
  for (const c of commands.slice(1)) expect(c).toStartWith("curl -X POST localhost:8080/v1/tenants/acme/create");
  expect(commands[1]).toContain('{"sql":"select 1 as one"}');
  expect(commands[2]).toContain('psql "postgres://app:dev-token@127.0.0.1:55432/acme"');
  expect(commands[2]).toContain("-c 'select 1 as one'");
  expect(html).toContain("bun add blobgres");
  const guide = render("guide");
  expect(guide).toContain("-p 127.0.0.1:8793:8080");
  expect(guide).toContain("-e S3_ENDPOINT=");
  expect(guide).toContain("bun add blobgres");
  // Only the Cloudflare deploy needs the source.
  expect(guide).toContain("git clone https://github.com/TimMikeladze/blobgres.git &amp;&amp; cd blobgres\nbun install\nbun run deploy");
});

test("the overview covers direct pgwire and the WebSocket proxy", () => {
  const html = render();
  for (const id of ["http", "drizzle", "kysely", "pgwire"]) expect(html).toContain(`aria-controls="${id}"`);
  expect(html).toContain('href="#connect"');
  expect(html).toContain("blobgres/client/kysely");
  expect(html).toContain("postgres://app:dev-token@127.0.0.1:55432/acme");
  expect(html).toContain("over a WebSocket on Cloudflare, Fargate and MicroVMs, through pgwire-proxy");
});

test("How it works and Connect step through their tabs as the page scrolls", () => {
  const html = render();
  expect(html).toContain('<section class="flows frame" id="how-it-works" data-scroll-tabs style="--steps: 5">');
  expect(html).toContain('<section class="flows frame" id="connect" data-scroll-tabs style="--steps: 4">');
  expect(site("index.css")).toMatch(/\.flows\[data-scroll-tabs\] > \* \{ position: sticky;/);
  expect(site("page.js")).toContain('querySelectorAll("[data-scroll-tabs]")');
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
    expect(html).toContain("docker build -t blobgres");
    expect(html).not.toContain("ghcr.io");
    expect(html).toContain("curl -X POST localhost:8080/v1/tenants/acme/create");
    expect(html).toContain("curl -X POST localhost:8080/v1/tenants/acme/query");
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [, id] of html.matchAll(/(?:href="#|aria-controls=")([^"]+)"/g)) expect(ids).toContain(id);
  });
}
