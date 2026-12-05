<div align="center">
  <img src="icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>Train AI specialists like real teammates: coach them in chat, then run projects together in DeepSeek Harness.</strong></p>
  <p>
    <strong>English</strong> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="#how-it-feels-to-use">How It Works</a> ·
    <a href="#how-it-compares">Comparison</a> ·
    <a href="#does-it-actually-pay-off">Benchmarks</a> ·
    <a href="#install-in-1-minute">Install</a> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.0">v0.5.0</a>
  </p>
</div>

<br />

If you use AI for real multi-step projects, these three frustrations probably sound familiar:

- **Re-explaining your rules every session**: standards and hard-won lessons vanish the moment you start a new project.
- **Everything jammed into one chat**: product, architecture, coding, and QA rules collide and bleed into each other.
- **No visibility or control when scaling up**: running multiple tabs gets messy fast, and changing scope mid-flight derails everyone while burning tokens.

**`dsh-role-team`** is a native team plugin for **DeepSeek Harness**. You coach reusable specialist roles 1-on-1 through plain conversation, then bring them into a live multi-column workbench to divide and parallelize real work—**no hand-written config files, no vector databases, and a team that genuinely improves with every project.**

<p align="center">
  <img src="docs/assets/en/workbench.png" alt="dsh-role-team multi-column team workbench in DeepSeek Harness" width="100%" />
</p>

---

## How It Feels to Use

The workflow mirrors how you actually work with people—just three steps:

### 1. Coach specialists through ordinary chat

Create the roles you need (Architect, Backend Engineer, Code Reviewer) and talk to each one 1-on-1 like a new hire:

> *"For every payment endpoint, require a database-level idempotency key. Stick to design and API specs—leave code edits to the Backend Engineer."*

**Each role decides how to organize and recall its own lessons.** Every update shows a clear line-by-line diff for you to approve, with 1-click rollback across the last 10 versions.

<p align="center">
  <img src="docs/assets/en/role-library.png" alt="dsh-role-team role library and 1-on-1 coaching view in DeepSeek Harness" width="100%" />
</p>

### 2. Spin up a team and work side by side

- **See everyone live in one view**: watch the Lead delegate and each specialist execute in real time.
- **Match models to roles**: pair strategists and reviewers with strong reasoning models, and implementers with fast coding models.
- **Steer one without stopping all**: `@mention` any member directly, or **interrupt a single seat** that drifted off track while everyone else keeps moving.
- **Change scope in one place**: update the **Shared Team Brief** on the right once, and every active teammate picks it up cleanly.
- **Add temporary seats on demand, promote only what earns a spot**: ask the Lead mid-project to pull in an existing library specialist or add a blank team-only **Temp** seat (inherits the Lead's model and never clutters your role library). Rename it anytime, or click **Save as a library role** to promote it in place with a pre-filled `@Team` debrief draft ready for you to review and send.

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

All numbers come from real isolated-host benchmarks (`v0.4.3`–`v0.4.5`, `openai-codex:gpt-6.2-astra / high`, zero retries, zero cherry-picking). Full tables and reproduction scripts live in [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

- **`8 / 8` on cross-domain rules (`0 / 8` without lessons) & `79%` cheaper at 311k tokens**
  Each specialist loaded only **`12.7%`** of domain cards on average with **0** mix-ups; at 400 cards (`311k` tokens), scoped teams cut discounted cost by **`79%`** (`4.71×` cheaper) vs cramming everything into one prompt.
- **Human-gated memory vs un-scoped stale auto-memory: `6 / 6` vs `0 / 6`**
  When an outdated workaround sneaks in without scope boundaries, even a top reasoning model fell for the stale rule `6/6` times despite the valid rule being present; human diff gating kept it **`6/6` clean**.
- **Single-seat interrupt saves `36.7%` time & `48.6%` discounted cost**
  Correcting 1 drifted specialist mid-flight left all innocent parallel teammates untouched (**`0` cancellations**) and cut total requests by **`38.8%`** vs restarting the team.
- **`93.3%–94.1%` cache hit across 8 scope changes + `0` warmup/polling tax**
  Incremental Shared Team Brief sync cut uncached input by **`40%–58.5%`** and cost by **`11%–35%`**, with **`0`** warmup turns and **`0`** empty task-board polls.
- **`19%` faster fixing 3 independent Vue 3 bugs in parallel**
  3 specialists finished in **`10.2 min`** vs **`12.2 min`** solo (`1.9×` effective concurrency). Honest caveat: the team missed 1 edge-case test (`2/3` vs solo `3/3`).

**Honest rule of thumb**: Use one trained specialist for clear, single-domain tasks—it's faster and cheaper. Spin up a team for cross-disciplinary work, built-in review, evolving requirements, or parallel tracks.

---

## Install in 1 Minute

Requirements: **DeepSeek Harness `0.2.2-rc.5` (`0.2.x`)** and **Node.js `24.9+`**.

Open **Plugins** in DeepSeek Harness, enter `dsh-role-team`, and confirm—or run:

```sh
dsh plugin --profile web add dsh-role-team
```

<details>
<summary>Offline installation (GitHub Release tarball + SHA-256 verification)</summary>

Download `dsh-role-team-0.5.0.tgz` and `SHA256SUMS.txt` from the [v0.5.0 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.0):

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.5.0.tgz"

# macOS Desktop
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.5.0.tgz"
```

</details>

**Your first 3 minutes:**
1. Open **Role teams → Roles & training** and create 2 roles (e.g., *Architect* and *Backend Engineer*) with 2 sentences each.
2. Spend 30 seconds telling each one its boundaries and ground rules, then approve the saved profile.
3. Open **Team workspace**, pick a project folder, add both roles, and send a real task.

---

## 6 Habits to Train Great Roles

Once you're up and running, these six habits make a huge difference:

1. **State what the role does *not* own** — Skip 3,000-word prompts. Two sentences on ownership plus one boundary (*"Review specs only; don't edit code"*) stops teammates from stepping on each other.
2. **Teach from real mistakes, one at a time** — Whenever a role slips up, tell it directly: *"Remember: check Y before doing X."* It organizes the note itself; you just skim the diff.
3. **Pair each role with the right model** — Bind strong reasoning models to planners/reviewers and fast coding models to implementers in Role Settings once, then reuse everywhere.
4. **Add a dedicated skeptic** — Tell your reviewer/QA role: *"Reject anything missing first-hand evidence."* Healthy pushback prevents polite groupthink.
5. **Retire old habits in one sentence** — When workflows change, say *"Drop the old rule on X; follow Y instead,"* or roll back any of the last 10 versions in one click.
6. **Trial new roles as Temp seats first** — Not sure a role deserves a permanent slot? Ask the Lead to add a blank Temp seat (the Lead never adds or suggests roles unprompted). If it proves useful, click **Save as a library role** to promote it in place and run the pre-filled debrief to capture only what's worth reusing.

---

## Architecture & Docs

For developers curious about internals: `dsh-role-team` embeds natively inside DeepSeek Harness with no parallel runtime and no vector database. All roles and lessons live as Git-friendly Markdown in `~/.dsh-role-team/roles/`, and hot plugin upgrades reattach live sessions automatically.

<p align="center">
  <img src="docs/assets/en/architecture.png" alt="dsh-role-team native DeepSeek Harness architecture diagram" width="100%" />
</p>

- **简体中文文档**: [README.zh-CN.md](README.zh-CN.md)
- **Benchmarks & Reproduction**: [Full Benchmark Report](docs/BENCHMARKS.md) · [Evaluation Protocol](docs/EVALUATION.md) · [Reproduction Guide](benchmarks/README.md)
- **Architecture & API**: [Design Notes](docs/DESIGN-v0.2.0.md) · [Temporary Seats Design](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host Runtime & RPC API](docs/HOST-API.md)

## License

[MIT](LICENSE) © 2026 ZhangjiaxinGZS
