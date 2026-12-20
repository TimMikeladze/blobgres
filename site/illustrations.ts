// The bright path follows one request. The other databases are independent.
const deployments = [
  {
    id: "cloudflare", name: "Cloudflare", group: "Durable Objects", gateway: "Worker",
    detail: "Postgres + local storage",
    caption: "A Worker sends each request to that database’s Durable Object. Backups go to R2 or S3 in the background.",
    description: "Your app sends an HTTP request for the acme database. A Cloudflare Worker checks access and routes it to that database’s Durable Object. Each object runs Postgres and saves writes locally before replying. Backups go to R2 or S3 in the background.",
  },
  {
    id: "aws", name: "AWS host", group: "One EC2 instance or Fargate task", gateway: "Bun host",
    detail: "Separate Postgres databases",
    caption: "One Bun host on EC2 or Fargate runs every database. Writes are logged to S3 before the reply.",
    description: "Your app connects over HTTP to one Bun host on EC2 or Fargate. The host runs each Postgres database separately. It logs writes to S3 before replying and saves snapshots in the background.",
  },
  {
    id: "microvm", name: "AWS MicroVMs", group: "Lambda MicroVMs", gateway: "Router",
    detail: "Postgres per VM",
    caption: "A router starts one MicroVM per database. Writes are logged to S3 Express. Experimental.",
    description: "A router looks up the acme database’s host in the S3 registry and starts a Lambda MicroVM if needed. Each database runs in its own VM. It logs writes to S3 Express before replying and saves snapshots to S3 in the background.",
  },
  {
    id: "fly", name: "Fly.io", group: "One Fly Machine + volume", gateway: "Bun host",
    detail: "Separate Postgres databases",
    caption: "One Fly Machine keeps every database on its volume. Writes are logged to Tigris before the reply.",
    description: "Your app connects over HTTP to one Fly Machine. Its Bun host keeps each Postgres database separately on the volume. It logs writes to Tigris before replying and saves snapshots there in the background.",
  },
] as const;

const shapes = `<defs>
  <pattern id="layout" width="44" height="22" patternUnits="userSpaceOnUse">
    <path fill="none" stroke="var(--trace)" stroke-width=".75" d="M0 0 44 22M0 22 44 0"/>
  </pattern>
  <pattern id="cells" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="matrix(1 .5 -1 .5 0 0)">
    <path d="M0 .4h9M.4 0v9" fill="none" stroke="var(--wire)" stroke-width=".65"/>
    <circle cx="1" cy="1" r=".86" fill="var(--wire)"/>
  </pattern>
  <radialGradient id="vignette"><stop offset=".33" stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient>
  <mask id="fade"><rect width="600" height="360" fill="url(#vignette)"/></mask>
  <linearGradient id="edge">
    <stop stop-color="var(--wire)" stop-opacity=".52"/><stop offset=".26" stop-color="var(--wire)" stop-opacity=".12"/>
    <stop offset=".65" stop-color="var(--wire)" stop-opacity=".04"/><stop offset=".86" stop-color="var(--wire)" stop-opacity=".35"/>
    <stop offset="1" stop-color="var(--wire)" stop-opacity=".14"/>
  </linearGradient>
  <linearGradient id="surface" x1="0" y1="0" x2=".75" y2="1">
    <stop stop-color="var(--wire)" stop-opacity=".44"/><stop offset=".55" stop-color="var(--wire)" stop-opacity=".04"/><stop offset="1" stop-color="var(--wire)" stop-opacity=".3"/>
  </linearGradient>
  <marker id="arrow" orient="auto-start-reverse" markerWidth="9" markerHeight="10" refX="7" refY="5" markerUnits="userSpaceOnUse">
    <path d="M0 0 8 5 0 10 2 5Z" fill="var(--accent)"/>
  </marker>
  <g id="plate" stroke="var(--wire)" fill="var(--slab)">
    <path d="M-50 0 0-25 50 0v10L0 35 -50 10Z"/>
    <path d="M-50 0 0 25 50 0v10L0 35 -50 10Z" fill="url(#edge)"/>
    <path d="M0 25v10M-46 9l12 6m4 2 3 1.5m4 2 2 1M30 15l15-7.5" stroke-width="2"/>
    <path d="M-50 0 0-25 50 0 0 25Z" fill="url(#surface)"/>
    <path d="M-50 0 0-25 50 0 0 25Z" fill="url(#cells)" opacity=".6"/>
  </g>
  <g id="app" stroke="var(--wire)" fill="var(--slab)">
    <use href="#plate"/>
    <g transform="matrix(1 .5 0 1 -28 -59)">
      <path d="M0 0 6-6H62V39L56 45H0Z"/>
      <path d="M0 0 6-6H62V39L56 45V0Z" fill="url(#edge)"/>
      <rect width="56" height="45" fill="url(#surface)"/>
      <path d="M0 10H56M5 5h2m3 0h2m3 0h2" stroke-width="1.6"/>
      <path d="M15 19l9 8-9 8m13 0h12" stroke="var(--accent)" stroke-width="2.7" fill="none"/>
    </g>
  </g>
  <g id="chip">
    <use href="#plate" y="1" transform="scale(1.1)"/>
    <use href="#plate" y="-11" transform="scale(1.1)"/>
    <g transform="translate(0 -12) matrix(1 .5 -1 .5 0 0)" fill="var(--accent)">
      <path d="M-14-14h12v12h-12ZM2-14h12v12H2ZM-14 2h12v12h-12Z"/>
      <path d="M2 2h12v12H2Z" opacity=".45"/>
    </g>
  </g>
  <g id="disk">
    <path d="M-23 0v11a23 9 0 0 0 46 0V0Z"/>
    <path d="M-23 0v11a23 9 0 0 0 46 0V0Z" fill="url(#edge)"/>
    <ellipse rx="23" ry="9"/>
    <ellipse rx="23" ry="9" fill="url(#surface)"/>
    <circle cx="15" cy="12.5" r="1.25" fill="var(--accent)" stroke="none"/>
  </g>
  <g id="db" stroke="var(--wire)" fill="var(--slab)">
    <use href="#plate" transform="scale(.83)"/>
    <use href="#disk" y="-12"/>
    <use href="#disk" y="-24"/>
    <use href="#disk" y="-36"/>
    <ellipse cy="-36" rx="17" ry="6" fill="url(#cells)" stroke-width=".7"/>
  </g>
  <g id="bucket" stroke="var(--wire)" fill="var(--slab)">
    <use href="#plate"/>
    <path d="M-29-45l6 44a23 10 0 0 0 46 0l6-44Z"/>
    <path d="M-29-45l6 44a23 10 0 0 0 46 0l6-44Z" fill="url(#edge)"/>
    <ellipse cy="-45" rx="29" ry="11" fill="url(#surface)"/>
    <ellipse cy="-45" rx="23" ry="8"/>
    <path d="M-28-36a28 11 0 0 0 56 0M-24-8a24 10 0 0 0 48 0" fill="none"/>
    <path d="M-8-15v6m5-8v9m5-9v9m5-7v6" stroke-width="2"/>
  </g>
</defs>`;

function node(shape: string, x: number, y: number, name: string, detail: string) {
  return `<g transform="translate(${x} ${y})">
    <use href="#${shape}"/>
    <text y="58">${name}</text>
    <text y="78" class="detail">${detail}</text>
  </g>`;
}

function storage(id: typeof deployments[number]["id"]) {
  if (id === "microvm") {
    return `<path class="route" d="M414 190h26q8 0 8-8V99q0-8 8-8h27"/>
      <path class="route backup" d="M440 190q8 0 8 8v57q0 8 8 8h27"/>
      ${node("bucket", 540, 91, "S3 Express", "Write log")}
      ${node("bucket", 540, 263, "S3", "Snapshots")}
      <path d="M203 144V99" class="lookup"/>
      <use href="#bucket" transform="translate(203 73) scale(.57)"/>
      <text x="203" y="24">S3 registry</text>`;
  }
  const backups = `<path class="idle-route backup" d="M406 92H454q9 0 9 9v59q0 8 8 8h39"/>
    <path class="idle-route backup" d="M406 292H454q9 0 9-9v-60q0-8 8-8h42"/>`;
  if (id === "cloudflare") {
    return `${backups}
      <path class="route backup" d="M414 190H483"/>
      ${node("bucket", 540, 190, "R2 or S3", "Backups")}`;
  }
  return `${backups}
    <path class="route" d="M410 184H489"/>
    <path class="route backup" d="M413 196H484"/>
    ${node("bucket", 540, 190, id === "aws" ? "S3" : "Tigris", "Write log")}
    <text x="540" y="286" class="detail extra">+ snapshots</text>`;
}

function diagram({ id, group, gateway, detail, description }: typeof deployments[number]) {
  const shared = id === "aws" || id === "fly";
  const center = shared ? 285 : 370;
  const outline = shared ? '<rect class="host" x="123" width="320" y="17" height="335" rx="12"/>' : "";
  return `<g id="view-${id}" class="deployment" role="img" aria-label="${description}" aria-hidden="${id !== deployments[0].id}">${outline}
    <text x="${center}" y="22" class="heading">${group}</text>
    <text x="${center}" y="41" class="detail">${detail}</text>
    <path class="route" d="M108 190H142"/>
    <path class="idle-route" d="M264 190q12 0 12-12v-75q0-11 11-11h44"/>
    <path class="idle-route" d="M264 190q12 0 12 12v79q0 11 11 11h44"/>
    <path class="route" d="M259 190H322"/>
    ${node("app", 58, 190, "Your app", "HTTP")}
    ${node("chip", 203, 190, gateway, "Routes by ID")}
    <g class="idle" transform="translate(370 92)">
      <use href="#db" transform="scale(.78)"/><text y="40" class="customer">orbit</text>
    </g>
    <g class="active" transform="translate(370 190)">
      <use href="#db"/><text y="48" class="customer">acme</text>
    </g>
    <g class="idle" transform="translate(370 292)">
      <use href="#db" transform="scale(.78)"/><text y="40" class="customer">northwind</text>
    </g>
    ${storage(id)}
  </g>`;
}

export const overview = `<figure class="topology">
  <svg viewBox="0 0 600 360" xmlns="http://www.w3.org/2000/svg">
    ${shapes}
    <rect mask="url(#fade)" width="600" height="360" fill="url(#layout)"/>
    ${deployments.map(diagram).join("")}
  </svg>
  <figcaption>
    <div class="deploy"><span id="deploy-label">Deploy on</span>
      <div class="platforms" role="radiogroup" aria-labelledby="deploy-label">
        ${deployments.map(({id, name}, i) => `<label><input type="radio" name="deployment" value="${id}" aria-controls="view-${id}"${i === 0 ? " checked" : ""}><span>${name}</span></label>`).join("")}
      </div>
    </div>
    ${deployments.map(({id, caption}) => `<p class="caption" data-deployment="${id}">${caption}</p>`).join("")}
  </figcaption>
</figure>`;
