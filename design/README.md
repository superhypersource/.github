# Open Design (`/design`)

All brand marks, architecture diagrams, and source design files in this directory are part of **Super & Hyper Open-Source** and are licensed under **CC-BY-SA 4.0** (Creative Commons Attribution-ShareAlike 4.0 International).

## Assets

- `tokens.dtcg.json` — Canonical **W3C DTCG** design token specification for the `superhypersource` obsidian dark-mode palette, semantic surfaces, text hierarchy, borders, status colors, spacing, radii, motion, and typography (`Inter` + `JetBrains Mono`).
- `aria-widgets.contract.json` — Canonical zero-dependency WAI-ARIA widget contract for `tabs`, `toggleButton`, and `liveRegion` primitives (WCAG 2.2 SC 4.1.2 & SC 4.1.3).
- `superhypersource-mark.svg` — Primary organization geometric terminal/MCP mark (SVG source).
- `portal-preview.png` — Stitch-generated organization portal & suite showcase UI preview.
- Future `.penpot` source files for org banners and component kits will live alongside SVG exports here.

## Shared Token Pipeline (`@superhypersource/tokens`)

Run the zero-dependency Node generator to validate `tokens.dtcg.json` and compile artifacts into `packages/tokens/dist/`:

```bash
node scripts/build-tokens.mjs
node scripts/build-tokens.mjs --check
node scripts/check-aria-widgets.mjs --check
node --test scripts/build-tokens.test.mjs tests/aria-widgets.test.mjs
```

Generated outputs (licensed **MIT** for frictionless downstream code adoption):

- `tokens.css` — Canonical `--shs-*` CSS custom properties (plus `-rgb` channel variables for Tailwind opacity utilities).
- `tokens.dtcg.json` — Compiled W3C DTCG JSON artifact.
- `tailwind.preset.js` — Shared Tailwind CSS preset referencing `--shs-*` variables with zero hardcoded hex duplication.
- `aliases/{repostitch,hypergit,super-cli,devstack-box}.css` — Per-product accent override layers and backward-compatible CSS variable aliases (`--color-*`, `--hg-*`, `--bg-*`).
- `static/{super-cli,devstack-box}.tokens.css` — Self-contained static CSS bundles for zero-dependency CLI repositories.
- `aria-widgets.contract.json` — Compiled WAI-ARIA contract for tabs, toggle buttons, and live status regions.
- `aria-widgets.js` — Zero-dependency vanilla DOM helper (`globalThis.SHS_ARIA`) synced into `super-cli` and `devstack-box` with `--check` drift verification via `scripts/check-aria-widgets.mjs`.

## Product Accent Overrides

All repositories share the same obsidian neutral surfaces (`#09090B` void, `#0F0F12` base, `#18181B` card, `#202026` elevated) and semantic status colors while preserving each product's primary accent:

| Repository | Primary Accent | Consumption Model |
| --- | --- | --- |
| `repostitch` | Violet `#8B5CF6` | `@superhypersource/tokens` Tailwind preset + CSS tokens + `--color-*` aliases |
| `hypergit` | Cyan `#22d3ee` | `@superhypersource/tokens` CSS tokens + `--hg-*` aliases |
| `super-cli` | Emerald `#10b981` | Synced static CSS (`design/tokens.css`) + `--bg-*` aliases (zero runtime deps) |
| `devstack-box` | Sky `#38BDF8` | Synced static CSS (`design/tokens.css`, `site/tokens.css`) (zero runtime deps) |

## Licensing Boundaries

- **Design sources (`/design/*.svg`, `/design/*.penpot`, `/design/tokens.dtcg.json`):** CC-BY-SA 4.0.
- **Generated code artifacts (`packages/tokens/dist/*`, synced `tokens.css` / `tailwind.preset.js`):** MIT.

