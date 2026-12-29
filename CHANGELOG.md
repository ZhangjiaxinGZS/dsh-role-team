# Changelog

All notable changes to `dsh-role-team` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.7.1] - 2026-12-29

Stable `0.7.x` release adding full **DeepSeek Harness `0.4.0-rc.1`** dual compatibility (`^0.3.0-0 || ^0.4.0-0`), the visual **Model & Reasoning Effort Routing Canvas**, **Reading Scroll Lock & Width-Reflow Anchor Conservation**, unified **Charter / Group Brief handover**, and multi-agent **resilience & stall-recovery** hardening.

### Added
- **DeepSeek Harness `0.4.0-rc.1` dual compatibility (`^0.3.0-0 || ^0.4.0-0`)**:
  - Updated `engines.dsh` and peer dependency ranges (`@deepseek-ai/cordis ~4.2.0 || ~4.3.0`, `@deepseek-ai/schemastery ~3.20.0 || ~3.21.0`, `@deepseek-ai/dsh-* ^0.3.0-0 || ^0.4.0-0`) to run seamlessly across both `0.3.x` and `0.4.x`.
  - Migrated sidebar session search to `0.4.0-rc.1`'s streaming `AsyncIterable<SessionSearchFrame>` with cross-batch deduplication (retaining `0.3.x` fallback) and mirrored the new `sidebar.workspaces.header.action` slot.
  - Migrated overflow compaction & retry hooks to `0.4.0-rc.1`'s unified `'agent/request-finish'` event (including `max-tokens` lowered-cap `beforeResend` deferred compaction).
  - Migrated workspace directory lookup to `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` with `0.3.x` fallback.
  - Added compatibility for `0.4.0-rc.1` side-margin `WidthHandle` wheel forwarding and chat-column width reflows.
- **Visual Model & Reasoning Effort Routing Canvas (`ModelRoutingModal`)**:
  - Accessible from each active team's `⋯` menu in the team list; displays a clean dot-grid canvas with color-coded Bezier connections between model/reasoning-effort nodes and org-tree department groups.
  - Supports single-click multi-select, marquee selection, whole-department group drag-and-drop, compact single-line reasoning effort dropdowns (handling long 7+ effort lists cleanly in both light and dark themes), `role-default` vs. `override` inheritance tracking (`modelSource`), global role-default follower sync (`roleDefaultFollowers`), and saved team model presets (`listModelPresets`, `saveModelPreset`, `deleteModelPreset`).
- **Reading Scroll Lock & Width-Reflow Anchor Conservation (`ReadingScrollLock`)**:
  - Stops incoming streaming tokens and teammate reports from pulling the viewport away while reading; keeps own-sent replies anchored at the top of the new answer instead of chasing the tail.
  - Suppresses the floating "new content below" / "generating" pill while already reading the very last turn—showing it only when reading earlier messages (2nd/3rd/4th+ from last) with newer content below the visible area (accounting for sticky composer occlusion).
  - Preserves exact visual anchor position across seat switches and when opening/closing the right preview sidebar or adjusting column width, and keeps native HTML/changed-files/plan/subagent cards clickable to open the right preview pane.
- **Team collaboration resilience & brief handover**:
  - Added host-level background stall & quiescence resilience (`background-watchdog.ts`), standing-rule & living-delegation enforcement, fork/sidebar state synchronization, and one-board-per-manager Charter & Scoped Brief clarity with seamless leader handover.

### Fixed & Improved
- Made member rows clickable across the full row width in the org/member list, aligned single-column member panes with DSH's native main conversation width axis on narrow laptop screens, and decluttered the BriefPanel header.
- Hardened straggler-guard timing test timeouts for loaded CI runners and expanded automated verification to **44 test suites / 1,338 passing tests**.

## [0.7.0] - 2026-12-23

First stable `0.7.x` release, graduating the federated multi-root multi-agent runtime, pure-async host kernel (`stagedReports`, `pendingSchedules`, `QuestionCoalescer`, `interruptEpoch`), live `ctx.jobs` & private subagent activity awareness, anti-split-brain arbitrary-layer intervention, localized locks, and DSH Go / mobile workbench from `0.7.0-rc.1`–`0.7.0-rc.2`.

### Fixed & Improved (since `0.7.0-rc.2`)
- **Clean whole-team pause with private subagents & subagent-owned background jobs (`interruptTeam`)**:
  - Cancels all live private descendant subagents (local, nested grandchild, and external) deepest-first, plus awaits and kills `ctx.jobs` owned by both seats and their private subagents.
  - Holds affected idle seats inside native `agent.runMaintenance()` with a scoped `subagent-settled` inbox guard until `subagent/end` completes—preventing `dsh-subagent`'s `notifySettlement` from ghost-waking paused seats while keeping every seat reusable for future subagents (avoiding `drainDescendants`'s permanent root-closing latch).
  - Updated legacy `native-tree-v1` `interruptTeam` to stop non-seat running descendant subagents deepest-first as well.
- **Unified skill-based experience layering & compaction recovery in coaching sessions**:
  - Replaced full-body experience inlining in private role coaching sessions with the shared `installMemoryLayering` (`role-exp-*` scoped runtime skills) and `ExperienceJournal` compaction recovery—cutting coaching prompt size dramatically for experience-rich roles (preventing single-message context bloat and upstream CLI truncation) while preserving live skill refresh on create/revise/delete/external-edit conflicts and accepting either `memoryId` or `role-exp-<memoryId>` in coaching CRUD tools.
- **Cleaner workbench footer**: Removed the redundant bottom `.rt-async-progress-bar` banner now that live running/delegated/approval states are already surfaced cleanly in the top member bar, expanded tree, and sidebar.
- **Documentation & Verification**:
  - Published native English two-part engineering deep dives (`docs/articles/01-roles-memory-and-layers.en.md`, `02-runtime-mechanisms-under-the-hood.en.md`) with 23 localized diagrams (`docs/articles/assets-en/`), added `screenshots.json`, and updated `README.md` / `README.zh-CN.md` for stable `v0.7.0` installation.
  - Verified with **1,279 / 1,279** passing automated tests across 37 test suites (including real `@deepseek-ai/dsh-subagent` nested-subagent pause regression tests).

## [0.7.0-rc.2] - 2026-12-22

### Added
- **Pure-async federated host kernel (`stagedReports`, `pendingSchedules`, `QuestionCoalescer`, `interruptEpoch`)**:
  - Removed synchronous `wait_agent` from the federated delegation path (retaining it only while a seat runs its own native private subagents); supervisors delegate and return to idle immediately while the UI clearly surfaces live awaiting-delegation progress.
  - Moved barrier-buffered child reports out of session `nextStep` inboxes into a host-persisted `stagedReports` staging ledger inside `delegations-<hash>.json`, preventing mid-wave questions or human private chats from prematurely draining half-wave results, and flushing cleanly on wave completion or bounded adaptive straggler checkpoints (up to `maxWakes = 3`, re-arming only on new arrivals).
  - Added durable cross-turn `pendingSchedules` obligations so middle managers triggered by `reportToParent: true` schedules never emit premature "dispatched" reports before sub-delegations finish.
  - Added a `1,500ms` fixed-window non-urgent upward `question` coalescer for idle supervisors with `0ms` immediate preemption on human messages (verified `5ms` live), urgent signals, or wave flushes.
  - Added per-run monotonic `interruptEpoch` and `waitForRunDeliveries` to make `interruptTeam` race-free against in-flight parallel `send_message` confirmations, leaving zero zombie delegations and zero ghost wakeups.
- **Native `ctx.jobs` background-command & private-subagent live activity awareness**:
  - Integrated DSH `ctx.jobs` and live native private subagent tracking into settlement gating, quiescence protection, `interruptTeam` (native `jobs.wait` before `jobs.kill` to suppress `dsh-tool-jobs` ghost wakeups), `getFederatedTeam().busySeatIds`, and `listTeams().busySessionIds`.
  - Synchronized live spinning indicators across the top member bar, `"N running"` summary badge, expanded member tree, team list, and main sidebar folding whenever a seat is running a turn, background job, or private subagent, while suppressing false intermediate completion dots.
- **Anti-split-brain arbitrary-layer human intervention & localized management controls**:
  - Direct read-only human chat with any seat stays completely silent to supervisors; when a direct chat performs real write work, the host parks a non-waking 1-hop `[静默同步]` passive memo for the direct supervisor (keeping idle supervisors idle and leaders undisturbed).
  - Added explicit non-closing interim milestone reports (`send_message(..., intent: "report", final: false)`).
  - Replaced global busy-team locks with localized locks (adding members, renaming, resetting idle seats, editing briefs, and updating schedule scopes work concurrently while another seat is busy).
  - Added in-place seat role switching (`previewTeamReorg.roleChanged` + `commitTeamReorg`), `unarchiveTeam` one-click archive restoration, smooth schedule handling on seat removal (`pause` / `transfer`), and `dispatchTask` to dispatch manual TaskBoard items directly into live delegations that auto-complete on settlement.
- **Workbench de-jargoning, 4-state UI, and DSH Go / mobile alignment**:
  - Stripped machine-only protocol framing from both collapsed previews and expanded message bodies, rendered image/file blocks cleanly instead of raw JSON, surfaced live leader progress bars and 1-click pending-approval jumps, unified member row actions/menus, and simplified default schedule forms.
  - Unlocked 3–4 layer Team Charter editing, one-tap Stop Team, and running vs. approval status separation in DSH Go, and grouped mobile web menus cleanly.

### Fixed
- **Antigravity / Go RE2 JSON Schema compatibility for coaching tools**: Moved `\u2028`/`\u2029` line-separator validation in `memoryMeta.shape.when` and `memoryWriteFields.shape.title` from `.regex(...)` to `.refine(...)`, keeping `^[^\r\n]+$` in emitted JSON Schema so `remember_experience` and `revise_experience` validate cleanly under Draft 2020-12 Go RE2 validators (such as Antigravity executors).
- **Model-agnostic unanswered-`question` settlement**: Removed the brittle empty-text hash convention so seats outputting polite waiting phrases after `send_message(parent, intent: "question")` reliably keep parent delegations open across DeepSeek, Codex, and Gemini models.
- **Clean plugin unload/reload ordering**: Awaited idempotent `lastFederation?.dispose()` before closing the `role_team_federation` storage domain in `src/host/index.ts`, eliminating `domain "role_team_federation" is closed` errors during live subagent `pre-step` hooks; switched `listTeams` native-tree busy lookup to `this.ctx.get('agents')`; added `repeat-tool-reminder` to `ambientKinds`.
- **Team Charter encapsulation preserved**: Kept Team Charter strictly 1-hop visible to `L1 + L2` (with middle managers translating group-relevant constraints into 1-hop Scoped Briefs).

### Documentation & Verification
- Synchronized `README.md`, `README.zh-CN.md`, `docs/articles/`, `docs/FEDERATION-COLLABORATION-THEORY.md`, `docs/FEDERATION-IRON-LAWS.md`, `docs/DESIGN.md`, `docs/HOST-API.md`, and updated architecture/mechanism diagrams for the pure-async host kernel.
- Verified with **1,277 / 1,277** passing automated tests across 37 suites and live DSH `0.3.0-rc.4` + DeepSeek 4.1 Flash (`low`) runs: `Exp C1–C6` adversarial checks, Commit0 Cookiecutter 4L (`367/367`, `6.40m`), Commit0 Jinja 3L 13-seat (`851/851`, `99.14%` KV cache, `-82.5%` messages), and AutomationBench 3L (`81/81`, `100.0%`, `4/4`).

## [0.7.0-rc.1] - 2026-12-21

### Added
- **Federated multi-root team engine (`federated-roots-v1`)**: Every team seat runs as an independent DSH root session with its own model, permission preset, compaction lifecycle, and direct user chat—coexisting cleanly alongside legacy `subagent` teams.
- **Arbitrary-depth visual org tree & live restructuring**: Added `OrgTreeView` for creating and inspecting flat or multi-layer teams with hot reparenting, leader handoff, seat insertion/removal, undo, empty middle-manager duty hints, and one-click **Copy team lineup** to spin up a federated team from an existing hierarchy.
- **One-hop department encapsulation & `canDelegate`**: Enforced strict one-hop visibility (each seat only sees its parent, direct reports with a 1-bit `canDelegate: boolean` fact, and same-parent peers). Descendant role titles, sessions, and internal state are never bubbled up to prevent cross-department misrouting; a manager's own role definition declares its department's external interface.
- **Team Charter + Scoped Briefs**: Split shared team context into a read-only **Team Charter** visible across the team and per-manager **Scoped Briefs** restricted to each manager's direct subtree, delivered through cache-preserving message suffixes.
- **Decoupled fan-in (`independent` edges & scoped `wait_agent` modes)**: Added optional `independent: true` on `send_message` delegations and `mode: "barrier" | "any" | "all"` (default `"barrier"`) on `wait_agent`, allowing independent long-running delegations to settle on their own track without blocking fast-batch barrier releases (`134.69s → 33.72s`, `−75.0%` fast-batch latency in live A/B verification) and waking immediately whether the supervisor is idle or inside `wait_agent`.
- **Scale-adaptive straggler early-release guard**: Added a single-shot wave checkpoint (`W(k, d1) = clamp(min(B/k, α·d1), W_min, W_max)`, default `B = 180s`, `α = 2`, `W_min = 30s`, `W_max = 180s`) with restart recovery (`recoverPending`) that wakes a manager once when buffered completions wait behind an unannounced slow sibling, while producing `0` spurious wakes on 4-layer 13-seat Cookiecutter (`367/367`).
- **In-generation immutable prefix $P_0$ & zero-click role/memory hot evolution**: Kept each seat's initial system prompt $P_0$ byte-identical across its generation (preserving KV prefix cache) with a `+21`-token static delegation clause, turn-boundary (`step === 1`) delta injection (`<role-upgrade-delta>`), `RED LINE` invalidation of updated/deleted same-name cards already read in the session, bounded inline bodies vs. truncated preview + mandatory `skill` re-read for oversized cards (`> 3,000` chars), and automatic delta re-injection after `/compact` or `CONTEXT_WINDOW_EXCEEDED` eviction.
- **Unified `wait_agent` state machine & host-level `IdleQuiescenceWatchdog`**: Distinguished `nextStep` direct interjections (`input_arrived`) from queued `nextTurn` messages (`queued_input_waiting`, never re-sleeping while unread queued inputs wait), aligned `independent: true` wakeups across waiting and idle supervisors, and moved silent-deadlock detection into a deduplicated host watchdog so exiting `wait_agent` to chat with the user never drops deadlock protection.
- **Cross-layer human authority & one-click Stop Team (`interruptTeam`)**: Kept mid-turn human interjections (`mixed`) flowing smoothly, stopped idle/paused direct chats with non-leader seats from spamming idle supervisors or prematurely closing open delegations, added explicit single-seat manual-stop attribution (non-urgent, instructing supervisors not to auto-reassign), and added `interruptTeam` with zero ghost wakeups—surfaced conditionally (only while running, with a confirmation modal) inside the expanded member tree header and team list `⋯` menu.
- **Sidebar team folding, permanent native session purge, and workbench polish**: Folded multi-root member sessions into each team's single workspace leader row in the main DSH sidebar (leader-only unread/failed dots with full-team running/approval rollup), permanently purged all native member sessions and reset generations on single or batch team deletion, added active-seat snap-back on the top member strip, fixed bracketed settlement headers and collapsed direct-message previews, enabled opening Markdown/file links in the right preview pane, aligned DSH Go 2-level Team Charter editing and `@mention` disambiguation, and hardened atomic schedule editing.
- **Write-scope overlap ledger, `directReportsLoad`, and turn vs. causal thread isolation**: Added optional `scopes` on delegations with soft `externalScopeConflict` / `pending_release` warnings, surfaced live `directReportsLoad` in dispatch receipts, isolated running peer `question`/`handoff` wakes via `followup`, added hidden `team-delivery-boundary` reminders (`visibleInChat: false`), and included running native private subagents in `hasOpenChildren`.

### Changed
- **Broad DSH `0.3.x` compatibility**: Relaxed `engines.dsh` and all `@deepseek-ai/dsh-*` `peerDependencies` from exact `0.3.0-rc.2` to `"^0.3.0-0"`, upgraded `devDependencies` to DeepSeek Harness `0.3.0-rc.4`, and expanded automated verification to **1,259 / 1,259** passing tests across 36 suites.
- **Clearer tool & desktop policy contracts**: Clarified `send_message`, `list_agents`, user-priority escalation/cancellation, and desktop blocker handling (distinguishing immutable sandbox walls from user-resolvable blockers).

### Documentation
- Added `docs/FEDERATION-IRON-LAWS.md`, `docs/FEDERATION-COLLABORATION-THEORY.md` (Formulas 1–10, Decisions 1–11), and updated `docs/DESIGN.md`, `docs/BENCHMARKS.md`, `README.md`, and `README.zh-CN.md`.

## [0.6.0-rc.3] - 2026-12-16

- Team members now check assignments for missing information and hidden assumptions. When a finding affects a teammate, they share the evidence and ask that teammate to verify it.
- In delegation mode, leaders set goals and acceptance criteria while specialists choose how to investigate and verify their work. Leaders check assumptions and evidence before presenting conclusions.

- 成员接单后主动检查遗漏和隐含前提。发现影响同级工作的情况时，主动交接依据和待核问题，请对方验证并反馈。
- 委派模式下，队长明确目标和验收标准，专责成员自主选择探索方向、工具和验证步骤。队长在提交结论前核查关键假设和证据，补齐缺口或说明适用边界。

## [0.6.0-rc.2] - 2026-12-15

- Target DeepSeek Harness 0.3.0-rc.2.
- Allow explicit deletion of a saved experience in coaching. Show the title before manual deletion and return the memory ID when saving a lesson.
- Record coaching changes in session events so native, PTC and bridged calls share one change card. Recover confirmed changes from older AGY sessions.

## [0.6.0-rc.1] - 2026-12-14

- Target DeepSeek Harness 0.3.0-rc.1 and align the Cordis and Schemastery peer dependencies with the RC host. Keep plugin 0.6.0-alpha.1 on DSH 0.3.0-alpha.1.

## [0.6.0-alpha.1] - 2026-12-12

- Target DeepSeek Harness 0.3.0-alpha.1 for session observation, model selection, member activation, client slots and tool registries. Use the 0.5 series with DSH 0.2.2-rc.5.
- Remind the leader to check outstanding assignments when overflow recovery removes the active delegation policy before an in-step retry. Keep the original policy, brief and normal compaction behavior.
- Restrict cross-session messaging inside managed teams. Use bounded inline experience text when a PTC root hides its skill binding.

## [0.5.5-rc.1] - 2026-12-12

- Restore a short assignment check on overflow retries that remove the active leader policy on DSH 0.2.2-rc.5.

## [0.5.4] - 2026-12-08

### Added
- **DSH Go (`dshGo v1`) native Flutter plugin support**: Added optional `ctx.dshGo` host integration and `dshGo` manifest (`pulse` live team status strip, `open-workbench` composer action, unified 4-tab `workbench` sheet for Seats | Brief | Tasks | Overview, and global `overview` page). Outside a team session or in global overview, active teams expand inline via client-local v2 `accordion` panels for seat interrupt/reset, CAS-guarded Team Brief edits, and task summaries—plus a one-tap **Open Web Workbench** (`{ type: "open", page: "web" }`) shortcut into DSH Go's built-in WebView.
- **Dedicated mobile web layout (`<= 768px`)**: Added a phone-first single-column team card list, full-screen single-seat chat with bottom seat switcher, 85dvh team brief/task/schedule drawer, mobile role library flow, and `data-dsh-adapt="off"` compatibility with `dsh-mobile`.
- **Member seat `@file` mentions & file drop**: Enabled workspace `@file` autocomplete (with directory drill-down, coexisting below `@member`) and non-image document/code file drops on child member seats (`rt-child-*`)—inserting `@path` chips inside the workspace on Desktop, inlining UTF-8 text/Markdown files up to 64 KB on Web, and passing pure image drops untouched to the host.
- **One-click copy team lineup**: Added **Copy team lineup** to active and archived team menus to clone a team's formal hierarchy, `leaderPolicy`, and available seat model overrides into a new team draft (filtering temporary/removed/unavailable seats and reparenting surviving subtrees automatically without copying briefs or schedules).

### Fixed
- Declared `@deepseek-ai/dsh-file-reference` explicitly in `devDependencies` and synchronized `package-lock.json` peer dependency ranges for clean `npm ci` builds.

## [0.5.3] - 2026-12-07

### Added
- Active team leaders appear under their project in the sidebar. At startup, existing active teams are attached to their workspace and missing `Team · ` or `团队 · ` title prefixes are restored.
- Team sessions display a trailing badge alongside the scheduling icon. Select a team session to open its workbench.

### Fixed
- Workbench settings give the team name and workspace directory a full-width row each. Long paths wrap on narrow screens, with Save and Copy beside their fields.

### Documentation & Governance
- Adopted the flat blue-green `R+T` plugin icon (`icon.svg` and 512×512 `icon.png`) and matching monochrome `R+T` sidebar navigation icon (`src/client/registration.tsx`).
- Added the 5-role Product R&D Starter Role Pack and 10-minute conversational coaching walkthrough under `examples/starter-roles/`.
- Added open-source governance files (`CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md`, GitHub issue/PR templates) and CI `pull_request` validation with optional npm provenance publishing.
- Updated `README.md` and `README.zh-CN.md` with GitHub Raw image URLs, host compatibility matrix, Mainland China mirror tips, `dshfind` badges, feedback/release cadence, and brand compliance notice.
- Expanded `package.json` metadata (`description`, 26 discovery `keywords`, `CHANGELOG.md` in `files`, and `>=0.2.2-rc.5 <0.3.0` peer dependency range).

## [0.5.2] - 2026-12-06

### Changed
- **Tighter Team Brief budget & resizable drawer**: Tightened the shared Team Brief budget to 1,000 words and added a draggable pane divider for resizing the team drawer in the workbench.

### Documentation
- Added Terra H6-A/B, Astra H6-B (`k=3`), S3 (`k=3`), and `v0.5.1` four-wave brief handoff benchmark results to `docs/BENCHMARKS.md` and both READMEs.

## [0.5.1] - 2026-12-06

### Changed
- **Word-based Team Brief budgeting**: Switched Team Brief length enforcement to word counting, distinguished slash-separated prose from file path references, skipped expensive word counting for oversized briefs, and kept shared goals visible in the brief panel.

### Documentation
- Reported AppWorld, temporary-role transfer, 400-card rule lookup, and Vue 3 sprint results, and restored memory review and coordination benchmarks across `README.md` and `README.zh-CN.md`.

## [0.5.0] - 2026-12-05

### Added
- **Leader-requested temporary seats (`Temp`) & reviewed role promotion**: Added team-only blank temporary seats (inheriting the Lead's model without cluttering the role library) and in-place promotion (**Save as a library role**) pre-filled with a concise two-paragraph `@Team` review debrief draft.
- **Structured promotion debriefs**: Added item-by-item profile review before updating a promoted role's profile.

### Changed
- **Scenario-triggered experiences**: Unified all role experiences to use scenario triggers (`when`) for selective on-demand recall.
- **Live roster descriptions**: Refreshed `list_agents` descriptions dynamically from the live team roster.

### Fixed
- Preserved temporary seat selections across refreshes, recovered cleanly from unavailable promotion drafts, and pinned member menu actions to the exact seat that opened them.

### Documentation
- Documented `v0.5.0` temporary seats (`docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md`), promotion debriefs, and updated `docs/HOST-API.md`.

## [0.4.7] - 2026-12-05

### Fixed
- **Cross-version hot-upgrade isolation**: Isolated legacy sessions cleanly during in-place plugin hot upgrades.
- **Coaching edits & custom permissions**: Accepted explicit coaching edits cleanly and mirrored custom team permission settings across active team seats.

## [0.4.6] - 2026-12-05

### Added
- **Stale Team Brief reminders**: Added leader-side reminders on human turns when the shared Team Brief falls behind recent team progress.

### Documentation
- Redesigned both READMEs with a beginner-first narrative, concise comparison table, human-gated memory rationale, and archived `v0.4.5` Codex closing benchmarks (311k HP v3 Formal, `interrupt_agent`, and human-gated memory).

## [0.4.5] - 2026-12-04

### Fixed
- **Hot-reload & per-agent Cordis child fibers**: Scoped per-agent hooks, tools, prompt sections, and skill providers to disposable child fibers of `agent.ctx`. In-place plugin upgrades now cleanly detach old hooks, drain queued state writes before closing storage, and automatically reattach live team and coaching sessions without restarting DeepSeek Harness.

### Documentation
- Added genuine DeepSeek Harness `v0.4.5` English/Chinese UI screenshots, unified architecture diagrams, `docs/BENCHMARKS.md`, and `docs/HOST-API.md`.

## [0.4.4] - 2026-12-04

### Changed
- **Universal delegation priority**: Strengthened the default delegation-first policy so team leaders prioritize delegating specialist and execution work to matching roster roles and explicitly recognize that teammates share the same workspace, host tools, and MCP servers.

### Documentation
- Added `v0.4.3`–`v0.4.4` benchmark reports and visual charts.

## [0.4.3] - 2026-12-04

### Added
- **Silent member admission**: New team seats are admitted with `0` LLM calls (short-circuited on the initial boot step), eliminating greeting overhead and idle wakeups.
- **Coach seats with roundtrip return**: Launch 1-on-1 coaching or debriefing directly from any active team seat menu and return to the original team view and layout afterward.
- **Soft-remove idle members**: Remove idle leaf team members from seat menus, filter archived seats out of `list_agents`, and deliver removal notices without waking idle seats.
- **Team renaming**: Rename teams directly from workspace settings and sidebar list menus.

### Changed
- **Input-first selective experience recall**: Guided seats to read task inputs first before selectively loading matching `role-exp-*` experience cards.
- **Compaction & prompt polish**: Guarded against duplicate team brief and leader policy re-injection after partial compactions, hid internal host context cards (`team-brief`, `team-policy`, `team-roster`) from chat feeds, and converged final delivery and task-board polling prompts.

## [0.4.2] - 2026-12-02

### Added
- **Targeted descendant interruption (`interrupt_agent`)**: Scoped `interrupt_agent` to active descendants in the caller's team by roster address and returned immediately upon acceptance, enabling leaders to redirect a single off-track or stuck seat without stopping the rest of the team.

## [0.4.1] - 2026-12-01

### Added
- **Verified experience migration gate (`MigrationGate`)**: Gated workspace entry when existing roles contain legacy experience cards missing `on_demand` routing triggers, guiding an automated coaching pass and waiting for native coach quiescence before retrying.

> **Upgrade note (`v0.4.0` / `v0.4.1`+)**: Users upgrading from `v0.3.x` with existing role memories will see the one-time Migration Gate on first entry so legacy cards receive structured scenario triggers (`when`) for seat-scoped skill loading.

## [0.4.0] - 2026-12-01

### Added
- **Layered long-term memory via native skills**: Split role memories into bounded `inline` context (up to 16,000 characters) and `on_demand` cards exposed as seat-scoped `role-exp-*` native skills, preventing cross-seat leakage and avoiding full-library context bloat.
- **Targeted coaching for untagged memories**: Offered coaching flows to classify `on_demand` memories missing trigger conditions while preserving coaching metadata.

### Changed
- Clarified team wakeup rules, final verification expectations, and coaching memory quality constraints.

## [0.3.5] - 2026-11-30

### Changed
- Clarified general team collaboration contracts covering ownership boundaries, staged sample/milestone reviews, and verifiable delivery evidence.

## [0.3.4] - 2026-11-30

### Added
- **Native plugin update jump**: Workbench update notifications now detect DSH registry/git plugin channels and jump directly to the DeepSeek Harness Plugins detail page for native one-click updates.

## [0.3.3] - 2026-11-30

### Added
- **Read-only team review in role training**: Reference teams via `@` inside 1-on-1 coaching sessions for read-only post-run debriefing.
- **Inline role & experience diffs**: Rendered line-by-line Markdown diffs for role version history and confirmed coaching updates directly in chat, including parentless PTC dispatches.
- **Live brief delivery to running seats**: Saving or clearing the Shared Team Brief now pushes updates to running seats at their next step in addition to syncing idle seats on resume.

### Fixed
- Protected existing role duties against accidental overwrite during coaching (`replaceAll: true` required for major rewrites), guarded coaching writes against host instructions, preserved workspace image drafts, and folded team reports cleanly across the entire chat turn.

## [0.3.2] - 2026-11-27

### Fixed
- Fixed session retention during client hydration and agent lookups during teardown.
- Restored the last active role workspace on client startup and preserved scroll positions when toggling the native preview outlet.
- Clarified scheduled task cards, improved portal sizing for team task previews, and folded routine closing notes into preceding member reports.

## [0.3.1] - 2026-11-26

### Added
- **Optional release update checks**: Added periodic GitHub Releases update detection (every 6 hours, configurable via `checkUpdates: false`) with a non-intrusive workbench notification.

## [0.3.0] - 2026-11-26

### Added
- **Per-role defaults**: Configure default model, reasoning effort, and permission preset directly on each role.
- **Live seat name resolution**: Workbench seat labels automatically reflect role renames.
- **Workspace directory copy**: View and copy the team workspace directory path from team settings.
- **Benchmark v2 suite**: Added isolated drivers, calibrated offline/live evaluation scenarios, and decision scorecards.

### Fixed
- Published joined seats before notifying the leader, preserved role settings during background refresh, and kept closing answers visible after same-turn team reports.

## [0.2.0] - 2026-11-26

### Added
- **Shared Team Brief with cache-first suffix sync**: Store team briefs in `~/.dsh-role-team/teams/<runId>/brief.md` with atomic file locks and CAS conflict detection, syncing updates as append-only message suffixes to preserve prompt prefix KV caching across turns, compactions, and seat resets.
- **Leader collaboration policies**: Select between delegation-first (with upfront requirement clarification), balanced collaboration, or custom policy rules per team.
- **Unified 3-tab team drawer**: Consolidated Team Brief, Task Board, and Schedules into a single workbench drawer with topology-aware report folding.

## [0.1.0] - 2026-11-25

### Added
- Initial public release of `dsh-role-team` for DeepSeek Harness `0.2.2-rc.5`:
  - Plain-text Markdown role and memory library (`~/.dsh-role-team/roles/`) with atomic cross-process locking, 10-revision snapshots, and rollback.
  - 1-on-1 role coaching in isolated sandboxes with direct `update_role`, `remember_experience`, and `revise_experience` tools.
  - Multi-column and single-column Team Workspace supporting nested subteams (up to depth 8), `@member` mentions, native shared task boards, team-scoped schedules, per-seat model selection, and durable seat replacement (`resetSeat`).
  - Cross-session tool isolation and physical path fencing verified on both Web and macOS Electron Desktop profiles.

[Unreleased]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.7.0-rc.1...HEAD
[0.7.0-rc.1]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.6.0-rc.3...v0.7.0-rc.1
[0.6.0-rc.3]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.6.0-rc.2...v0.6.0-rc.3
[0.6.0-rc.2]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.6.0-rc.1...v0.6.0-rc.2
[0.6.0-rc.1]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.6.0-alpha.1...v0.6.0-rc.1
[0.6.0-alpha.1]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.5.5-rc.1...v0.6.0-alpha.1
[0.5.5-rc.1]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.5.4...v0.5.5-rc.1
[0.5.4]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.4.7...v0.5.0
[0.4.7]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.3.5...v0.4.0
[0.3.5]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/ZhangjiaxinGZS/dsh-role-team/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.1.0
