// Renders site/index.html. Code blocks are pulled from README.md by a unique line, so editing an
// example in the README without rebuilding fails test/site.test.ts.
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
const inline = (s: string) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");

const repo = "https://github.com/TimMikeladze/blobgres";
const title = "blobgres";
const claim = "Postgres per tenant, replicated to S3";
const lede =
  "One [PGlite](https://pglite.dev) database per Cloudflare Durable Object (or AWS Lambda MicroVM), paged from local storage and shipped to R2 or any S3-compatible bucket. Your app talks to it over HTTP, with a Drizzle adapter.";
const description =
  "Multi-tenant Postgres on Cloudflare Durable Objects or AWS: one PGlite database per tenant, replicated to R2 or S3, queried over HTTP or Drizzle.";

const examples = [
  { label: "deploy", body: snippet("bun run deploy") },
  { label: "query over HTTP", body: snippet(`-d '{"sql":"select 1 as one"}'`) },
  { label: "app.ts", body: snippet('import { drizzleTenant, migrateTenant } from "blobgres/client/drizzle";') },
];

const facts = [
  ["Durable commits", "A response is released only after its WAL is in Durable Object storage, in one SQLite transaction."],
  ["Continuous backup", "Changes ship to the bucket ~2s after commit as compressed packs. Lost local storage restores itself on the next request."],
  ["Branching", "`.fork(to, { at })` copies a tenant at any version in its history by pointing at the parent's packs."],
  ["Past 10GB", "Cold chunks drop out of the Durable Object and come back from the bucket with range requests when a query reads them."],
];

const md = (s: string) =>
  inline(s).replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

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

const mark = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><ellipse cx="12" cy="6" rx="7" ry="2.6"/><path d="M5 6v6c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6"/><path d="M5 12v6c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6v-6"/></svg>`;
const favicon = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#888" stroke-width="2" stroke-linecap="round"><ellipse cx="12" cy="6" rx="7" ry="2.6"/><path d="M5 6v6c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6"/><path d="M5 12v6c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6v-6"/></svg>`,
)}`;

const css = `
:root{color-scheme:dark;--paper:oklch(12.5% 0 0);--band:oklch(15.5% 0 0);--raise:oklch(18.5% 0 0);--ink:oklch(98.5% 0 0);--body:oklch(78% 0 0);--soft:oklch(62% 0 0);--line:oklch(100% 0 0 / .11);--accent:oklch(70% .16 250);--sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}
:root[data-theme=light]{color-scheme:light;--paper:oklch(99% 0 0);--band:oklch(96.5% 0 0);--raise:oklch(100% 0 0);--ink:oklch(14.5% 0 0);--body:oklch(36% 0 0);--soft:oklch(46% 0 0);--line:oklch(0% 0 0 / .12);--accent:oklch(52% .18 250)}
@media (prefers-color-scheme:light){:root:not([data-theme=dark]):not([data-theme=light]){color-scheme:light;--paper:oklch(99% 0 0);--band:oklch(96.5% 0 0);--raise:oklch(100% 0 0);--ink:oklch(14.5% 0 0);--body:oklch(36% 0 0);--soft:oklch(46% 0 0);--line:oklch(0% 0 0 / .12);--accent:oklch(52% .18 250)}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--body);font:1rem/1.6 var(--sans);-webkit-font-smoothing:antialiased}
.shell{width:min(860px,calc(100% - 3rem));margin-inline:auto}
header{display:flex;align-items:center;gap:.75rem;min-height:3.75rem}
header .brand{font-weight:700;font-size:1.05rem;color:var(--ink);text-decoration:none;margin-right:auto}
.icon{display:inline-grid;place-items:center;width:2rem;height:2rem;color:var(--soft);border:0;background:none;border-radius:.5rem;cursor:pointer;transition:color .14s}
.icon:hover{color:var(--ink)}
.icon svg{width:18px;height:18px}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.hero{text-align:center;padding-block:clamp(4rem,11vw,8rem) clamp(2.5rem,6vw,4rem)}
.mark{display:inline-grid;place-items:center;width:3rem;height:3rem;border-radius:.8rem;background:var(--raise);border:1px solid var(--line);color:var(--ink)}
.mark svg{width:26px;height:26px}
h1{margin:1.5rem auto 1rem;max-width:14ch;color:var(--ink);font:700 clamp(2.6rem,7vw,4.6rem)/1.02 var(--sans);letter-spacing:-.045em}
.lede{margin:0 auto;max-width:58ch;font-size:clamp(1.05rem,1.7vw,1.2rem);line-height:1.55}
.version{margin-top:1.25rem;color:var(--soft);font:.8rem var(--mono)}
a{color:var(--ink);text-decoration:underline;text-underline-offset:.18em;text-decoration-color:var(--line);transition:text-decoration-color .14s}
a:hover{text-decoration-color:var(--accent)}
code{font:.9em var(--mono);color:var(--ink);background:var(--raise);padding:.1em .32em;border-radius:.28rem}
.frame{border:1px solid var(--line);border-radius:.7rem;overflow:hidden;background:var(--paper);margin-bottom:1rem}
.frame .bar{background:var(--band);border-bottom:1px solid var(--line);padding:.45rem .9rem;color:var(--soft);font:.75rem var(--mono)}
pre{margin:0;padding:1rem 1.1rem;overflow-x:auto;font:.8rem/1.6 var(--mono);color:var(--ink)}
pre code{background:none;padding:0;font:inherit}
.facts{display:grid;grid-template-columns:repeat(2,1fr);gap:2rem 2.5rem;padding-block:clamp(3rem,7vw,5rem)}
.facts h2{margin:0 0 .35rem;color:var(--ink);font:600 1.05rem/1.3 var(--sans);letter-spacing:-.01em}
.facts p{margin:0;color:var(--soft);font-size:.95rem}
footer{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;justify-content:space-between;border-top:1px solid var(--line);padding-block:1.5rem 2.5rem;color:var(--soft);font-size:.85rem}
footer a{color:var(--soft)}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
@media (max-width:640px){.facts{grid-template-columns:1fr}.shell{width:calc(100% - 2rem)}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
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

export function render(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}: ${esc(claim)}</title>
<meta name="description" content="${esc(description)}">
<meta name="theme-color" content="#0e0e0e" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#fcfcfc" media="(prefers-color-scheme: light)">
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
<a class="brand" href="./">${title}</a>
${links.map((l) => `<a class="icon" href="${l.href}"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${l.icon}</svg><span class="vh">${l.label}</span></a>`).join("\n")}
<button class="icon" id="theme" type="button" aria-label="Theme: system. Click to change">${themeIcon}</button>
</header>
<main>
<section class="hero">
<span class="mark">${mark}</span>
<h1>${esc(claim)}</h1>
<p class="lede">${md(lede)}</p>
<p class="version">v${pkg.version}</p>
</section>
${examples.map((e) => `<div class="frame"><div class="bar">${esc(e.label)}</div><pre><code>${esc(e.body)}</code></pre></div>`).join("\n")}
<section class="facts" aria-label="How it works">
${facts.map(([h, p]) => `<div><h2>${esc(h)}</h2><p>${inline(p)}</p></div>`).join("\n")}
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
