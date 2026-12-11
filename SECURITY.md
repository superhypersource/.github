# Security Policy

**Organization:** [`superhypersource`](https://github.com/superhypersource)

This policy applies across all repositories in the `superhypersource` GitHub organization unless a repository defines a more specific `SECURITY.md`.

## Supported Versions

Security fixes are applied to the `main` branch and the latest published minor/major release of each active repository.

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Please report vulnerabilities privately using **GitHub Private Vulnerability Reporting** (Security tab -> *Report a vulnerability*) on the affected repository. Include:

- A clear description of the vulnerability and its potential impact.
- Step-by-step reproduction instructions or a minimal proof of concept.
- Affected repository, branch/commit or package version, and runtime environment.
- Any suggested remediation or patch, if available.

### Response Timelines

- **Acknowledgement:** Within 48 hours of receipt.
- **Triage & Remediation Target:** Within 7 days for critical/high severity issues, and within 30 days for moderate/low severity issues.
- **Disclosure:** Coordinated disclosure via a GitHub Security Advisory once a fix is available.

## Organization Security Standards

In accordance with [MANIFESTO.md](./MANIFESTO.md) (Sections 2 and 6), every `superhypersource` repository enforces:

1. **Zero Secrets in Git:** Automated secret scanning (Gitleaks) runs on every pull request and `main` push. Never commit API keys, OAuth tokens, private keys, `.env` files, or credentials.
2. **Zero Personal Machine Paths:** Automated hygiene checks block committed Windows/macOS/Linux personal user directory paths.
3. **Dependency Hygiene:** Repositories with npm dependencies run `npm audit --omit=optional` in CI and must remain free of critical advisories.
4. **Least-Privilege CI:** All GitHub Actions workflows declare minimal `GITHUB_TOKEN` permissions (`contents: read` by default) and pin third-party actions by version tag or commit SHA.
5. **Fail-Closed `.gitignore`:** Local environment and key material patterns (`.env`, `.env.*`, `*.key`, `*.pem`, `*.p12`, `*.pfx`) are excluded from version control across all repositories.
