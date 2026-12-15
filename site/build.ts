// Renders site/index.html. Code blocks are pulled from README.md by a unique line, so editing an
// example in the README without rebuilding fails test/site.test.ts. Design notes: docs/landing-page.md.
// Run: bun site/build.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { overview, picture } from "./illustrations";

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
const mark = markSvg("var(--amber)", "var(--brand)").replace("<svg ", '<svg aria-hidden="true" ');
const favicon = `data:image/svg+xml,${encodeURIComponent(markSvg("#F2A900", "#3552F2"))}`;

const subject = "One database";
const qualifier = "per customer.";
const claim = subject + " " + qualifier;
const description =
  "Your app sends a customer ID. blobgres opens the right Postgres database. Connect your cloud storage for automatic backups.";

const flows = [
  {
    id: "save",
    label: "Save data",
    steps: [
      ["order", "Acme places an order", "Your app sends the order with Acme’s customer ID."],
      ["database", "Only Acme’s data changes", "blobgres saves the order in Acme’s database before confirming it."],
      ["backup", "Automatic backup", "A few seconds later, blobgres sends the change to your cloud storage."],
    ],
  },
  {
    id: "restore",
    label: "Restore data",
    steps: [
      ["history", "Find a backup", "Someone deleted an order. Choose a saved version from before it happened."],
      ["copy", "Open a copy", "Make a separate copy of Acme’s database from that version."],
      ["saved", "Put the order back", "Copy the missing order back into Acme’s database. Newer orders stay put."],
    ],
  },
  {
    id: "test",
    label: "Test a change",
    steps: [
      ["database", "Start with Acme’s data", "You want to try a new way to calculate shipping on existing orders."],
      ["copy", "Make a test copy", "Create a copy of Acme’s database. Your app keeps using the original."],
      ["test", "Compare the totals", "Run the new calculation on the copy. Acme’s orders stay the same."],
    ],
  },
] as const;

const examples = [
  {
    title: "Run locally",
    note: "From the project folder, start blobgres with Docker. It runs on port 8080.",
    code: snippet("docker compose up --build").split("#")[0].trim(),
  },
  {
    title: "Deploy to Cloudflare",
    note: "Requires Workers Paid. Save the access token when it appears on the first run.",
    code: snippet("bun run deploy"),
  },
  {
    title: "Send a request",
    note: "With Docker running, send Acme’s first request. blobgres creates the database for you.",
    code: snippet(`-d '{"sql":"select 1 as one"}'`).replace("localhost:8787", "localhost:8080"),
  },
  {
    title: "Use Drizzle",
    note: "Choose a database by customer ID and read that customer’s users.",
    code: snippet('import { drizzleTenant, migrateTenant } from "blobgres/client/drizzle";'),
  },
  {
    title: "Make a test copy",
    note: "Use the latest data or choose an earlier version from the available backups.",
    code: snippet('main.fork("acme-pr-142")'),
  },
];

function stroke(path: string) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

const arrow = stroke('<path d="M4 12h16m-7-7 7 7-7 7"/>');
const external = stroke('<path d="M5 19 19 5M6 5h13v13"/>');
const book = stroke('<path d="M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1Zm0 0v14"/>');
const plus = stroke('<path d="M4 12h16M12 4v16"/>');
const moon = stroke('<path d="M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z"/>');
const sun = stroke('<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>');
const logo = (path: string) => `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${path}</svg>`;

const css = readFileSync(join(import.meta.dir, "style.css"), "utf8");
const font = readFileSync(join(import.meta.dir, "fonts/dm-sans-latin.woff2")).toString("base64");
const license = readFileSync(join(import.meta.dir, "fonts/OFL.txt"), "utf8");

// Resolve the theme before paint, including when local storage is disabled.
const boot = `(() => {
  const root = document.documentElement;
  const media = matchMedia("(prefers-color-scheme: dark)");
  const key = "blobgres-theme";
  let theme;
  try { theme = localStorage.getItem(key); } catch {}
  function apply() {
    const system = media.matches ? "dark" : "light";
    root.dataset.theme = theme === "light" || theme === "dark" ? theme : system;
    const button = document.getElementById("theme");
    if (button) {
      button.title = "Switch to " + (root.dataset.theme === "light" ? "dark" : "light") + " mode";
      button.setAttribute("aria-label", button.title);
    }
  }
  apply();
  media.addEventListener("change", apply);
  addEventListener("DOMContentLoaded", () => {
    apply();
    document.getElementById("theme").onclick = () => {
      theme = root.dataset.theme === "light" ? "dark" : "light";
      apply();
      try { localStorage.setItem(key, theme); } catch {}
    };
  });
})();`;

export function render(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>blobgres | ${claim}</title>
<meta name="description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:title" content="blobgres | ${claim}">
<meta property="og:description" content="${description}">
<link rel="icon" href="${favicon}">
<script>${boot}</script>
<style>
/* DM Sans Latin, via Fontsource
${license}*/
@font-face{font-family:"DM Sans";font-style:normal;font-weight:100 1000;font-display:swap;src:url(data:font/woff2;base64,${font}) format("woff2")}
${css}</style>
</head>
<body id="top">
<header>
  <nav class="shell" aria-label="Main">
    <a class="brand" href="#top">${mark}blobgres</a>
    <a class="section-link" href="#how-it-works">How it works</a>
    <a class="section-link" href="#examples">Examples</a>
    <a class="github" href="${repo}">${logo(icon.github)}GitHub${external}</a>
    <button type="button" id="theme" aria-label="Switch color theme">${sun}${moon}</button>
  </nav>
</header>
<main>
  <section class="shell hero">
    <div>
      <h1>${subject} <span>${qualifier}</span></h1>
      <p>${description}</p>
      <div class="actions">
        <a class="button primary" href="#examples">Get started${arrow}</a>
        <a class="button" href="${repo}#readme">${book}Read docs</a>
      </div>
    </div>
    ${overview}
  </section>

  <section id="how-it-works" class="walkthrough" aria-labelledby="how-title">
    <div class="shell">
      <div class="section-head">
        <h2 id="how-title">How it works</h2>
        <div class="switch" role="radiogroup" aria-label="Choose an example">
          ${flows.map(({ id, label }, i) => `<label><input type="radio" name="flow" value="${id}" aria-controls="${id}"${i === 0 ? " checked" : ""}><span>${label}</span></label>`).join("\n          ")}
        </div>
      </div>
      ${flows.map(({ id, label, steps }) => `<ol class="steps" id="${id}" aria-label="${label}">
        ${steps.map(([image, heading, text]) => `<li>
          ${picture(image)}
          <h3>${heading}</h3>
          <p>${text}</p>
        </li>`).join("\n        ")}
      </ol>`).join("\n      ")}
    </div>
  </section>

  <section id="examples" class="shell examples" aria-labelledby="start-title">
    <div>
      <h2 id="start-title">Get started</h2>
      <p>Try blobgres on your computer or run it on Cloudflare or AWS.</p>
      <a href="${repo}#setup">Setup guide${external}</a>
      <a href="${repo}#limits-and-caveats">Current limits${external}</a>
    </div>
    <div>
      ${examples.map(({ title, note, code }, i) => `<details name="example"${!i ? " open" : ""}>
        <summary>${title}${plus}</summary>
        <p>${note}</p>
        <pre tabindex="0" aria-label="${title} example"><code>${esc(code)}</code></pre>
      </details>`).join("\n      ")}
    </div>
  </section>
</main>
<footer>
  <div class="shell">
    <span>${mark}blobgres v${pkg.version}</span>
    <span>By <a href="https://x.com/linesofcode">linesofcode</a> · Built with <a href="https://pglite.dev">PGlite</a></span>
    <div>${links.map(l => `<a href="${l.href}" aria-label="${l.label}">${logo(l.icon)}</a>`).join("")}</div>
  </div>
</footer>
</body>
</html>
`;
}

if (import.meta.main) {
  writeFileSync(join(import.meta.dir, "index.html"), render());
  console.log("wrote site/index.html");
}
