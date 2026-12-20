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
