// Project a square database layer onto the same grid as the connection paths.
const face = "M0 -71 148 0 0 71 -148 0Z";
const sides = "M-148 0 0 71 148 0v16L0 87 -148 16Z";

function layer(name: string, y: number, i: number) {
  const active = i === 0;
  const contacts = Array.from({ length: 50 }, (_, n) => {
    const x = 3 + 2.9 * n;
    return `M${x} ${(71 - x * 71 / 148).toFixed(1)}v16`;
  }).join("");
  return `<g transform="translate(262 ${y})" class="layer${active ? " active" : ""}">
    <path d="${sides}" fill="var(--slab)"/>
    <path d="M0 71 148 0v16L0 87Z" fill="url(#edge)"/>
    <path d="M-148 0 0 71v16L-148 16Z" fill="url(#rim)"/>
    <g opacity=".46" stroke-width=".8">
      <path d="${contacts}"/><path d="${contacts}" transform="scale(-1 1)"/>
    </g>
    <path d="${face}" fill="var(--slab)"/>
    <path d="${face}" fill="url(#surface)"/>
    <path d="${face}" fill="url(#cells)" opacity=".62"/>
    <path d="${face}" transform="scale(.94)" opacity=".5" fill="none"/>
    <path d="M-134 12l46 22m5 2 4 2m5 2 4 2" stroke-width="2.5" stroke="var(--accent)"/>
    <path d="M73 37v18l36-17V20Z" stroke="none" fill="var(--slab)"/>
    <path d="M78 44l25-12" stroke="var(--accent)" stroke-width="3"/>
    <path d="M111 19l63-30h28" fill="none" stroke="var(--muted)"/>
    <circle cx="111" cy="19" r="2.7" fill="var(--accent)" stroke="none"/>
    <text x="212" y="-7" stroke="none" fill="var(--ink)">${name}</text>
  </g>`;
}

export const overview = `<svg class="topology" role="img" aria-label="Three example customers, acme, orbit and northwind, each have their own Postgres database." viewBox="0 0 580 370">
  <defs>
    <pattern id="layout" width="48" height="23.03" patternUnits="userSpaceOnUse">
      <path fill="none" stroke="var(--trace)" stroke-width=".65" d="M0 0 48 23.03M0 23.03 48 0"/>
    </pattern>
    <pattern id="cells" width="14" height="14" patternUnits="userSpaceOnUse" patternTransform="matrix(1 .48 -1 .48 0 0)">
      <path d="M0 .4h14M.4 0v14" fill="none" stroke="var(--wire)" stroke-width=".5"/>
      <circle cx="1" cy="1" r="1.3" fill="var(--wire)"/>
    </pattern>
    <radialGradient id="vignette"><stop offset=".38" stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient>
    <mask id="fade"><rect width="580" height="370" fill="url(#vignette)"/></mask>
    <linearGradient id="edge"><stop stop-color="var(--wire)" stop-opacity=".7"/><stop offset=".5" stop-color="var(--wire)" stop-opacity=".12"/><stop offset="1" stop-color="var(--wire)" stop-opacity=".45"/></linearGradient>
    <linearGradient id="rim"><stop stop-color="var(--wire)" stop-opacity=".5"/><stop offset=".65" stop-color="var(--wire)" stop-opacity=".08"/><stop offset="1" stop-color="var(--wire)" stop-opacity=".38"/></linearGradient>
    <linearGradient id="surface" x1="0" y1="0" x2=".75" y2="1"><stop stop-color="var(--wire)" stop-opacity=".48"/><stop offset=".55" stop-color="var(--wire)" stop-opacity=".03"/><stop offset="1" stop-color="var(--wire)" stop-opacity=".23"/></linearGradient>
  </defs>
  <g mask="url(#fade)">
    <rect width="580" height="370" fill="url(#layout)"/>
    <g stroke="var(--wire)" stroke-width=".9" fill="none" opacity=".7">
      <path d="M-10 122l103 49v29l60 29 M6 56l114 55v17l65 31 M3 92l75 36v15l69 33 M-5 331l83-40v-20l86-41 M69 380l110-53h26l50-24 M295 362l87-42v-14l55-26h36l83-40 M327 340l75-36v-5l60-29h43l89-43 M254 94l110-53h45l69-33 M328 96l78-37h21l66-32 M352 102l67-32h43l118-57"/>
    </g>
    <g stroke="var(--accent)" stroke-width="1.1" fill="none">
      <path id="path-in" d="M-5 248l91-44v-58l68-33 M-5 232l74-36v-34l-69-33"/>
      <path id="path-out" d="M321 250l90 43h23l156 75 M347 226l103 49h29l65 31"/>
      <path d="M260 111l172-83h41l66-32"/>
      <g fill="var(--accent)">
        <circle cx="86" cy="204" r="2.8"/><circle cx="69" cy="162" r="2"/><circle cx="434" cy="293" r="2.6"/><circle cx="432" cy="28" r="2.4"/>
      </g>
    </g>
  </g>
  <g stroke="var(--wire)" stroke-linejoin="round">
    ${layer("northwind", 240, 2)}
    ${layer("orbit", 166, 1)}
    ${layer("acme", 92, 0)}
    <g transform="translate(262 92) matrix(1 .48 -1 .48 0 0)" fill="var(--accent)" stroke="none">
      <path d="M-28-28h25v25h-25ZM3-28h25v25H3ZM-28 3h25v25h-25Z"/>
      <path d="M3 3h25v25H3Z" opacity=".48"/>
    </g>
  </g>
</svg>`;
