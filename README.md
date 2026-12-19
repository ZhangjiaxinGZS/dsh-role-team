<div align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>Train AI specialists like real teammates: coach them in chat, then run projects together in DeepSeek Harness.</strong></p>
  <p>
    <strong>English</strong> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/blob/main/README.zh-CN.md">简体中文</a> ·
    <a href="#how-it-feels-to-use">How It Works</a> ·
    <a href="#how-it-compares">Comparison</a> ·
    <a href="#does-it-actually-pay-off">Benchmarks</a> ·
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
    <!-- Uncomment after awesome-dsh-plugin PR is merged:
    <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin" /></a>
    -->
  </p>
</div>

<br />

If you use AI for real multi-step projects, these three frustrations probably sound familiar:

- **Re-explaining your rules every session**: standards and hard-won lessons vanish the moment you start a new project.
- **Everything jammed into one chat**: product, architecture, coding, and QA rules collide and bleed into each other.
- **No visibility or control when scaling up**: running multiple tabs gets messy fast, and changing scope mid-flight derails everyone while burning tokens.

**`dsh-role-team`** is a native team plugin for **DeepSeek Harness**. You coach reusable specialist roles 1-on-1 through plain conversation, then bring them into a live multi-column workbench to divide and parallelize real work—**no hand-written config files, no vector databases, and a team that genuinely improves with every project.**

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/workbench.png" alt="dsh-role-team multi-column team workbench in DeepSeek Harness" width="100%" />
</p>

---

## How It Feels to Use

The workflow mirrors how you actually work with people—just three steps:

### 1. Coach specialists through ordinary chat

Create the roles you need (Architect, Backend Engineer, Code Reviewer) and talk to each one 1-on-1 like a new hire:

> *"For every payment endpoint, require a database-level idempotency key. Stick to design and API specs—leave code edits to the Backend Engineer."*

**Each role decides how to organize and recall its own lessons.** Every update shows a clear line-by-line diff for you to approve, with 1-click rollback across the last 10 versions.

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/role-library.png" alt="dsh-role-team role library and 1-on-1 coaching view in DeepSeek Harness" width="100%" />
</p>

### 2. Spin up a federated team and work side by side

- **See everyone live in one view**: watch the Lead delegate and each specialist execute in real time, each running in its own independent root session (`federated-roots-v1`).
- **Match models to roles**: pair strategists and reviewers with strong reasoning models, and implementers with fast coding models.
- **Shape flat or multi-layer org trees**: build 2-layer squads or arbitrary-depth organizations visually, with hot reparenting, leader handoff, and undo.
- **Steer one without stopping all**: `@mention` any member directly, or **interrupt a single seat** that drifted off track while everyone else keeps moving.
- **Coordinate scope cleanly**: keep team-wide rules in the **Team Charter** and department-level directives in each manager's **Scoped Brief**, synced through cache-friendly suffixes without rewriting static prompt prefixes.
- **Add temporary seats on demand, promote only what earns a spot**: ask the Lead mid-project to pull in an existing library specialist or add a blank team-only **Temp** seat (inherits the Lead's model and never clutters your role library). Rename it anytime, or click **Save as a library role** to promote it in place with a pre-filled `@Team` debrief draft ready for you to review and send.

### What's New in `v0.7.0-rc.1`: Federated Multi-Root Architecture

- **Independent root session per seat (`federated-roots-v1`)**: every seat owns a full DSH root session with independent compaction, model binding, permission preset, and direct human chat—no subagent depth ceilings or shared context collapse.
- **One-hop department encapsulation**: each seat only sees its parent, direct reports (plus a 1-bit `canDelegate: boolean` flag), and same-parent peers. The platform never bubbles descendant role titles upward—preventing cross-department misrouting (for example, routing core R&D work to Finance just because Finance also has a Data Analyst). A manager's own role card is its department's public interface.
- **Write-scope overlap ledger & soft `pending_release`**: optional delegation `scopes` surface sibling file overlaps and recently closed delegations (`pending_release`) in scheduling receipts—preventing blind cross-seat overwrites without introducing hard locks.
- **Peer causal isolation (`followup`) & delivery-boundary honesty**: peer messages arriving while a seat is mid-turn queue cleanly to the next turn (`followup`) instead of hijacking an active parent-delegation turn. When a vertical `steer` or turn-extending injection lands after an undelivered tool-free closing draft, the host emits a single silent `team-delivery-boundary` reminder so closing drafts are never silently swallowed.

### 3. Debrief once, benefit on every future project

Spotted a missed edge case or bad habit? Jump back into that role's coaching chat and say *"Next time X happens, check Y first."* The lesson sticks automatically for the next project.

---

## How It Compares

A quick, 5-second look at how `dsh-role-team` differs from the tools you already know:

| What Matters Day to Day | Single-Chat AI<br/>*(Claude Code / Cursor)* | Multi-Agent Frameworks<br/>*(CrewAI / AutoGen / OpenClaw)* | **`dsh-role-team`** |
|---|---|---|---|
| **Teaching your standards** | Edit rules files by hand | Write Python / YAML or auto-capture | **Just chat; review readable diffs** |
| **Who controls memory** | △ Manual files; easy to forget or bloat | △ Auto-written to vector DB; hard to trust | **✓ Human decides what sticks; 10-step rollback** |
| **Preventing rule mix-ups** | ✗ All rules in one context | △ Manual isolation or handoffs | **✓ Each seat sees only its own lessons** |
| **Live visibility & steering** | ✗ Single serial thread | ✗ Terminal/script-first | **✓ Multi-column view + single-seat interrupt** |
| **Models & host tools** | ✗ Single vendor or manual switch | △ Separate runtime; re-wire MCP | **✓ Different model per role + native MCP** |

> In short: for quick single-domain edits, a single chat window is plenty. When you want **reusable specialists you can visibly coordinate, steer, and improve over time**, `dsh-role-team` removes the setup and babysitting overhead.

### Why We Deliberately Skip "Automatic Long-Term Memory"

Many multi-agent platforms promise silent, automatic long-term memory in the background. In real projects, that quickly hits a hard wall: **LLMs are poor judges of what deserves to be remembered and what was just temporary noise.** A one-off workaround, an exploratory assumption, or an abandoned prototype quietly sneaks into the memory store—and two weeks later starts poisoning new work with no clear way to trace why.

**Finding that sweet spot isn't something to leave to the model—it belongs in human hands.**

That is why `dsh-role-team` takes a deliberate middle path:
- **No silent background writes**: ordinary project runs never quietly mutate a role's long-term rules behind your back.
- **You decide *what* sticks; the role handles *how* to organize it**: only when you coach or debrief a role does it draft and save the lesson, showing you a readable diff to approve—and letting you retire or roll back any rule in one click.

---

## Does It Actually Pay Off?

### `v0.7.0-rc.1` Federated Multi-Layer Benchmark Highlights

Evaluated end-to-end with external dual-judge scoring and frozen harness artifacts:

- **Commit0 Jinja (25 modules, 851 tests, 50m wall / 200M token guard):**
  - **Codex (`gpt-6.1-terra / medium`, 5 arms):** 3-layer team **C** passed **851/851** in **19.9m** (`31.57M` raw / `4.50M` weighted, root peak `23.0k`). 2-layer flat team **B** also passed **851/851**, but 12 flat peers generated **115** peer messages (6.8× of C's 17), stretching wall time to **31.0m** (`36.23M` / `4.91M`). 4-layer team **D** used the lowest tokens (`31.16M` / `4.37M`, all 3 L3 specialists wrote code with 0 multi-writer) but stopped at **805/851** on the 50m wall cap (compounded by ~36m of harness serial `check_suite` timeout interference alongside 4-layer relay hops). Solo + 13 experience cards (**S1**) stopped at **493/851** at 50m (`41.25M` raw, peak `209.0k`); bare solo (**S0**) scored **0/851** official (`pytest` 180s timeout from a lexer infinite loop; 35/851 across the 21 non-hanging clusters).
  - **DeepSeek (`deepseek-flash / high`, 4 arms, 1M context window):** 3-layer **C-clean** (**851/851**, `31.1m`, `29.58M` weighted) and 4-layer **D** (**851/851**, `32.4m`, `27.00M` weighted, root peak `38.4k`) both finished cleanly; 2-layer flat **B** hit the 200M token cap at **848/851** (66 peer messages). Solo + 13 cards (**S1**) also reached **851/851** (`34.1m`, `10.43M` weighted, peak `696.4k`) thanks to DeepSeek's 1M context window—still slower than C/D with 18× D's root peak.
- **Commit0 Cookiecutter (367 tests, Codex `gpt-6.1-terra / medium`):** Both 3-layer **C** (`591.7s`, `1.14M` weighted) and 4-layer **D** (`550.2s`, `1.33M` weighted) passed **367/367** dual-judge (`0` diff, `0` multi-writer; D exercised 2 live `externalScopeConflict` + `pending_release` coordinations).
- **AutomationBench 1.5 (4 public SOP tasks, 3-layer C, Codex `gpt-6.1-terra / medium`):** `pto` **7/7 (1.00)**, `ack` **20/20 (1.00)**, `finance` **24/29 (0.83)**, `hr` **7/25 (0.28)** (single-run model miss on 16 Google Sheets ID lookups; 0 protocol failures). All **4/4** SOP approval gates held (0 pre-approval or cross-role writes) and total wall time dropped **21.9%** (`1,236.0s → 965.8s`).
- **Live protocol telemetry (across 11 runs):** Swallowed closing drafts **`18 → 0`** (`team-delivery-boundary` fired accurately 10/10 times with 0 false positives on root/silent turns), peer causal isolation **`197/197` (100%)**, silent settlement guard **`189/189` (100%)**, **`0`** dead letters, **`0`** redundant `list_agents` polls, and **`0`** cross-seat file overwrites.

### Earlier Role-Memory & Single-Seat Highlights (`v0.3.2`–`v0.5.1`)

- **Human review.** When automatic capture dropped an old workaround’s scope, human review passed **6/6** and automatic retention **0/6** on both Astra/high and Terra/medium (the same six tickets). With explicit scope, both arms passed 4/4 on Astra.
- **AppWorld.** Across 72 single-session runs (v0.3.2), learned experience (M12) and length-matched generic guidance (G12) passed **9/9 vs 0/9** normal tasks and **5/9 vs 0/9** challenge tasks (three scenarios per test split).
- **400 rule cards (311k tokens).** At discounted cache rates, the v0.5.0 team cost **83% less** than an all-inline solo agent on Astra/high (both 4/4) and **79.7% less** on Terra/medium (team 3/4, solo 4/4). Solo on-demand lookup was fastest and cheapest on both.
- **Reusing a temporary role.** Two routine tasks triggered zero additions. Across three new projects tested three times each, blank seats passed **0/9**, promoted roles **9/9**, reading their card every time. The result covers the whole snapshot, including role instructions.
- **Mid-task changes.** Astra saved **100.66 s** over three rounds by interrupting one seat instead of restarting the team (first round saw 36.7% less time, 48.6% lower cache-discounted cost). On Terra it saved 19 requests but took **140.06 s longer**, including one 178.218 s upstream wait. Separate tests recorded **93.3%–94.1%** cache hits with eight brief revisions per scenario and zero join warmups or empty board polls in eight team runs. Four-wave handoffs passed **3/3 on both v0.5.0 and v0.5.1** within the old length limit.
- **Vue 3 sprint.** Across two runs of the same three issues (v0.4.4 candidate and v0.5.0), solo passed **5/6** and teams **4/6**. Total solo/team elapsed time was **1.07×**. The first v0.5.0 team run hit a transport error. Its replacement and the original solo run both passed 2/3.

Start with one trained role for a bounded task or static lookup. Use a team for parallel work across specialties or multi-module projects, and judge it by what passes. [docs/BENCHMARKS.md](docs/BENCHMARKS.md)

---

## Install in 1 Minute

`0.7.0-rc.1` targets DeepSeek Harness **`0.3.x`** (`^0.3.0-0`, verified across `0.3.0-rc.2`–`0.3.0-rc.4`) with Node.js `^24.22.3 || >=26.13.1`. For DSH `0.3.0-alpha.1`, keep plugin `0.6.0-alpha.1`. For DSH `0.2.2-rc.5`, keep the [0.5.4 release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4). Use separate data directories when testing across major DSH series.

Run these commands from the plugin checkout to load a local archive in a temporary Web profile on loopback:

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

### Upgrading Existing Teams

- **Dual-engine coexistence**: Legacy `subagent` teams created on `0.6.x` remain openable and usable side by side with new `federated-roots-v1` teams—no destructive migration required.
- **One-click lineup migration**: Open any active or archived team's menu and click **Copy team lineup** to clone its formal org hierarchy, collaboration policy, and seat model bindings into a fresh federated team draft (without carrying over stale briefs, schedules, or temporary seats).

**Your first 3 minutes:**
1. Open **Role teams → Roles & training** and create 2 roles (e.g., *Architect* and *Backend Engineer*) with 2 sentences each.
2. Spend 30 seconds telling each one its boundaries and ground rules, then approve the saved profile.
3. Open **Team workspace**, pick a project folder, add both roles (or arrange a multi-layer org tree), and send a real task.

> Want a ready-to-adapt blueprint? Browse our [**5-Role Product R&D Starter Pack & 10-Minute Coaching Guide**](https://github.com/ZhangjiaxinGZS/dsh-role-team/tree/main/examples/starter-roles) (Team Lead, PM/UX Architect, MVP Engineer, Red-Team Reviewer, UI Design Engineer; Chinese walkthrough + Markdown templates).

---

## 6 Habits to Train Great Roles (and Multi-Layer Teams)

Once you're up and running, these habits make a huge difference:

1. **State what the role does *not* own** — Skip 3,000-word prompts. Two sentences on ownership plus one boundary (*"Review specs only; don't edit code"*) stops teammates from stepping on each other.
2. **Author manager roles to cover their subtree's external domain** — Under the one-hop department encapsulation law, a manager's own `title / summary / duty` is the department's public interface to superiors and peers (descendant titles are never bubbled up). Don't reuse a narrow leaf-specialist card for a mid-layer manager; write the manager's card to describe the full business domain its subteam owns.
3. **Teach from real mistakes, one at a time** — Whenever a role slips up, tell it directly: *"Remember: check Y before doing X."* It organizes the note itself; you just skim the diff.
4. **Pair each role with the right model** — Bind strong reasoning models to planners/reviewers and fast coding models to implementers in Role Settings once, then reuse everywhere.
5. **Add a dedicated skeptic & retire old habits cleanly** — Tell your reviewer/QA role: *"Reject anything missing first-hand evidence."* When workflows change, say *"Drop the old rule on X; follow Y instead,"* or roll back any of the last 10 versions in one click.
6. **Trial new roles as Temp seats first** — Not sure a role deserves a permanent slot? Ask the Lead to add a blank Temp seat (the Lead never adds or suggests roles unprompted). If it proves useful, click **Save as a library role** to promote it in place and run the pre-filled debrief to capture only what's worth reusing.

---

## Architecture & Docs

For developers curious about internals: `dsh-role-team` embeds natively inside DeepSeek Harness with no parallel runtime and no vector database. All roles and lessons live as Git-friendly Markdown in `~/.dsh-role-team/roles/`, federated teams run on independent DSH root sessions (`federated-roots-v1`), and hot plugin upgrades reattach live sessions automatically.

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/architecture.png" alt="dsh-role-team native DeepSeek Harness architecture diagram" width="100%" />
</p>

- **简体中文文档**: [README.zh-CN.md](https://github.com/ZhangjiaxinGZS/dsh-role-team/blob/main/README.zh-CN.md)
- **Starter Role Pack & Tutorial**: [5-Role Product R&D Templates & 10-Minute Coaching Guide](https://github.com/ZhangjiaxinGZS/dsh-role-team/tree/main/examples/starter-roles)
- **Benchmarks & Reproduction**: [Full Benchmark Report](docs/BENCHMARKS.md) · [Evaluation Protocol](docs/EVALUATION.md) · [Reproduction Guide](benchmarks/README.md)
- **Federation Design & Theory**: [Architecture Design](docs/DESIGN.md) · [Federation Iron Laws](docs/FEDERATION-IRON-LAWS.md) · [Collaboration Theory](docs/FEDERATION-COLLABORATION-THEORY.md)
- **Additional References**: [Temporary Seats Design](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host Runtime & RPC API](docs/HOST-API.md)

---

## Feedback & Release Cadence

Questions, workflow ideas, and role card sharing are welcome in [GitHub Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions); reproducible bugs and concrete feature proposals go to [GitHub Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues).

- **Batched releases, no frequent nag prompts**: Non-blocking fixes and small improvements accumulate on `main` and ship together in scheduled patch/minor releases rather than cutting a new release for every tiny fix. Only critical regressions (install failure, crashes, or data loss) trigger an immediate hotfix.
- **Discuss before large PRs**: Bug-fix PRs are always welcome. For new features or architectural changes, please open an Issue or Discussion first to align on scope and avoid wasted effort.
- **Helpful bug reports**: Please include your `dsh-role-team` version, DeepSeek Harness version, OS, installation profile (`web` / `desktop`), and reproduction steps (logs or screenshots help a lot).

## License

[MIT](LICENSE) © 2026 ZhangjiaxinGZS

*Built on / compatible with DeepSeek Harness; independent community plugin, not officially endorsed by DeepSeek.*
