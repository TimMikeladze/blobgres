---
name: blobgres
description: Landing page for one Postgres database per customer.
colors:
  brand: "#3558f4"
  action: "#3457f1"
  blue: "#537bff"
  mint: "#42d9b0"
  gold: "#ffc046"
  paper: "#fff"
  tint: "#f5f8ff"
  ink: "#10172e"
  body: "#49546a"
  border: "#ccd4e2"
typography:
  display: { fontFamily: "DM Sans, sans-serif", fontSize: "clamp(3rem, 5.75vw, 4.85rem)", fontWeight: 740, lineHeight: 1.04, letterSpacing: "-.04em" }
  headline: { fontFamily: "DM Sans, sans-serif", fontSize: "clamp(2rem, 3.25vw, 2.7rem)", fontWeight: 740, lineHeight: 1.12, letterSpacing: "-.04em" }
  title: { fontFamily: "DM Sans, sans-serif", fontSize: "1.32rem", fontWeight: 740, lineHeight: 1.12, letterSpacing: "-.025em" }
  body: { fontFamily: "DM Sans, sans-serif", fontSize: "1rem", fontWeight: 400, lineHeight: 1.55 }
  label: { fontFamily: "DM Sans, sans-serif", fontSize: ".94rem", fontWeight: 600 }
rounded: { button: ".6rem", option: ".5rem", switch: ".75rem" }
spacing: { steps: "clamp(1.5rem, 4vw, 3.6rem)", actions: ".9rem" }
components:
  button-primary: { backgroundColor: "{colors.action}", textColor: "{colors.paper}", rounded: "{rounded.button}", padding: "0 1.35rem" }
  button-secondary: { textColor: "{colors.ink}", rounded: "{rounded.button}", padding: "0 1.35rem" }
  navigation: { textColor: "{colors.ink}" }
  flow-option: { typography: "{typography.label}", rounded: "{rounded.option}", padding: ".6rem 1.25rem" }
  flow-option-selected: { backgroundColor: "{colors.action}", textColor: "{colors.paper}" }
  example: { textColor: "{colors.ink}", padding: "1.15rem 0" }
---

# blobgres landing page

## Overview

Follow Acme’s order. Each step pairs a pixel drawing with a caption that explains what changes.

## Colors

Label each database by name. Keep Acme blue, Orbit mint and Bloom gold in both themes. Use the same blue for Acme’s copies.

## Layout

Keep the three steps on one tinted background. At 760px and below, stack them with drawings on the left and turn the dashed arrows downward.

## Components

The radio buttons change all three steps together. Use a solid blue fill for the selected example and a separate outline for keyboard focus. With reduced motion, keep the arrows and hide the moving squares.
