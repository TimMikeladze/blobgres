---
name: blobgres
description: The blobgres overview and developer guide.
colors:
  accent: "#6af3bd"
  on-accent: "#031b13"
  selected: "#101d1a"
  paper: "#090b0d"
  ink: "#f3f6f6"
  body: "#adb6b9"
  rule: "#23292a"
  editor: "#101318"
  code: "#e5eaf2"
  workbench: "#2155db"
typography:
  display: { fontFamily: "DM Sans, sans-serif", fontSize: "clamp(42px, 4.9vw, 65px)", fontWeight: 570, lineHeight: 1.06, letterSpacing: "-.04em" }
  headline: { fontFamily: "DM Sans, sans-serif", fontSize: "28px", fontWeight: 600, lineHeight: 1.2, letterSpacing: "-.035em" }
  body: { fontFamily: "DM Sans, sans-serif", fontSize: "15px", fontWeight: 400, lineHeight: 1.55 }
  label: { fontFamily: "DM Sans, sans-serif", fontSize: "14px", fontWeight: 620 }
  code: { fontFamily: "SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace", fontSize: "13px", lineHeight: 1.75 }
rounded: { button: "6px", task: "7px", editor: "9px" }
spacing: { inset: "clamp(24px, 4vw, 54px)", actions: "12px" }
components:
  button-primary: { backgroundColor: "{colors.accent}", textColor: "{colors.on-accent}", typography: "{typography.label}", rounded: "{rounded.button}", padding: "0 17px" }
  button-secondary: { textColor: "{colors.ink}", typography: "{typography.label}", rounded: "{rounded.button}", padding: "0 17px" }
  task-selected: { backgroundColor: "{colors.selected}", textColor: "{colors.accent}", rounded: "{rounded.task}", padding: "12px" }
  editor: { backgroundColor: "{colors.editor}", textColor: "{colors.code}", typography: "{typography.code}", rounded: "{rounded.editor}" }
  database-selected: { textColor: "{colors.workbench}", padding: "9px 11px" }
  guide-link-current: { textColor: "{colors.accent}", padding: "8px" }
---

# blobgres website

## Overview

Keep each task beside its code or query results. Use thin dividers between examples and monospace for customer IDs and code.

## Colors

The overview and developer guide open in dark mode with mint accents. A theme change applies to both pages. Code blocks keep a dark background in either theme.

## Layout

- **Overview** shows the selected deployment as one isometric scene across the hero, with the pitch in its empty corner and the hero call above the app. Everything sits on the same floor, and routes follow its two axes. Mint marks Acme’s database, its objects and its request. Everything else is neutral. Use solid arrows for work done before the reply, dashed arrows for background backups and a slab under databases that share a host. Numbers on the route match four steps under the scene, which explain it in plain words. Name parts by what they do for the reader, such as “blobgres server”, not by internals such as “Bun host”. Narrow screens get a second, shorter scene with larger labels. The hero call uses the dark code background in both themes. Selecting a task reveals its explanation and TypeScript example. At 800px and below, the code moves below the tasks.
- **Guide** pairs setup instructions with commands. At 1100px and below, commands move under the instructions. At 760px and below, the sidebar becomes a scrollable row.

The workbench is a separate design preview. It uses blue accents on a light background.
