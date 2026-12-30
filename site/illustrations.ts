// One isometric scene per deployment. Positions are plan coordinates: x runs up and to the right along
// the request, y runs down and to the right. The bright path follows one request, for acme. Its numbers
// match the steps under the scene, which say what happens in plain words.
const ask = ["Your app asks for acme", "It sends a query over HTTP and names the database it wants."] as const;
export const deployments = [
  {
    id: "cloudflare", name: "Cloudflare", gateway: "blobgres Worker", unit: "Durable Object", store: "R2 or S3", stored: "Backups", host: "",
    steps: [ask,
      ["blobgres finds it", "A Worker checks your token and passes the query to acme."],
      ["acme saves, then replies", "Each database is a Durable Object running its own Postgres. It stores the change itself."],
      ["The bucket gets a copy", "Seconds later, in the background, the change is backed up to R2 or S3."]],
  },
  {
    id: "aws", name: "AWS host", gateway: "blobgres server", unit: "", store: "S3", stored: "Changes + snapshots", host: "One EC2 instance or Fargate task",
    steps: [ask,
      ["blobgres opens it", "The server checks your token and starts acme if it is asleep."],
      ["acme saves, then replies", "Each database is its own Postgres on that server. The change goes to S3 first."],
      ["The bucket gets a snapshot", "Snapshots go to S3 in the background, so a restart is quick."]],
  },
  {
    id: "microvm", name: "AWS MicroVMs", gateway: "blobgres router", unit: "MicroVM", store: "S3 Express", stored: "Changes", host: "",
    steps: [ask,
      ["blobgres finds its VM", "The router looks up where acme runs in S3, and starts its VM if needed."],
      ["acme saves, then replies", "Each database is a MicroVM running its own Postgres. The change goes to S3 Express first."],
      ["The bucket gets a snapshot", "Snapshots go to S3 in the background."]],
  },
  {
    id: "fly", name: "Fly.io", gateway: "blobgres server", unit: "", store: "Tigris", stored: "Changes + snapshots", host: "One Fly Machine + volume",
    steps: [ask,
      ["blobgres opens it", "The server checks your token and starts acme if it is asleep."],
      ["acme saves, then replies", "Each database is its own Postgres on that Machine. The change goes to Tigris first."],
      ["The bucket gets a snapshot", "Snapshots go to Tigris in the background, so a restart is quick."]],
  },
] as const;

type Deployment = typeof deployments[number];
type Point = readonly [x: number, y: number];

// The compact scene is for phones: shorter routes and larger labels, so the text stays readable.
const layouts = {
  wide: {
    width: 1180, height: 450, origin: [120, 358], tilt: .38, router: 215, db: 470, store: 750, idle: [125, 250],
    snapshots: 178, registry: 140, slab: [130, 545, -62, 303, 24], line: 18, label: 47, hostText: [26, 17], badge: 11,
  },
  compact: {
    width: 680, height: 384, origin: [82, 306], tilt: .5, router: 146, db: 292, store: 440, idle: [122, 222],
    snapshots: -150, registry: 134, slab: [86, 336, -56, 262, 30], line: 26, label: 59, hostText: [14, 424], badge: 18,
  },
} as const;
type Layout = keyof typeof layouts;

const round = (n: number) => +n.toFixed(1);

export function scene(size: Layout, { id, gateway, unit, store: bucket, stored, host }: Deployment) {
  const o = layouts[size];
  const b = o.tilt;
  const compact = size === "compact";
  const at = (x: number, y: number, z = 0) => `${round(o.origin[0] + x + y)} ${round(o.origin[1] + (y - x) * b - z)}`;
  const poly = (cls: string, ...points: string[]) => `<path class="${cls}" d="M${points.join("L")}Z"/>`;

  // A box on its plan centre. Only the top and the two faces towards the viewer are drawn.
  function box(cx: number, cy: number, w: number, d: number, h: number, z = 0) {
    const [l, r, t, f] = [cx - w / 2, cx + w / 2, cy - d / 2, cy + d / 2];
    return poly("left", at(l, t, z), at(l, f, z), at(l, f, z + h), at(l, t, z + h)) +
      poly("right", at(l, f, z), at(r, f, z), at(r, f, z + h), at(l, f, z + h)) +
      poly("top", at(l, t, z + h), at(r, t, z + h), at(r, f, z + h), at(l, f, z + h));
  }
  // Drawing on the floor (or a top face), and on an upright face that runs along x.
  const flat = (x: number, y: number, z: number, art: string) => `<g transform="matrix(1 ${-b} 1 ${b} ${at(x, y, z)})">${art}</g>`;
  const upright = (x: number, y: number, z: number, art: string) => `<g transform="matrix(1 ${-b} 0 1 ${at(x, y, z)})">${art}</g>`;

  function app(x: number, y: number) {
    return `<g class="solid">${box(x, y, 78, 58, 5)}${flat(x, y, 5, '<path class="ink" d="M-30-8H30M-30 1H30M-30 10H30"/><path class="ink" d="M-10 21H10"/>')}
      ${box(x, y - 27, 78, 4, 54, 5)}
      ${upright(x - 39, y - 25, 59, '<rect class="screen" x="4" y="4" width="70" height="45" rx="2"/><path class="glow" d="M13 17l8 7-8 7M27 32H42"/>')}</g>`;
  }
  function router(x: number, y: number) {
    return `<g class="solid">${box(x, y, 82, 82, 9)}${box(x, y, 74, 74, 9, 12)}
      ${flat(x, y, 21, '<path class="ink" d="M-8 0Q0 0 0 8V22H26M0 8V-14Q0-22 8-22H26"/><path class="glow" d="M-27 0H26"/><circle class="dot" cx="-27" r="4.5"/>')}</g>`;
  }
  function db(x: number, y: number, active: boolean) {
    const s = active ? 1 : .8;
    const [cx, cy] = at(x, y).split(" ").map(Number);
    const rx = 38 * s, ry = rx * b, h = 17 * s;
    return `<g class="solid${active ? " lit" : " quiet"}"><ellipse class="shadow" cx="${cx}" cy="${cy}" rx="${round(rx * 1.35)}" ry="${round(ry * 1.35)}"/>${[0, 1, 2].map(i => {
      const base = round(cy - i * (h + 3.5 * s)), top = round(base - h);
      return `<path class="side" d="M${round(cx - rx)} ${top}V${base}A${round(rx)} ${round(ry)} 0 0 0 ${round(cx + rx)} ${base}V${top}Z"/>
        <ellipse class="top" cx="${cx}" cy="${top}" rx="${round(rx)}" ry="${round(ry)}"/>`;
    }).join("")}</g>`;
  }
  // Object storage holds packs: a tall base and shorter changes. The back row belongs to acme.
  function store(x: number, y: number, s = 1) {
    const rows = [[34, 24, 15], [17, 11, 11], [11, 8, 6]];
    return `<g class="solid">${box(x, y, 98 * s, 98 * s, 7 * s)}${rows.map((row, j) => `<g class="${j ? "quiet" : "lit"}">${[2, 1, 0].map(i =>
      box(x + (i - 1) * 29 * s, y + (j - 1) * 29 * s, 21 * s, 21 * s, row[2 - i] * s, 7 * s)).join("")}</g>`).join("")}</g>`;
  }

  // Routes follow the floor's two axes, with rounded corners. The arrowhead lies on the floor too.
  function route(cls: string, points: Point[], both = false) {
    const r = 14;
    const towards = ([x, y]: Point, [u, v]: Point, by: number): Point => {
      const d = Math.hypot(u - x, v - y);
      return [x + (u - x) / d * by, y + (v - y) / d * by];
    };
    const last = points.length - 1;
    const d = points.map((p, i) => i === 0 ? `M${at(...p)}` : i === last ? `L${at(...towards(p, points[i - 1], 5))}` :
      `L${at(...towards(p, points[i - 1], r))}Q${at(...p)} ${at(...towards(p, points[i + 1], r))}`).join("");
    const head = (tip: Point, from: Point) => {
      const [bx, by] = towards(tip, from, 12), [nx, ny] = [(tip[1] - by) / 2.2, (tip[0] - bx) / 2.2];
      return poly("head", at(...tip), at(bx + nx, by + ny), at(bx - nx, by - ny));
    };
    return `<g class="route ${cls}"><path d="${d}"/>${cls === "request" || cls === "log" ? `<path class="pulse" pathLength="100" d="${d}"/>` : ""}${head(points[last], points[last - 1])}${both ? head(points[0], points[1]) : ""}</g>`;
  }
  function label(x: number, y: number, name: string, detail = "", cls = "", drop = 0) {
    const [cx, cy] = at(x, y, -drop).split(" ").map(Number);
    return `<text x="${cx}" y="${round(cy + o.label)}"${cls ? ` class="${cls}"` : ""}>${name}</text>` +
      (detail ? `<text x="${cx}" y="${round(cy + o.label + o.line)}" class="detail">${detail}</text>` : "");
  }

  // Numbers stay upright, so they read like the steps below.
  function badge(n: number, x: number, y: number) {
    const [cx, cy] = at(x, y).split(" ").map(Number);
    return `<g class="badge${n === 4 ? " later" : ""}"><circle cx="${cx}" cy="${cy}" r="${o.badge}"/><text x="${cx}" y="${round(cy + o.badge * .42)}">${n}</text></g>`;
  }

  // On Cloudflare the change is saved inside the database's own object, so step 3 sits on it.
  const badgeOn = (n: number) => compact ? badge(n, o.db + 27, -27) : badge(n, o.db - o.badge * 1.4, -o.badge * 1.4 - 58 / 2);

  // The compact scene has no room under each database, so it says this once, beside acme. It also leaves
  // out the other databases' backups, which would take a fifth of its width.
  const kind = compact ? "" : unit;

  const bus = o.router + (o.db - o.router) * .52;
  const [near, far] = o.idle;
  const express = id === "microvm";
  const logged = id !== "cloudflare";
  const edge = o.store - 54;
  const turn = (o.db + o.store) / 2;
  const [l, r, t, f, depth] = o.slab;
  // On the slab's edge, or under it where the edge is too short to read.
  const hostText = `<text class="host" x="${o.hostText[0]}" y="${o.hostText[1]}">${host}</text>`;
  // Two routes to the same bucket: the compact scene has to put their numbers on either side.
  const [third, fourth]: Point[] = compact ? [[366, -26], [354, 26]] : [[(o.db + o.store) / 2 - 4, -9], [(o.db + o.store) / 2 + 22, 11]];
  return `<svg class="${size}${host ? " hosted" : ""}" viewBox="0 0 ${o.width} ${o.height + (compact ? (host ? 52 : express ? 26 : 0) : 0)}" aria-hidden="true">
    ${host ? `<g class="slab">${box((l + r) / 2, (t + f) / 2, r - l, f - t, depth, -depth)}
      ${compact ? hostText : upright(l, f, 0, hostText)}</g>` : ""}
    ${route("quiet", [[bus, 0], [bus, far], [o.db - 38, far]])}
    ${route("quiet", [[bus, 0], [bus, near], [o.db - 38, near]])}
    ${express || compact ? "" : route("quiet backup", [[o.db + 32, far], [o.store, far], [o.store, 54]]) +
      `<g class="route quiet backup"><path d="M${at(o.db + 32, near)}L${at(o.store, near)}"/></g>`}
    ${route("request", [[46, 0], [o.router - 46, 0]])}
    ${route("request", [[o.router + 44, 0], [o.db - 44, 0]])}
    ${express ? route("lookup", [[o.router, 46], [o.router, o.registry - 34]], true) : ""}
    ${logged ? route("log", [[o.db + 40, -9], [edge, -9]]) : ""}
    ${express ? route("backup", compact ? [[o.db, -30], [o.db, o.snapshots + 36]] : [[o.db + 40, 11], [turn, 11], [turn, o.snapshots], [edge, o.snapshots]]) :
      route("backup", [[o.db + 40, logged ? 11 : 0], [edge, logged ? 11 : 0]])}
    ${store(o.store, 0)}${db(o.db, 0, true)}${db(o.db, near, false)}${router(o.router, 0)}${db(o.db, far, false)}
    ${app(0, 0)}${express ? (compact ? store(o.db, o.snapshots, .6) : store(o.store, o.snapshots)) + store(o.router, o.registry, .6) : ""}
    ${badge(1, o.router / 2, 0)}${badge(2, (bus + o.db - 44) / 2, 0)}
    ${logged ? badge(3, ...(express && compact ? [366, -9] as const : third)) : ""}${badge(4, ...(express ? (compact ? [o.db, -74] : [turn, o.snapshots * .62]) : logged ? fourth : [(o.db + o.store) / 2, 0]) as [number, number])}
    ${label(0, 0, "Your app")}
    ${label(o.router, 0, compact ? gateway.replace("blobgres ", "").replace(/^./, c => c.toUpperCase()) : gateway)}
    ${label(o.db, 0, "acme", kind, "customer lit", -3)}
    ${logged ? "" : badgeOn(3)}
    ${label(o.db, near, "orbit", kind, "customer", -7)}
    ${label(o.db, far, "northwind", kind, "customer", -7)}
    ${unit && compact ? [`One ${unit}`, "per database"].map((t, i) => `<text class="unit" x="${express ? o.width - 10 : o.origin[0] + o.db - 52}" y="${round(express ? o.height - 14 + i * 28 : o.origin[1] - o.db * b - 62 + i * 28)}">${t}</text>`).join("") : ""}
    ${label(o.store, 0, bucket, stored, "", 11)}
    ${express ? (compact ? label(o.db, o.snapshots, "S3", "", "", -6) : label(o.store, o.snapshots, "S3", "Snapshots", "", 11)) + label(o.router, o.registry, "S3", "Where acme runs") : ""}
  </svg>`;
}

const views = deployments.map((d, i) => `<div id="view-${d.id}" class="deployment"${i ? " hidden" : ""}>
    ${scene("wide", d)}${scene("compact", d)}
    <ol class="steps">${d.steps.map(([title, text]) => `<li><strong>${title}</strong><p>${text}</p></li>`).join("")}</ol>
  </div>`).join("\n");

export const overview = `<div class="topology">
  <div class="deploy"><span id="deploy-label">Deploy on</span>
    <div class="platforms" role="radiogroup" aria-labelledby="deploy-label">
      ${deployments.map(({id, name}, i) => `<label><input type="radio" name="deployment" value="${id}" aria-controls="view-${id}"${i === 0 ? " checked" : ""}><span>${name}</span></label>`).join("")}
    </div>
  </div>
  ${views}
</div>`;
