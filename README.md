<div align="center">
  <img src="icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>Plain-text specialist teams and layered long-term memory for DeepSeek Harness.</strong></p>
  <p>
    <strong>English</strong> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#role-coaching">Role Coaching</a> ·
    <a href="#benchmarks">Benchmarks</a> ·
    <a href="#install">Install</a> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.5">v0.4.5</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/en/workbench.png" alt="dsh-role-team multi-column Team Workspace inside DeepSeek Harness" width="100%" />
</p>

`dsh-role-team` separates **1-on-1 role coaching** from **multi-role team execution**. Every specialist role and learned experience lives as ordinary Markdown in `~/.dsh-role-team/roles/`—editable, diffable, Git-friendly, and selectively recalled per seat—while team coordination runs natively inside DeepSeek Harness with frozen prompt prefixes and zero boot/polling overhead.

---

## Architecture

`dsh-role-team` does not run a parallel agent framework or black-box vector store. It mounts directly onto DeepSeek Harness's native Cordis runtime services, so every team seat inherits host models, permissions, tools, and MCP servers transparently.

<p align="center">
  <img src="docs/assets/en/architecture.png" alt="dsh-role-team System Architecture embedded into DeepSeek Harness" width="100%" />
</p>

### Core Mechanisms

- **Per-agent Cordis child fibers (`v0.4.5`)**: Every live seat and coaching session mounts its tools, hooks, prompt sections, and skill providers inside a disposable child fiber of `agent.ctx`. In-place plugin upgrades detach old hooks cleanly, drain state writes before closing storage, and automatically reattach live sessions.
- **Plain-text layered memory**: Roles (`role.md`) and long-term experiences (`memories/*.md`) stay on local disk with atomic file locking and 10-revision snapshots. Seats never preload their full library; they read the task input first and selectively pull only matching `on_demand` cards via seat-scoped `role-exp-*` skills.
- **Cache-first suffix sync**: Static role definitions and collaboration contracts stay frozen in the system prompt prefix. Mid-project **Shared Team Brief** and **Leader Policy** updates append as incremental message suffixes, guarded against duplicate re-injection during partial compactions.
- **Zero-tax native orchestration**: New seats admit with `0` LLM calls (no boot greetings or stale wakeups). Leaders follow delegation-first priority with shared workspace/MCP transparency, direct reports settle automatically on turn completion, and `interrupt_agent` redirects a single off-track descendant without stopping the team.
- **Hard isolation boundaries**: Cross-session lookup and references are blocked at the tool boundary, `~/.dsh-role-team/` is fenced away from project workspaces, and directory-free coaching chats run in isolated sandboxes.

---

## Role Coaching

Coach any specialist 1-on-1 before a project or jump straight back from a live team seat to debrief a completed run. Proposed profile and experience updates render as inline Markdown diffs with 10-revision rollback and take effect automatically on the next turn.

<p align="center">
  <img src="docs/assets/en/role-library.png" alt="dsh-role-team Role Library and 1-on-1 Coaching split view inside DeepSeek Harness" width="100%" />
</p>

```markdown
# ~/.dsh-role-team/roles/backend-engineer/role.md
---
id: backend-engineer
name: Backend Engineer
summary: Implements core services, idempotent migrations, and regression tests
---
Read the Shared Team Brief and existing tests first. Enforce database-backed idempotency on billing endpoints.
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
Enforce a unique (merchant_id, idempotency_key) constraint inside the ledger transaction and replay the committed response snapshot on conflict.
```

---

## Benchmarks

Evaluated on live isolated-host runs with deterministic external verifiers and zero Docker dependencies (`v0.4.3`–`v0.4.4`, `openai-codex:gpt-6.2-astra / high`). Full ledgers, paired statistics, and caveats are documented in [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

| Evaluation | Baseline | `dsh-role-team` | Scope & Caveats |
|---|---|---|---|
| **Layered Experience** (32 blind cross-domain trials) | `0 / 8` strict (`0%`) | **`8 / 8` (`100%`)** · `12.7%` cards loaded · `0/48` leakage | Holm `p = 0.031`. Single trained role also hit `8/8` at `3.5×` lower cost on this suite. |
| **Mid-Project Spec Pivot · C3** (8 brief revisions, 3 waves) | `85.22%` KV cache hit (prefix rewrite) | **`93.26%` (`+8.04 pp`)** · `-58.5%` uncached · `-34.6%` cost | Both arms passed `6/6` wave checks (`v0.4.3`). |
| **Mid-Project Spec Pivot · C4** (8 brief revisions, 3 waves) | `88.67%` KV cache hit (prefix rewrite) | **`94.09%` (`+5.42 pp`)** · `-40.0%` uncached · `-11.2%` cost | Both arms passed `6/6` wave checks (`v0.4.4`). |
| **Zero-Tax Orchestration** (15-cell sweep, 8 team cells) | `11` boot steps · `16–43` board polls | **`0` boot steps · `0` empty polls · `18/18` delegated** | `15/15` `groundedF1 = 1.0`, `13/15` strict (`G2` single & `G5` literal wording). |
| **Vue 3 Open-Source 3-Issue Sprint** (`#11761/#11694/#11854`) | `733.6 s` e2e · `3/3` passed (single) | **`614.2 s` (`1.19×` faster)** · `1.90×` concurrency · `0` board polls | Team passed `2/3` (`#11854` nesting selector `1/2`, P2P `3206/3206`); speed is not equal-quality. |

### Practical Guidance

- **Single-domain task**: Use a single trained role—it is faster and cheaper when all rules fit cleanly in one context.
- **Multi-domain work with distinct redlines**: Use a multi-role team so each specialist loads only its own scoped experiences (`12.7%` avg) without cross-domain interference.
- **Evolving or parallel workstreams**: Use a team with the **Shared Team Brief** so mid-flight requirement updates stay `93–94%` cached with zero boot or polling tax.

---

## Install

Requires **DeepSeek Harness `0.2.2-rc.5` (`0.2.x`)** and **Node.js `24.9+`**.

Enter `dsh-role-team` in DeepSeek Harness **Plugins**, or install via CLI:

```sh
dsh plugin --profile web add dsh-role-team
```

<details>
<summary>Offline installation (GitHub Release tarball + SHA-256 verification)</summary>

Download `dsh-role-team-0.4.5.tgz` and `SHA256SUMS.txt` from [v0.4.5 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.5), then run:

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.4.5.tgz"

# macOS Desktop profile
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.4.5.tgz"
```

</details>

### Quickstart

1. Open **Role teams → Roles & training**, create a specialist role, and optionally set its default model and permission preset.
2. Teach one recurring rule in the 1-on-1 coaching chat and review the inline Markdown diff.
3. Open **Team workspace**, select a project directory separate from the role library, assemble your seats, and delegate.

---

## Documentation

- **中文文档**: [README.zh-CN.md](README.zh-CN.md)
- **Benchmarks**: [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · [Evaluation Protocol](docs/EVALUATION.md) · [Reproduction Guide](benchmarks/README.md)
- **Internals**: [Design Notes](docs/DESIGN-v0.2.0.md) · [Host Runtime & RPC API](docs/HOST-API.md)

## License

[MIT](LICENSE) © 2026 ZhangjiaxinGZS
