# AGENTS.md — `superhypersource/.github`

This repository defines the public GitHub organization profile, Manifesto, and shared open-design identity for **superhypersource**.

## Repository Layout

- `profile/README.md` — GitHub organization profile displayed at `https://github.com/superhypersource`.
- `MANIFESTO.md` — Canonical Super & Hyper Open-Source rules (MIT/AGPLv3 code, CC-BY-SA 4.0 `/design`, `AGENTS.md` everywhere, zero secrets).
- `SECURITY.md` — Organization-wide vulnerability reporting policy and Manifesto Section 6 security standards.
- `.github/workflows/` — Versioned reusable GitHub Actions workflows (`reusable-node-ci-v1.yml`, `reusable-security-hygiene-v1.yml` with secret scanning, personal-path checks, and reusable workflow reference validation) and repo `ci.yml`.
- `design/` — Open-format SVG / Penpot brand assets (CC-BY-SA 4.0).
- `LICENSE` — Repository licensing (MIT for templates/docs, CC-BY-SA 4.0 for `/design`).

## Conventions & Guardrails

1. **Zero Secrets:** Never commit tokens, credentials, private URLs, `.env` files, or local machine secrets.
2. **Open Design Only:** Keep all visual assets in `design/` as SVG or `.penpot` source files under CC-BY-SA 4.0.
3. **Consistency:** Any policy change in `MANIFESTO.md` must stay aligned with `profile/README.md` and downstream repo `AGENTS.md` templates.
