(() => {
  const root = document.documentElement;
  const key = "blobgres-theme-" + root.dataset.layout;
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
      let reset;
      button.onclick = async () => {
        const code = button.closest(".editor, .statement").querySelector("code");
        try {
          await navigator.clipboard.writeText(code.textContent);
          button.dataset.feedback = "Copied";
        } catch {
          const range = document.createRange();
          range.selectNodeContents(code);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          button.dataset.feedback = "Select Copy";
        }
        button.setAttribute("aria-label", button.dataset.feedback);
        clearTimeout(reset);
        reset = setTimeout(() => {
          delete button.dataset.feedback;
          button.setAttribute("aria-label", "Copy code");
        }, 1800);
      };
    }

    const choices = document.querySelector(".choices");
    if (choices) {
      const show = () => {
        for (const panel of document.querySelectorAll(".sample")) {
          panel.hidden = panel.id !== choices.querySelector(":checked").value;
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
