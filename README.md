<div align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>Turn single-window AI chat into a trainable team of specialists organized the way real projects work.</strong></p>
  <p>
    <strong>English</strong> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/blob/main/README.zh-CN.md">简体中文</a> ·
    <a href="#what-you-get">Capabilities</a> ·
    <a href="#how-it-works">How It Works</a> ·
    <a href="#does-it-actually-pay-off">Benchmarks</a> ·
    <a href="#how-it-compares">Comparison</a> ·
    <a href="#install-in-1-minute">Install</a> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions">Discussions</a> ·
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

When you use AI on real multi-step projects, the friction rarely comes from raw model intelligence—it comes from three recurring headaches:

- **Your standards don't stick**: lessons learned in one project vanish the moment you open the next.
- **One thread can't hold every role**: product, architecture, coding, and review rules collide until context bloats and slows down.
- **Scaling out loses control**: juggling separate tabs hides progress, and a single mid-project scope change derails everyone while burning tokens.

**`dsh-role-team`** is a native team workbench plugin for **DeepSeek Harness**. You coach reusable specialist roles 1-on-1 through ordinary conversation, then arrange them into a flat squad or multi-layer organization inside one live multi-column view—**no hand-written config files, no vector databases, and all experience stored locally as plain Markdown.**

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/workbench.png" alt="dsh-role-team multi-column team workbench showing layered specialists working in parallel" width="100%" />
</p>

---

## What You Get

Everything `dsh-role-team` brings to DeepSeek Harness, in 10 seconds:

1. **Coach specialists in chat—you control what sticks** — Teach standards through plain 1-on-1 conversation instead of editing prompt files. Every update displays a line-by-line diff for your approval, with 1-click rollback across the last 10 versions and zero silent background writes.
2. **Build anything from a 2-person squad to a multi-layer org** — Arrange flat groups for small jobs or 3- and 4-layer department trees visually for complex work, with live reparenting, leader handoff, and undo. Departments stay cleanly encapsulated: each seat talks only to its direct manager, direct reports, and same-team peers—preventing cross-department misrouting.
3. **Independent sessions per seat, right model per role** — Every member runs in its own full native session with isolated context. Pair architects and reviewers with strong reasoning models and implementers with fast coding models. `@mention` any member directly or interrupt a single off-track seat without stopping anyone else.
4. **Layered Team Charter & Scoped Briefs** — Put team-wide goals and boundaries in the **Team Charter** and department-specific directives in each manager's **Scoped Brief**. Mid-project edits sync incrementally to active seats without breaking prompt caching.
5. **On-demand temporary seats, promoted only if useful** — Need an extra hand mid-flight? Ask the Lead to add a blank **Temp** seat that never clutters your role library. If it proves valuable, click **Save as a library role** to promote it in place with a pre-filled debrief draft.
6. **Task boards, team schedules & seamless coexistence** — Built-in shared task boards, team-scoped schedules, desktop/web multi-column layouts, and mobile support. Existing `0.6.x` teams keep opening normally alongside new multi-layer teams, with 1-click **Copy team lineup** to carry your roster forward cleanly.

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/org-tree.png" alt="dsh-role-team visual multi-layer organization tree editor" width="100%" />
</p>

---

## How It Works

Three steps that mirror how you actually run a team:

### 1. Coach roles through ordinary chat

Create the roles you rely on (Architect, Backend Engineer, Code Reviewer) and talk to each one 1-on-1 like a new hire:

> *"For every payment endpoint, require a database-level idempotency key. Stick to design and API specs—leave code edits to the Backend Engineer."*

The role organizes your feedback into clear responsibilities and scenario-triggered experience cards, showing a readable diff before saving.

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/role-library.png" alt="dsh-role-team role library and 1-on-1 coaching view" width="100%" />
</p>

### 2. Spin up a team and work side by side

Pick a project folder, arrange your roles as a flat group or layered org tree, and give the Lead a real task. Watch every seat progress live in its own column; update the Team Charter or a Scoped Brief once to steer mid-flight, or interrupt a single seat without restarting the team.

### 3. Debrief once, benefit on every future project

Spotted a missed check after delivery? Jump back into that role's coaching chat and say *"Next time X happens, verify Y first."* The lesson lands in its local Markdown profile and activates automatically whenever that scenario returns.

---

## Does It Actually Pay Off?

We tested the plugin end-to-end against real multi-module codebases, enterprise approval workflows, and large rule libraries using external graders.

### Multi-Layer Teams on Large Projects

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/benchmark-multilayer.png" alt="Multi-layer team benchmark chart on Commit0 Jinja comparing pass rate, speed, peer chatter, and leader context load" width="100%" />
</p>

- **Faster completion on large codebases**: On the 25-module, 851-test Jinja benchmark (Codex, 50-minute cap), a **3-layer 13-seat team passed 851/851 in 19.9 minutes**—over **2.5× faster** than a single agent carrying all 13 experience cards (which stalled at 493/851 at the 50-minute cap). On DeepSeek, both **3-layer and 4-layer teams also hit 851/851**.
- **Sharply lower coordination noise and leader load**: With the same 13 seats, **3 layers cut peer chatter by 85%** (17 messages vs. 115 in a flat 2-layer team), finished **36% faster**, and kept the root leader's peak context **9× lighter** (23k vs. 209k for solo). On Cookiecutter (367 tests), both 3- and 4-layer teams passed **367/367** with zero file overwrites; across four enterprise approval workflows, all **4/4** approval gates held while total runtime dropped **22%**.
- **Honest boundaries—when to stay solo**: For quick single-file edits, isolated bug fixes, or static rule lookups, **a single well-coached role is faster and cheaper** (on DeepSeek's 1M context window, solo also reached 851/851 with fewer total tokens, and solo outperformed teams on isolated single-issue fixes). **Reach for a team when work spans multiple modules, specialties, or approval boundaries.**

### Human-Gated Memory & Caching Efficiency

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/benchmark-memory.png" alt="Human-gated memory accuracy, on-demand card savings, and prompt cache hit rate benchmark chart" width="100%" />
</p>

- **Human review stops memory poisoning**: When automatic memory capture dropped the scope of an old workaround, auto-retention failed every ticket (**0/6**) on both tested models, while human-reviewed memory passed **6/6** on both. Reusing a promoted temporary role on new projects likewise jumped from **0/9** (blank seats) to **9/9**.
- **On-demand cards and incremental briefs protect your bill**: Against a 400-card rule library (311k tokens), scoped on-demand teams cut cache-discounted cost by **80%–83%** compared with stuffing all rules into one prompt. Across eight mid-task brief revisions, incremental sync kept prompt cache hit rates at **93.3%–94.1%**, and single-seat interruption saved up to nearly half the cost of restarting a team.

> Want the full raw tables, model settings, failure breakdowns, and reproduction scripts? See the [**Full Benchmark Report (`docs/BENCHMARKS.md`)**](docs/BENCHMARKS.md).

---

## How It Compares

| What Matters Day to Day | Single-Chat AI<br/>*(Claude Code / Cursor)* | Multi-Agent Frameworks<br/>*(CrewAI / AutoGen / OpenClaw)* | **`dsh-role-team`** |
|---|---|---|---|
| **Teaching your standards** | Edit rules files by hand | Write Python / YAML or auto-capture | **Just chat; approve readable diffs** |
| **Who controls memory** | △ Manual files; easy to forget or bloat | △ Auto-written to vector DB; hard to trust | **✓ You decide what sticks; 10-step rollback** |
| **Keeping specialties clean** | ✗ All rules jammed in one context | △ Manual state routing or handoffs | **✓ Independent sessions, department isolation** |
| **Live visibility & steering** | ✗ Single serial thread | ✗ Terminal/script-first | **✓ Multi-column view + single-seat interrupt** |
| **Models & host tools** | ✗ Single vendor or manual switch | △ Separate runtime; re-wire MCP | **✓ Different model per role + native MCP** |

### Why We Deliberately Skip "Automatic Long-Term Memory"

Many multi-agent platforms promise silent background memory capture. In practice, that hits a wall quickly: **LLMs struggle to tell a lasting team standard apart from a one-off workaround.** Once an abandoned assumption slips into memory silently, it begins poisoning future projects weeks later with no obvious trail.

`dsh-role-team` draws a clear line: **you decide *what* deserves to stick; the role handles *how* to organize it.** Ordinary runs never quietly mutate long-term memory. Only when you coach or debrief a role does it draft an update for your approval—and anything outdated is one sentence or one click away from removal.

---

## Install in 1 Minute

`v0.7.0-rc.1` works with **DeepSeek Harness `0.3.x`** (`^0.3.0-0`, verified across `0.3.0-rc.2`–`0.3.0-rc.4`) and Node.js `^24.22.3 || >=26.13.1`. On DSH `0.2.2-rc.5`, stay on the [0.5.4 release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4). Use separate data directories when testing across major DSH series.

Install directly with one command (targeting `--profile web` or `--profile desktop` as needed):

```sh
# Install into your active default profile
dsh plugin add dsh-role-team@0.7.0-rc.1

# Or target Web / Desktop profiles explicitly
dsh plugin --profile web add dsh-role-team@0.7.0-rc.1
dsh plugin --profile desktop add dsh-role-team@0.7.0-rc.1
```

> **Mainland China mirror tip**: If npm downloads are slow, prefix the command with npmmirror:
>
> ```sh
> npm_config_registry=https://registry.npmmirror.com dsh plugin add dsh-role-team@0.7.0-rc.1
> ```

<details>
<summary>Build and test from a local checkout (developers)</summary>

Run this from a local checkout to pack and launch the plugin inside a temporary, isolated loopback Web profile:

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

### Upgrading Existing Teams

- **Zero-disruption coexistence**: Teams created on `0.6.x` continue to open and run alongside new multi-layer teams—no forced migration.
- **One-click lineup migration**: Open any active or archived team's menu and click **Copy team lineup** to clone its formal hierarchy, collaboration style, and per-seat models into a fresh team draft (leaving old briefs, schedules, and temporary seats behind).

**Your first 3 minutes:**
1. Open **Role teams → Roles & training** and create 2 roles (e.g., *Architect* and *Backend Engineer*) with 2 sentences each.
2. Spend 30 seconds telling each one its ground rules, then approve the saved diff.
3. Open **Team workspace**, pick a project folder, add both roles (or sketch a multi-layer tree), and send a real task.

> Want a ready-to-adapt starting point? Browse our [**5-Role Product R&D Starter Pack & 10-Minute Coaching Guide**](https://github.com/ZhangjiaxinGZS/dsh-role-team/tree/main/examples/starter-roles) (Team Lead, PM/UX Architect, MVP Engineer, Red-Team Reviewer, UI Design Engineer; Markdown templates ready to tailor in chat).

### 5 Practical Habits for Great Roles & Layered Teams

1. **Say what the role does *not* own** — Skip 3,000-word prompts. Two sentences on scope plus one clear boundary (*"Review specs only; don't edit code"*) prevents overlap.
2. **Write manager roles around the whole department's mission** — Just like a real company where both Finance and Engineering employ analysts, a superior routes work based on what a department manager owns—not by digging into subordinate rosters. When building multi-layer teams, describe the full domain a middle manager's group delivers instead of reusing a narrow leaf-specialist card.
3. **Coach from real mistakes, retire old rules in one line** — Whenever something slips, say *"Next time, check Y before doing X."* When workflows evolve, say *"Drop the old rule on X; follow Y instead,"* or roll back any of the last 10 versions in one click.
4. **Match models to roles and keep a dedicated skeptic** — Give planners and reviewers strong reasoning models and implementers fast coding models. Tell your reviewer: *"Reject anything missing first-hand evidence"* to prevent polite groupthink.
5. **Trial uncertain roles as Temp seats first** — Ask the Lead for a blank Temp seat whenever you need extra coverage, and only promote it into your permanent library once it earns a spot.

---

## Architecture & Docs

`dsh-role-team` embeds natively inside DeepSeek Harness with **no parallel runtime and no vector database**. Every team seat runs in its own independent root session, all roles and lessons live as Git-friendly plain Markdown under `~/.dsh-role-team/roles/`, and hot plugin upgrades reattach live sessions automatically.

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/architecture.png" alt="dsh-role-team native DeepSeek Harness multi-root session and local Markdown architecture diagram" width="100%" />
</p>

- **简体中文文档**: [README.zh-CN.md](https://github.com/ZhangjiaxinGZS/dsh-role-team/blob/main/README.zh-CN.md)
- **Starter Role Pack & Tutorial**: [5-Role Product R&D Templates & 10-Minute Coaching Guide](https://github.com/ZhangjiaxinGZS/dsh-role-team/tree/main/examples/starter-roles)
- **Benchmarks & Reproduction**: [Full Benchmark Report](docs/BENCHMARKS.md) · [Evaluation Protocol](docs/EVALUATION.md) · [Reproduction Guide](benchmarks/README.md)
- **Design & Internals**: [Architecture Design](docs/DESIGN.md) · [Collaboration Principles & Laws](docs/FEDERATION-IRON-LAWS.md) · [Multi-Layer Collaboration Theory](docs/FEDERATION-COLLABORATION-THEORY.md) · [Temporary Seats Design](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host Runtime & RPC API](docs/HOST-API.md)

---

## Feedback & Release Cadence

Questions, workflow ideas, and role templates are welcome in [GitHub Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions); reproducible bugs and concrete proposals go to [GitHub Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues).

- **Batched releases**: Non-blocking fixes accumulate on `main` and ship together in scheduled updates; only critical regressions trigger an immediate hotfix.
- **Discuss before large PRs**: Bug-fix PRs are always welcome. For new features or structural changes, open an Issue or Discussion first to align on scope.
- **Helpful bug reports**: Include your plugin version, DeepSeek Harness version, OS, profile (`web` / `desktop`), and reproduction steps.

## License

[MIT](LICENSE) © 2026 ZhangjiaxinGZS

*Built on / compatible with DeepSeek Harness; independent community plugin, not officially endorsed by DeepSeek.*
