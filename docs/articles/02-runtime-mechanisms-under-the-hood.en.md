# Running 13 AI Agents in One Shared Workspace: Five Runtime Mechanisms That Keep Multi-Layer Teams From Collapsing (Part 2)

> **Subtitle / Excerpt:** Getting a dozen agents to chat is easy. Running them in the same workspace for hours without misrouting, write collisions, swallowed reports, cache thrashing, or compaction amnesia requires a real runtime state machine. Here are the five mechanisms under the hood of `dsh-role-team`.
>
> **Series Navigation:** [Part 1 — Foundations: Role Memory, Federated Sessions, and Org Depth](01-roles-memory-and-layers.en.md) · **Part 2 (This Post)** — Under the Hood: Five Runtime Mechanisms for 13 Agents in One Workspace

Getting a dozen AI agents to talk in a group chat is trivial.

What is hard is putting them inside **the same workspace** for hours without routing backend code to the wrong department, overwriting each other's files, swallowing a 3,000-word report down to "OK," blowing away prefix caches across eight requirement revisions, or losing invariants when context compacts or role rules evolve mid-run.

Picking up from [**Part 1**](01-roles-memory-and-layers.en.md), this post opens up the runtime engine of **[`dsh-role-team`](https://github.com/ZhangjiaxinGZS/dsh-role-team)** and dissects the five mechanisms that make multi-layer execution hold together.

---

## Mechanism 1: Why Upper Layers Must Never See Below Their Direct Reports

As soon as an org tree reaches 3 or 4 layers, a helpful-sounding idea always comes up:

*"The lead can't see who's at the bottom of the tree. Why not let the platform roll up every descendant's title and skills into the leader's view?"*

**Do not do it.** Think of any ordinary company: Finance, Operations, and Core Engineering can all have "Software Engineers" working inside them.

If the platform helpfully bubbles up a reporting-script developer from Finance onto the Finance Manager's profile, the top lead scans the roster, sees *"Finance also has a developer,"* and routes core backend work straight into Finance.

Hierarchical modes in frameworks like [CrewAI](https://github.com/crewAIInc/crewAI) commonly expose the full roster of agent profiles to the manager. That works for three to five agents. At a dozen agents across three or four layers, dumping the entire org roster into the top context invites micromanagement, triggers cross-department misrouting, and bloats the leader's window all over again.

`dsh-role-team` enforces a strict **one-hop department encapsulation wall** in the engine:

$$\text{View}(u) = \{\text{direct manager},\; \text{peers},\; \text{direct reports}\} + 1\text{ bit (whether a direct report leads a sub-team)}$$

![One-hop department encapsulation wall blocking descendant profile bubbling](./assets-en/fig3-one-hop-wall.png)

Whether two layers or ten sit below a manager, the platform projects exactly **one bit** upward: *does this direct report lead a team?* It never bubbles up descendant roles, names, headcount, or task summaries.

Why keep that single bit? Without it, a leader cannot tell whether a direct report is an individual contributor or a team manager, and either dumps a whole subsystem onto a lone specialist or over-fragments work that a manager should decompose. With exactly one bit, the leader knows *"I can delegate a module-level objective here,"* without ever seeing the sub-roster underneath.

Then how does a department advertise what work it accepts? **Through the manager's own `role.md`.**

The Finance Manager declares *"owns accounting workflows and financial reporting."* The Engineering Manager declares *"owns core engine implementation and testing."* Behind that wall, every department can safely reuse the exact same generic "Developer" role card without cross-talk. On our 4-layer Jinja run, tightening manager boundaries while preserving strict one-hop encapsulation took the exact same topology from stalling at **83/851** straight to **851/851**.

---

## Mechanism 2: Preventing Write Collisions Without Git Worktrees or Hard Locks

Hiding lower layers immediately exposes the second landmine: the core fragility [Cognition highlighted in *Don't Build Multi-Agents*](https://cognition.com/blog/dont-build-multi-agents): parallel agents writing to a shared environment with split contexts easily clobber each other's work.

Suppose the lead delegates `file_a` and `file_b` and forgets to mention `file_c`. A middle manager assigns `file_c` to a leaf specialist. Seconds later, the lead sees `file_c` absent from its own list, assumes nobody owns it, and edits it directly, colliding head-on with a grandchild two hops down.

On Cookiecutter's 367-test benchmark, an unguarded 3-layer team collided in core files within **6 seconds** of starting, triggering **6** write conflicts and **46** reconciliation exchanges, dragging runtime out by more than 40%.

Most systems reach for one of three defenses, each with sharp limits:

- **A separate task board asking models to register files before editing:** Across **6 consecutive team runs**, call count was **0**. Models take the shortest path; after dispatching a task, they will not voluntarily fill out a second ledger.
- **Global blocking file locks:** One seat failing to release stalls the whole team. [Cursor documented this exact bottleneck](https://cursor.com/blog/scaling-agents) in their long-running autonomous coding experiments, where 20 lock-contending agents collapsed to the throughput of 2 or 3. [Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams) uses `.lock` files around a shared task list, which fits flat queues rather than deep hierarchies.
- **Git worktrees for physical branch isolation:** [Cursor](https://cursor.com/blog/scaling-agents) and [Gas Town](https://github.com/gastownhall/gastown) isolate coders into separate clones. That works for pure code factories, but breaks down immediately on spreadsheets, finance approvals, compliance ops, or documentation workspaces.

`dsh-role-team` adds neither blocking locks nor write interception. Borrowing from **optimistic concurrency control**, it replaces binary ownership with **tri-state scope semantics**:

$$\text{State}(r) \in \big\{\,\text{Unknown} \neq \text{Unowned},\;\; \text{Claimed},\;\; \text{Released}\,\big\}$$

If `file_c` is not on your list, its state to you is **Unknown**, never **Unowned**.

![Unknown does not mean unowned: cross-layer blind writes vs. unified host scope ledger](./assets-en/fig4-unknown-vs-claimed.png)

In practice, it rides inside normal dispatch with zero extra tool calls:

Managers attach an optional scope tag when dispatching a task; the host records it in the active delegation ledger and echoes it to the worker. If a manager intends to edit files personally, they declare self-claimed scopes when updating their group brief.

Whenever scopes overlap (even against a hidden grandchild two layers down), the host returns a **non-blocking soft warning** right inside the tool receipt: *"Your direct report [Department X] currently holds this scope."* Collision prevented, one-hop encapsulation preserved, zero deadlocks.

Does a soft warning actually hold without hard locks? In live runs, AI write collisions are almost never adversarial; they are **visibility blind spots**. Once the tool receipt clearly states who is actively editing a path, models naturally steer around it or wait for settlement, without risking lock-induced team freezes.

**What if a seat claims a scope and then crashes, hits a network drop, gets interrupted by a human, or resets its generation?**

The host control plane watches all four exit paths. On any abnormal termination, generation reset, seat removal, or brief clear, the host immediately closes the open edge, releases its claimed scopes, and alerts the direct manager with whatever partial result exists.

There is an honest boundary here: the host guarantees **immediate scope release and manager notification**, but it **never silently rolls back half-written files on disk**. In codebases, Git inspects the working tree; in non-code directories, the manager or human verifies current state explicitly.

![Automatic scope release on crash or abort and the disk-rollback boundary](./assets-en/fig14-crash-auto-release.png)

With tri-state scopes enabled, both 3-layer and 4-layer teams cleared Cookiecutter at **367/367** with write conflicts dropping from **6 to 0**. Across non-code enterprise approval workflows (HR, finance, PTO, compliance), a 3-layer team kept **4/4** approval gates airtight with zero unauthorized actions and ran **22% faster** than a solo agent.

---

## Mechanism 3: Parallel Coordination Is a Host State Machine, Not Free-Form Chat

In UC Berkeley's [MAST failure taxonomy](https://arxiv.org/abs/2503.13657) (NeurIPS 2025, analyzing 1,600+ multi-agent traces across mainstream frameworks), coordination breakdown, premature termination, and inter-agent disruption account for a massive share of failures.

Agents inside `dsh-role-team` do not coordinate by shouting free text into a shared room.

All cross-seat communication flows through a structured messaging tool validated by the host against one-hop permissions and routed into three distinct channels (downward delegation, peer handoff/questions, and upward reporting) backed by a persistent delegation ledger. Every dispatch and brief update piggybacks the live busy/idle state and open-task count of direct reports onto the tool receipt, driving redundant status-check polling down to **0**.

![Structured three-channel message routing and piggybacked status receipts with zero polling](./assets-en/fig15-structured-transport.png)

That foundation let us solve the two hardest concurrency bugs in multi-agent execution.

### Problem A: Going Purely Async, and the Two Real Landmines It Exposed

Many frameworks block the manager inside a `wait` call after dispatching subtasks. The lead spins in the UI looking busy while doing nothing, and a human trying to interject has to queue behind a stalled turn.

We ripped synchronous waiting out completely: **a manager finishes dispatching and immediately returns to `idle`.** The UI clearly shows which delegations are in flight, a human can step in with zero latency, and the host wakes the manager asynchronously when work settles.

Accounting starts with a simple **ball-conservation invariant**:

$$\text{OpenDelegations}(u) = \text{Dispatched} - \text{Settled}$$

![Decoupled fan-in: normal barrier, independent edges, and straggler early wake](./assets-en/fig5-fanin-barrier.png)

Without this ledger, free-text concurrency degrades into three classic failures: staggered completions wake a manager three times while workers send "almost done" pre-messages before actual delivery (we saw **76 duplicate deliveries** in a single run); non-waking messages sent to idle peers go unread over **60%** of the time; and waking on every message triggers endless *"Thanks!" / "You're welcome!"* ping-pong loops. With the ledger, early finishers in a coupled wave buffer silently until the final edge closes and wakes the manager once; if a worker hits a real blocker, an upward question wakes the manager immediately without closing the delegation.

Going purely async, however, uncovered two subtle runtime bugs.

**Bug 1: Mid-wave interactions prematurely draining buffered reports.** Initially we stored early completions in the manager's session inbox as silent queued entries waiting for the full wave to land. The problem: if another worker sent a question mid-wave, or a human chatted with the manager directly, waking the session flushed those half-finished reports right out of the inbox, forcing the manager to react to incomplete state and re-dispatch piecemeal.

The fix was structural: **evict in-flight fan-in buffering from the session inbox entirely into a host-managed persistent staging buffer.** Ten unrelated conversations can pass through the manager's session without leaking a single buffered report; the wave flushes atomically only when the final edge settles or the straggler guard fires. The same ledger also fixed middle-manager scheduled tasks: when a cron trigger fires and a manager delegates work downward, the host records a cross-turn obligation so the manager never sends a hollow *"dispatched"* status upstream before the real deliverables return.

**Bug 2: Cascading question wakeups vs. human responsiveness.** When multiple workers send non-urgent questions a second apart, waking an idle manager back-to-back wastes tokens and fragments context. Yet adding a long debounce makes human chat feel sluggish. We put a **1.5-second coalescing micro-window** in front of idle managers: simultaneous non-urgent questions merge into one clean turn, while any human message **preempts the window within 5 ms**.

We also closed a "false idle" blind spot for background work: if a seat spawns a long-running background build/test job or its own private subagent, the host treats that seat as genuinely busy even while its primary text stream pauses, preventing premature settlement before background output returns.

One scheduling problem remained: **you dispatch three tasks; two finish in 20 seconds, and the third takes two minutes and is completely decoupled. Waiting for a strict barrier lets the straggler stall everything.**

We handle stragglers in two tiers:

- **Known long-running tasks:** Mark the dispatch as an explicit *independent edge*, excluded from the standard barrier. The fast batch delivers immediately while the slow task keeps running in the background.
- **Unexpected stragglers** (even when a weaker model forgets to mark an edge independent): The host runs a **scale-adaptive straggler guard** directly over the staging buffer, computing how long buffered completions wait for remaining slow work:

$$W(k, d_1) = \text{clamp}\!\big(\min(180\text{s} / k,\; 2 \times d_1),\; 30\text{s},\; 180\text{s}\big)$$

Every term maps directly to runtime behavior:

- **$180\text{s} / k$ (patience scales down with waiting completions):** $k$ is the number of finished reports sitting in the buffer. One waiting report can tolerate up to 180s; two waiting drops the window to 90s; three drops it to 60s. More completed work waiting means faster release.
- **$2 \times d_1$ (adapts to the wave's own timescale):** $d_1$ is the duration of the first completion. If the first task took 25s and another is still running past 75s, they are clearly on different timescales, so the window tightens to ~50s (in live runs, a 24.5s fast task released at ~49s). Conversely, if a heavy engineering task takes 150s for its first completion, $2 \times 150\text{s}$ avoids falsely interrupting normal parallel execution.
- **$\min(\cdot)$ and $\text{clamp}(\cdot, 30\text{s}, 180\text{s})$:** Whichever bound triggers first wins, floored at **30s** (no jitter on trivial fast tasks) and capped at **180s** (never stall indefinitely). Once an early checkpoint fires, the timer backs off (zero periodic nagging) and only arms again if another completion arrives (capped at **3** early wakes per wave).

![Mixed fast/slow timeline comparing strict barrier, explicit independent edge, and scale-adaptive early release](./assets-en/fig17-straggler-timeline.png)

In controlled mixed-workload runs, fast-batch delivery sped up by **75%** (from over 2 minutes down to **34 seconds**), while a full 4-layer, 13-seat Cookiecutter regression triggered **0** false early wakes. On the full 13-seat Jinja rebuild, the pure-async host kernel cut total team messages from **462 down to 81 (-82.5%)**, reduced leader turns by **80%**, and pushed prefix cache hit rates to **99.1%**. On an 81-item non-code enterprise operations benchmark (HR, finance, PTO, compliance), it scored **81/81 (100%)**.

### Problem B: How a 3,000-Word Report Vanished Into "OK"

To eliminate redundant status messages, the engine uses **turn-end automatic delivery**: when a worker finishes a delegated task, the host automatically delivers the turn's final message upstream.

Under heavy concurrency, a bizarre failure appeared:

> Imagine spending thirty minutes writing a 3,000-word completion report. Right before you hit send, a coworker taps your shoulder and asks, *"Is staging up?"* You say, *"OK."*
>
> Your email client sends only *"OK"* to your boss and throws away the 3,000-word report.

That is **peer turn hijacking**. Before we isolated message routing, live traces showed **18** instances of silently swallowed deliverables.

![Peer message hijacking an active turn and silently swallowing the final deliverable](./assets-en/fig6-turn-hijack.png)

The tempting shortcut is to concatenate every assistant message emitted during the turn and ship the whole transcript upward. That breaks the moment the interruption comes from **the manager ordering a mid-flight pivot**: blindly concatenating aborted drafts with the revised answer feeds contradictory specs upstream.

The root cause is simpler: **an active turn must never be hijacked mid-flight by a sender who does not hold control authority over it.** A three-way enqueue rule draws a hard boundary:

$$\text{Enqueue}(m) = \begin{cases} \text{Steer current turn}, & \text{manager directive or urgent interrupt (target busy)} \\ \text{Queue for next turn}, & \text{normal upward report/question or peer message} \\ \text{Host staging buffer}, & \text{non-final completion in a normal wave} \end{cases}$$

- **Only upward-authority directives or urgent interrupts may steer an active turn:** If a manager interrupts right after a draft was written but before turn settlement, the host never silently stitches drafts together. Instead, it injects an explicit **delivery-boundary notice** telling the model that its earlier draft has not been delivered upstream, that only the turn's final message will be delivered, and to consolidate valid conclusions cleanly before closing.
- **Normal upward reports, questions, and peer messages always queue for the next turn:** Busy managers are no longer cut off mid-thought by routine status, and workers no longer rely on fragile *"don't say anything after asking a question"* conventions—even if a model naturally writes *"Question sent, awaiting reply,"* the host keeps the delegation open instead of mistaking it for final delivery.
- **Non-final completions in a normal wave go straight to the host staging buffer:** Completely isolated from the session inbox, immune to mid-wave side traffic.

In head-to-head live reruns, swallowed reports dropped from **18 to 0**.

---

## Mechanism 4: Eight Mid-Run Requirement Changes Without Nuking Prefix Caches

Real projects almost never finish with the spec they started on. Pushing a requirement update carelessly breaks two things at once.

First is **Prompt Caching**. Cached input tokens typically cost a tenth of fresh input, yet mutating a single byte inside the system prompt invalidates tens of thousands of tokens downstream:

$$\text{Cache Hit Rate} = \frac{L_{\text{unchanged prefix}}}{L_{\text{total input}}}$$

Many frameworks rewrite the system prompt whenever team state shifts, repeatedly destroying caches across every active seat. As [Anthropic's Prompt Caching guide](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) emphasizes: freeze static instructions up front and append dynamic deltas at the tail.

![Frozen static prefix vs. append-only tail delta synchronization](./assets-en/fig7-prefix-cache.png)

Once updates only append to the tail, the next question is **what gets synced, and to whom?** Broadcasting every global spec tweak to all 13 seats floods leaf specialists with irrelevant cross-department noise.

Instead, shared briefs scale naturally with org depth under strict **one-hop visibility**:

- **Solo:** No Team Charter and no Group Brief.
- **2-layer flat team:** One **Team Charter** shared between the lead and direct reports, with no redundant double-writing.
- **3–4 layer hierarchy:** Split cleanly into two tiers locked to **1-hop visibility**. The **Team Charter** is visible **only to the Lead and direct managers (L1 + L2)**, never dumped raw onto leaf workers. Each **Group Brief** is visible **only to the manager who writes it and their direct reports**, letting middle managers translate global goals into local group invariants without cross-department noise or conflicting instructions.

![Team Charter and Group Brief tiering, 1-hop visibility, and persist-before-dispatch ordering](./assets-en/fig12-charter-brief-sync.png)

Two lightweight runtime guarantees finish the loop: when a manager updates a brief and dispatches in the same turn, **the host persists the brief before delivering the dispatch** (eliminating race conditions); and **all updates propagate as compact tail deltas** without touching the prefix (including edits you make directly in the workbench side panel).

Across two live benchmarks with **8** mid-run brief revisions, mutating the prefix dragged cache hit rates down to **85%–88%**. Append-only tail deltas held **93%–94%**, cutting fresh input spend by **40%–60%**.

---

## Mechanism 5: Surviving Context Compaction and Mid-Run Rule Edits Without Amnesia or Cache Busts

Append-only history holds up well until a multi-hour run hits two unavoidable realities.

### Reality 1: The "Phantom Memory" Trap After Compaction

When a long session triggers compaction, two distinct failure modes strike.

**First, structural state drift.** If the org chart, open delegations, and claimed scopes live only inside chat turns, two or three compactions leave managers hallucinating who owns what. Like [Gas Town](https://github.com/gastownhall/gastown) and [LangGraph](https://github.com/langchain-ai/langgraph), `dsh-role-team` splits every seat cleanly in two:

$$\text{Seat State} = \text{Control Plane (host-managed)} \;\oplus\; \text{Working Memory (compactable)}$$

The control plane lives durably in the host and reconstructs losslessly on the next turn after compaction. Only exploratory trial-and-error stays in compactable working memory.

**Second, and far sneakier, is the "phantom memory" blind spot on experience cards.** Suppose the Backend Engineer loaded *Payment Idempotency Rules* early in the session, containing three subtle transaction invariants. Hours later, compaction summarizes that section into *"Previously reviewed Payment Idempotency Rules."* Seeing the summary, **the model believes it still remembers the details**, writes code from vague recall, and misses the critical constraint.

Yet blindly re-injecting the full text of every card ever read in the session immediately refills the freshly compacted window and triggers a **compaction death spiral**.

The green branch on the right below shows **dual-track experience card recovery**:

![Compaction-immune control plane and dual-track experience card recovery](./assets-en/fig8-control-plane.png)

- **Small cards read during the current turn ($\le 1,500$ chars):** Re-injected verbatim on the next step so active reasoning never snaps mid-thought.
- **Older cards or oversized cards:** Never force-stuffed. Instead, the host injects a crisp named notice (*"Full text of [Card X] was compacted out; re-read before relying on it"*) that clears only once the seat actually re-reads the card.

Zero token overhead when compaction does not occur; zero silent rule amnesia and zero compaction loops when it does.

### Reality 2: Editing Role Rules and Experience Cards While a Team Is Already Running

Heavy multi-agent users hit this daily: 8 seats have been running for hours or days, and you refine a specialist's `role.md` or update several core experience cards in the role library.

Clicking refresh seat-by-seat is painful. Overwriting the initial system prompt $P_0$ in place is worse: mutating a single byte blows away hundreds of thousands of cached tokens. Worse yet, if the updated card keeps the same filename, the old text already sits in the session transcript, so the model glances at the index, assumes it already read it, and ignores the revision.

So the engine enforces a hard rule: **within a seat generation, the initial prefix $P_0$ is immutable for life.** The moment you save edits to disk, with zero clicks, the host computes a content-hash diff on the seat's next turn and appends a lightweight upgrade delta at the tail. Unchanged seats receive nothing (zero noise).

Our first live test uncovered a fascinating model quirk: the tail delta arrived intact and cache hit rates stayed above 83%, yet the model produced a **split-brain compromise**, applying the new rule format while still emitting legacy tags from the obsolete clauses in $P_0$.

Inspecting the prompt hierarchy revealed why: frontier models enforce **`system` > `user` instruction priority**. Because the old rule lived in the opening system prompt, a trailing delta carried lower authority, so the model hedged instead of fully overriding it.

The fix was remarkably light: **embed a single static override/delegation clause in $P_0$ from turn zero**, explicitly granting subsequent host-emitted role upgrade deltas overriding precedence over initial clauses. $P_0$ remains byte-for-byte immutable, and instruction precedence snaps into alignment.

![Zero-click role and experience card hot evolution with immutable prefix](./assets-en/fig16-zero-click-evolution.png)

Three guardrails run alongside it: `role.md` pushes only an exact diff; previously read cards with the same name are explicitly invalidated (small cards inline the updated body directly; oversized cards send a truncated preview plus a mandatory full re-read directive); and if a later compaction evicts the upgrade delta from history, the host automatically replays the diff against the generation's opening baseline so seats never silently revert to v1.

Live A/B results were unambiguous: upgrading a running seat's `role.md` alongside a **14KB** same-name experience card (with the new invariant intentionally buried near the end of the file) drove compliance from **0% to 100%** with zero legacy bleed, held prefix caching **above 83%**, and survived mid-run compaction intact.

There is a practical boundary here too: for routine rule refinements and card updates, **zero-click tail hot-evolution** is effortless and preserves your cache. If you overhaul an entire role's methodology from scratch inside a session carrying hundreds of thousands of tokens of old behavioral inertia, use **one-click generation reset** from Part 1 with a clean handoff summary instead.

---

## Packaging the Whole Runtime Into a One-Minute Plugin

Putting both parts together, running 2–4 layer AI teams reliably on real workloads has nothing to do with prompt theatrics. It comes down to three interlocking engineering boundaries:

- **Compounding roles:** Local three-tier Markdown, on-demand card loading, 1-on-1 coaching, and a human diff gate.
- **Controllable teams:** Federated multi-root sessions, multi-pane direct `@seat` access, per-role model mixing, live partial reorg, and single-seat generation resets.
- **Resilient concurrency:** One-hop encapsulation, tri-state optimistic scopes, pure-async host buffering with scale-adaptive straggler guards, turn isolation against swallowed reports, append-only hierarchical briefs, compaction recovery, and zero-click hot evolution.

**`dsh-role-team`** runs natively inside DeepSeek Harness with zero parallel runtime overhead, built-in team task boards, and scheduled jobs. Existing users keep lossless dual-engine compatibility and can migrate active lineups into the multi-layer engine in one click.

![dsh-role-team architecture embedded natively in DeepSeek Harness with federated multi-root sessions and local Markdown memory](./assets-en/architecture-en.png)

### Try It in One Minute

```sh
dsh plugin add dsh-role-team@0.7.0-rc.2
```

- **GitHub Repository & 10-Minute Quickstart:** [github.com/ZhangjiaxinGZS/dsh-role-team](https://github.com/ZhangjiaxinGZS/dsh-role-team) (includes a 5-role product engineering starter pack, complete formal design equations, and full benchmark reports)

If you are building multi-agent workflows, or want the engineering standards you teach AI to actually compound as local assets, install it on a real project, open an issue, share a role pack, or drop a star on the repo.

---

### Series Navigation
- **Part 1:** [Stop Stuffing Skills Into a Single Agent: Role Memory, Federated Sessions, and Multi-Layer AI Teams](01-roles-memory-and-layers.en.md)
- **Part 2 (This Post):** Running 13 AI Agents in One Shared Workspace: Five Runtime Mechanisms That Keep Multi-Layer Teams From Collapsing

### References
- CrewAI repository: [github.com/crewAIInc/crewAI](https://github.com/crewAIInc/crewAI)
- Cognition multi-agent analysis: [Don't Build Multi-Agents](https://cognition.com/blog/dont-build-multi-agents)
- Cursor autonomous coding retrospective: [Scaling long-running autonomous coding](https://cursor.com/blog/scaling-agents)
- Gas Town repository: [github.com/gastownhall/gastown](https://github.com/gastownhall/gastown)
- Claude Code Agent Teams docs: [code.claude.com/docs/en/agent-teams](https://code.claude.com/docs/en/agent-teams)
- UC Berkeley multi-agent failure taxonomy (NeurIPS 2025): [Why Do Multi-Agent LLM Systems Fail? (MAST, arXiv:2503.13657)](https://arxiv.org/abs/2503.13657)
- Anthropic prompt caching guide: [Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- LangGraph repository: [github.com/langchain-ai/langgraph](https://github.com/langchain-ai/langgraph)
