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
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4">v0.5.4</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/dsh-role-team"><img src="https://img.shields.io/npm/v/dsh-role-team?style=flat-square&amp;color=4b6fff" alt="npm version" /></a>
    <img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.5%20%3C0.3.0-4D6BFE?style=flat-square" alt="DeepSeek Harness compatibility" />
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

### 2. Spin up a team and work side by side

- **See everyone live in one view**: watch the Lead delegate and each specialist execute in real time.
- **Match models to roles**: pair strategists and reviewers with strong reasoning models, and implementers with fast coding models.
- **Steer one without stopping all**: `@mention` any member directly, or **interrupt a single seat** that drifted off track while everyone else keeps moving.
- **Change scope in one place**: update the **Shared Team Brief** on the right once, and every active teammate picks it up cleanly.
- **Add temporary seats on demand, promote only what earns a spot**: ask the Lead mid-project to pull in an existing library specialist or add a blank team-only **Temp** seat (inherits the Lead's model and never clutters your role library). Rename it anytime, or click **Save as a library role** to promote it in place with a pre-filled `@Team` debrief draft ready for you to review and send.

When an overflow retry displaces the current delegation policy, a leader with active teammates receives one short assignment check for that retry. The reminder sends no tasks. Regular steps restore the original policy and brief as needed. Balanced and custom modes keep their own rules.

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

- **Human review.** When automatic capture dropped an old workaround’s scope, human review passed **6/6** and automatic retention **0/6** on both Astra/high and Terra/medium (the same six tickets). With explicit scope, both arms passed 4/4 on Astra.
- **AppWorld.** Across 72 single-session runs (v0.3.2), learned experience (M12) and length-matched generic guidance (G12) passed **9/9 vs 0/9** normal tasks and **5/9 vs 0/9** challenge tasks (three scenarios per test split).
- **400 rule cards (311k tokens).** At discounted cache rates, the v0.5.0 team cost **83% less** than an all-inline solo agent on Astra/high (both 4/4) and **79.7% less** on Terra/medium (team 3/4, solo 4/4). Solo on-demand lookup was fastest and cheapest on both.
- **Reusing a temporary role.** Two routine tasks triggered zero additions. Across three new projects tested three times each, blank seats passed **0/9**, promoted roles **9/9**, reading their card every time. The result covers the whole snapshot, including role instructions.
- **Mid-task changes.** Astra saved **100.66 s** over three rounds by interrupting one seat instead of restarting the team (first round saw 36.7% less time, 48.6% lower cache-discounted cost). On Terra it saved 19 requests but took **140.06 s longer**, including one 178.218 s upstream wait. Separate tests recorded **93.3%–94.1%** cache hits with eight brief revisions per scenario and zero join warmups or empty board polls in eight team runs. Four-wave handoffs passed **3/3 on both v0.5.0 and v0.5.1** within the old length limit.
- **Vue 3 sprint.** Across two runs of the same three issues (v0.4.4 candidate and v0.5.0), solo passed **5/6** and teams **4/6**. Total solo/team elapsed time was **1.07×**. The first v0.5.0 team run hit a transport error. Its replacement and the original solo run both passed 2/3.

Start with one trained role for a bounded task or static lookup. Use a team for parallel work across specialties or peer review, and judge it by what passes. [docs/BENCHMARKS.md](docs/BENCHMARKS.md)

---

## Install in 1 Minute

Requirements: **DeepSeek Harness `0.2.2-rc.5` (`0.2.x`)** and **Node.js `24.9+`**.

### Host Compatibility Matrix

| Status | DeepSeek Harness (`dsh`) | `dsh-role-team` | Node.js | Notes |
|---|---|---|---|---|
| **Recommended (Verified)** | **`0.2.2-rc.5`** | **`0.5.4`** | `>= 24.9.0` | Primary build & benchmark target |
| **Declared Range** | `>= 0.2.2-rc.5 < 0.3.0` | `0.5.4` | `>= 24.9.0` | Declared in `engines.dsh` & `peerDependencies`; accepted by DSH compatibility check |
| **Older Hosts** | `< 0.2.2-rc.5` | — | — | Not supported; upgrade DSH to `0.2.2-rc.5+` first |
| **Upcoming `0.2.3-alpha.*` / `0.3.x`** | Tracking upstream | TBD | `>= 24.9.0` | Compatibility will be updated after upstream API stabilizes |

Open **Plugins** in DeepSeek Harness, enter `dsh-role-team`, and confirm—or run:

```sh
# Web profile
dsh plugin --profile web add dsh-role-team
# macOS Desktop profile
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add dsh-role-team
```

> **Desktop & Mainland China mirror tip:**
> - **DSH Desktop**: Open **Plugins → Add plugin**, enter `dsh-role-team`, and confirm (**users in Mainland China can switch the registry source to the Mainland China mirror** `registry.npmmirror.com` for faster installs). Desktop and Web maintain separate profiles.
> - **CLI with npmmirror** (optional, if `registry.npmjs.org` is slow):
>   ```sh
>   dsh plugin --profile web add dsh-role-team --registry=https://registry.npmmirror.com/
>   ```

<details>
<summary>Offline installation (GitHub Release tarball + SHA-256 verification)</summary>

Download `dsh-role-team-0.5.4.tgz` and `SHA256SUMS.txt` from the [v0.5.4 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4):

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.5.4.tgz"

# macOS Desktop
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.5.4.tgz"
```

</details>

**Your first 3 minutes:**
1. Open **Role teams → Roles & training** and create 2 roles (e.g., *Architect* and *Backend Engineer*) with 2 sentences each.
2. Spend 30 seconds telling each one its boundaries and ground rules, then approve the saved profile.
3. Open **Team workspace**, pick a project folder, add both roles, and send a real task.

> Want a ready-to-adapt blueprint? Browse our [**5-Role Product R&D Starter Pack & 10-Minute Coaching Guide**](https://github.com/ZhangjiaxinGZS/dsh-role-team/tree/main/examples/starter-roles) (Team Lead, PM/UX Architect, MVP Engineer, Red-Team Reviewer, UI Design Engineer; Chinese walkthrough + Markdown templates).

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
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/en/architecture.png" alt="dsh-role-team native DeepSeek Harness architecture diagram" width="100%" />
</p>

- **简体中文文档**: [README.zh-CN.md](https://github.com/ZhangjiaxinGZS/dsh-role-team/blob/main/README.zh-CN.md)
- **Starter Role Pack & Tutorial**: [5-Role Product R&D Templates & 10-Minute Coaching Guide](https://github.com/ZhangjiaxinGZS/dsh-role-team/tree/main/examples/starter-roles)
- **Benchmarks & Reproduction**: [Full Benchmark Report](docs/BENCHMARKS.md) · [Evaluation Protocol](docs/EVALUATION.md) · [Reproduction Guide](benchmarks/README.md)
- **Architecture & API**: [Temporary Seats Design](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host Runtime & RPC API](docs/HOST-API.md)

---

## Feedback & Release Cadence

Questions, workflow ideas, and role card sharing are welcome in [GitHub Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions); reproducible bugs and concrete feature proposals go to [GitHub Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues).

- **Batched releases, no frequent nag prompts**: Non-blocking fixes and small improvements accumulate on `main` and ship together in scheduled patch/minor releases rather than cutting a new release for every tiny fix. Only critical regressions (install failure, crashes, or data loss) trigger an immediate hotfix.
- **Discuss before large PRs**: Bug-fix PRs are always welcome. For new features or architectural changes, please open an Issue or Discussion first to align on scope and avoid wasted effort.
- **Helpful bug reports**: Please include your `dsh-role-team` version, DeepSeek Harness version, OS, installation profile (`web` / `desktop`), and reproduction steps (logs or screenshots help a lot).

## License

[MIT](LICENSE) © 2026 ZhangjiaxinGZS

*Built on / compatible with DeepSeek Harness; independent community plugin, not officially endorsed by DeepSeek.*
