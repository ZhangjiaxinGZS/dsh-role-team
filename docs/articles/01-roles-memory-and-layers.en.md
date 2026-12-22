# Stop Stuffing Skills Into a Single Agent: Role Memory, Federated Sessions, and Multi-Layer AI Teams (Part 1)

> **Subtitle / Excerpt:** Packing rules into one context window hits quadratic reread costs, silent attention decay, and self-anchoring bias. Here is how we designed `dsh-role-team` around local Markdown role memory, federated multi-root sessions, and empirically bounded 1–4 layer topologies.
>
> **Series Navigation:** **Part 1 (This Post)** — Foundations: Role Memory, Federated Sessions, and Org Depth · [Part 2 — Under the Hood: Five Runtime Mechanisms for 13 Agents in One Workspace](02-runtime-mechanisms-under-the-hood.en.md)

Start with a counterintuitive benchmark.

We took Jinja (a real open-source Python library with 25 modules and 851 tests) and asked an AI to reimplement it from scratch under a 50-minute cap, using the exact same model across every run:

- **1 agent with the full SOP:** Hit the 50-minute timeout halfway through (**493/851**).
- **13 agents in a flat 2-layer team:** Exchanged **115** peer messages sorting out interfaces and finished in **31 minutes**.
- **13 agents in a 3-layer hierarchy:** Cut peer traffic by **85%** (down to **17** messages) and passed all **851/851** tests in **19.9 minutes**, using **23.5% fewer raw tokens** than the solo agent with the same guidelines.

The obvious question is whether teams exist to make a model smarter.

Honestly, no. On a single isolated problem, handing the same playbook to one strong model gets you most of the way there.

We built multi-agent teams for **two things a single context window cannot give you**:

- **Compounding rules as durable assets**, so the engineering judgment you teach an AI persists across projects instead of evaporating every time you open a fresh session.
- **Cognitive independence**, so the role reviewing a design is not anchored by the thread that produced it and will actually reject bad work.

That is why we open-sourced **[`dsh-role-team`](https://github.com/ZhangjiaxinGZS/dsh-role-team)**, a native plugin for DeepSeek Harness. There are no YAML DAGs to hand-author and no vector database to operate: you coach roles 1-on-1 in plain conversation, then pull them into a multi-pane workbench to run in parallel.

![dsh-role-team multi-pane workbench showing a multi-layer team, live progress, and team briefs](./assets-en/workbench.png)

This two-part engineering write-up skips the fluff and walks directly through the design.

**Part 1** covers the foundations: why single-window skill stuffing breaks down, how role memory stays lean as it grows, what a federated multi-root runtime unlocks, and how deep an org tree should actually be. [**Part 2**](02-runtime-mechanisms-under-the-hood.en.md) goes inside the runtime engine to break down the five mechanisms that keep 13 agents in one shared workspace from misrouting tasks, overwriting each other's files, swallowing reports, blowing prefix caches, or losing state after compaction.

---

## 1. Why Single-Window Skill Stuffing Always Hits a Wall

Why not keep one agent and attach a dozen Skills to it?

With three or five Skills, that works well. Stretch the project across a long session, and three failure modes show up in sequence.

**First, every extra turn compounds the reread tax.**

On every turn, the model re-reads the conversation history from the beginning. Turn 1 reads 1 unit; turn $T$ reads $T$ units. Over $T$ turns, cumulative context rereads trace the area of a triangle:

$$1 + 2 + \dots + T \approx \frac{1}{2}T^2$$

![Quadratic context reread cost in a single long session](./assets-en/fig1-quadratic-cost.png)

Splitting a 60-turn solo grind into several focused roles running a dozen turns each drops cumulative reread volume by multiples.

**Second, accumulated Skills dull quietly.**

Once rules climb into the dozens or hundreds, attention spreads thin. In the [RAG-MCP benchmark](https://arxiv.org/abs/2505.03275), dumping the full tool catalog into the prompt pushed tool-selection accuracy down to **13.62%**. [Chroma's Context Rot research](https://www.trychroma.com/research/context-rot) measured the same degradation: as input length grows, instructions sitting in the middle are increasingly missed.

When a long session eventually triggers compaction, crisp constraints get summarized into boilerplate like *"handled per guidelines."* The model keeps shipping code with complete confidence, unaware that it dropped a hard invariant.

**Third, an agent in the same thread rarely overturns itself.**

Spend thirty minutes refining an architecture with an agent, then tell it: *"Now put on your strict reviewer hat and tear this apart."*

It will usually praise the direction and offer two cosmetic tweaks.

That is not laziness. It is [self-preference bias](https://arxiv.org/abs/2404.13076) and [sycophancy](https://arxiv.org/abs/2310.13548) documented across frontier models. Thousands of tokens of prior agreement have already anchored its judgment. If you want an honest "no," the only reliable fix is a separate role that **never saw the design conversation**, evaluating the artifact solely against its own acceptance bar.

![Single-window self-anchoring vs. isolated specialist review](./assets-en/fig13-cognitive-independence.png)

That said, never spin up a team for small work. Editing a function or fixing an isolated bug is always faster and cheaper with one well-trained role. Multi-agent execution always carries two taxes: **coordination overhead** and **rework from misaligned assumptions**. A team only pays for itself when:

$$\Delta C_{\text{shorter context}} + V_{\text{independent review}} > C_{\text{coordination}} + C_{\text{rework}}$$

The reread savings from shorter per-seat histories plus the defects caught by independent review have to exceed the cost of talking and aligning.

---

## 2. If You Switch to Roles, Why Don't Their Rules Bloat the Same Way?

An immediate objection follows: if you keep coaching a role over months, why doesn't it bloat right back into an oversized prompt?

Most long-term memory systems take one of two paths, and both break down in serious engineering work:

- **Ever-growing static instruction files:** Appending every lesson to one document feels great for the first ten rules. By rule one hundred, you are back to attention dilution, paying every turn for the 90% of rules that do not apply to the task in front of you.
- **Background automatic vector memory:** Tools like [Mem0](https://github.com/mem0ai/mem0) are convenient for conversational preferences, but engineering standards expose a fatal flaw: **models cannot reliably separate permanent invariants from one-off emergency workarounds**. In a blind test where we fed a legacy project's temporary workaround into an automatic extractor, it stripped the precondition and saved it as a universal rule. On a new project, pass rates across two model tiers collapsed to **0/6**.

`dsh-role-team` deliberately avoids both. It stores every role in a **vector-free, plain-text, three-tier local Markdown layout**:

![Three-tier local Markdown role memory and human diff write gate](./assets-en/fig10-role-memory-layers.png)

**At execution time, roles read on demand.** Each role is just a directory on disk:

- **`role.md` is the chassis:** Pinned at the start of the session, stating identity, scope, non-responsibilities, and decision criteria. Explicit **non-responsibilities** matter most. A reviewer who only rejects and never edits code naturally avoids stepping on implementers.
- **`memories/*.md` are situational experience cards:** One lesson per card. Normally only a lightweight index is exposed; the full card loads only when the matching scenario arises. Across **400** rule cards in our benchmark, roles read only **12.7%** on average, cutting memory token spend by **80%–83%**.
- **`snapshots/` is the safety net:** Every edit snapshots automatically, with one-click rollback across the last 10 revisions. Because everything is plain Markdown, you can edit it directly in VS Code or Obsidian; if a manual edit introduces invalid syntax, running teams automatically fall back to the last valid snapshot.

**At retrospective time, humans hold the write gate:** *the human decides what stays; the AI drafts it cleanly.*

During live team execution, the runtime **never silently mutates long-term memory in the background**. Updates happen in 1-on-1 coaching sessions where you state the call in plain language:

> "From now on, always verify idempotency keys before designing payment endpoints. That migration bypass earlier was a one-off; do not save it as a permanent rule."

The role decides how to structure the lesson, which card it belongs in, and what trigger conditions should surface it, then presents a line-level diff for your approval.

![dsh-role-team role library and 1-on-1 coaching interface](./assets-en/role-library.png)

On the exact same memory-contamination blind test, replacing automatic extraction with the human diff gate lifted both model tiers from **0/6** to **6/6**. Better still, every role can only read its own directory: even after I finalize an architecture with the Architect, the QA Reviewer has never seen that thread and evaluates the output strictly against its own acceptance cards.

Because every file lives in plain local Markdown, putting it in Git makes your team's accumulated judgment portable and versioned.

---

## 3. Why a Federated Multi-Root Runtime Instead of a Subagent Tree?

Once you have trained roles, there are two standard ways frameworks run them together:

- **Parent-child subagent trees:** A main session spawns ephemeral child agents to run subtasks. It looks clean until real work happens: every child's lifecycle is welded to its parent. Resetting or swapping the lead destroys the subtree; moving a specialist to another group mid-run is impossible; and opening a persistent direct chat with a leaf worker is awkward at best.
- **Code-orchestrated state machines:** Frameworks like [LangGraph](https://github.com/langchain-ai/langgraph) excel at deterministic backend pipelines, but changing workflow shape means editing graph code rather than operating an interactive team of specialists.

`dsh-role-team` uses a different substrate: **a federated multi-root architecture** that cleanly separates the *org chart* from *session lifecycles*.

![Traditional parent-child subagent tree vs. federated multi-root architecture](./assets-en/fig11-federated-vs-subagent.png)

Under the hood, every seat is an equal, independent native root session. Reporting lines live as a mutable org graph layered on top.

That single decoupling unlocks **six practical controls** directly in the workbench:

![Visual multi-layer org tree editor and live reorganization view](./assets-en/org-tree.png)

1. **Multi-pane live oversight with direct access to any layer (without split-brain):** You see what every seat is doing at a glance. If a specialist drifts, click straight into their pane to interject or queue instructions. Casual questions or read-only side chats with a leaf worker cause zero disturbance up or down the tree. If that side chat actually modifies files or produces a material change, the host slips a **1-hop silent memo** into their direct manager's queue without waking them. No noisy tree-wide wakeups, and no amnesia on the manager's next turn.
2. **Per-role model mixing and native MCP reuse:** Bind heavy reasoning models to architecture and review, fast models to implementation and test runs. Because every seat runs natively inside DeepSeek Harness, existing MCP tools and approval policies carry over untouched.
3. **Live partial topology edits without freezing the team:** Split out a frontend sub-team, add seats, rename roles, swap a role in place, or change the team lead mid-flight, with one-click undo. If one seat is busy running a long command, only that seat is locked; idle seats remain freely editable, and nobody's accumulated context is lost.
4. **Surgical single-seat interrupt, whole-team stop, and archive restore:** If only the backend seat goes off track, stop and redirect that seat alone while frontend and QA keep moving (mid-run redirection measured **over a third faster and nearly 50% cheaper** than restarting the team). Need to halt everything? One-click team stop cleanly tears down active turns and background commands together. Archived teams can be restored intact anytime you want to resume.
5. **One-click single-seat generation reset:** When one seat's context gets cluttered from trial and error, reset just that seat. The host archives the old transcript, boots a clean generation seeded **only with long-term memory and a handoff note**, and seamlessly carries forward open tasks.
6. **On-demand temporary seats with one-click promotion:** Short a specialist mid-project? Let the lead spin up a blank temporary seat without polluting your role library. If it proves valuable, promote it in place to a persistent role. In cross-project reuse tests, pass rates jumped from **0/9** (blank seat) to **9/9** (promoted role).

---

## 4. You Can Run 13 Independent Agents. Should You Keep Them Flat, and How Many Layers?

With independent seats in place, the most intuitive layout is a flat 2-layer team: one leader managing 12 workers directly.

When subtasks are independent, 2 layers fly. Across 12 independent open-source bug-fix tasks, a 2-layer team cut wall-clock time from nearly half an hour solo down to **7 minutes** (**3.6x faster**) while cutting total cost in half.

Switch to a tightly coupled codebase, and a flat team falls apart. Back on the 851-test Jinja rebuild, 12 flat peers spent **115** horizontal messages trying to keep interfaces aligned and dragged the run out to **31 minutes**.

The math is elementary. Between $N$ peers communicating directly, the number of pairwise channels is:

$$\frac{N(N-1)}{2}$$

With 12 peers, that is **66** horizontal channels. Tools like [Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams), built around a flat mailbox and file locks, work well for three to five collaborators, but once you scale past a dozen agents on coupled modules, $O(N^2)$ chatter takes over.

![Flat mesh communication explosion vs. hierarchical tree compression](./assets-en/fig2-mesh-vs-tree.png)

Does that mean deeper is always better, putting 3 or 4 layers on everything? **Definitely not.**

We forced a 3-layer hierarchy onto those same 12 independent bug-fix tasks. With no cross-task coupling to absorb, middle managers had nothing genuine to coordinate; they repeatedly nudged workers to justify progress, slowed total runtime by nearly 40%, and even pressured workers into inserting debug probes into production code, breaking **169** previously passing tests. [Google DeepMind's scaling study on agent systems](https://arxiv.org/abs/2512.08296) reached the same conclusion: **there is no universal topology**, and adding hierarchy to loosely coupled work degrades performance.

A middle manager has exactly one mathematical justification: **absorbing dense intra-group coupling locally and exposing only clean interfaces upward.**

Org depth should therefore be chosen by coupling first. If subtasks are independent, stop at 2 layers. Only when subtasks are **tightly coupled** does depth scale with execution seats $N$ and effective manager span $b$ (typically 2–4 direct reports):

$$D^* \approx 1 + \lceil \log_b N \rceil \quad (\text{tightly coupled large tasks})$$

Plug in intuitive numbers: 9 execution specialists with a span of 3 gives $1 + \log_3 9 = 3$ layers (1 Lead → 3 Managers → 9 Specialists).

Here is how single-agent, 2-layer, 3-layer, and 4-layer setups compare across two real codebases (Jinja's 851 tests and Cookiecutter's 367 tests):

![Empirical comparison of solo, 2-layer, 3-layer, and 4-layer topologies](./assets-en/fig9-layers-contrast.png)

Each shape has a clear operating regime:

- **Isolated small task → 1 trained role:** Do not form a team for theater. One good role is fastest and cheapest.
- **Independent batch work → 2 layers:** Near-zero coupling makes flat fan-out **3.6x faster** without idle middle management.
- **~10–15 agents on a tightly coupled codebase → 3 layers:** On Jinja, 3 layers slashed peer messages from 115 to 17 (**-85%**), finished all **851/851** tests in **19.9 minutes**, and kept the leader's context **9x lighter**. While [Anthropic's multi-agent retrospective](https://www.anthropic.com/research/multi-agent-research-system) rightly warns that multi-agent setups can burn 4–15x more tokens than solo runs, shortening every seat's history meant our 3-layer team used **23.5% fewer raw tokens** than a solo agent given the same guidelines.
- **Extreme top-level decompression or deeper specialization → 4 layers:** On Jinja, 4 layers compressed the leader's peak context to **1/18th** of solo (**38k** vs. **696k** tokens). On Cookiecutter's 367 tests, a **4-layer, 13-seat** team cleared **367/367 in 6.61 minutes** with a **93.6%** prefix cache hit rate and zero cross-seat conflicts.

---

At this point, role memory compounds cleanly, the multi-root workbench is running, and you know when to pick 1, 2, 3, or 4 layers.

**Now put 13 independent agents into the same folder for a few hours, and five real runtime landmines immediately surface:**

1. At 4 layers, if top leadership sees that "Finance also has a developer," it casually routes core backend work to Finance. How do you stop cross-department leakage?
2. Without Git worktrees and without blocking file locks, how do 13 agents edit a shared workspace in parallel without trampling each other?
3. Why did a worker finish a 3,000-word report, reply "OK" to a peer's side question, and end up delivering only "OK" to their manager?
4. When requirements change 8 times mid-run, how do you keep briefs consistent without nuking the entire team's prefix cache?
5. When a long run triggers context compaction, or when you edit a role's rules mid-flight, how do seats stay accurate without forgetting or busting their cache?

In [**Part 2**](02-runtime-mechanisms-under-the-hood.en.md), we go inside the `dsh-role-team` runtime engine to defuse all five landmines one by one, and wrap up with a one-minute install guide.

---

### Series Navigation
- **Part 1 (This Post):** Stop Stuffing Skills Into a Single Agent: Role Memory, Federated Sessions, and Multi-Layer AI Teams
- **Part 2:** [Running 13 AI Agents in One Shared Workspace: Five Runtime Mechanisms That Keep Multi-Layer Teams From Collapsing](02-runtime-mechanisms-under-the-hood.en.md)

### References
- RAG-MCP tool-selection degradation: [arXiv:2505.03275](https://arxiv.org/abs/2505.03275)
- Chroma context degradation study: [Context Rot](https://www.trychroma.com/research/context-rot)
- Self-preference bias in LLM evaluation: [LLM Evaluators Recognize and Favor Their Own Generations (arXiv:2404.13076)](https://arxiv.org/abs/2404.13076)
- Sycophancy in language models: [Towards Understanding Sycophancy in Language Models (arXiv:2310.13548)](https://arxiv.org/abs/2310.13548)
- Mem0 repository: [github.com/mem0ai/mem0](https://github.com/mem0ai/mem0)
- LangGraph repository: [github.com/langchain-ai/langgraph](https://github.com/langchain-ai/langgraph)
- Claude Code Agent Teams docs: [code.claude.com/docs/en/agent-teams](https://code.claude.com/docs/en/agent-teams)
- Google DeepMind multi-agent scaling study: [Towards a Science of Scaling Agent Systems (arXiv:2512.08296)](https://arxiv.org/abs/2512.08296)
- Anthropic multi-agent retrospective: [How we built our multi-agent research system](https://www.anthropic.com/research/multi-agent-research-system)
