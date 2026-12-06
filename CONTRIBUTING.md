# Contributing to `dsh-role-team`

Thank you for your interest in contributing to `dsh-role-team`! Both code and non-code contributions are welcome.

## Prerequisites

- **Node.js `>= 24.9.0`**
- **npm** (use `npm ci` to match `package-lock.json`)
- **DeepSeek Harness `0.2.2-rc.5` (or compatible `0.2.x`)** if you want to verify changes interactively in Web or Desktop profiles

## Local Development Setup

```sh
git clone https://github.com/ZhangjiaxinGZS/dsh-role-team.git
cd dsh-role-team
npm ci
```

### Repository Layout

- `src/host/` — Cordis host service (`RoleTeamService`), plain-text `RoleStore`, `TeamRuntime`, coaching runtime, isolation guards, and seat reset logic
- `src/client/` — React client UI, slot registrations (`registration.tsx`), role library, and multi-column team workbench
- `src/shared/` — Shared Zod schemas, `TYPERT_REMOTE` descriptors, Markdown diffing, brief budgeting, and memory layering helpers
- `locales/` — UI translation catalogs (`en-US.json`, `zh-CN.json`)
- `test/` — Vitest unit, runtime integration, client UI, and bundle manifest tests
- `benchmarks/` — Reproducible evaluation harnesses and result reports (excluded from the published npm tarball)

### Standard Validation Commands

Run these checks before opening a pull request:

```sh
npm run typecheck   # TypeScript check across host, client, shared, and tests
npm run build       # Build dist/ (host, shared, remote, client) + .d.ts declarations
npm test            # Run full Vitest suite (pretest builds dist/ first)
npm pack --dry-run  # Inspect files included in the published npm tarball
```

## Engineering Guidelines

- **Keep changes host-agnostic and non-invasive**: Never require edits to DeepSeek Harness core source files.
- **Flat JSON Schemas for model tools**: Any tool exposed to agents must use flat JSON Schema (`type: "object"` with primitive/array properties; avoid `anyOf`, `oneOf`, `nullable`, or Zod `~standard` metadata) so Native Tool Calling, PTC, and all model adapters remain compatible.
- **Preserve static prompt prefixes**: Avoid injecting per-turn or mutable state into the system prompt prefix; use append-only message suffixes with compaction/reset awareness so KV caching stays intact.
- **Locale key parity**: Every UI string added to `locales/en-US.json` must have a matching key in `locales/zh-CN.json` (and vice versa).
- **Scoped Cordis fibers**: Per-agent hooks, tools, and skill providers must mount inside the disposable child fiber created by `TeamRuntime` so in-place plugin hot-reloads detach cleanly.
- **Test coverage**: Add or update Vitest tests under `test/` for behavioral changes in host runtime, isolation, memory layering, or client UI.

## Pull Request & Commit Conventions

- Keep PRs focused on a single feature, bug fix, or documentation improvement.
- Use clear, descriptive commit messages (Conventional Commits such as `feat(host): ...`, `fix(client): ...`, `docs: ...` are encouraged).
- Add a brief user-facing entry under `[Unreleased]` in `CHANGELOG.md` for notable changes.
- Verify `npm run typecheck`, `npm run build`, and `npm test` all pass locally.
- For UI changes, attach before/after screenshots or a short capture in the PR description.

## Release Process (Maintainers)

1. Update `version` in `package.json` and `package-lock.json`, and move `[Unreleased]` notes into a dated section in `CHANGELOG.md`.
2. Run `npm run typecheck`, `npm run build`, and `npm test`.
3. Tag the release commit as `vX.Y.Z` matching `package.json#version` and push the tag; `.github/workflows/release.yml` verifies tests, packs the `.tgz` archive with `SHA256SUMS.txt`, creates the GitHub Release, and publishes to npm with provenance when `NPM_TOKEN` is configured.

## Non-Code Contributions Welcome

You do not need to write TypeScript to make a high-impact contribution:

- **Starter role & memory templates**: Share practical `role.md` and `memories/*.md` setups (e.g., code review, research synthesis, documentation, incident triage) with concrete `when` triggers.
- **Translations & copy polish**: Improve English/Chinese phrasing in `locales/` and docs, or help expand support for additional DSH locales.
- **Evaluation scenarios & reproductions**: Propose realistic multi-role tasks, edge cases, or independent benchmark reproductions under `benchmarks/`.
- **Detailed bug reports**: Reproducible issue reports with DSH version, plugin version, and Trajectory/console output help us harden real-world workflows quickly.
