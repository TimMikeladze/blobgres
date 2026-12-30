// bun run build:site builds the site. bun site/build.ts refreshes the design previews.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { glyph, type SymbolName } from "./icons";
import { overview } from "./illustrations";

const root = join(import.meta.dir, "..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const blocks = [...readme.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1].replace(/\n$/, ""));

export function snippet(line: string): string {
  const hits = blocks.filter((b) => b.split("\n").some((l) => l.includes(line)));
  if (hits.length !== 1) throw new Error(`snippet "${line}" matched ${hits.length} README blocks`);
  return hits[0];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const repo = "https://github.com/TimMikeladze/blobgres";
const icon = {
  github:
    '<path d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2 0 1.9 1.2 1.9 1.2 1 1.8 2.8 1.3 3.5 1 0-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.3-3.1-.2-.4-.6-1.6 0-3.2 0 0 1-.3 3.4 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8 0 3.2.9.8 1.3 1.9 1.3 3.2 0 4.6-2.8 5.6-5.5 5.9.5.4.9 1 .9 2.2v3.3c0 .3.1.7.8.6A12 12 0 0 0 12 .3"/>',
  x: '<path d="M18.9 1.2h3.7l-8 9.2L24 22.8h-7.4l-5.8-7.6-6.6 7.6H.5L9 13 0 1.2h7.6l5.2 6.9zm-1.3 19.4h2L6.5 3.2H4.3z"/>',
  linkedin:
    '<path d="M20.4 20.5h-3.6v-5.6c0-1.3 0-3-1.8-3s-2.1 1.4-2.1 2.9v5.7H9.4V9h3.4v1.6c.5-.9 1.6-1.8 3.4-1.8 3.6 0 4.3 2.4 4.3 5.5zM5.3 7.4a2.1 2.1 0 1 1 0-4.1 2.1 2.1 0 0 1 0 4.1M7.1 20.5H3.6V9h3.5zM22.2 0H1.8C.8 0 0 .8 0 1.7v20.6c0 .9.8 1.7 1.8 1.7h20.4c1 0 1.8-.8 1.8-1.7V1.7C24 .8 23.2 0 22.2 0"/>',
};
const links = [
  { label: "blobgres on GitHub", href: repo, icon: icon.github },
  { label: "linesofcode on X", href: "https://x.com/linesofcode", icon: icon.x },
  { label: "linesofcode on LinkedIn", href: "https://www.linkedin.com/in/tim-mikeladze", icon: icon.linkedin },
];

const markSvg = (amber: string, blue: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="2" y="2" width="9" height="9" rx="1.5" fill="${blue}"/><rect x="13" y="2" width="9" height="9" rx="1.5" fill="${blue}"/><rect x="2" y="13" width="9" height="9" rx="1.5" fill="${blue}"/><rect x="13" y="13" width="9" height="9" rx="1.5" fill="${amber}"/></svg>`;
const mark = markSvg("var(--mark-detail)", "var(--accent)").replace("<svg ", '<svg aria-hidden="true" ');


export const pages = ["index", "guide"] as const;
export const layouts = [...pages, "workbench"] as const;
type Layout = typeof layouts[number];

const description = "Serverless Postgres on object storage. Postgres 19 compiled to WASM, with its data in S3, R2 or Tigris.";
const start = snippet("npx blobgres dev");
const alternatePort = "npx blobgres dev --port 8793";
const withBucket = `S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com \\
S3_BUCKET=blobgres S3_REGION=auto \\
S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \\
npx blobgres dev`;
// No image is published: Docker builds it from the repo.
const image = "blobgres";
const dockerBuild = `docker build -t ${image} \\
  https://github.com/TimMikeladze/blobgres.git`;
const dockerRun = [
  "docker run -d --name blobgres",
  "-p 127.0.0.1:8080:8080 -p 127.0.0.1:55432:5432",
  "-e BLOBGRES_TOKEN=dev-token",
  "-e BLOBGRES_PGWIRE_PORT=5432 -e BLOBGRES_PGWIRE_SSL=off",
  "-v blobgres-data:/data",
  image,
].join(" \\\n  ");
const docker = `${dockerBuild}\n${dockerRun}`;
const install = "npm install blobgres";
const request = snippet(`-d '{"sql":"select 1 as one"}'`).split("\n#")[0]
  .replaceAll("localhost:8787", "localhost:8080")
  .replace("/create -H", "/create \\\n  -H")
  .replace(" -H 'content-type", " \\\n  -H 'content-type");
const create = request.split("\ncurl")[0];
const drizzle = snippet('import { drizzleTenant, migrateTenant } from "blobgres/client/drizzle";');
const fork = snippet('main.fork("acme-pr-142")');
const connect = `import { createClient } from "blobgres/client";

const client = createClient({
  url: "http://localhost:8080",
  token: "dev-token",
});`;

const firstQuery = `// query.mjs\n${snippet("const { rows } = await db.query(\"select 1 as one\");").replace(" // [ { one: 1 } ]", "").replace("{ url: \"http://localhost:8080\", token: \"dev-token\" }", "{\n  url: \"http://localhost:8080\",\n  token: \"dev-token\",\n}")}`;

const firstCall = `const db = client.tenant("acme");
await db.create();
await db.query("select 1");`;

const tasks = [
  {
    id: "query", symbol: "database", label: "Open a database",
    body: "Create a database once, then name it in each query. A name that doesn’t exist is an error, so a typo can’t make a new one. An idle database boots again in one to two seconds.",
    code: `${connect}

const db = client.tenant("acme");
await db.create();
const result = await db.query("select 1 as one");`,
  },
  {
    id: "vectors", symbol: "vector", label: "Search vectors",
    body: "pgvector 0.8.7 is bundled, with HNSW and IVFFlat indexes. Pass a JS array or Float32Array as a vector parameter.",
    code: `const db = client.tenant("acme");
await db.exec("create extension if not exists vector");

// The array is bound as a vector.
const { rows } = await db.query(
  "select id from docs order by emb <=> $1 limit 10",
  [embedding],
);`,
  },
  {
    id: "backup", symbol: "cloud", label: "Back up changes",
    body: "Restore a saved version from a bucket. Cloudflare schedules uploads within seconds. Journaled hosts log writes before replying and take snapshots separately.",
    code: `const db = client.tenant("acme");

// Save pending changes now.
await db.replicate();

// List the available backups.
const { versions } = await db.history();`,
  },
  {
    id: "branch", symbol: "branch", label: "Test on a copy",
    body: "A fork points at the original’s backup files instead of copying them, so it takes a few writes at any size. Writes to the fork stay on the fork.",
    code: `const db = client.tenant("acme");
const preview = await db.fork("acme-preview");

await preview.exec(
  "create table drafts (id int primary key)"
);`,
  },
  {
    id: "restore", symbol: "restore", label: "Recover data",
    body: "Fork from an earlier version to get back a deleted row without rolling back newer writes. History reaches back to the last full snapshot.",
    code: `const db = client.tenant("acme");
const { versions } = await db.history();

// Open the first available version.
if (versions.length) {
  await db.fork("acme-recovery", {
    at: versions[0].hi,
  });
}`,
  },
] as const;

const recipes = [
  { id: "local", label: "Run locally", symbol: "terminal", note: "Install blobgres from npm and start a local server. It serves HTTP on port 8080 and Postgres on 55432, and keeps databases in the .blobgres folder. The server runs on Bun, which npm installs too. Skip bun if you already have it.", code: start, file: "Shell" },
  { id: "request", label: "Send a query", symbol: "code", note: "Create the acme database and query it. The response includes {\"one\":1}.", code: request, file: "curl" },
  { id: "install", label: "Add the client", symbol: "file", note: "The same package has the TypeScript client. Install it in your app and point it at the server. The client runs on Vercel, Workers, Node, Bun and in browsers.", code: `// ${install}\n\n${connect}`, file: "app.ts" },
  { id: "history", label: "Choose a saved version", symbol: "branch", note: "Fork the current database, or a version from its history. This example needs at least four saved versions.", code: fork, file: "preview.ts" },
  { id: "deploy", label: "Deploy to Cloudflare", symbol: "cloud", note: "Clone the repo and deploy the Worker. It creates the R2 bucket if it is missing. Needs Workers Paid for its 5-minute CPU limit. The first deploy prints the access token once.", code: `git clone ${repo}.git && cd blobgres\n${snippet("bun run deploy")}`, file: "Shell" },
] as const;

const kysely = snippet('import { kyselyTenant } from "blobgres/client/kysely";');
const psql = snippet('psql "postgres://app:dev-token@127.0.0.1:55432/acme"');
const pgPool = snippet("const pool = new pg.Pool(");

const connections = [
  {
    id: "http", symbol: "code", label: "HTTP",
    body: "Every host serves the same JSON API. The TypeScript client runs on Vercel, Workers, Node, Bun and in browsers.",
    file: "http.ts",
    code: `const db = client.tenant("acme");

await db.query("select * from orders where id = $1", [1]);

// Atomic, in one round trip.
await db.transaction([
  { sql: "update orders set total = total - 5 where id = $1", params: [1] },
  { sql: "insert into refunds (order_id, amount) values ($1, 5)", params: [1] },
]);`,
  },
  {
    id: "drizzle", symbol: "file", label: "Drizzle",
    body: "drizzleTenant wraps a database in Drizzle’s pg-proxy driver. migrateTenant applies drizzle-kit migrations in one transaction.",
    file: "drizzle.ts", code: drizzle,
  },
  {
    id: "kysely", symbol: "grid", label: "Kysely",
    body: "kyselyTenant compiles queries with Kysely’s Postgres compiler and sends them over HTTP. For interactive transactions, use pgwire.",
    file: "kysely.ts", code: kysely,
  },
  {
    id: "pgwire", symbol: "terminal", label: "pgwire",
    body: "The Bun host speaks the Postgres wire protocol: on a TLS port on EC2 and Fly.io, on a local port in Docker, and over a WebSocket on Cloudflare, Fargate and MicroVMs, through pgwire-proxy. psql and pg connect with interactive transactions.",
    file: "pgwire.ts",
    code: `// ${psql}

${pgPool}`,
  },
] as const;

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
const font = readFileSync(join(import.meta.dir, "fonts/dm-sans-latin.woff2")).toString("base64");
const brand = (home = "#top") => `<a class="brand" href="${home}">${mark}blobgres</a><span class="version">v${pkg.version}</span>`;
const logo = (path: string) => `<svg class="icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${path}</svg>`;
const theme = `<button type="button" id="theme" aria-label="Switch theme">${glyph("sun")}${glyph("moon")}</button>`;
const github = `<a class="github" href="${repo}">${logo(icon.github)}GitHub${glyph("external")}</a>`;
const copyButton = (label = "Copy code") => `<button type="button" class="copy-code" aria-label="${label}" title="${label}">${glyph("copy")}${glyph("check")}</button>`;

function highlight(source: string) {
  const token = /(\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'[^']*'|\b(?:async|await|const|from|import|export|function|return|as|new)\b|\b\w+(?=\()|\b\d+\b)/g;
  return source.split(token).map((part, i) => {
    if (i % 2 === 0) return esc(part);
    const type = /^[#/]/.test(part) ? "comment" : /^["']/.test(part) ? "string" :
      /^(async|await|const|from|import|export|function|return|as|new)$/.test(part) ? "keyword" : "fn";
    return `<span class="${type}">${esc(part)}</span>`;
  }).join("");
}

function editor(file: string, code: string, copyLabel?: string) {
  const isTS = file.endsWith(".ts");
  const content = isTS ? code.split("\n").map(line => `<span class="line">${highlight(line)}</span>`).join("\n") : esc(code);
  return `<div class="editor">
    <div class="bar">${isTS ? '<span class="ts">TS</span>' : glyph("terminal")}${file}${copyButton(copyLabel)}</div>
    <pre tabindex="0" aria-label="${file} example"><code${isTS ? ' class="numbered"' : ""}>${content}</code></pre>
  </div>`;
}

function header(section: string, connect = true) {
  return `<header><nav class="wrap" aria-label="Main">${brand()}
    <a class="local" href="#examples">Quickstart</a>
    <a class="local" href="#how-it-works">${section}</a>
    ${connect ? '<a class="local" href="#connect">Connect</a>' : ""}
    <a href="./guide.html">Docs</a>${github}${theme}
  </nav></header>`;
}

const cta = `<a class="primary" href="#examples">Get started${glyph("arrow")}</a>`;
const spec = [
  ["database", "Database", "Postgres 19 in WASM"],
  ["storage", "Storage", "S3 / R2 / Tigris"],
  ["vector", "Vectors", "pgvector 0.8.7"],
  ["code", "Connect", "HTTP / Drizzle / Kysely / pgwire"],
  ["server", "Runs on", "Cloudflare / AWS / Fly.io"],
] as const;

function topology() {
  return `${header("How it works")}
  <main class="wrap">
    <section class="hero frame">
      <div class="pitch">
        <h1>Serverless Postgres on object storage<span>.</span></h1>
        <p>One call creates a database. blobgres saves it to S3, R2 or Tigris, so you can fork or restore any version.</p>
        <div class="actions"><a class="primary" href="#examples">${glyph("terminal")}Get started</a><a class="secondary" href="./guide.html">${glyph("book")}Read docs</a></div>
      </div>
      <code class="call">${highlight(firstCall)}</code>
      ${overview}
    </section>
    <dl class="spec frame">${spec.map(([symbol, label, value]) =>
       `<div><dt>${glyph(symbol)}${label}</dt><dd>${value}</dd></div>`).join("")}</dl>
    ${localStart()}
    ${flows("how-it-works", "How it works", "flow", tasks.map(t => ({...t, file: t.id + ".ts"})))}
    ${flows("connect", "Connect", "connection", connections)}
    ${moreExamples("index")}
  </main>`;
}

type Flow = { id: string; symbol: SymbolName; label: string; body: string; file: string; code: string };

function flows(id: string, title: string, name: string, items: readonly Flow[]) {
  return `<section class="flows frame" id="${id}" data-scroll-tabs style="--steps: ${items.length}">
      <div>
        <h2>${title}</h2>
        <div class="choices" role="radiogroup" aria-label="${title} examples">
          ${items.map(({id, symbol, label, body}, i) => `<label>
            <input type="radio" name="${name}" value="${id}" aria-controls="${id}"${!i ? " checked" : ""}>
            <span>${glyph(symbol)}<strong>${label}</strong>${glyph("next")}<small>${body}</small></span>
          </label>`).join("\n")}
        </div>
      </div>
      <div class="samples">
        ${items.map(({id, code, label, file}) => `<div id="${id}" class="sample" aria-label="${label}">${editor(file, code)}</div>`).join("\n")}
      </div>
    </section>`;
}

const customers = ["acme", "orbit", "northwind"];

function workbench() {
  return `${header("Example", false)}
  <main class="wrap">
    <section class="intro">
      <div><h1>Serverless Postgres on object storage.</h1>
        <p>Test changes on a copy. Save changes to S3 or R2 and check which versions you can restore.</p></div>
      ${cta}
    </section>
    <section class="workspace" id="how-it-works" aria-label="Example workspace">
      <div class="workspace-head">
        <h2>${glyph("grid")}Example workspace</h2>
        <button id="reset">${glyph("reset")}Reset</button>
      </div>
      <div class="workspace-body">
        <div class="customers">
          <h3>Databases</h3>
          <div id="databases">${customers.map((name,i) => `<button data-name="${name}" aria-pressed="${!i}">${glyph("database")}${name}</button>`).join("")}</div>
        </div>
        <div class="orders">
          <div class="table-head">
            <h3><span id="customer">acme</span><span>/</span>orders</h3>
            <button id="branch">${glyph("branch")}Create test copy</button>
          </div>
          <div class="statement"><code>client.tenant(<span id="account">"acme"</span>).query(<span>"select * from orders"</span>)</code>${copyButton()}</div>
          <div class="results" tabindex="0" aria-label="Example orders">
            <table><thead><tr><th>Order</th><th>Item</th><th>Total</th><th>Status</th><th id="action" hidden>Action</th></tr></thead>
              <tbody id="rows"></tbody>
            </table>
          </div>
        </div>
      </div>
      <p id="hint" role="status">Create a test copy, mark an order as shipped and compare it with the original.</p>
    </section>
    ${moreExamples("workbench")}
  </main>`;
}

function localStart() {
  const clients = [
    { name: "node", command: firstQuery, result: "[ { one: 1 } ]", label: "node query.mjs prints" },
    { name: "curl", command: request, result: '{"one":1}' },
    { name: "psql", command: `${create}\n${psql} \\
  -c 'select 1 as one'`, result: "one = 1" },
  ];
  return `<section id="examples" class="start frame" aria-labelledby="start-title">
    <div>
      <h2 id="start-title">Run your first query</h2>
      <p>Install blobgres from npm and start a local server. Your databases stay in a <code>.blobgres</code> folder until you add a bucket.</p>
      <p>Then create the <code>acme</code> database and send it a query, from your code or a terminal.</p>
      <p class="note">The server runs on Bun, which npm installs too. Skip <code>bun</code> if you already have it.</p>
      <a class="setup" href="./guide.html#local">Setup guide${glyph("arrow")}</a>
    </div>
    <div class="shell">
      ${editor("Install and start", start, "Copy install command")}
      <div class="editor">
        <div class="bar">${glyph("terminal")}Query<span class="which">&nbsp;acme</span>
          <div class="platforms" role="radiogroup" aria-label="Query client">
            ${clients.map(({name}, i) => `<label><input type="radio" name="client" aria-controls="try-${name}"${!i ? " checked" : ""}><span>${name}</span></label>`).join("")}
          </div>
          ${copyButton("Copy query command")}
        </div>
        ${clients.map(({name, command, result, label}, i) => `<div id="try-${name}"${i ? " hidden" : ""}>
          <pre tabindex="0" aria-label="${name} example"><code>${name === "node" ? highlight(command) : esc(command)}</code></pre>
          <div class="expected">${label ?? "Expected row"} <samp>${esc(result)}</samp></div>
        </div>`).join("")}
      </div>
    </div>
  </section>`;
}

function moreExamples(layout: "index" | "workbench") {
  const advanced = layout === "index";
  const items = advanced ? recipes.filter(r => r.id === "install" || r.id === "history" || r.id === "deploy") : recipes;
  return `<section id="${advanced ? "next-steps" : "examples"}" class="quick frame">
    <div>
      ${advanced ? "<h2>Next steps</h2>" : `<h2>Quickstart</h2>
      <p>Install blobgres from npm, start it, then send it a query.</p>`}
      <a href="./guide.html#local">Setup guide${glyph("arrow")}</a>
      <a href="./guide.html#limits">Current limits${glyph("arrow")}</a>
    </div>
    <div class="recipes">
      ${items.map(({ label, note, code, file }, i) => `<details${!advanced && !i ? " open" : ""}>
        <summary>${label}${glyph("down")}</summary>
        <p>${note}</p>
        ${editor(file, code)}
      </details>`).join("\n")}
    </div>
  </section>`;
}

function guide() {
  const recipe = (id: typeof recipes[number]["id"]) => recipes.find(r => r.id === id)!;
  const contents = [
    recipe("local"), recipe("request"), recipe("install"),
    ...tasks.map(t => ({...t, file: t.id + ".ts", note: t.body})),
    ...connections.map(c => ({...c, note: c.body})),
    recipe("deploy"),
  ];
  return `<main class="manual wrap">
    <nav aria-label="Guide">
      <div class="masthead">${brand("./index.html")}</div>
      <div class="toc">
        ${contents.map(({id, symbol, label}) => `<a href="#${id}">${glyph(symbol)}${label}</a>`).join("")}
        <a href="#limits">${glyph("server")}Current limits</a>
      </div>
      <div class="resources"><a href="./index.html">Home</a>${github}${theme}</div>
    </nav>
    <article>
      <div class="manual-title">
        <h1>Serverless Postgres</h1><p>${description}</p>
        <a href="#local">Run locally${glyph("down")}</a>
        <a href="#deploy">Deploy to Cloudflare${glyph("down")}</a>
      </div>
      ${contents.map(({id, label, note, file, code}) => `<section id="${id}">
        <div><h2>${label}</h2><p>${note}</p></div>${id === "local" ? `<div class="commands">
          ${editor("Install and start", code, "Copy install command")}
          <details>
            <summary>Port 8080 in use?${glyph("down")}</summary>
            <p>Use port 8793 instead. Change localhost:8080 to localhost:8793 in the commands below.</p>
            ${editor("Alternate port", alternatePort, "Copy alternate command")}
          </details>
          <details>
            <summary>Back up to a bucket${glyph("down")}</summary>
            <p>Set the S3_* variables to ship every database to R2, S3 or Tigris. Delete the .blobgres folder and the next request restores the database from the bucket.</p>
            ${editor("With a bucket", withBucket, "Copy command with a bucket")}
          </details>
          <details>
            <summary>Use Docker instead${glyph("down")}</summary>
            <p>Docker builds the server from the GitHub repo and runs it in the background on the same ports. docker rm -f blobgres stops it.</p>
            ${editor("Docker", docker, "Copy Docker command")}
          </details>
        </div>` : editor(file, code)}
      </section>`).join("\n")}
      <section id="limits">
        <h2>Current limits</h2>
        <ul>
          <li>Each database handles one write at a time.</li>
          <li>Cloudflare backs up changes after a few seconds. The default EC2, Fargate and Fly.io setups log each write and save snapshots every five minutes.</li>
          <li>The Lambda MicroVM deployment is experimental. It hasn’t been tested on AWS yet.</li>
          <li>You can recover versions back to the last full backup.</li>
          <li>The first request to an idle database can take one to two seconds.</li>
        </ul>
      </section>
    </article>
  </main>`;
}

export function render(layout: Layout = "index"): string {
  const [theme, accent] = layout === "workbench" ? ["light", "#315be4"] : ["dark", "#6af3bd"];
  const title = layout === "guide" ? "Developer guide | blobgres" : "blobgres | Serverless Postgres on object storage";
  const favicon = encodeURIComponent(markSvg(accent, accent));
  const content = { index: topology, workbench, guide };
  const css = [read("style.css"), read(layout + ".css")].join("\n");
  return `<!DOCTYPE html>
<html lang="en" data-layout="${layout}" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<link rel="icon" href="data:image/svg+xml,${favicon}">
<style>
/* DM Sans Latin, via Fontsource
${read("fonts/OFL.txt")}*/
@font-face{font-family:"DM Sans";font-style:normal;font-weight:100 1000;font-display:swap;src:url(data:font/woff2;base64,${font}) format("woff2")}
${css}
</style>
<script>${read("page.js")}${layout === "workbench" ? read("workbench.js") : ""}</script>
</head>
<body id="top">
${content[layout]()}
<footer><div class="wrap">
  <span>Built by <a href="https://x.com/linesofcode">linesofcode</a> with <a href="https://pglite.dev">PGlite</a></span>
  ${links.map(l => `<a href="${l.href}" aria-label="${l.label}">${logo(l.icon)}</a>`).join("")}
</div></footer>
</body>
</html>
`;
}

export function buildSite(dir: string, targets: readonly Layout[] = pages) {
  mkdirSync(dir, { recursive: true });
  for (const layout of targets) {
    writeFileSync(join(dir, layout + ".html"), render(layout));
  }
}

if (import.meta.main) {
  const production = process.argv.includes("--production");
  const output = production ? join(root, "dist/site") : import.meta.dir;
  buildSite(output, production ? pages : layouts);
  console.log(`Built ${output}`);
}
