<div align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>Federated multi-root agent organizations and human-gated Markdown memory, embedded natively in DeepSeek Harness.</strong></p>
  <p>
    <strong>English</strong> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/blob/main/README.zh-CN.md">简体中文</a> ·
    <a href="#design-philosophy">Philosophy</a> ·
    <a href="#architecture--7-core-runtime-mechanisms">Architecture</a> ·
    <a href="#benchmarks--honest-scope">Benchmarks</a> ·
    <a href="#architectural-comparison">Comparison</a> ·
    <a href="#quick-start--upgrade">Quick Start</a> ·
    <a href="#deep-dives-formal-theory--docs">Docs</a> ·
    <span>v0.7.0-rc.1</span>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/dsh-role-team"><img src="https://img.shields.io/npm/v/dsh-role-team?style=flat-square&amp;color=4b6fff" alt="npm version" /></a>
    <img src="https://img.shields.io/badge/DSH-0.3.x-4D6BFE?style=flat-square" alt="DeepSeek Harness compatibility" />
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/stargazers"><img src="https://img.shields.io/github/stars/ZhangjiaxinGZS/dsh-role-team?style=flat-square" alt="GitHub stars" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/ZhangjiaxinGZS/dsh-role-team?style=flat-square" alt="MIT License" /></a>
    <a href="https://dshfind.com/en/plugins/ZhangjiaxinGZS/dsh-role-team?ref=badge"><img src="https://dshfind.com/api/badge/ZhangjiaxinGZS/dsh-role-team?lang=en" alt="Listed on dshfind" /></a>
  </p>
</div>

<br />

**`dsh-role-team`** is a local-first multi-agent runtime and role-governance plugin for **DeepSeek Harness (`0.3.x`)**. It runs every specialist in an isolated native root session, enforces strict 1-hop organizational boundaries in a host-managed control plane, and compiles human-reviewed domain lessons into Git-friendly Markdown—zero parallel runtimes, zero vector databases, zero silent memory drift.

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/workbench.png" alt="dsh-role-team multi-column federated workbench" width="100%" />
</p>

---

## Design Philosophy

1. **Compounding institutional memory & cognitive independence—not single-prompt alchemy**
   Stuffing every skill and trajectory into one window triggers quadratic `½T²` reread cost, tool/rule attention dilution (cf. RAG-MCP `13.6%`), and self-confirmation bias. Isolating specialists lets verified standards compound across projects while physically separating implementers from reviewers.
2. **Local plain-text Markdown + human Diff gate—deliberately zero vector DB**
   Every role lives under `~/.dsh-role-team/roles/` as three plain files: `role.md` (pinned static identity prefix), `memories/*.md` (scenario-triggered cards loaded on demand), and `snapshots/` (10-version rollback). Execution turns **never** silently mutate long-term memory—humans decide *what* survives; the model drafts clean line-by-line diffs.
3. **Federated multi-root runtime (`federated-roots-v1`)**
   Organizational topology is strictly decoupled from session lifecycle. Each seat executes in a peer-equal native DSH root session with full MCP/tool access: inspect all columns live, `@mention` any seat, mix reasoning and fast coding models per role, drag-reparent or hand off leadership mid-flight, interrupt or rotate a single seat without tearing down the team, and promote ad-hoc temporary seats in place.

```text
~/.dsh-role-team/roles/<role-id>/
├── role.md            # Pinned static prefix: role contract, boundaries, default model & effort
├── memories/*.md      # Scenario-triggered cards: lightweight catalog only, loaded on demand via skill
└── snapshots/         # Automatic read-only snapshots: human-approved diffs with 10-version rollback
```

---

## Architecture & 7 Core Runtime Mechanisms

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/architecture.png" alt="dsh-role-team federated multi-root runtime architecture" width="100%" />
</p>

1. **1-Hop Department Encapsulation** — `P(v) = {duty, canDelegate}`
   Descendant titles and skills never bubble upward. Superiors route solely on a direct manager's outward contract plus a 1-bit delegation fact—preventing cross-department misrouting at 3–4 layers and cutting root leader peak context **9×–18×**.
2. **Optimistic Shared-Workspace Concurrency (Tri-State Scope Ledger)** — `{Unknown ≠ Unowned, Claimed, Released}`
   Write-scope claims ride inline on delegation and brief paths with deadlock-free soft overlap alerts. Four failure modes (disconnect, error, seat rotation, dismissal) auto-release scopes and escalate immediately. No Git worktree lock-in—works identically for codebases and non-code approval SOPs.
3. **Decoupled Fan-In & Scale-Aware Straggler Guard** — `W(k, d₁) = clamp(min(180s/k, 2×d₁), 30s, 180s)`
   Standard barrier edges settle in a single merged wakeup; explicit independent edges (`independent: true`) bypass the barrier directly (**75%** faster fast-batch delivery). Unexpected stragglers trigger one scale-adaptive early wake with backoff. Dispatch receipts include direct-report workload inline for **0 roster polling**.
4. **Turn & Causal Isolation + Delivery Honesty** — `sibling → followup · vertical → steer`
   Peer questions and handoffs targeting a busy seat queue to the next turn (`followup`); only vertical control flow interrupts mid-turn (`steer`). When undelivered closing text is extended, the host issues an honest delivery-boundary notice instead of concatenating superseded drafts—dropping swallowed closing reports from **18 → 0**.
5. **Static Prefix Pinning + 1-Hop Two-Level Briefs** — `Vis(Charter) = L1 ∪ L2 · Vis(Brief) = 1-hop`
   Team Charter is visible strictly to `L1+L2`; Group Briefs propagate strictly 1 hop (`manager + direct reports`). Persist-before-dispatch eliminates read races, and append-only suffix sync holds KV cache hit rates at **93%–94%** across 8 consecutive brief rewrites.
6. **Control-Plane Compaction Immunity + Dual-Track Card Recovery** — `SeatState = ControlPlane ⊕ WorkingMemory`
   Org topology, open edges, and write scopes persist outside model context and rebuild losslessly after compaction. Evicted experience cards recover via two tracks: in-turn small cards re-inject inline; cross-turn or oversized cards emit explicit re-read cues, preventing compaction loops.
7. **Same-Generation Prefix Immutability + Zero-Click Live Role Evolution** — `P₀(g) ≡ const + Δ(tail)`
   The initial static prefix `P₀` remains byte-identical (`0`-byte mutation) for the entire session generation, anchored by a static delegation clause resolving default `system > user` precedence. Saving updated role or memory Markdown on disk auto-injects exact tail diffs on the next turn—red-lining stale same-name cards, inlining `≤3K` updates, forcing full re-reads on `14KB` cards, and replaying cleanly from `P₀` after `/compact`.

---

## Live Workbench & Role Library

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/org-tree.png" alt="Visual multi-layer organization tree editor with live reparenting" width="100%" />
</p>

- **Visual Org-Tree & Multi-Column Control**: Switch seamlessly from flat squads to 3- or 4-layer department trees with drag-and-drop reparenting, leader handoff, undo, shared task boards, team schedules, desktop/web multi-column views, and mobile layout (`dshGo v1`).
- **Conversational Role Coaching & Promotion**: Teach domain standards in 1-on-1 chat with line-by-line diff review, title-confirmed card deletion, 10-version snapshots, per-role default models, and mid-project **Temp** seats promotable in place. Need ready-to-adapt templates? Start with the [5-Role Starter Pack & Walkthrough](examples/starter-roles/README.md).

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/role-library.png" alt="Plain-text Markdown role library and 1-on-1 coaching diff review" width="100%" />
</p>

---

## Benchmarks & Honest Scope

All numbers below come from isolated-host runs with deterministic external graders and independent re-judging (`0` cherry-picking), backed by **1,223 / 1,223** passing automated unit tests. Full raw ledgers and failure breakdowns live in [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md).

| Suite / Mechanism | Configuration | Verified Result | Key Engineering Telemetry |
|---|---|---|---|
| **Commit0 Jinja** *(851 tests)* | 3-layer 13-seat (Codex) | **851/851** in **19.9m** | Peer chatter **-85%** (`17` vs `115`); **-23.5%** raw tokens vs trained solo (`493/851` at 50m cap) |
| **Commit0 Jinja** *(851 tests)* | 4-layer 13-seat (DeepSeek) | **851/851** in **32.4m** | Root leader peak context **`38.4k`** vs solo `696.4k` (**1/18** load) |
| **Commit0 Cookiecutter** *(367 tests)* | 4-layer 13-seat (Codex) | **367/367** in **6.61m** | Prefix cache **`93.6%`**, `0` cross-seat conflicts, `0` false straggler wakes |
| **Decoupled Fan-In & Straggler Guard** | Explicit `independent` / unknown slow | **`134.69s → 33.72s`** (**-75.0%**) | Fast-seat wait `107.2s → 0.03s`; unknown 115s slow task wakes once at **`49.10s`** (`-40ms` error, `0` nagging) |
| **Zero-Click Role Evolution** | Live Codex upgrade + `/compact` | **`0/4 → 4/4`** compliance | `0` stale rule carryover; **`83.4%–94.4%`** cache hit; `14KB` tail rule hit via 2nd `skill` read; post-`/compact` **`4/4`** |
| **Memory Governance & Caching** | Diff gate · 400 cards · 8 briefs · SOPs | **`6/6`** vs auto **`0/6`** | 400-card on-demand recall saves **`80%–83%`**; 8 brief rewrites **`93.3%–94.1%`** cache; cross-project reuse **`0/9 → 9/9`**; 4/4 non-code SOPs zero unauthorized writes (**-22%** time) |

**Honest Scope — pick the lightest structure that fits:**
- **Single-file edits, isolated bugs, or static lookups → Stay solo** (faster and cheaper; on 1M-window models without compaction, solo also uses fewer weighted tokens).
- **Independent parallel batches → 2-layer squad** (up to **3.6× faster** with minimal routing overhead).
- **Coupled multi-module engineering → 3-layer org** (best throughput-to-coordination ratio; crushes flat peer storms).
- **Extreme root-leader relief or deep domain partitioning → 4-layer org** (keeps top-level context minimal and scales cleanly across departments).

---

## Architectural Comparison

| Dimension | Single Agent + Skills | Claude Code Agent Teams | Cursor / Gas Town (Worktree) | LangGraph / CrewAI | **`dsh-role-team`** |
|---|---|---|---|---|---|
| **Runtime substrate** | Single thread | Coupled parent/teammate | Separate git worktrees | External Python graph | **Native peer-equal DSH root sessions** |
| **Concurrency guard** | None (serial) | Manual coordination | Hard git branch/worktree split | Custom state locks | **Tri-state ledger + soft overlap alerts** |
| **Non-code SOPs** | ✓ | △ | ✗ *(bound to Git)* | ✓ *(code-defined)* | **✓ Unified code & non-code workflows** |
| **Memory governance** | Manual rules files | Manual / session-local | Manual rules files | Silent vector DB auto-write | **Local Markdown + human Diff gate (10 rev)** |
| **Live role evolution** | Restart or break cache | Restart / manual edit | Restart / manual edit | Redeploy graph | **Zero-click tail delta (0-byte prefix drift)** |
| **Effective org depth** | 1 | 2 *(flat)* | 2 *(flat worktrees)* | Arbitrary *(hand-coded)* | **1 to 4+ layers (1-hop encapsulated)** |

---

## Quick Start & Upgrade

Requires **DeepSeek Harness `0.3.x`** (`^0.3.0-0`, verified across `0.3.0-rc.2`–`0.3.0-rc.4`) and Node.js `^24.22.3 || >=26.13.1`. On DSH `0.2.2-rc.5`, stay on [`v0.5.4`](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4).

```sh
# Install into your active DSH profile
dsh plugin add dsh-role-team@0.7.0-rc.1

# Or target Web / Desktop profiles explicitly
dsh plugin --profile web add dsh-role-team@0.7.0-rc.1
dsh plugin --profile desktop add dsh-role-team@0.7.0-rc.1

# Mainland China registry mirror
npm_config_registry=https://registry.npmmirror.com dsh plugin add dsh-role-team@0.7.0-rc.1
```

<details>
<summary>Build and run from a local checkout (isolated loopback profile)</summary>

```sh
npm ci
npm run build
(
  export DSH_HOME="$(mktemp -d)"
  archive=$(npm pack --ignore-scripts --silent --pack-destination "$DSH_HOME")
  ./node_modules/.bin/dsh plugin --profile web add "$DSH_HOME/$archive" --ignore-scripts
  ./node_modules/.bin/dsh web --host 127.0.0.1 --port 0 --no-open
)
```

</details>

- **Lossless `0.6.x` coexistence & 1-click migration**: Existing `0.6.x` teams continue opening alongside federated multi-layer teams with zero forced migration. Open any team menu and click **Copy team lineup** to clone your formal hierarchy and per-role models into a fresh federated draft.
- **Starter roles**: Ready-to-customize Markdown templates live in [`examples/starter-roles/README.md`](examples/starter-roles/README.md).

---

## Deep Dives, Formal Theory & Docs

- **Engineering Deep-Dive Series (ZH)**: [Part 1 — Roles, Plain-Text Memory & Layered Organizations](docs/articles/01-roles-memory-and-layers.zh-CN.md) · [Part 2 — Runtime Mechanisms Under the Hood](docs/articles/02-runtime-mechanisms-under-the-hood.zh-CN.md)
- **Formal Theory & Laws**: [10 Equations of Multi-Layer Federation](docs/FEDERATION-COLLABORATION-THEORY.md) · [Federation Iron Laws](docs/FEDERATION-IRON-LAWS.md)
- **Architecture & Internals**: [Architecture Design](docs/DESIGN.md) · [Temporary Seats Design](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host Runtime & RPC API](docs/HOST-API.md)
- **Benchmarks & Reproduction**: [Full Benchmark Ledger](docs/BENCHMARKS.md) · [Evaluation Protocol](docs/EVALUATION.md) · [Reproduction Guide](benchmarks/README.md) · [Changelog](CHANGELOG.md)
- **Documentation & Community**: [简体中文 README](https://github.com/ZhangjiaxinGZS/dsh-role-team/blob/main/README.zh-CN.md) · [Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions) · [Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues)

**Release cadence**: Non-blocking fixes batch on `main` for scheduled releases; critical regressions ship immediately. Bug-fix PRs are always welcome—open an Issue or Discussion before large structural changes.

[MIT License](LICENSE) © 2026 ZhangjiaxinGZS · *Independent community plugin built for DeepSeek Harness; not officially endorsed by DeepSeek.*
