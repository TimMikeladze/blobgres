// GitHub renders SVG files as images and strips the homepage's interactive controls.
// Run bun site/readme.ts to refresh the four views and their captions.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deployments, scene } from "./illustrations";

const root = join(import.meta.dir, "..");
const css = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");
const index = css("index.css");
const palette = [css("style.css"), index].flatMap(s => s.match(/:root(?:\[data-theme=dark\])?\s*\{[^}]+\}/g) ?? []);
const shapes = index.slice(index.indexOf(".topology svg"), index.indexOf(".steps {"));
const medium = index.split("@container (max-width: 820px) {")[1].split("\n}")[0];

export const diagrams = deployments.map(d => {
  const path = `docs/diagrams/${d.id}.svg`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" class="topology" data-theme="dark" viewBox="0 -22 1180 500">
<title>blobgres on ${d.name}</title>
<style>
${palette.join("\n")}
${shapes}
${medium}
</style>
<rect y="-22" width="100%" height="100%" fill="var(--paper)" rx="14"/>
${scene("wide", d).replace("<svg ", '<svg width="1180" height="450" ')}
</svg>\n`.replace(/ +$/gm, "");
  const steps = d.steps.map(([title, body], i) => `${i + 1}. **${title}** — ${body}`).join("\n");
  const body = `![How a query reaches acme on ${d.name}](${path})\n\n${steps}`;
  const label = d.name + (d.id === "microvm" ? " (experimental)" : "");
  const markdown = d.id === "cloudflare" ? `### ${label}\n\n${body}` :
    `<details>\n<summary>${label}</summary>\n\n${body}\n\n</details>`;
  return { path, svg, markdown };
});

export const overviewMarkdown = diagrams.map(d => d.markdown).join("\n\n");

if (import.meta.main) {
  const file = join(root, "README.md");
  const readme = readFileSync(file, "utf8");
  const section = /<!-- deployments -->[\s\S]*?<!-- end deployments -->/;
  if (!section.test(readme)) throw new Error("Missing README deployment markers");
  for (const { path, svg } of diagrams) writeFileSync(join(root, path), svg);
  writeFileSync(file, readme.replace(section, `<!-- deployments -->\n${overviewMarkdown}\n<!-- end deployments -->`));
}
