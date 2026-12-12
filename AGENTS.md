# AGENTS.md — `superhypersource/.github`

This repository defines the public GitHub organization profile, Manifesto, and shared open-design identity for **superhypersource**.

## Repository Layout

- `profile/README.md` — GitHub organization profile displayed at `https://github.com/superhypersource`.
- `MANIFESTO.md` — Canonical Super & Hyper Open-Source rules (MIT/AGPLv3 code, CC-BY-SA 4.0 `/design`, `AGENTS.md` everywhere, zero secrets).
- `SECURITY.md` — Organization-wide vulnerability reporting policy and Manifesto Section 6 security standards.
- `design/` — Open-format SVG / Penpot brand assets and canonical W3C DTCG tokens (CC-BY-SA 4.0).
- `.github/workflows/` — Organization-wide reusable workflows (`reusable-node-ci-v1.yml`, `reusable-security-hygiene-v1.yml`, `reusable-codeql-v1.yml`, `reusable-release-v1.yml`) plus hub CI, CodeQL, and branch-cleanup workflows.
- `.github/dependabot.yml` — Automated monthly GitHub Actions dependency updates.
- `LICENSE` — Repository licensing (MIT for templates/docs, CC-BY-SA 4.0 for `/design`).

## Verification Commands

```bash
# Validate workflow and Dependabot YAML syntax
ruby -ryaml -e 'Dir.glob(".github/**/*.yml").each { |p| YAML.safe_load(File.read(p), aliases: true); puts "OK: #{p}" }'

# Run Manifesto & secret checks (using sibling super-cli and hypergit checkouts)
node ../super-cli/src/cli.ts doctor --path .
node ../super-cli/src/cli.ts scan --path .
node ../hypergit/dist-cli/cli/hypergit.js secret-check --repo .
```

## Conventions & Guardrails

1. **Zero Secrets:** Never commit tokens, credentials, private URLs, `.env` files, or local machine secrets.
2. **Open Design Only:** Keep all visual assets in `design/` as SVG or `.penpot` source files under CC-BY-SA 4.0.
3. **Consistency:** Any policy change in `MANIFESTO.md` must stay aligned with `profile/README.md` and downstream repo `AGENTS.md` templates.
4. **Least-Privilege Workflows:** Keep `permissions: contents: read` at the workflow level, scope write permissions strictly to the job that needs them, and pass untrusted/input values via `env:` variables instead of inline shell interpolation.
