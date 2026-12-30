import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSite, layouts, render } from "../site/build";
import { diagrams, overviewMarkdown } from "../site/readme";

const site = (file: string) => readFileSync(join(import.meta.dir, "../site", file), "utf8");

test("the hero shows and explains where each deployment sends a request and stores changes", () => {
  const html = render();
  const diagrams = html.split('<div id="view-').slice(1);
  expect(diagrams).toHaveLength(4);
  expect(html).toContain('aria-controls="view-cloudflare" checked');
  for (const [id, saved, ...labels] of [
    ["cloudflare", "Durable Object", "blobgres Worker", "Durable Object", "R2 or S3", "Backups"],
    ["aws", "goes to S3 first", "One EC2 instance or Fargate task", "blobgres server", "S3", "Changes + snapshots"],
    ["microvm", "goes to S3 Express first", "blobgres router", "MicroVM", "Where acme runs", "S3 Express", "Changes", "S3", "Snapshots"],
    ["fly", "goes to Tigris first", "One Fly Machine + volume", "blobgres server", "Tigris", "Changes + snapshots"],
  ]) {
    const diagram = diagrams.find(s => s.startsWith(id + '"'))!.split("</ol>")[0];
    expect(html).toContain(`aria-controls="view-${id}"`);
    expect(diagram.startsWith(`${id}" class="deployment" hidden>`)).toBe(id !== "cloudflare");
    const [wide, compact] = diagram.split("<svg ").slice(1).map(s => s.split("</svg>")[0]);
    for (const svg of [wide, compact]) {
      expect(svg).not.toMatch(/NaN|undefined/);
      expect(svg.includes('class="slab"')).toBe(id === "aws" || id === "fly");
      expect([...svg.matchAll(/class="badge[^>]*>.*?<text[^>]*>(\d)</g)].map(m => m[1]).sort()).toEqual(["1", "2", "3", "4"]);
      for (const label of ["Your app", "acme", "orbit", "northwind"]) expect(svg).toContain(`>${label}</text>`);
    }
    for (const [name, unit] of [["cloudflare", "Durable Object"], ["microvm", "MicroVM"]]) {
      if (id !== name) continue;
      expect(wide.split(`>${unit}</text>`)).toHaveLength(4);
      expect(compact).toMatch(new RegExp(`>One ${unit}</text><text[^>]*>per database</text>`));
    }
    for (const label of labels) expect(wide).toContain(`>${label}</text>`);
    // The steps carry the meaning in text: the drawings are hidden from screen readers.
    const steps = [...diagram.matchAll(/<li><strong>([^<]+)<\/strong><p>([^<]+)<\/p><\/li>/g)];
    expect(steps).toHaveLength(4);
    expect(steps[2][1]).toBe("acme saves, then replies");
    expect(steps[2][2]).toContain(saved);
    expect(steps[3][2]).toContain("in the background");
  }
});

test("the hero shows the call that creates a database", () => {
  const hero = render().split('<section class="hero')[1].split('<div class="topology">')[0];
  expect(hero).toContain("<h1>Serverless Postgres on object storage");
  const call = hero.split('<code class="call">')[1].split("</code>")[0];
  expect(call).toContain('client.<span class="fn">tenant</span>(<span class="string">"acme"</span>)');
  expect(call).toContain('db.<span class="fn">create</span>()');
  expect(call).toContain('db.<span class="fn">query</span>(');
});

test("Get started leads straight to an npm install and a first query", () => {
  const html = render();
  expect(html).toMatch(/class="primary" href="#examples">.*Get started<\/a>/);
  expect(html).not.toContain("private repository");
  const start = html.slice(html.indexOf('<section id="examples"'), html.indexOf('id="how-it-works"'));
  expect(start).not.toContain("<details");
  expect(start).not.toMatch(/docker|\bbun\b/i);
  expect(start).toContain('aria-controls="try-node" checked');
  for (const other of ["curl", "psql"]) expect(start).toContain(`<div id="try-${other}" hidden>`);
  const commands = [...start.matchAll(/<pre[^>]*><code>([\s\S]+?)<\/code><\/pre>/g)].map(m => m[1].replace(/<[^>]+>/g, "").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
  expect(commands).toHaveLength(4);
  expect(commands[0]).toBe("npm install blobgres\nnpx blobgres dev");
  expect(commands[1]).toContain('import { createClient } from "blobgres/client";');
  expect(commands[1]).toContain('url: "http://localhost:8080"');
  expect(commands[1]).toContain('await db.query("select 1 as one")');
  expect(commands[2]).toContain("localhost:8080/v1/tenants/acme/query");
  for (const c of commands.slice(2)) expect(c).toStartWith("curl -X POST localhost:8080/v1/tenants/acme/create");
  expect(commands[2]).toContain('{"sql":"select 1 as one"}');
  expect(commands[3]).toContain('psql "postgres://app:dev-token@127.0.0.1:55432/acme"');
  expect(commands[3]).toContain("-c 'select 1 as one'");
  expect(html).toContain("npm install blobgres");
  const guide = render("guide");
  expect(guide).toContain("npx blobgres dev --port 8793");
  expect(guide).toContain("docker build -t blobgres");
  expect(guide).toContain("S3_ENDPOINT=");
  expect(guide).toContain("// npm install blobgres");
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

  test(`${layout} uses the local port and has valid navigation targets`, () => {
    expect(html).toContain("npx blobgres dev");
    expect(html).not.toContain("ghcr.io");
    // No prices. The workbench is an unpublished preview whose example orders have totals.
    if (layout !== "workbench") expect(html).not.toMatch(/\$\d+\.\d|\/month|per month/);
    expect(html).toContain("curl -X POST localhost:8080/v1/tenants/acme/create");
    expect(html).toContain("curl -X POST localhost:8080/v1/tenants/acme/query");
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [, id] of html.matchAll(/(?:href="#|aria-controls=")([^"]+)"/g)) expect(ids).toContain(id);
  });
}

test("README diagrams and captions match the homepage (run bun site/readme.ts)", () => {
  const readme = site("../README.md");
  expect(readme).toContain(overviewMarkdown);
  for (const { path, svg } of diagrams) {
    expect(site("../" + path)).toBe(svg);
    expect(svg).toContain(".route.backup");
  }
});
