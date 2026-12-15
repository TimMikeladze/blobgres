// Renders site/index.html. Code blocks are pulled from README.md by a unique line, so editing an
// example in the README without rebuilding fails test/site.test.ts. Design notes: docs/landing-page.md.
// Run: bun site/build.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
const md = (s: string) =>
  esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

const repo = "https://github.com/TimMikeladze/blobgres";
const title = "blobgres";
const claim = "One Postgres per tenant, backed by your S3 bucket";
const description =
  "blobgres runs a PGlite database per tenant on Cloudflare Durable Objects or AWS, replicated to R2 or any S3-compatible bucket, queried over HTTP or Drizzle.";
const lede =
  "blobgres runs a [PGlite](https://pglite.dev) database for each tenant in its own Cloudflare Durable Object, or a Lambda MicroVM on AWS. A write is durable locally before your app hears back, then ships to R2 or any S3-compatible bucket. Query it over HTTP or with Drizzle.";

const deploy = snippet("bun run deploy");
const examples = [
  { label: "curl", body: snippet(`-d '{"sql":"select 1 as one"}'`) },
  { label: "app.ts", body: snippet('import { drizzleTenant, migrateTenant } from "blobgres/client/drizzle";') },
];
const forkExample = snippet('main.fork("acme-pr-142")');

// Chunk states, shared by the hero field, its legend and the lifecycle list.
type State = "changed" | "shipped" | "cold" | "borrowed";
const legend: Record<State, string> = {
  changed: "Changed since the last pack",
  shipped: "Shipped to the bucket",
  cold: "In the bucket only, fetched on read",
  borrowed: "Fork reading its parent's packs",
};

const lifecycle: { state: State; head: string; body: string }[] = [
  {
    state: "changed",
    head: "Commit",
    body: "The response goes out after the WAL is in Durable Object storage, written in one SQLite transaction. A crash leaves a consistent image.",
  },
  {
    state: "shipped",
    head: "Ship",
    body: "About 2 seconds later, changed chunks go to the bucket as one compressed pack. If the object's storage is lost, the next request restores it from there.",
  },
  {
    state: "cold",
    head: "Evict",
    body: "Past 8GB of local data the coldest chunks are dropped. A query that needs one fetches it with a range request and runs again, so a tenant can outgrow the 10GB Durable Object limit.",
  },
  {
    state: "borrowed",
    head: "Fork",
    body: "`fork(to, { at })` writes a new HEAD that lists the parent's packs up to a version. Nothing is copied; the fork pulls the chunks its queries read.",
  },
];

const limits = [
  "One writer per tenant. Tenants scale out independently.",
  "No interactive transactions over HTTP. Send the statements together with `transaction([...])`.",
  "Cold boot takes ~1–2s per tenant; objects stay warm between requests.",
  "Tested in local workerd, Bun and an S3 emulator. Not yet run on a real Cloudflare deploy.",
];

// Hero chunk field. Seeded, so the page renders the same bytes every build.
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const COLS = 16;
// Cell kinds: s shipped, w written then shipped, a fresh write, c evicted, b borrowed, o fork's own write.
function field() {
  const r = rng(142);
  const rows: { name: string; fork?: boolean; cells: string[] }[] = [
    { name: "acme", cells: [] },
    { name: "acme-pr-142", fork: true, cells: [] },
    { name: "northwind", cells: [] },
    { name: "hooli", cells: [] },
    { name: "initech", cells: [] },
  ];
  for (const row of rows) {
    const len = ({ hooli: 9, northwind: 14, initech: 12 } as Record<string, number>)[row.name] ?? COLS;
    for (let i = 0; i < len; i++) {
      const x = r();
      if (row.fork) row.cells.push(x < 0.12 ? "o" : "b");
      else if (i < len * 0.35 && x < 0.55) row.cells.push("c");
      else if (x < 0.2) row.cells.push("w");
      else if (x < 0.27) row.cells.push("a");
      else row.cells.push("s");
    }
  }
  return rows
    .map(
      (row, y) =>
        `<div class="row${row.fork ? " fork" : ""}"><span class="tenant">${row.name}</span><span class="cells">${row.cells
          .map((k, x) => `<i class="${k}" style="--i:${x + y * 2}"></i>`)
          .join("")}</span></div>`,
    )
    .join("\n");
}
const glyph: Record<State, string> = { changed: "a", shipped: "s", cold: "c", borrowed: "b" };
const chip = (s: State) => `<i class="${glyph[s]}" aria-hidden="true"></i>`;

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

// Mark: a 2x2 block of chunks, one of them changed.
const markSvg = (amber: string, blue: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="2" y="2" width="9" height="9" rx="1.5" fill="${blue}"/><rect x="13" y="2" width="9" height="9" rx="1.5" fill="${blue}"/><rect x="2" y="13" width="9" height="9" rx="1.5" fill="${blue}"/><rect x="13" y="13" width="9" height="9" rx="1.5" fill="${amber}"/></svg>`;
const mark = markSvg("var(--amber)", "var(--blue)").replace("<svg ", '<svg aria-hidden="true" ');
const favicon = `data:image/svg+xml,${encodeURIComponent(markSvg("#F2A900", "#3552F2"))}`;

const light =
  "color-scheme:light;--paper:#F2F3F7;--panel:#E6E8F0;--ink:#101A3A;--body:#2B3352;--slate:#59627F;--rule:#D3D7E3;--amber:#F2A900;--blue:#3552F2;--code-bg:#101A3A;--code-ink:#DDE3F7;--code-dim:#8C96BF";
const dark =
  "color-scheme:dark;--paper:#0D1430;--panel:#162043;--ink:#EEF1FB;--body:#C3CAE3;--slate:#8A93B5;--rule:#263259;--amber:#FFB81F;--blue:#5C78FF;--code-bg:#070C21;--code-ink:#DDE3F7;--code-dim:#7D88B3";

const css = `
:root{${light};--head:"DIN Condensed","Bahnschrift Condensed","Bahnschrift","Roboto Condensed","Arial Narrow",sans-serif;--serif:Charter,"Bitstream Charter","Iowan Old Style","Sitka Text",Cambria,Georgia,serif;--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}
:root[data-theme=dark]{${dark}}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]):not([data-theme=dark]){${dark}}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--body);font:1.0625rem/1.65 var(--serif);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.shell{width:min(1120px,calc(100% - 3rem));margin-inline:auto}
a{color:var(--ink);text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:.2em;text-decoration-color:var(--blue)}
a:hover{text-decoration-thickness:2px}
code{font:.86em var(--mono);color:var(--ink);background:var(--panel);padding:.08em .3em;border-radius:.2rem}
:focus-visible{outline:2px solid var(--blue);outline-offset:3px;border-radius:2px}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}

header{display:flex;align-items:center;gap:.35rem;min-height:4.25rem}
.brand{display:flex;align-items:center;gap:.6rem;margin-right:auto;color:var(--ink);text-decoration:none;font:700 1.55rem/1 var(--head);letter-spacing:.01em;padding-top:.15em}
.brand svg{width:22px;height:22px;margin-top:-.2em}
.icon{display:inline-grid;place-items:center;width:2.25rem;height:2.25rem;color:var(--slate);border:0;background:none;border-radius:.4rem;cursor:pointer}
.icon:hover{color:var(--ink);background:var(--panel)}
.icon svg{width:18px;height:18px}

.hero{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.05fr);gap:clamp(2rem,5vw,4.5rem);align-items:center;padding-block:clamp(3rem,8vw,6.5rem) clamp(3rem,7vw,5.5rem)}
h1{margin:0 0 1.5rem;color:var(--ink);font:700 clamp(3.1rem,7.4vw,6.1rem)/.9 var(--head);letter-spacing:-.005em;text-wrap:balance}
.lede{margin:0 0 2rem;max-width:36em;font-size:clamp(1.07rem,1.5vw,1.2rem)}
.cmd{display:flex;align-items:center;gap:1.25rem;flex-wrap:wrap}
.cmd pre{margin:0;padding:.85rem 1.1rem;border-radius:.5rem}
.cmd p{margin:0;max-width:22em;color:var(--slate);font-size:.92rem;line-height:1.5}

.field{background:var(--panel);border-radius:.9rem;padding:clamp(1.1rem,2.6vw,2rem)}
.row{display:grid;grid-template-columns:7.5rem 1fr;align-items:center;gap:1rem;padding-block:.35rem}
.tenant{font:700 1.15rem/1 var(--head);color:var(--ink);padding-top:.2em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fork .tenant{color:var(--slate)}
.cells{display:grid;grid-template-columns:repeat(${COLS},1fr);gap:5px}
.cells i,.key i,.steps i{display:block;aspect-ratio:1;border-radius:3px;background:var(--blue)}
i.a{background:var(--amber)}
i.c{background:transparent;box-shadow:inset 0 0 0 2px var(--blue)}
i.b{background:transparent;box-shadow:none;outline:2px dashed var(--slate);outline-offset:-2px}
i.o{background:var(--blue)}
.key{list-style:none;margin:1.25rem 0 0;padding:1rem 0 0;border-top:1px solid var(--rule);display:grid;grid-template-columns:1fr 1fr;gap:.5rem 1.25rem;font-size:.86rem;color:var(--slate);line-height:1.35}
.key li{display:flex;align-items:center;gap:.6rem}
.key i{width:.85rem;flex:none}

section.part{display:grid;grid-template-columns:minmax(0,15rem) minmax(0,1fr);gap:1.5rem clamp(2rem,5vw,4.5rem);padding-block:clamp(3rem,6vw,4.5rem);border-top:1px solid var(--rule)}
h2{margin:0;color:var(--ink);font:700 clamp(2rem,3.6vw,2.7rem)/.95 var(--head)}
.part .intro{margin:.9rem 0 0;color:var(--slate);font-size:.95rem;line-height:1.55}
.frame{border-radius:.6rem;overflow:hidden;background:var(--code-bg);margin-bottom:1rem}
.frame:last-child{margin-bottom:0}
.frame .bar{padding:.6rem 1.1rem 0;color:var(--code-dim);font:.8rem var(--mono)}
pre{margin:0;padding:.7rem 1.1rem 1.1rem;overflow-x:auto;background:var(--code-bg);color:var(--code-ink);font:.82rem/1.65 var(--mono)}
pre code{background:none;padding:0;color:inherit;font:inherit}

.steps{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2.25rem 2.5rem}
.steps li{display:grid;grid-template-columns:1.1rem minmax(0,1fr);grid-template-rows:auto 1fr;align-items:start;gap:.3rem .9rem}
.steps i{width:1.1rem;margin-top:.35rem}
.steps h3{margin:0;color:var(--ink);font:700 1.6rem/1.1 var(--head);padding-top:.1em}
.steps p{grid-column:2;margin:0;font-size:.98rem}
.forkx{margin-top:2.5rem}

.limits{margin:0;padding-left:1.1rem;display:grid;gap:.6rem;max-width:40em}
.limits li::marker{color:var(--slate)}
.limits+p{margin:1.25rem 0 0;color:var(--slate);font-size:.95rem}

footer{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;justify-content:space-between;border-top:1px solid var(--rule);padding-block:1.5rem 2.5rem;color:var(--slate);font-size:.88rem}
footer a{color:var(--slate)}

/* The one animated moment: chunks appear, writes go amber, ship ~2s later, cold ones drain, the fork row lands last. */
@media (prefers-reduced-motion:no-preference){
.cells i{animation:in .35s calc(var(--i) * 22ms) backwards}
.cells i.w{animation:in .35s calc(var(--i) * 22ms) backwards,write 3.4s .6s backwards}
.cells i.a{animation:in .35s calc(var(--i) * 22ms) backwards,fresh .4s 3.6s backwards}
.cells i.c{animation:in .35s calc(var(--i) * 22ms) backwards,drain .6s calc(3s + var(--i) * 30ms) backwards}
.fork{animation:in .5s 4.2s backwards}
.fork i{animation:none}
.fork i.o{animation:fresh .4s 5s backwards}
}
@keyframes in{from{opacity:0;transform:scale(.4)}}
@keyframes write{0%,6%{background:var(--blue)}10%,62%{background:var(--amber)}}
@keyframes fresh{from{background:var(--blue)}}
@keyframes drain{from{background:var(--blue)}}

@media (max-width:880px){
.hero,section.part{grid-template-columns:minmax(0,1fr)}
.hero{padding-top:2.5rem}
}
@media (max-width:600px){
.shell{width:calc(100% - 2rem)}
.steps,.key{grid-template-columns:minmax(0,1fr)}
.row{grid-template-columns:1fr;gap:.4rem}
.cells{gap:3px}
}
`.trim();

// Theme: system -> dark -> light, stored under "blobgres-theme". Runs before paint, so no flash.
const boot = `(()=>{const k="blobgres-theme",d=document.documentElement,m=matchMedia("(prefers-color-scheme: dark)");
const get=()=>localStorage.getItem(k)||"system";
const apply=()=>{const p=get();d.dataset.theme=p==="system"?(m.matches?"dark":"light"):p;
const b=document.getElementById("theme");if(b){b.setAttribute("aria-label","Theme: "+p+". Click to change");b.dataset.state=p}};
apply();m.addEventListener("change",apply);
addEventListener("DOMContentLoaded",()=>{apply();document.getElementById("theme").onclick=()=>{
const n={system:"dark",dark:"light",light:"system"}[get()];localStorage.setItem(k,n);apply()}})})();`;

const themeIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17a8.5 8.5 0 0 0 0-17z" fill="currentColor"/></svg>`;
const frame = (label: string, body: string) =>
  `<div class="frame"><div class="bar">${esc(label)}</div><pre><code>${esc(body)}</code></pre></div>`;

export function render(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}: ${esc(claim)}</title>
<meta name="description" content="${esc(description)}">
<meta name="theme-color" content="#F2F3F7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0D1430" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="website">
<meta property="og:title" content="${title}: ${esc(claim)}">
<meta property="og:description" content="${esc(description)}">
<link rel="icon" href="${favicon}">
<script>${boot}</script>
<style>${css}</style>
</head>
<body>
<div class="shell">
<header>
<a class="brand" href="./">${mark}${title}</a>
${links.map((l) => `<a class="icon" href="${l.href}"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${l.icon}</svg><span class="vh">${l.label}</span></a>`).join("\n")}
<button class="icon" id="theme" type="button" aria-label="Theme: system. Click to change">${themeIcon}</button>
</header>
<main>
<section class="hero">
<div>
<h1>${esc(claim)}</h1>
<p class="lede">${md(lede)}</p>
<div class="cmd"><pre><code>${esc(deploy)}</code></pre><p>Needs Workers Paid. The first deploy creates the R2 bucket and prints your token once. v${pkg.version}, <a href="${repo}#readme">README</a>.</p></div>
</div>
<figure class="field" aria-label="Four tenants drawn as rows of 64KB chunks, colored by where each chunk is stored" style="margin:0">
${field()}
<ul class="key">
${(Object.keys(legend) as State[]).map((s) => `<li>${chip(s)}${esc(legend[s])}</li>`).join("\n")}
</ul>
</figure>
</section>
<section class="part" aria-labelledby="query">
<div><h2 id="query">Query it</h2><p class="intro">Each tenant has its own URL under <code>/v1/tenants/:t</code>. The Drizzle adapter runs drizzle-kit migrations per tenant.</p></div>
<div>${examples.map((e) => frame(e.label, e.body)).join("\n")}</div>
</section>
<section class="part" aria-labelledby="life">
<div><h2 id="life">What happens to a write</h2><p class="intro">Every tenant's data directory is stored as 64KB chunks. The colors match the chunks above.</p></div>
<div>
<ol class="steps">
${lifecycle.map((l) => `<li>${chip(l.state)}<h3>${esc(l.head)}</h3><p>${md(l.body)}</p></li>`).join("\n")}
</ol>
<div class="forkx">${frame("fork.ts", forkExample)}</div>
</div>
</section>
<section class="part" aria-labelledby="limits">
<div><h2 id="limits">Limits</h2></div>
<div>
<ul class="limits">
${limits.map((l) => `<li>${md(l)}</li>`).join("\n")}
</ul>
<p>The full list is in the <a href="${repo}#limits-and-caveats">README</a>.</p>
</div>
</section>
</main>
<footer>
<span>Built by <a href="https://x.com/linesofcode">linesofcode</a>. Postgres is <a href="https://pglite.dev">PGlite</a>.</span>
<span>© 2026 linesofcode</span>
</footer>
</div>
</body>
</html>
`;
}

if (import.meta.main) {
  writeFileSync(join(import.meta.dir, "index.html"), render());
  console.log("wrote site/index.html");
}
