const paths = {
  arrow: "M4 12h16m-6-6 6 6-6 6",
  external: "M5 19 19 5M6 5h13v13",
  next: "m9 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  book: "M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1Zm0 0v14",
  moon: "M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  database: "M20 5c0 4-16 4-16 0s16-4 16 0Zm0 0v14c0 4-16 4-16 0V5m0 7c0 4 16 4 16 0",
  cloud: "M6 18a4 4 0 0 1-.6-8A6.7 6.7 0 0 1 18 9a4.5 4.5 0 0 1 0 9H6Z",
  storage: "m3 6 9-4 9 4-9 4-9-4Zm0 0v12l9 4 9-4V6m-9 4v12",
  branch: "M6 3v12m12-7c0 7-12 2-12 8m3 2a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm12-13a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  restore: "M3 5v5h5m-5 0a9 9 0 1 1 1 7m8-10v5l3 2",
  code: "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
  terminal: "m4 6 6 6-6 6m9 0h7",
  copy: "M8 10a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2ZM15 5V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h1",
  check: "m4 12 5 5L20 6",
  file: "M5 2h9l5 5v15H5Zm9 0v6h5M9 13h6m-6 4h4",
  grid: "M3 3h18v18H3ZM3 9h18M9 9v12M3 15h18",
  server: "M3 3h18v7H3ZM3 14h18v7H3ZM7 6v1m0 10v1",
  reset: "M3 5v5h5m-5 0a9 9 0 1 1 1 7",
  vector: "M4 4v16h16M8 16l9-9m0 0h-5m5 0v5",
  coin: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-6-3.5c-.6-.9-1.7-1.5-3-1.5-1.7 0-3 .9-3 2.2 0 3 6 1.6 6 4.6 0 1.3-1.3 2.2-3 2.2-1.3 0-2.4-.6-3-1.5M12 5.5v13",
};
export type SymbolName = keyof typeof paths;

export function glyph(name: SymbolName) {
  return `<svg viewBox="0 0 24 24" class="icon ${name}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}
