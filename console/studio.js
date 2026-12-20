// The SQL tab. app.js owns sign-in and the database list and hands this module a request function.
// The studio element is created once and moved between renders so the editor keeps focus and undo.
const HISTORY = 100;
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const KEYWORDS = new Set(`select from where and or not insert into values update set delete create table alter drop
  index primary key references foreign unique default null is in like ilike between join left right inner outer full
  cross on as order by group having limit offset distinct union all except intersect returning with recursive case
  when then else end begin commit rollback exists if cascade restrict constraint check view materialized function
  returns language replace schema extension grant revoke true false asc desc using explain analyze truncate sequence
  trigger do nothing conflict over partition window filter lateral add column rename to type vacuum show
  nulls first last for each row execute procedure declare return`.split(/\s+/));
const TYPES = new Set(`int int2 int4 int8 integer bigint smallint serial bigserial text varchar char character boolean
  bool timestamp timestamptz date time timetz interval numeric decimal real float4 float8 double precision json jsonb
  uuid bytea vector halfvec citext inet cidr money xml oid regclass`.split(/\s+/));
const OIDS = {
  16: "bool", 17: "bytea", 18: "char", 19: "name", 20: "int8", 21: "int2", 23: "int4", 25: "text", 26: "oid",
  114: "json", 142: "xml", 700: "float4", 701: "float8", 869: "inet", 1042: "bpchar", 1043: "varchar", 1082: "date",
  1083: "time", 1114: "timestamp", 1184: "timestamptz", 1186: "interval", 1266: "timetz", 1700: "numeric",
  2950: "uuid", 3802: "jsonb", 1000: "bool[]", 1005: "int2[]", 1007: "int4[]", 1016: "int8[]", 1009: "text[]",
  1015: "varchar[]", 1021: "float4[]", 1022: "float8[]", 2951: "uuid[]", 3807: "jsonb[]",
};
const NUMERIC = new Set([20, 21, 23, 26, 700, 701, 1700]);
const DDL = /\b(create|alter|drop|rename|truncate|comment|import)\b/i;
const EXAMPLE = `create table notes (
  id bigint generated always as identity primary key,
  body text not null,
  created_at timestamptz not null default now()
);
insert into notes (body) values ('first note'), ('second note');
select * from notes;`;

const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const number = value => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
const plural = (n, word) => number(n) + " " + word + (n === 1 ? "" : "s");
const text = value => value === null || value === undefined ? null : typeof value === "object" ? JSON.stringify(value) : String(value);
const ident = name => /^[a-z_][a-z0-9_$]*$/.test(name) && !KEYWORDS.has(name) ? name : '"' + name.replaceAll('"', '""') + '"';
const qualified = t => (t.schema === "public" ? "" : ident(t.schema) + ".") + ident(t.name);
const ms = value => value < 1000 ? number(value) + " ms" : number(value / 1000) + " s";
const time = value => new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  },
};

function highlight(sql) {
  const token = /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:[^']|'')*'?)|("(?:[^"]|"")*"?)|(\$\$[\s\S]*?(?:\$\$|$))|(\b\d+(?:\.\d+)?\b)|([a-z_][a-z0-9_$]*)/gi;
  let out = "", pos = 0;
  for (let m; (m = token.exec(sql));) {
    out += escape(sql.slice(pos, m.index));
    const [t, comment, string, quoted, dollar, num, word] = m;
    const kind = comment ? "c" : string || dollar ? "s" : quoted ? "q" : num ? "n"
      : KEYWORDS.has(word.toLowerCase()) ? "k" : TYPES.has(word.toLowerCase()) ? "t" : "";
    out += kind ? `<span class="${kind}">${escape(t)}</span>` : escape(t);
    pos = token.lastIndex;
  }
  // A trailing newline needs content after it or the overlay is one line short.
  return out + escape(sql.slice(pos)) + " ";
}

function csv(result) {
  const cell = v => {
    const s = text(v) ?? "";
    return /[",\n\r]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
  };
  return [result.fields.map(f => cell(f.name)), ...result.rows.map(row => row.map(cell))].map(r => r.join(",")).join("\n");
}

export function createStudio({ request, endpoint, icon }) {
  const el = document.createElement("div");
  el.className = "studio";
  el.innerHTML = `
    <div class="side">
      <div class="segmented" role="tablist" aria-label="Browser">
        <button role="tab" aria-selected="true" data-s-pane="tables">Tables</button>
        <button role="tab" aria-selected="false" data-s-pane="history">History</button>
      </div>
      <div class="pane" data-pane="tables">
        <div class="row">
          <input type="search" placeholder="Filter tables" aria-label="Filter tables" spellcheck="false">
          <button class="icon" data-s="schema" title="Reload tables" aria-label="Reload tables">${icon("refresh")}</button>
        </div>
        <div class="tree"></div>
      </div>
      <div class="pane" data-pane="history" hidden><div class="history"></div></div>
    </div>
    <div class="main">
      <div class="toolbar row">
        <button class="primary" data-s="run">${icon("play")}Run</button>
        <kbd>${mac ? "⌘" : "Ctrl"} Enter</kbd>
        <span class="state" role="status"></span>
      </div>
      <div class="editor">
        <div class="gutter" aria-hidden="true"></div>
        <div class="code">
          <pre aria-hidden="true"></pre>
          <textarea spellcheck="false" autocapitalize="none" autocomplete="off" aria-label="SQL editor"
            placeholder="select * from …"></textarea>
        </div>
      </div>
      <div class="results"></div>
    </div>`;
  const $ = s => el.querySelector(s);
  const area = $("textarea"), pre = $("pre"), gutter = $(".gutter"), results = $(".results"), state = $(".state");
  const filter = $('input[type="search"]');
  let db, tables = null, tablesError = null, running = false, timer, open = new Set();
  // Per database: last run and selected result tab, kept while the tab is open.
  const runs = new Map();

  const draftKey = () => "blobgres.sql." + db.id;
  const historyKey = () => "blobgres.history." + db.id;

  function paint() {
    pre.innerHTML = highlight(area.value);
    const lines = area.value.split("\n").length;
    if (gutter.childElementCount !== lines)
      gutter.textContent = Array.from({ length: lines }, (_, i) => i + 1).join("\n");
    sync();
  }
  function sync() {
    pre.scrollTop = gutter.scrollTop = area.scrollTop;
    pre.scrollLeft = area.scrollLeft;
  }
  // insertText keeps the browser's undo stack; assigning value would clear it.
  function insert(value, start = area.selectionStart, end = area.selectionEnd) {
    area.focus();
    area.setSelectionRange(start, end);
    if (!document.execCommand("insertText", false, value)) area.setRangeText(value, start, end, "end");
    paint();
    save();
  }
  function save() { if (db) store.set(draftKey(), area.value); }

  function renderTables() {
    const tree = $(".tree");
    if (tablesError) return tree.innerHTML = `<p role="alert">${escape(tablesError)}</p>`;
    if (!tables) return tree.innerHTML = "<p>Loading tables…</p>";
    if (!tables.length) return tree.innerHTML = `<div class="blank"><p>No tables yet.</p>
      <button data-s="example">Insert example</button></div>`;
    const q = filter.value.toLowerCase();
    const shown = tables.map((t, i) => [t, i]).filter(([t]) => (t.schema + "." + t.name).toLowerCase().includes(q));
    tree.innerHTML = shown.map(([t, i]) => {
      const key = t.schema + "." + t.name, expanded = open.has(key);
      return `<div class="table">
        <div class="row">
          <button class="name" data-s-toggle="${i}" aria-expanded="${expanded}" title="${escape(key)}">
            ${icon(expanded ? "down" : "right")}<span>${t.schema === "public" ? "" : `<small>${escape(t.schema)}.</small>`}${escape(t.name)}</span>
            ${t.kind === "v" || t.kind === "m" ? '<em>view</em>' : ""}
          </button>
          <button class="icon" data-s-preview="${i}" title="Preview rows" aria-label="Preview rows of ${escape(t.name)}">${icon("play")}</button>
        </div>
        ${expanded ? `<ul>${t.columns.map(c => `<li><button data-s-column="${escape(c.name)}" title="Insert ${escape(c.name)}">
          <span>${escape(c.name)}${c.key ? ' <em title="Primary key">PK</em>' : ""}</span>
          <small>${escape(c.type)}${c.nullable ? "" : " not null"}</small></button></li>`).join("")}</ul>` : ""}
      </div>`;
    }).join("") || "<p>No matches.</p>";
  }

  async function loadTables() {
    const current = db;
    tablesError = null;
    try {
      const data = await request(endpoint(current.name) + "/schema");
      if (current !== db) return;
      tables = data.tables;
    } catch (e) {
      if (current !== db) return;
      tables = null;
      tablesError = "Couldn’t load tables. " + e.message;
    }
    renderTables();
  }

  function renderHistory() {
    const list = store.get(historyKey(), []);
    $(".history").innerHTML = list.length ? list.map((h, i) => `<button data-s-history="${i}">
      <code>${escape(h.sql.trim().split("\n").find(Boolean).slice(0, 120))}</code>
      <small>${h.ok ? "" : '<span class="failed">Failed</span> · '}${ms(h.ms)} · ${time(h.at)}</small></button>`).join("")
      : "<p>Queries you run show up here.</p>";
  }

  function remember(sql, ok, took) {
    const list = store.get(historyKey(), []).filter(h => h.sql !== sql);
    list.unshift({ sql, ok, ms: took, at: Date.now() });
    store.set(historyKey(), list.slice(0, HISTORY));
    if (!$('[data-pane="history"]').hidden) renderHistory();
  }

  function renderResults() {
    const run = runs.get(db.id);
    if (!run) return results.innerHTML = `<div class="blank"><p>Run a query to see results here.</p>
      <p><kbd>${mac ? "⌘" : "Ctrl"} Enter</kbd> runs the selection, or the whole editor when nothing is selected.</p></div>`;
    if (run.error) {
      const e = run.error;
      return results.innerHTML = `<div class="failure" role="alert">
        <strong>${e.code ? `<code>${escape(e.code)}</code> ` : ""}${escape(e.message)}</strong>
        ${e.detail ? `<p>${escape(e.detail)}</p>` : ""}${e.hint ? `<p>Hint: ${escape(e.hint)}</p>` : ""}
        ${run.preview ? `<p><code>${escape(run.sql)}</code></p>` : ""}
      </div>`;
    }
    const list = run.results;
    const result = list[run.tab] ?? list.at(-1);
    const tabs = list.length > 1 ? `<div class="tabs" role="tablist">${list.map((r, i) => `<button role="tab"
      aria-selected="${r === result}" data-s-tab="${i}">Result ${i + 1}<small>${r.fields.length ? plural(r.rowCount, "row") : r.affectedRows ? number(r.affectedRows) + " affected" : "done"}</small></button>`).join("")}</div>` : "";
    const summary = result.fields.length
      ? (result.rowCount > result.rows.length ? `First ${number(result.rows.length)} of ${plural(result.rowCount, "row")}` : plural(result.rowCount, "row"))
      : result.affectedRows ? plural(result.affectedRows, "row") + " affected" : "Statement ran";
    const body = !result.fields.length ? "" : `<div class="grid"><table>
      <thead><tr><th aria-label="Row"></th>${result.fields.map(f => `<th><span>${escape(f.name)}</span><small>${OIDS[f.dataTypeID] ?? f.dataTypeID}</small></th>`).join("")}</tr></thead>
      <tbody>${result.rows.map((row, r) => `<tr><td>${r + 1}</td>${row.map((v, c) => {
        const numeric = NUMERIC.has(result.fields[c].dataTypeID);
        const s = text(v);
        return s === null ? `<td data-r="${r}" data-c="${c}" class="null">NULL</td>`
          : `<td data-r="${r}" data-c="${c}"${numeric ? ' class="num"' : ""}>${escape(s.length > 300 ? s.slice(0, 300) + "…" : s)}</td>`;
      }).join("")}</tr>`).join("")}</tbody></table></div>`;
    results.innerHTML = `${tabs}
      <div class="summary row"><span>${summary} · ${ms(run.ms)}</span>
        ${run.preview ? `<code>${escape(run.sql)}</code>` : ""}
        ${result.fields.length ? `<span class="row end">
          <button class="quiet" data-s="csv">Copy CSV</button>
          <button class="quiet" data-s="json">Copy JSON</button>
          <button class="quiet" data-s="download">Download CSV</button></span>` : ""}
      </div>${body}<div class="cell" hidden></div>`;
  }

  async function execute(sql, { offset = null, preview = false } = {}) {
    if (running || !sql.trim()) return;
    const current = db;
    running = true;
    $('[data-s="run"]').disabled = true;
    const started = performance.now();
    state.textContent = "Running…";
    timer = setInterval(() => { state.textContent = "Running… " + ms(performance.now() - started); }, 200);
    let run;
    try {
      const data = await request(endpoint(current.name) + "/sql", { sql });
      run = { sql, preview, ms: data.ms, results: data.results, tab: data.results.length - 1 };
      remember(sql, true, data.ms);
      if (DDL.test(sql)) loadTables();
    } catch (e) {
      run = { sql, preview, ms: performance.now() - started, error: e };
      if (!e.status || e.status === 400) remember(sql, false, run.ms);
    } finally {
      clearInterval(timer);
      running = false;
      $('[data-s="run"]').disabled = false;
      state.textContent = "";
    }
    runs.set(current.id, run);
    if (current !== db) return;
    renderResults();
    const position = Number(run.error?.position);
    if (offset !== null && position) {
      area.focus();
      area.setSelectionRange(offset + position - 1, offset + position - 1);
    }
  }

  function runEditor() {
    const { selectionStart: start, selectionEnd: end, value } = area;
    if (start !== end) execute(value.slice(start, end), { offset: start });
    else execute(value, { offset: 0 });
  }

  function showCell(r, c) {
    const run = runs.get(db.id), result = run.results[run.tab] ?? run.results.at(-1);
    const value = result.rows[r][c], field = result.fields[c];
    results.querySelector("td.on")?.classList.remove("on");
    results.querySelector(`td[data-r="${r}"][data-c="${c}"]`)?.classList.add("on");
    const full = value !== null && typeof value === "object" ? JSON.stringify(value, null, 2) : text(value);
    const cell = results.querySelector(".cell");
    cell.hidden = false;
    cell.innerHTML = `<div class="row"><strong>${escape(field.name)}</strong><small>Row ${r + 1}</small>
      <button class="quiet end" data-s="copy-cell">Copy</button><button class="quiet" data-s="close-cell">Close</button></div>
      <pre>${full === null ? '<span class="null">NULL</span>' : escape(full)}</pre>`;
    cell.dataset.value = full ?? "";
  }

  async function copy(value, label) {
    try {
      await navigator.clipboard.writeText(value);
      state.textContent = label;
    } catch { state.textContent = "Copy failed. Select the text instead."; }
    setTimeout(() => { if (!running) state.textContent = ""; }, 1600);
  }

  area.addEventListener("input", () => { paint(); save(); });
  area.addEventListener("scroll", sync);
  area.addEventListener("keydown", e => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      runEditor();
    } else if (e.key === "Tab" && !e.altKey && !e.metaKey && !e.ctrlKey) {
      // Escape then Tab leaves the editor for keyboard users.
      if (area.dataset.escaped) return delete area.dataset.escaped;
      e.preventDefault();
      if (!e.shiftKey) insert("  ");
    } else if (e.key === "Escape") area.dataset.escaped = "1";
    else delete area.dataset.escaped;
  });
  filter.addEventListener("input", renderTables);

  el.addEventListener("click", e => {
    const button = e.target.closest("button"), cell = e.target.closest("td[data-c]");
    if (cell && !button) return showCell(Number(cell.dataset.r), Number(cell.dataset.c));
    if (!button) return;
    const d = button.dataset;
    const run = db && runs.get(db.id);
    const result = run?.results && (run.results[run.tab] ?? run.results.at(-1));
    if (d.sPane) {
      el.querySelectorAll("[data-s-pane]").forEach(b => b.setAttribute("aria-selected", String(b === button)));
      el.querySelectorAll(".pane").forEach(p => { p.hidden = p.dataset.pane !== d.sPane; });
      if (d.sPane === "history") renderHistory();
    } else if (d.sToggle) {
      const t = tables[Number(d.sToggle)], key = t.schema + "." + t.name;
      open.has(key) ? open.delete(key) : open.add(key);
      renderTables();
    } else if (d.sPreview) {
      execute(`select * from ${qualified(tables[Number(d.sPreview)])} limit 100`, { preview: true });
    } else if (d.sColumn) insert(ident(d.sColumn));
    else if (d.sHistory) {
      const h = store.get(historyKey(), [])[Number(d.sHistory)];
      if (h) insert(h.sql, 0, area.value.length);
    } else if (d.sTab) {
      run.tab = Number(d.sTab);
      renderResults();
    } else if (d.s === "run") runEditor();
    else if (d.s === "schema") { tables = null; renderTables(); loadTables(); }
    else if (d.s === "example") insert(EXAMPLE, 0, area.value.length);
    else if (d.s === "csv") copy(csv(result), "Copied CSV.");
    else if (d.s === "json") copy(JSON.stringify(result.rows.map(row =>
      Object.fromEntries(result.fields.map((f, i) => [f.name, row[i]]))), null, 2), "Copied JSON.");
    else if (d.s === "download") {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([csv(result)], { type: "text/csv" }));
      a.download = db.name + "-result.csv";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } else if (d.s === "copy-cell") copy(button.closest(".cell").dataset.value, "Copied value.");
    else if (d.s === "close-cell") {
      button.closest(".cell").hidden = true;
      results.querySelector("td.on")?.classList.remove("on");
    }
  });

  return {
    el,
    // Called on every details render. Reloads only when a different database opens.
    open(next) {
      if (db?.id === next.id) { db = next; return; }
      db = next;
      tables = null;
      tablesError = null;
      open = new Set();
      filter.value = "";
      area.value = store.get(draftKey(), "");
      area.scrollTop = area.scrollLeft = 0;
      paint();
      renderTables();
      renderResults();
      if (!$('[data-pane="history"]').hidden) renderHistory();
      loadTables();
    },
    focus() { area.focus(); },
    reset() {
      db = undefined;
      runs.clear();
      for (const key of Object.keys(localStorage))
        if (key.startsWith("blobgres.sql.") || key.startsWith("blobgres.history.")) localStorage.removeItem(key);
    },
  };
}
