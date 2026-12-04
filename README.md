<p align="center">
  <img src="docs/assets/en/hero-banner.svg" alt="dsh-role-team — Plain-Text AI Specialist Teams for DeepSeek Harness" width="100%" />
</p>

<p align="center">
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#the-compounding-team-flywheel">Philosophy</a> ·
  <a href="#system-architecture">Architecture</a> ·
  <a href="#measured-impact">Benchmarks</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.5">Releases</a>
</p>

> **Stop hiring amnesiac AI temps.**
> Coach domain specialists 1-on-1, store everything they learn in plain Markdown you own, and run multi-role teams natively inside DeepSeek Harness that preserve your KV cache and cut orchestration chatter to zero.

<p align="center">
  <img src="docs/assets/en/workbench.png" alt="dsh-role-team Multi-Column Team Workspace with Shared Team Brief Panel" width="100%" />
</p>

---

## The Paradox of AI Collaboration

Anyone running real, multi-week projects with AI eventually gets trapped between three walls:

1. **Amnesia forces repetition** — Every fresh chat forgets your architecture redlines, review standards, and hard-won debugging lessons.
2. **Single-window bloat degrades quality** — Cramming every discipline's rules into one giant prompt bloats context and triggers cross-domain interference.
3. **Ad-hoc multi-agent frameworks explode in "orchestration tax"** — Split work across agents and a new failure mode emerges: one mid-sprint spec change mutates system prompts and busts every agent's KV cache, while boot greetings, empty task-board polls, and duplicate status messages burn half your turns before real work starts.

**The bottleneck isn't model intelligence—it's missing an engineering substrate that turns lessons into reusable plain-text assets and makes multi-role coordination cache-safe, quiet, and natively embedded in your host.**

---

## The Compounding Team Flywheel

`dsh-role-team` borrows the oldest operating model that actually scales: **decouple coaching from execution**.

Instead of treating every chat as a disposable prompt, you cultivate a permanent roster of plain-text specialists—such as an **Architect**, a **Backend Engineer**, and a **QA Reviewer**:

- **Coach 1-on-1** — Teach standards, redlines, and post-mortem lessons in a dedicated coaching chat. Every change shows a line-by-line Markdown diff with 10-revision rollback.
- **Execute as a team** — Assemble only the seats you need in a native multi-column workspace. When specs change mid-sprint, one Shared Team Brief updates everyone without busting prompt caches.
- **Debrief & compound** — Click straight from any live seat back into Role Coaching (or `@mention` a past team run) to distill new lessons into routing-tagged experience cards—automatically adopted on the next turn.

<p align="center">
  <img src="docs/assets/en/flywheel.svg" alt="The Compounding Team Flywheel and Cache-First Context Layout" width="100%" />
</p>

<p align="center">
  <img src="docs/assets/en/role-library.png" alt="dsh-role-team Role Library and 1-on-1 Coaching Split View" width="100%" />
</p>

---

## System Architecture

`dsh-role-team` does **not** build a parallel agent runtime or black-box database. It embeds directly into **DeepSeek Harness** via Cordis native services—giving every team seat first-class access to your host's models, permissions, shell, browser, and MCP servers while isolating role assets and enforcing cache-safe coordination at the host layer.

<p align="center">
  <img src="docs/assets/en/architecture.svg" alt="System Architecture: How dsh-role-team Embeds Into DeepSeek Harness" width="100%" />
</p>

### How the Embedded Architecture Powers Every Core Feature

| Host Seam in DeepSeek Harness | What `dsh-role-team` Mounts | User-Visible Capability |
|---|---|---|
| **Per-Agent Child Cordis Fibers** | Every live seat & coaching session mounts its tools, hooks, prompt sections, and skill providers inside an isolated child fiber of `agent.ctx` (disposed cleanly on unload, reattached automatically on reload). | **Hot-reload safe upgrades** (`v0.4.5`): upgrade plugins in place and keep chatting in open team/coaching sessions with zero closed-domain errors or duplicate notices. |
| **Scoped `skills` Registry + Local FS** | Stores UTF-8 Markdown under `~/.dsh-role-team/roles/` (`role.md` + `memories/*.md`) with atomic locks & 10 snapshots; exposes `on_demand` memories as seat-scoped `role-exp-*` skills. | **Layered Plain-Text Memory**: seats read task inputs first and selectively pull only matching cards (`12.7%` loaded, `87.3%` noise skipped, `0%` cross-domain leakage). |
| **`systemPrompt` Stack + `agent/pre-step`** | Freezes static role identity and collaboration contracts in the system prefix; appends **Shared Team Brief** & **Leader Policy** changes as incremental user-message suffixes with a partial-compaction guard. | **Cache-First Sync**: mid-sprint spec changes keep **93.3%–94.1% KV cache hit rate** (`+5.42` to `+8.04 pp` vs prefix mutation) and never duplicate after unrelated compactions. |
| **Native Subagent Tree + Tool Interceptors** | Short-circuits seat admission (`0` LLM calls), enforces delegation-first priority with shared host workspace/MCP transparency, filters soft-removed seats, and adds single-target `interrupt_agent`. | **Zero-Tax Orchestration**: `0` boot steps, `0` leader idle wakeups, `0` empty task-board polls, single-path auto-settled reporting, and surgical mid-flight redirection. |
| **Hard Storage & Tool Fences** | Blocks cross-session lookup/references, physically separates `~/.dsh-role-team/` from project workspaces, and sandboxes directory-free coaching chats. | **Physical Isolation**: live execution cannot corrupt role definitions or leak unrelated session transcripts across teams. |

### Plain-Text Role Format (100% Git-Friendly)

```markdown
# ~/.dsh-role-team/roles/backend-engineer/role.md
---
id: backend-engineer
name: Backend Engineer
summary: Implements core services, idempotent migrations, and regression tests
---
Read the Shared Team Brief and existing tests first. Enforce DB-backed idempotency on billing endpoints.
```

```markdown
# ~/.dsh-role-team/roles/backend-engineer/memories/idempotency-ledger-lock.md
---
id: idempotency-ledger-lock
title: Persist idempotency keys inside the ledger transaction
when: Implementing payment charges, order writes, or webhook retry handlers
load: on_demand
scope: role_long_term
---
Enforce a unique (merchant_id, idempotency_key) constraint inside the ledger transaction and replay the stored response snapshot on conflict.
```

---

## Measured Impact

Evaluated on live isolated-host runs with deterministic external verifiers and zero Docker dependencies (full ledgers, paired statistics, and multi-issue sprint results in [docs/BENCHMARKS.md](docs/BENCHMARKS.md)):

<p align="center">
  <img src="docs/assets/en/benchmark-bento.svg" alt="dsh-role-team Measured Impact — Experience Gain, Cache Hit Rate, and Overhead Reduction" width="100%" />
</p>

### Honest Guidance: Single Role vs. Multi-Role Team

| Workload | Best Choice | Why |
|---|---|---|
| **Focused single-domain task** (one module, quick bugfix, single doc) | **One trained role** | Faster and cheaper—on our 8-task blind suite, a single trained role also hit `8/8` (`100%`) at `3.5×` lower cost. |
| **Multi-domain or high-conflict work** (distinct redlines, independent sign-offs) | **Multi-role team** | Isolated contexts + selective `12.7%` card recall eliminate cross-domain rule interference. |
| **Evolving long-running projects** (mid-sprint spec changes, parallel tracks) | **Multi-role team + Shared Brief** | Append-only brief sync holds `93.3%–94.1%` cache hit rate across revisions with zero boot or polling tax, and reached `1.19×–1.23×` wall-clock speedup on a live 3-issue Vue 3 parallel sprint (`1.90×` engineer concurrency). |

---

## Quickstart

Requires **DeepSeek Harness `0.2.2-rc.5` (or compatible `0.2.x`)** and **Node.js `24.9+`**.

### Install

Enter `dsh-role-team` in DSH **Plugins** and confirm, or install via CLI:

```sh
dsh plugin --profile web add dsh-role-team
```

<details>
<summary>Offline installation (GitHub Release tarball + SHA-256 verification)</summary>

Download `dsh-role-team-0.4.5.tgz` and `SHA256SUMS.txt` from [v0.4.5 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.5), keep them in a stable directory, and run:

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.4.5.tgz"

# macOS Desktop profile
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.4.5.tgz"
```

</details>

### 3 Steps to Your First Team

1. **Create a specialist** — Open **Role teams → Roles & training**, define a role, and optionally set its default model & permission preset.
2. **Teach one durable lesson** — In the 1-on-1 coaching chat, ask it to remember a recurring project rule and confirm the Markdown diff.
3. **Launch a workspace** — Open **Team workspace**, pick a project directory separate from the role library, assemble your lead and specialists, and start delegating.

---

## Documentation

- **中文文档**: [README.zh-CN.md](README.zh-CN.md)
- **Benchmarks & Ledgers**: [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · [Evaluation Protocol](docs/EVALUATION.md) · [Reproduction Guide](benchmarks/README.md)
- **Architecture & Internals**: [Design Notes](docs/DESIGN-v0.2.0.md) · [Host Runtime & RPC API](docs/HOST-API.md)

## License

[MIT](LICENSE) © 2026 ZhangjiaxinGZS
