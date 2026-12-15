// One drawing unit is one pixel on the illustration grid.
const disk = `<path fill="var(--rim)" d="M12 0h16v1h5v1h3v1h2v2h2v8h-1v2h-1v1h1v1h1v7h-1v2h-1v1h1v1h1v7h-1v2h-2v1h-2v1h-4v1h-5v1H14v-1H9v-1H5v-1H3v-1H1v-2H0v-7h1v-1h1v-1H1v-2H0v-7h1v-1h1v-1H1v-2H0V5h2V3h2V2h3V1h5Z"/>
  ${[22, 11, 0].map(y => `<g transform="translate(0 ${y})">
    <path fill="var(--shade)" d="M2 7h36v6h-2v1h-2v1h-3v1h-5v1H14v-1H9v-1H6v-1H4v-1H2Z"/>
    <path fill="var(--color)" d="M2 7h29v7h-4v1H13v-1H8v-1H5v-1H2Z"/>
    <path fill="var(--lit)" d="M3 8h4v5H5v-1H3Zm6 2h2v4H9Z"/>
    <path fill="var(--rim)" d="M2 6h36v2h-2v1h-3v1h-4v1h-6v1h-6v-1h-6v-1H7V9H4V8H2Z"/>
    <path fill="var(--white)" d="M29 12h2v2h-2Zm4-1h2v2h-2Z"/>
  </g>`).join("")}
  <path fill="var(--lit)" d="M13 2h14v1h6v1h3v1h2v1h-3v1h-3v1h-4v1h-5v1h-6V9h-5V8H8V7H5V6H2V5h2V4h3V3h6Z"/>
  <path fill="var(--white)" d="M7 5h3V4h6v1h-5v1H7Zm11-1h3v1h-3Z"/>
  <path fill="var(--color)" d="M22 8h5V7h4V6h3V5h2v1h-1v1h-3v1h-4v1h-6Z"/>`;

const cloud = `<path fill="var(--cloud-edge)" d="M17 0h10v1h3v2h2v3h2v3h4v2h2v2h2v6h-2v2H2v-2H0v-6h2v-2h2V9h4V6h3V5h2V3h2V1h2Z"/>
  <path fill="var(--cloud-shadow)" d="M17 2h11v2h2v3h2v4h5v2h2v1h1v4h-2v1H4v-1H2v-4h2v-2h2v-1h4V8h4V6h1V4h2Z"/>
  <path fill="var(--cloud)" d="M17 2h10v2h2v4h1v4h5v2h2v2h-6v1H2v-3h2v-2h2v-1h4V8h4V6h1V4h2Z"/>`;

const cursor = `<path fill="var(--rim)" d="M0 0h3v2h3v2h3v2h3v2h3v2h3v3h-6v2h1v2h1v2h1v2h-2v1h-2v1H8v-2H7v-2H6v-2H5v-1H4v2H2v2H0Z"/>
  <path fill="var(--white)" d="M2 3h1v1h3v2h3v2h3v2h3v1H9v2h1v2h1v2h1v2h1v1h-2v1h-1v-1H9v-2H8v-2H7v-2H4v1H3v1H2Z"/>`;

const windowFrame = `<path fill="var(--rim)" d="M4 0h68v2h2v2h2v32h-2v2h-2v2H4v-2H2v-2H0V4h2V2h2Z"/>
  <path fill="var(--white)" d="M2 11h72v24h-2v2h-2v1H6v-1H4v-2H2Z"/>
  <path fill="#dce5ff" d="M2 32h2v2h2v1h64v-2h2V11h2v24h-2v2h-2v1H6v-1H4v-2H2Z"/>
  <path fill="#4165ff" d="M2 9V4h2V2h68v2h2v5Z"/>
  <path fill="#90acff" d="M4 2h68v1H4Z"/>
  <path fill="#fff" d="M5 4h3v3H5Zm6 0h3v3h-3Zm6 0h3v3h-3Z"/>`;

const star = (x: number, y: number, size: number, color: string) =>
  `<path transform="translate(${x} ${y}) scale(${size})" fill="${color}" d="M-1-5h2v3h1v1h3v2H2v1H1v3h-2V2h-1V1h-3v-2h3v-1h1Z"/>`;

const customers = [
  { name: "Acme", x: 40, color: "blue" },
  { name: "Orbit", x: 108, color: "mint" },
  { name: "Bloom", x: 176, color: "gold" },
];

export const overview = `<svg class="overview" viewBox="0 0 216 156" role="img" aria-label="One app connects to a separate database for each example customer. The examples are Acme, Orbit and Bloom.">
  <defs>
    <pattern id="dots" width="6" height="6" patternUnits="userSpaceOnUse">
      <circle cx="3" cy="3" r=".34" fill="var(--dot)"/>
    </pattern>
    <radialGradient id="fade"><stop offset="46%" stop-color="white"/><stop offset="100%" stop-color="white" stop-opacity="0"/></radialGradient>
    <mask id="sky"><ellipse cx="108" cy="78" rx="125" ry="98" fill="url(#fade)"/></mask>
  </defs>
  <path fill="url(#dots)" mask="url(#sky)" d="M0 0h216v156H0Z"/>
  <g fill="none" stroke="var(--line)" stroke-width="1.3" stroke-dasharray="3.8 2.4">
    <path id="left-route" d="M108 52V70H46q-6 0-6 6v11"/>
    <path id="right-route" d="M108 52V70h62q6 0 6 6v11"/>
    <path id="center-route" d="M108 52v35"/>
  </g>
  <g shape-rendering="crispEdges">
    <g transform="translate(4 34) scale(.91)">${cloud}</g>
    <g transform="translate(171 19) scale(.78)">${cloud}</g>
    ${star(55, 21, .94, "var(--line)")}${star(25, 72, .55, "var(--line)")}
    ${star(164, 50, 1, "#ffb128")}${star(192, 66, .56, "var(--line)")}
    ${star(76, 111, .76, "#ffb128")}${star(143, 128, .54, "var(--line)")}
    <path fill="var(--line)" d="M105 67h6v6h-6Z"/>
    <g transform="translate(70 11)">
      <path fill="var(--shadow)" d="M5 5h75v35h-2v2h-2v2H7v-2H5Z"/>
      ${windowFrame}
      <text x="38" y="27" fill="#101936" font-size="8.5">Your app</text>
      <g transform="translate(65 27)">${cursor}</g>
    </g>
    ${customers.map(({ name, x, color }) => `<g transform="translate(${x} 91)" class="${color}">
      <path fill="var(--line)" d="M-5-9h2v2h2v2h2v-2h2v-2h2v3H3v2H1v2h-2v-2h-2v-2h-2Z"/>
      <path fill="var(--shadow)" d="M-18 38h36v2h4v2h-5v1h-6v1h-22v-1h-6v-1h-5v-2h4Z"/>
      <g transform="translate(-20 2)">${disk}</g>
      <text y="55" font-size="7.5" fill="var(--ink)">${name}</text>
    </g>`).join("")}
  </g>
  ${["left", "center", "right"].map((route, i) => {
    const timing = `begin="${0.4 + i * 1.25}s" dur="${i === 1 ? 0.65 : 1.1}s"`;
    return `<rect width="4" height="4" x="-2" y="-2" fill="var(--line)" class="delivery" opacity="0">
    <set attributeName="opacity" to="1" ${timing}/>
    <animateMotion ${timing}><mpath href="#${route}-route"/></animateMotion>
  </rect>`;
  }).join("")}
</svg>`;

const receipt = `<path fill="var(--rim)" d="M0 0h32v40h-4v-2h-4v2h-6v-2h-4v2H8v-2H4v2H0Z"/>
  <path fill="#dce5ff" d="M2 2h28v35h-1v-1h-6v1h-4v-1h-6v1H9v-1H3v1H2Z"/>
  <path fill="#fff" d="M2 2h24v31H2Z"/>
  <path fill="#4466fc" d="M6 7h12v4H6Zm0 9h20v2H6Zm0 5h20v2H6Zm0 7h11v2H6Z"/>`;
const check = `<path fill="var(--rim)" d="M4 0h14v2h2v2h2v14h-2v2h-2v2H4v-2H2v-2H0V4h2V2h2Z"/>
  <path fill="#5ce6b9" d="M5 2h12v2h2v2h1v10h-1v2h-2v2H5v-2H3v-2H2V6h1V4h2Z"/>
  <path fill="var(--rim)" d="M4 10h3v2h2v1h1v-2h2V9h2V7h2V6h2v4h-2v2h-2v2h-2v2h-2v1H8v-2H6v-2H4Z"/>`;

const drawings = {
  order: `<g transform="translate(10 4)">${receipt}</g><g transform="translate(33 23) scale(.95)">${cursor}</g>`,
  database: `<g class="blue" transform="translate(7 4)">${disk}</g>`,
  backup: `<g transform="translate(2 9) scale(1.2)">${cloud}</g><g transform="translate(30 24)">${check}</g>`,
  saved: `<g transform="translate(9 4)">${receipt}</g><g transform="translate(29 24)">${check}</g>`,
  history: `<g transform="translate(2 9) scale(1.2)">${cloud}</g>
    <path fill="var(--rim)" d="M27 22h16v2h3v3h2v14h-2v3h-3v2H27v-2h-3v-3h-2V27h2v-3h3Z"/>
    <path fill="#ffce57" d="M28 24h14v2h2v3h2v10h-2v3h-2v2H28v-2h-2v-3h-2V29h2v-3h2Z"/>
    <path fill="var(--rim)" d="M34 27h3v7h5v3h-8Z"/>`,
  copy: `<g class="blue">
    <g transform="translate(1 1) scale(.84)">${disk}</g>
    <g transform="translate(19 14) scale(.84)">${disk}</g>
  </g>`,
  test: `<g transform="translate(2 10) scale(.63)">${windowFrame}</g><g transform="translate(30 24)">${check}</g>`,
};

export function picture(name: keyof typeof drawings) {
  return `<svg viewBox="0 0 54 50" aria-hidden="true" shape-rendering="crispEdges">${drawings[name]}</svg>`;
}
