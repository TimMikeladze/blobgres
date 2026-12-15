addEventListener("DOMContentLoaded", () => {
  const get = id => document.getElementById(id);
  const list = get("databases");
  const branch = get("branch");
  const rows = get("rows");
  const hint = get("hint");
  const initial = hint.textContent;
  const customers = {
    acme: [
      [1042, "Mechanical keyboard", "$159.00", false],
      [1041, "USB-C dock", "$89.00", false],
      [1040, "Desk mat", "$34.00", true],
    ],
    orbit: [
      [216, "Studio microphone", "$129.00", false],
      [215, "Monitor arm", "$98.00", true],
      [214, "Headphones", "$179.00", false],
    ],
    northwind: [
      [865, "Travel adapter", "$25.00", true],
      [864, "Power bank", "$67.00", false],
      [863, "Backpack", "$111.00", false],
    ],
  };
  const copies = new Map();
  let active;

  function select(name) {
    active = name;
    const isCopy = copies.has(name);
    const orders = isCopy ? copies.get(name) : customers[name];
    for (const button of list.children) button.setAttribute("aria-pressed", button.dataset.name === name);
    get("customer").textContent = name;
    get("account").textContent = '"' + name + '"';
    get("action").hidden = !isCopy;
    branch.lastChild.textContent = isCopy ? "View original" :
      copies.has(name + "-test") ? "Open test copy" : "Create test copy";
    rows.innerHTML = orders.map(([id, item, total, shipped], i) =>
      '<tr><td>#' + id + '</td><td>' + item + '</td><td>' + total +
      '</td><td><span class="status ' + (shipped ? 'sent">Shipped' : '">Pending') +
      '</span></td>' + (isCopy ? '<td><button data-order="' + i + '" aria-label="' +
      (shipped ? "Reopen " : "Ship ") + 'order ' + id + '">' +
      (shipped ? "Reopen" : "Ship") + '</button></td>' : "") + '</tr>'
    ).join("");
    hint.textContent = isCopy ? "Changes here only affect " + name + ". Select " + name.slice(0, -5) +
      " to check the original." : copies.has(name + "-test") ? "Showing the original. Open the test copy to compare orders." : initial;
  }

  list.onclick = event => {
    const button = event.target.closest("button");
    if (button) select(button.dataset.name);
  };
  branch.onclick = () => {
    if (copies.has(active)) {
      select(active.slice(0, -5));
      return;
    }
    const name = active + "-test";
    if (!copies.has(name)) {
      copies.set(name, structuredClone(customers[active]));
      const button = document.createElement("button");
      button.dataset.name = name;
      button.className = "test-copy";
      button.append(branch.querySelector("svg").cloneNode(true), name);
      list.querySelector('[aria-pressed="true"]').after(button);
    }
    select(name);
    list.querySelector('[aria-pressed="true"]').focus();
  };
  rows.onclick = event => {
    const button = event.target.closest("button");
    if (!button) return;
    const id = button.dataset.order;
    const order = copies.get(active)[id];
    order[3] = !order[3];
    select(active);
    rows.querySelectorAll("button")[id].focus({preventScroll: true});
    hint.textContent = "Order #" + order[0] + " is " + (order[3] ? "shipped" : "pending") +
      " in " + active + ". The original is unchanged.";
  };
  get("reset").onclick = () => {
    copies.clear();
    list.querySelectorAll(".test-copy").forEach(button => button.remove());
    select("acme");
  };
  select("acme");
});
