(() => {
  const root = document.documentElement;
  const key = root.dataset.layout === "workbench" ? "blobgres-theme-workbench" : "blobgres-theme-index";
  try {
    const saved = localStorage.getItem(key);
    if (saved === "dark" || saved === "light") root.dataset.theme = saved;
  } catch {}

  addEventListener("DOMContentLoaded", () => {
    const theme = document.getElementById("theme");
    function updateLabel() {
      theme.title = "Switch to " + (root.dataset.theme === "dark" ? "light" : "dark") + " mode";
      theme.setAttribute("aria-label", theme.title);
    }
    updateLabel();
    theme.onclick = () => {
      root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem(key, root.dataset.theme); } catch {}
      updateLabel();
    };

    for (const button of document.querySelectorAll(".copy-code")) {
      const label = button.getAttribute("aria-label");
      let reset;
      const container = button.closest(".editor, .statement");
      function clearFeedback() {
        clearTimeout(reset);
        delete button.dataset.feedback;
        button.setAttribute("aria-label", label);
      }
      container.addEventListener("change", clearFeedback);
      button.onclick = async () => {
        const code = container.querySelector("code:not([hidden] *)");
        try {
          await navigator.clipboard.writeText(code.textContent);
          if (code.closest("[hidden]")) return;
          button.dataset.feedback = "Copied";
        } catch {
          if (code.closest("[hidden]")) return;
          const range = document.createRange();
          range.selectNodeContents(code);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          button.dataset.feedback = "Select Copy";
        }
        button.setAttribute("aria-label", button.dataset.feedback);
        clearTimeout(reset);
        reset = setTimeout(clearFeedback, 1800);
      };
    }

    for (const choices of document.querySelectorAll('[role="radiogroup"]')) {
      const show = () => {
        for (const option of choices.querySelectorAll("input[aria-controls]")) {
          const panel = document.getElementById(option.getAttribute("aria-controls"));
          if (panel instanceof SVGElement) panel.setAttribute("aria-hidden", String(!option.checked));
          else panel.hidden = !option.checked;
        }
      };
      choices.onchange = show;
      show();
      addEventListener("pageshow", show);
    }

    // Scrolling through a pinned section steps through its tabs. Picking a tab scrolls to that tab's slice.
    for (const section of document.querySelectorAll("[data-scroll-tabs]")) {
      const options = Array.from(section.querySelectorAll('[role="radiogroup"] input'));
      const columns = Array.from(section.children);
      let target = null;
      function geometry() {
        if (getComputedStyle(columns[0]).position !== "sticky") return null;
        const style = getComputedStyle(section);
        const top = parseFloat(style.paddingTop);
        const area = section.clientHeight - top - parseFloat(style.paddingBottom);
        const travel = area - Math.max(...columns.map(c => c.offsetHeight));
        if (travel <= 0) return null;
        const start = section.getBoundingClientRect().top + top - parseFloat(getComputedStyle(columns[0]).top);
        return { start, travel };
      }
      function sync() {
        const g = geometry();
        if (!g || target !== null) return;
        const progress = Math.min(Math.max(-g.start / g.travel, 0), 1);
        const option = options[Math.min(options.length - 1, Math.floor(progress * options.length))];
        if (option.checked) return;
        option.checked = true;
        option.dispatchEvent(new Event("change", { bubbles: true }));
      }
      section.addEventListener("change", event => {
        if (!event.isTrusted) return;
        const g = geometry();
        if (!g) return;
        const index = options.indexOf(event.target);
        target = scrollY + g.start + (index + 0.5) / options.length * g.travel;
        const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
        scrollTo({ top: target, behavior: smooth ? "smooth" : "auto" });
        const release = () => { target = null; };
        if ("onscrollend" in window && smooth && Math.abs(scrollY - target) > 1) addEventListener("scrollend", release, { once: true });
        else requestAnimationFrame(release);
      });
      addEventListener("scroll", sync, { passive: true });
      addEventListener("resize", sync);
      addEventListener("pageshow", sync);
      sync();
    }

    const toc = document.querySelector(".toc");
    if (toc) {
      const items = Array.from(toc.querySelectorAll("a"));
      const sections = items.map(a => document.querySelector(a.hash));
      function sync() {
        const end = scrollY + innerHeight >= root.scrollHeight - 1;
        const current = end ? items.length - 1 : sections.findLastIndex(s => s.getBoundingClientRect().top < 150);
        items.forEach((a, i) => {
          if (i === current) a.setAttribute("aria-current", "location");
          else a.removeAttribute("aria-current");
        });
      }
      sync();
      addEventListener("scroll", sync, { passive: true });
      addEventListener("resize", sync);
    }
  });
})();
