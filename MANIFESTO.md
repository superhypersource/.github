# The Super & Hyper Open-Source Manifesto

**Organization:** [`superhypersource`](https://github.com/superhypersource)  
**Version:** 1.0.0

Open source shouldn't stop at source code. **Super & Hyper Open-Source** means every layer of a project—code, design, agent instructions, and engineering methodology—is transparent, forkable, and verifiable from day one.

---

## 1. CLI + MCP-First

Every tool we build treats **the terminal and the agent protocol as first-class citizens**:

- **CLI for humans:** Fast startup, predictable flags, composable UNIX-friendly stdout/stderr, and clean JSON output modes.
- **MCP for agents:** Every core capability is exposed via the Model Context Protocol (`stdio` by default) with strict schemas, zero hidden side effects, and full compliance with the canonical [MCP Mesh Protocol Contract (`MCP_MESH_CONTRACT.md`)](./MCP_MESH_CONTRACT.md) (protocol `2025-03-26`, `tools` and `logging` capabilities, progress/cancellation notifications, and bounded `_meta.mesh` tracing).
- **Single core, dual surface:** Business logic lives in pure, testable modules shared identically by the CLI parser and the MCP server.

## 2. Clean-Room Methodology (`opencode` + REA + Craft Anything)

We build in public and co-architect with Gemini using a disciplined clean-room pipeline:

- **Research (R):** Inspect constraints, specifications, and failure modes before writing code.
- **Engineer (E):** Write minimal, modular, strictly typed implementations with zero duplicated logic.
- **Audit (A):** Verify behavior through automated tests, static checks, and dry-run security scans before any push.
- **Craft Anything Clean-Room:** Every component is engineered from first principles and open specifications—never copied blindly or obfuscated.

## 3. Open Code Licensing (MIT / AGPLv3)

All code in `superhypersource` is published under explicit, OSI-approved open-source licenses:

- **MIT License:** Default for developer libraries, CLIs, SDKs, and MCP tools so builders can adopt and embed freely.
- **AGPLv3:** Reserved for hosted/networked services and collaborative platforms so improvements to deployed services remain open to the community.

Each repository declares its exact code license in its root `LICENSE` file.

## 4. Open Design (`/design` under CC-BY-SA 4.0 & Shared W3C DTCG Tokens)

Visual identity, architecture diagrams, UI specs, design tokens, and icons are source code too:

- Every repository maintains a `/design` directory containing editable open-format assets (**Penpot** `.penpot` files, clean **SVG** sources, and synced design token artifacts).
- **Canonical Design Tokens:** The organization's shared dark-mode obsidian token specification lives at `.github/design/tokens.dtcg.json` in **W3C Design Tokens Community Group (DTCG)** format. It defines canonical `--shs-*` semantic variables for surfaces, text, borders, status colors, spacing, border radii, motion, and typography (`Inter` and `JetBrains Mono`).
- **Product Accent Overrides:** Downstream repositories inherit shared neutral obsidian surfaces and status colors while overriding `--shs-color-accent-*` for their established product accent (`repostitch` violet `#8B5CF6`, `hypergit` cyan `#22d3ee`, `super-cli` emerald `#10b981`, `devstack-box` sky `#38BDF8`). New styles must consume semantic tokens rather than hardcoded hex literals.
- **Licensing Boundary:** Visual design sources and canonical token specifications inside `/design` are licensed under **Creative Commons Attribution-ShareAlike 4.0 International (CC-BY-SA 4.0)**. Generated code artifacts compiled into `@superhypersource/tokens` (CSS custom properties, Tailwind CSS presets, JSON exports, and synced static CSS files) are licensed under **MIT** so both MIT and AGPLv3 repositories can freely bundle or embed them.
- Proprietary-only design binaries are not accepted as canonical sources.

## 5. Agent-Ready Repositories (`AGENTS.md`)

Software is now maintained collaboratively by humans and coding agents:

- Every repository MUST include a root `AGENTS.md` file.
- `AGENTS.md` documents repository layout, build/test commands, coding conventions, architectural seams (such as Phase 2 Rust native boundaries), and security rules.

## 6. Zero Secrets, Always

Security hygiene is non-negotiable:

- **Zero secrets in git:** No API keys, OAuth tokens, private certificates, `.env` files, personal paths, or internal credentials may ever be committed.
- **Pre-push dry-run checks:** Every push is preceded by a secret scan across staged and tracked files.
- **Fail closed:** Local configs and environment variables stay outside version control via strict `.gitignore` rules.

---

*Built in public. Co-architected with Gemini. Open to humans and agents alike.*
