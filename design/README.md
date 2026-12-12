# Open Design (`/design`)

All brand marks, architecture diagrams, and source design files in this directory are part of **Super & Hyper Open-Source** and are licensed under **CC-BY-SA 4.0** (Creative Commons Attribution-ShareAlike 4.0 International), with the GitHub design language analysis in `DESIGN.md` attributed under the `getdesign.md` license.

## Design Language

`superhypersource` adopts the **GitHub design language** documented in [`DESIGN.md`](./DESIGN.md):

- **Attribution:** `analyzedBy: getdesign.md` | `license: "getdesign.md License — https://getdesign.md/license"`
- **Hairline Grid-Frame Layout:** Flat elevation with 1px hairline dividers (`#191f1b` / `#353d37` on dark, `#e4ebe6` / `#d2d9d4` / `#b6bfb8` on light) and zero drop shadows on cards or cells.
- **Two Themes Over One Skeleton:**
  - **Dark (`:root` default):** Pure black `#000000` canvas, `#0f1511` raised surface, `#1f1f1f` control fill, `#ffffff` / `#f0f6fc` / `#a4aea6` inverse inks, `#5fed83` bright green icons/footer rule, and `#a2daff` links.
  - **Light (`[data-theme="light"]` / `.theme-light`):** White `#ffffff` canvas, `#f2f5f3` soft surface, `#e7ebe9` graph-paper grid lines, `#f0f0f0` control fill, `#000000` / `#1f2328` / `#58635b` inks, `#0d6731` deep green footer rule, and `#0055d5` links.
- **Single Primary Action Color:** GitHub Green (`#08872b`) with white `#ffffff` label (`4.66:1` WCAG 2.2 AA contrast) across both Light and Dark themes. Blue (`#0055d5` / `#a2daff`) is reserved strictly for inline links and chevrons.
- **Typography:** **Mona Sans** for display, headings, body, and buttons (weights `400–550`; headlines stay light/regular `400–480`, never heavier than `600`); **Mona Sans Mono** (fallback: `JetBrains Mono`, `IBM Plex Mono`) for statistics, uppercase eyebrows, labels, legal copy, and code/quotes.
- **Radii & Spacing:** Square `0px` cells/bands/tiers, `4px` kbd chips, `6px` buttons/inputs/selects, `8px` forms/cards, `12px` icon/quote tiles, `24px` nav triggers, `9999px` pills/avatars; 8px-based spacing scale (`4px`, `8px`, `12px`, `16px`, `24px`, `32px`, `64px`, `96px`).

## Assets

- `DESIGN.md` — GitHub design language specification (`analyzedBy: getdesign.md`, `license: "getdesign.md License — https://getdesign.md/license"`).
- `tokens.dtcg.json` — Canonical **W3C DTCG** design token specification for the dual-theme GitHub hairline grid-frame palette, semantic surfaces, text hierarchy, borders, status colors, spacing, radii, flat hairline elevation, motion, and typography (`Mona Sans` + `Mona Sans Mono`).
- `superhypersource-mark.svg` — Primary organization geometric terminal/MCP mark (SVG source).
- `portal-preview.png` — Stitch-generated organization portal & suite showcase UI preview.
- Future `.penpot` source files for org banners and component kits will live alongside SVG exports here.

## Shared Token Pipeline (`@superhypersource/tokens`)

Run the zero-dependency Node generator to validate `tokens.dtcg.json` and compile artifacts into `packages/tokens/dist/`:

```bash
node scripts/build-tokens.mjs
node scripts/build-tokens.mjs --check
node --test scripts/build-tokens.test.mjs
```

Generated outputs (licensed **MIT** for frictionless downstream code adoption):

- `tokens.css` — Canonical `--shs-*` CSS custom properties (plus `-rgb` channel variables for Tailwind opacity utilities), with Dark theme on `:root` and Light theme overrides on `:root[data-theme="light"], :root.theme-light, [data-theme="light"]`.
- `tokens.dtcg.json` — Compiled W3C DTCG JSON artifact.
- `tailwind.preset.js` — Shared Tailwind CSS preset referencing `--shs-*` variables with zero hardcoded hex duplication.
- `aliases/{repostitch,hypergit,super-cli,devstack-box}.css` — Per-product accent layers and backward-compatible CSS variable aliases (`--color-*`, `--hg-*`, `--bg-*`).
- `static/{super-cli,devstack-box}.tokens.css` — Self-contained static CSS bundles for zero-dependency CLI repositories.

## Product Consumption & Alias Contracts

All repositories share the GitHub hairline grid-frame surfaces, typography, and GitHub Green (`#08872b`) primary CTA while preserving each repository's existing CSS variable aliases:

| Repository | Primary Accent | Consumption Model |
| --- | --- | --- |
| `repostitch` | GitHub Green `#08872b` | `@superhypersource/tokens` Tailwind preset + CSS tokens + `--color-*` aliases |
| `hypergit` | GitHub Green `#08872b` | `@superhypersource/tokens` CSS tokens + `--hg-*` aliases |
| `super-cli` | GitHub Green `#08872b` | Synced static CSS (`design/tokens.css`) + `--bg-*` aliases (zero runtime deps) |
| `devstack-box` | GitHub Green `#08872b` | Synced static CSS (`design/tokens.css`, `site/tokens.css`) (zero runtime deps) |

## Licensing Boundaries

- **Design sources (`/design/*.svg`, `/design/*.penpot`, `/design/tokens.dtcg.json`):** CC-BY-SA 4.0.
- **GitHub design language analysis (`/design/DESIGN.md`):** `getdesign.md License — https://getdesign.md/license` (`analyzedBy: getdesign.md`).
- **Generated code artifacts (`packages/tokens/dist/*`, synced `tokens.css` / `tailwind.preset.js`):** MIT.
