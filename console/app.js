import { createStudio } from "/studio.js";

const $ = selector => document.querySelector(selector);
const login = $("#login");
const editor = $("#editor");
const fields = editor.elements;
const details = $("#details");
const base = "/api/databases";
const key = "blobgres.management";
let token = sessionStorage.getItem(key);
let databases = [];
let selected;
let operation;
let pending;
let loading;
let inspection;
let view = sessionStorage.getItem("blobgres.view") === "sql" ? "sql" : "overview";
let shown;

const paths = {
  database: "M20 5c0 4-16 4-16 0s16-4 16 0Zm0 0v14c0 4-16 4-16 0V5m0 7c0 4 16 4 16 0",
  branch: "M6 3v12m12-7c0 7-12 2-12 8m3 2a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm12-13a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  snapshot: "m3 6 9-4 9 4-9 4-9-4Zm0 0v12l9 4 9-4V6m-9 4v12",
  refresh: "M3 5v5h5m-5 0a9 9 0 1 1 1 7",
  add: "M5 12h14M12 5v14",
  verify: "m4 12 5 5L20 6",
  play: "M7 4.5v15l12-7.5-12-7.5Z",
  right: "m9 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
};
const icon = name => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none"
  stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"
  aria-hidden="true"><path d="${paths[name]}"/></svg>`;
const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const capitalize = value => value[0].toUpperCase() + value.slice(1);
const endpoint = name => base + "/" + encodeURIComponent(name);
const number = value => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
const date = value => value ? new Date(value).toLocaleString() : "Unknown";
function bytes(value) {
  if (value == null) return "Unknown";
  const index = Math.min(4, Math.floor(Math.log2(Math.max(value, 1)) / 10));
  return number(value / 1024 ** index) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][index];
}

const studio = createStudio({ request: (url, body) => request(url, body), endpoint, icon });
const head = document.createElement("div");
const body = document.createElement("div");
details.append(head, body);

function clearDetails() {
  shown = null;
  head.replaceChildren();
  body.replaceChildren();
  document.body.classList.remove("wide");
}

function notify(message = "", error = "") {
  $("#message").textContent = message;
  $("#error").textContent = error;
}

function signOut() {
  inspection?.abort();
  loading?.abort();
  token = null;
  sessionStorage.removeItem(key);
  databases = [];
  selected = null;
  login.hidden = false;
  $("#dashboard").hidden = $("#logout").hidden = editor.hidden = $("#empty").hidden = true;
  login.reset();
  editor.reset();
  $("#list").replaceChildren();
  clearDetails();
  studio.reset();
  $("#filter").value = $("#search").value = "";
  notify();
  login.elements.token.focus();
}

async function request(url, body, signal) {
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    method: body ? "POST" : "GET",
    body: JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    signOut();
    $("#login [role=alert]").textContent = "Access denied. Check the management token for this server.";
    throw new Error("Access denied");
  }
  const result = await response.json();
  if (!response.ok || result.ok === false)
    throw Object.assign(new Error(result.error?.message || "Request failed"), result.error, { status: response.status });
  return result;
}

function renderList() {
  const search = $("#search").value.toLowerCase();
  const kind = $("#filter").value;
  const matches = databases.filter(db => db.name.toLowerCase().includes(search) && (!kind || kind === db.kind));
  $("#list").innerHTML = matches.map(db => `
    <button data-name="${escape(db.name)}" aria-current="${db.name === selected}">
      ${icon(db.kind === "snapshot" ? "snapshot" : db.parent ? "branch" : "database")}
      <span><code>${escape(db.name)}</code><small>${capitalize(db.kind)}${db.parent ? " from " + escape(db.parent) : ""}</small></span>
      <span class="dot ${db.state}" title="${db.state}" aria-label="${db.state}" role="img"></span>
    </button>`).join("") || (databases.length ? "<p>No matches. Try another name or type.</p>" : "");
}

function databaseLink(name, id) {
  return databases.some(db => db.name === name && (!id || db.id === id))
    ? `<button class="link" data-name="${escape(name)}">${escape(name)}</button>`
    : escape(name);
}

function metrics(title, entries) {
  return `<h3>${title}</h3><dl>${entries.map(([name, value]) =>
    `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}

function renderDetails(db, status, history, policy, error, verification) {
  shown = [db, status, history, policy, error, verification];
  const sql = view === "sql";
  document.body.classList.toggle("wide", sql);
  head.innerHTML = `
    <div class="row title"><h2>${escape(db.name)}</h2>
      <span class="row badge"><span class="dot ${db.state}"></span>${capitalize(db.state)}</span>
    </div>
    <p>${capitalize(db.kind)}${db.parent ? " from " + databaseLink(db.parent, db.parentId) : ""}
      ${db.version == null ? "" : " at v" + db.version} · Created ${date(db.createdAt)}
      ${db.expiresAt ? " · Expires " + date(db.expiresAt) : ""}</p>
    ${db.error || status?.fenced ? `<p role="alert">${escape(db.error || status.fenced)}</p>` : ""}
    <div class="tabs views" role="tablist" aria-label="Database views">
      <button role="tab" data-view="overview" aria-selected="${!sql}">Overview</button>
      <button role="tab" data-view="sql" aria-selected="${sql}">SQL</button>
    </div>`;
  if (sql) {
    const saved = db.kind === "snapshot" || db.kind === "template";
    if (db.state === "ready" && !saved) {
      if (body.firstChild !== studio.el) body.replaceChildren(studio.el);
      studio.open(db);
    } else body.innerHTML = `<div class="panel notice">
      <h3>${saved ? capitalize(db.kind) + "s are read-only" : "SQL is unavailable"}</h3>
      <p>${saved ? "Fork this " + db.kind + " to run SQL against a writable copy." : "This database is " + db.state + ". SQL opens once it’s ready."}</p>
      ${saved && db.state === "ready" ? `<button data-action="fork">${icon("branch")}Fork</button>` : ""}
    </div>`;
    return;
  }
  renderOverview(db, status, history, policy, error, verification);
}

function renderOverview(db, status, history, policy, error, verification) {
  const versions = history?.versions.slice().sort((a, b) => b.hi - a.hi);
  const children = databases.filter(row => row.parentId ? row.parentId === db.id : row.parent === db.name);
  const snapshots = children.filter(c => c.kind === "snapshot" && c.state === "ready");
  const copies = new Set([...children.filter(c => !snapshots.includes(c)).map(c => c.name), ...(history?.forks || [])]);
  const ready = db.state === "ready";
  const stored = status ? status.storedBytes : db.storedBytes;
  const size = status?.databaseBytes ?? db.databaseBytes;
  body.innerHTML = `
    ${ready ? `<div class="row actions">
      <button data-action="fork">${icon("branch")}Fork</button>
      <button data-action="snapshot">${icon("snapshot")}Snapshot</button>
      <button data-action="verify">${icon("verify")}Verify</button>
    </div>` : ""}
    ${error ? `<p role="alert">Couldn’t load status. ${escape(error)} Use Refresh to retry.</p>` : ""}
    ${metrics("Storage", [
      [status && !status.booted ? "Last database size" : "Database size", bytes(size)], ["Stored", bytes(stored)],
      ["Cache", bytes(status?.cacheBytes)], ["Wasm heap", status && !status.booted ? "Asleep" : bytes(status?.wasmHeapBytes)],
    ])}
    ${metrics("Query performance", [
      ["Queries", number(db.queries)], ["Errors", number(db.errors)],
      ["Average", db.avgMs == null ? "No data" : number(db.avgMs) + " ms"],
      ["Last query", db.lastQueryAt ? date(db.lastQueryAt) : "Never"],
    ])}
    ${copies.size ? `<h3>Copies</h3><div class="row copies">${Array.from(copies, name => databaseLink(name)).join("")}</div>` : ""}
    <div class="row recovery"><h3>Backups and recovery</h3>
      ${ready && versions?.length ? '<button class="end" data-action="time">Restore by time</button>' : ""}
    </div>
    ${status?.rejectedSettings ? `<p role="alert">Postgres didn’t start with these ALTER SYSTEM settings, so it runs without them: <code>${escape(status.rejectedSettings)}</code></p>` : ""}
    ${status?.replication?.lastError ? `<p role="alert">Backup failed. ${escape(status.replication.lastError)}</p>` : ""}
    ${status?.replication?.pending ? "<p>Local changes are waiting for backup.</p>" : ""}
    ${versions?.length ? `<p>Latest version v${versions[0].hi} · ${date(versions[0].at)}. Oldest version v${versions.at(-1).hi} · ${date(versions.at(-1).at)}.</p>` : ""}
    ${policy ? `<p>Automatic snapshots every ${number(policy.intervalSeconds)} seconds, retained for ${number(policy.retainSeconds)} seconds. Next run ${date(policy.due)}.</p>` : ""}
    <p>${db.verifiedAt ? "Last verified " + date(db.verifiedAt) : "No verification recorded."}</p>
    ${verification ? metrics("Verification results", [
      ["Version", "v" + verification.version], ["Tables scanned", number(verification.tables)],
      ["Rows scanned", BigInt(verification.rows).toLocaleString()],
      ["Objects checked", verification.objects == null ? "External store" : number(verification.objects)],
    ]) : ""}
    ${verification?.legacyPacks ? `<p>${number(verification.legacyPacks)} older packs have no body checksum.</p>` : ""}
    ${snapshots.length ? `<h3>Saved snapshots</h3>
      ${snapshots.map(s => `<div class="row saved"><div>${databaseLink(s.name)}
        <small>${date(s.createdAt)}${s.expiresAt ? " · Expires " + date(s.expiresAt) : ""}</small></div>
        ${ready ? `<button class="end" data-action="saved" data-id="${escape(s.id)}">Restore snapshot</button>` : ""}
      </div>`).join("")}` : ""}
    ${versions?.length ? "<h3>Version history</h3>" : ""}
    ${!versions ? `<p>${error || !ready ? "History unavailable." : "Loading version history…"}</p>` :
      !versions.length ? "<p>No restore points recorded yet.</p>" : `
      <div class="versions"><table>
        <thead><tr><th>Version</th><th>Type</th><th>Time (local)</th><th aria-label="Actions"></th></tr></thead>
        <tbody>${versions.map(v => `<tr><td>v${v.hi}</td><td>${capitalize(v.kind)}</td>
          <td>${date(v.at)}</td><td><button class="link" data-action="restore" data-version="${v.hi}">Restore</button></td>
        </tr>`).join("")}</tbody>
      </table></div>`}`;
}

async function inspect(name, moveFocus = false) {
  inspection?.abort();
  inspection = new AbortController();
  const { signal } = inspection;
  selected = name;
  renderList();
  const active = $('#list [aria-current="true"]');
  if (active) {
    const list = $("#list");
    const top = active.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const overflow = top + active.offsetHeight - list.clientHeight;
    list.scrollTop += top < 0 ? top : Math.max(0, overflow);
  }
  const db = databases.find(row => row.name === name);
  if (!db) return clearDetails();
  renderDetails(db);
  if (moveFocus && matchMedia("(max-width: 760px)").matches) {
    details.focus();
    details.scrollIntoView({ block: "start" });
  }
  if (db.state !== "ready") return;
  try {
    const { database, status, history, policy, verification } = await request(endpoint(name), undefined, signal);
    if (!signal.aborted) {
      Object.assign(db, database);
      renderList();
      renderDetails(db, status, history, policy, null, verification);
    }
  } catch (e) {
    if (!signal.aborted) renderDetails(db, null, null, null, e.message);
  }
}

async function refresh(name = selected) {
  loading?.abort();
  inspection?.abort();
  loading = new AbortController();
  const { signal } = loading;
  $("#login [role=alert]").textContent = "";
  $("#login button").disabled = $("#refresh").disabled = true;
  $("#login button").textContent = "Connecting…";
  try {
    const data = await request(base, undefined, signal);
    if (signal.aborted) return;
    sessionStorage.setItem(key, token);
    login.hidden = true;
    login.reset();
    $("#dashboard").hidden = $("#logout").hidden = false;
    databases = data.databases;
    $("#quota").textContent = databases.length + " of " + data.limits.maxDatabases;
    $("#quota").title = data.limits.maxDatabases - databases.length + " databases left on this server";
    $(".workspace").hidden = !databases.length;
    $("#empty").hidden = !!databases.length;
    await inspect(databases.some(row => row.name === name) ? name : databases[0]?.name);
  } catch (e) {
    if (!signal.aborted) {
      if (login.hidden) $("#error").textContent = "Couldn’t refresh databases. " + e.message;
      else $("#login [role=alert]").textContent = "Couldn’t connect. " + e.message;
    }
  } finally {
    if (loading.signal === signal) {
      $("#login button").disabled = $("#refresh").disabled = false;
      $("#login button").textContent = "Connect";
    }
  }
}

function edit(action, version, snapshotId) {
  notify();
  const source = databases.find(d => d.name === selected);
  const saved = databases.find(d => d.id === snapshotId);
  const byTime = action === "time";
  if (byTime || saved) action = "restore";
  operation = { action, version, snapshotId, byTime, source: selected, sourceId: source?.id };
  fields.ttl.options[0].disabled = false;
  editor.reset();
  $("#when").hidden = fields.time.disabled = !byTime;
  fields.time.required = byTime;
  editor.hidden = false;
  $("#editor [role=alert]").textContent = "";
  $("#title").textContent = {
    create: "New database", fork: "Fork database", snapshot: "Create snapshot", restore: "Restore to a new database",
  }[action];
  $("#source").textContent = {
    create: "",
    fork: "Copy the latest version of " + selected + ". Templates are read-only.",
    snapshot: "Save a read-only copy of " + selected + ".",
    restore: byTime ? "Use the latest available backup of " + selected + " at or before the chosen time."
      : saved ? "Copy the saved snapshot " + saved.name + " into a new database."
      : "Copy v" + version + " of " + selected + ". The original stays unchanged.",
  }[action];
  $("#save").textContent = action === "create" ? "Create" : action === "snapshot" ? "Save snapshot" : capitalize(action);
  const kinds = action === "create" ? ["database"] : action === "snapshot" ? ["snapshot"] :
    ["branch", "workspace", ...(source?.kind === "template" ? ["preview"] : []), "template"];
  fields.kind.replaceChildren(...kinds.map(kind => new Option(capitalize(kind), kind)));
  $("#kinds").hidden = action !== "fork";
  $("#lease").hidden = action === "restore";
  fields.name.focus();
  editor.scrollIntoView({ block: "nearest" });
}

async function submit(url, body, name, verify = false) {
  if (pending) return;
  if (!verify) {
    const spec = JSON.stringify([url, body]);
    if (operation.spec !== spec) {
      operation.spec = spec;
      operation.requestId = crypto.randomUUID();
    }
    body.requestId = operation.requestId;
  }
  pending = true;
  $("#dashboard").inert = $("#logout").disabled = true;
  $("#editor [role=alert]").textContent = "";
  notify((verify ? "Verifying " : "Creating ") + name + "…");
  try {
    const result = await request(url, body);
    editor.hidden = true;
    notify(result.point
      ? "Restored " + name + " from " + result.point.source + " v" + result.point.version + " · " + date(result.point.at)
      : (verify ? "Verified " : "Created ") + name + ".");
    $("#search").value = $("#filter").value = "";
    await refresh(name);
  } catch (e) {
    notify();
    if (token) $(verify ? "#error" : "#editor [role=alert]").textContent = e.message;
  } finally {
    pending = $("#dashboard").inert = $("#logout").disabled = false;
  }
}

editor.onsubmit = event => {
  event.preventDefault();
  const { action, version, source, sourceId, snapshotId, byTime } = operation;
  const name = fields.name.value;
  if (action === "restore") {
    const at = byTime ? new Date(fields.time.value).toISOString() : snapshotId ? undefined : version;
    return submit(endpoint(source) + "/restore", { name, sourceId, at, snapshotId }, name);
  }
  const body = { name, kind: fields.kind.value };
  if (action !== "create") Object.assign(body, { from: source, sourceId });
  if (fields.ttl.value) body.ttlSeconds = Number(fields.ttl.value);
  submit(base, body, name);
};
fields.kind.onchange = () => {
  const temporary = ["workspace", "preview"].includes(fields.kind.value);
  fields.ttl.options[0].disabled = temporary;
  fields.ttl.value = temporary ? "86400" : "";
};
$("#cancel").onclick = () => { editor.hidden = true; };
$("#create").onclick = () => edit("create");
$("#filter").onchange = $("#search").oninput = renderList;
$("#dashboard").onclick = event => {
  const button = event.target.closest("button");
  if (!button) return;
  const { name, action, version } = button.dataset;
  if (button.dataset.view) {
    view = button.dataset.view;
    sessionStorage.setItem("blobgres.view", view);
    if (shown) renderDetails(...shown);
    if (view === "sql") studio.focus();
    return;
  }
  if (button.closest(".studio")) return;
  if (name || action === "verify" || button.id === "refresh") {
    editor.hidden = true;
    notify();
    if (name) inspect(name, true);
    else if (action === "verify") submit(endpoint(selected) + "/verify", {}, selected, true);
    else refresh();
  } else if (action) edit(action, Number(version), button.dataset.id);
};
$("#logout").onclick = signOut;
login.onsubmit = event => {
  event.preventDefault();
  token = login.elements.token.value.trim();
  refresh();
};

$("#origin").textContent = location.origin;
$("#refresh").insertAdjacentHTML("afterbegin", icon("refresh"));
$("#create").insertAdjacentHTML("afterbegin", icon("add"));
$("#empty button").insertAdjacentHTML("afterbegin", icon("add"));
$("#empty .mark").innerHTML = icon("database");
if (token) refresh();
else login.elements.token.focus();
