<p align="center">
  <img src="docs/assets/hero-banner.svg" alt="dsh-role-team — Plain-Text AI Specialist Teams for DeepSeek Harness" width="100%" />
</p>

<p align="center">
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#the-compounding-team-flywheel">Philosophy</a> ·
  <a href="#four-architectural-pillars">Architecture</a> ·
  <a href="#measured-impact">Benchmarks</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.4">Releases</a>
</p>

> **Stop hiring amnesiac AI temps.**
> Coach domain specialists 1-on-1, store everything they learn in plain Markdown you own, and run multi-role teams that preserve your prompt cache and cut orchestration chatter to zero.

<p align="center">
  <img src="docs/assets/product-workbench.svg" alt="dsh-role-team Workbench — Multi-Seat Team Workspace, Plain-Text Role Library, Live Diff Coaching, and Cache-Safe Brief Panel" width="100%" />
</p>

---

## The Paradox of AI Collaboration

Anyone running real, multi-week projects with AI eventually gets trapped between two walls:

1. **Amnesia forces repetition** — Every fresh chat forgets your architecture redlines, review standards, and hard-won debugging lessons.
2. **Single-window bloat degrades quality** — Cramming every discipline's rules into one giant prompt bloats context and causes cross-domain interference.
3. **Ad-hoc multi-agent frameworks explode in "orchestration tax"** — Split the work across agents and a new failure mode appears: one mid-project requirement change mutates system prompts and busts every agent's KV cache, while boot greetings, empty task-board polls, and duplicate status messages burn half your turns before real work starts.

**The bottleneck isn't model intelligence—it's missing an engineering substrate that turns lessons into reusable plain-text assets and makes multi-role coordination cache-safe and quiet.**

---

## The Compounding Team Flywheel

`dsh-role-team` borrows the oldest operating model that actually scales: **separate coaching from execution**.

Instead of treating every chat as a disposable prompt, you grow a permanent roster of plain-text specialists—say an **Architect**, a **Backend Engineer**, and a **QA Reviewer**. Before or after a project, you coach each role 1-on-1 with line-by-line Markdown diffs. During execution, you assemble only the roles you need into a native DeepSeek Harness workspace. When requirements shift mid-sprint, one shared brief updates everyone without busting prompt caches. When the project wraps, you click straight from any live seat back into role coaching to capture what the team learned—so your next project starts smarter on turn 1.

<p align="center">
  <img src="docs/assets/architecture-flywheel.svg" alt="The Compounding Team Flywheel and Cache-First Context Layout" width="100%" />
</p>

---

## Four Architectural Pillars

Every feature in `dsh-role-team` serves one of four deliberate design choices:

### 1. Plain-Text Layered Memory & Input-First Selective Recall

Black-box vector databases are hard to audit and routinely retrieve irrelevant noise; stuffing every rule into a system prompt hits a wall as your library grows.

`dsh-role-team` stores every role and lesson as ordinary UTF-8 Markdown under `~/.dsh-role-team/roles/`—editable in the workbench or your editor, reviewable with line-by-line diffs, backed by 10-revision rollback, and trivial to version in Git:

```markdown
# ~/.dsh-role-team/roles/backend/role.md
---
id: backend
name: Backend Engineer
summary: Owns API design, data integrity, and regression verification
---
Prioritize backward compatibility, idempotent mutations, and reproducible tests over clever abstractions.
```

```markdown
# ~/.dsh-role-team/roles/backend/memories/idempotency.md
---
id: idempotency
title: Enforce Idempotency-Key on webhook mutations
---
Require an Idempotency-Key header on state-changing webhook endpoints and cover HTTP 409 replay behavior in tests.
```

At runtime, seats never preload their entire memory library. Only a compact index stays resident; each specialist **reads the current task input first**, then selectively loads only the matching experience cards on demand via `skill`. In blind cross-domain trials, seats skipped **87.3%** of irrelevant cards with **0%** cross-domain leakage.

### 2. Cache-First Append-Only Brief Sync

In typical multi-agent systems, updating shared requirements edits the system prompt—invalidating every active agent's prompt cache prefix and triggering full-context recomputation across the team.

`dsh-role-team` freezes each seat's static system prompt and delivers shared **Team Brief** updates and policy changes as **append-only message suffixes**. Running seats receive the newest revision on their very next step; idle seats synchronize lazily when resumed. A **partial-compaction guard** tracks exact shadowed ranges so unrelated compactions never re-inject duplicate brief copies, while genuinely evicted briefs restore cleanly once.

### 3. First-Principles Zero-Tax Orchestration

We audited real multi-hour production session logs and stripped out every recurring source of multi-agent waste:

- **Zero-LLM silent admission**: Adding seats to a team short-circuits with zero model calls—no boot greetings, no stale completion wakeups.
- **Delegation-first priority with shared host tools**: In `delegate` mode, leaders prioritize assigning specialist work to matching roster roles (explicitly sharing the host workspace, tools, and MCP servers) and step in directly only when no role covers the work or personal execution is explicitly requested.
- **Single-path delivery & quiet chat**: Direct children put final deliverables in their final reply and stop (preventing redundant `send_message(lead)` double-wakeups). Silent host sync notices stay auditable in **Trace** and the **Team Panel** instead of cluttering the **Chat** stream.
- **Surgical runtime controls**: Interrupt a single off-track descendant without stopping the whole team (`interrupt_agent`), soft-remove idle seats without waking active ones, and rename teams inline.

### 4. Native Host Symbiosis & Physical Isolation

`dsh-role-team` does not trap you in a parallel agent runtime. Every seat is a first-class **DeepSeek Harness** native session inheriting your host's models, permissions, shell, browser, and MCP servers—while physically fencing the role library (`~/.dsh-role-team/roles/`) away from project workspaces so agent execution cannot corrupt role definitions or cross-read unrelated sessions.

---

## Measured Impact

Evaluated on live isolated-host runs with deterministic external verifiers (full methodology, paired statistics, and raw ledgers in [docs/BENCHMARKS.md](docs/BENCHMARKS.md)):

<p align="center">
  <img src="docs/assets/benchmark-bento.svg" alt="dsh-role-team v0.4.3 Measured Impact — Experience Gain, Cache Hit Rate, and Overhead Reduction" width="100%" />
</p>

### Honest Guidance: Single Role vs. Multi-Role Team

| Workload | Best Choice | Why |
|---|---|---|
| **Focused single-domain task** (one module, quick investigation, single doc) | **One trained role** | Faster and cheaper—in our 8-task blind suite, a single trained role also hit `8/8` (`100%`) at `3.5×` lower cost. |
| **Multi-domain or high-conflict work** (distinct specialist redlines, privacy/review boundaries) | **Multi-role team** | Isolated contexts + selective `12.7%` card recall eliminate cross-domain rule interference. |
| **Evolving long-running projects** (mid-sprint requirement changes, parallel workstreams) | **Multi-role team + Shared Brief** | Append-only brief sync keeps `93%+` prompt cache hit rate across revisions with zero boot or polling tax. |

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

Download `dsh-role-team-0.4.4.tgz` and `SHA256SUMS.txt` from [v0.4.4 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.4), keep them in a stable directory, and run:

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.4.4.tgz"

# macOS Desktop profile
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.4.4.tgz"
```

</details>

### 3 Steps to Your First Team

1. **Create a specialist** — Open **Role teams → Roles & training**, define a role, and optionally set its default model & permission preset.
2. **Teach one durable lesson** — In the 1-on-1 coaching chat, ask it to remember a recurring project rule and confirm the Markdown diff.
3. **Launch a workspace** — Open **Team workspace**, choose a project directory separate from the role library, assemble your lead and specialists, and start delegating.

---

## Documentation

- **中文文档**: [README.zh-CN.md](README.zh-CN.md)
- **Benchmarks & Ledgers**: [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · [Evaluation Protocol](docs/EVALUATION.md) · [Reproduction Guide](benchmarks/README.md)
- **Architecture & Internals**: [Design Notes](docs/DESIGN-v0.2.0.md) · [Host Runtime & RPC API](docs/HOST-API.md)

## License

[MIT](LICENSE) © 2026 ZhangjiaxinGZS
