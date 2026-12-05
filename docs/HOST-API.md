# Host Runtime & RPC API

This document describes the internal Host runtime storage layout, concurrency contracts, and typed RPC methods exposed by `dsh-role-team`. For end-user installation and usage, see the main [README](../README.md).

## Storage & Snapshots

The Host provides the plain-text role library, coaching sessions, native team orchestration, revision controls, and seat replacement. The client workbench binds a separate live conversation to each seat. Run `npm run typecheck` and `npm test` for development checks.

The Host's `roleStoreDir` setting defaults to `~/.dsh-role-team/roles/`. Store one UTF-8 `role.md` per role and one Markdown file per memory in `memories/`. Each file's YAML `id` matches its role directory or memory filename. Use lowercase ASCII letters, digits, hyphens, and underscores for IDs. Display names, titles, and bodies support Unicode. See [DESIGN.md](./DESIGN.md) for format examples.

- Valid editor saves automatically create numbered snapshots.
- Every team loads the latest published settings and experience on its next turn. A turn already in progress keeps its starting revision.
- Every saved experience enters the next snapshot, including older files marked draft or archived. Delete an experience to remove it from future snapshots.
- An invalid source file yields its path and line along with the last valid revision.
- Deleting a role through the API moves it to `.retired/` so its old snapshots remain readable and its ID remains reserved.

## Update Checks

The workbench checks for updates when opened and every six hours. Registry installs use the compatible stable version offered by DSH. Git installs check GitHub Releases and open Plugins when a newer release is available. Local tarball installs and hosts without plugin management show the release link and manual upgrade commands. Set `checkUpdates: false` on the `role-team` plugin entry to disable workbench checks.

## Host API (`roleTeam`)

The `roleTeam` service exposes `listRoles`, `listMemories`, `readDocument`, `saveDocument`, `deleteDocument`, `readSnapshot`, `rescan`, `roleHistory`, and `restoreRole`.

- Wire contracts are exported from `dsh-role-team/shared`, and `dsh-role-team/remote` exports the mountable `TYPERT_REMOTE` descriptors.
- A document reference contains `roleId` and an optional `memoryId`.
- Pass `expectedHash: null` for creation or the SHA-256 returned by the last read for an update/deletion. A conflict returns both current disk text and proposed text. After a successful source write, inspect the returned `status.error` to check whether the entire role could publish.
- Web and Desktop plugin writers share a directory lock and recheck disk content immediately before replacement. External editors do not participate in that lock; an editor and the plugin renaming over the exact same file in the final check-to-rename interval remain subject to filesystem last-writer behavior.

## Training and Team Operations

The typed `roleTeam` methods take a single `request` object for each team or training operation. Full schemas live in [src/shared/runtime.ts](../src/shared/runtime.ts).

- **Training sessions**: Call `openTraining` with a role ID to open or create its current chat (concurrent opens share the same session). Call `createTraining` with a role ID and `mode` (`create`, `coach`, or `debrief`) for a fresh chat. Each training session gets an isolated sandbox under `<roleStoreDir>.training-sandboxes/<roleId>/` unless overridden via `workspaceCwd`. A debrief can link either an active or archived team via `sourceRunId`, and `read_team_transcript` accepts an optional `generation` to inspect earlier seat generations. During coaching, `update_role`, `remember_experience`, and `revise_experience` save changes directly with revision history for 1-click rollback.
- **Team lifecycle & temporary seats**: Call `createTeam` to open a fresh root and `addMember` (with optional `parentSeatId`, up to depth 8) to spawn continuable children. Leaders also receive a passive `add_team_member` tool (blocked for members) that only acts on explicit user requests to add a library role by name/ID or create a blank team-only temporary seat (`roleId: null`, inheriting the lead's current model without writing to `role_models`). `renameSeat` renames active temporary seats in place while keeping their wire address (`nativeAgentName`) immutable; `promoteSeat` converts an active or archived temporary seat into a published library role inheriting its current model and team permission, and opens a debrief chat with a native `@Team` draft pre-filled (never auto-sent). `list_agents` outputs stay synchronized with the live roster's latest display names. Route user text via `promptSeat` with the seat's current generation, a client-minted request ID, and `queue` (next turn) or `steer` (next step). `listTeams`, `getTeam`, `renameTeam`, `removeMember`, and `archiveTeam` manage teams and seats. Archiving retains logs; **Delete permanently** removes team, seat, and generation indexes while keeping native session logs and the role library intact.
- **Role adoption & seat reset**: Each seat adopts the latest published role revision on its next turn. Restoring a historical role setting creates a new revision while preserving long-term experience. Call `resetSeat` with the seat's current generation to rotate to a new native session ID with durable handoff recovery; use `listGenerations` for read-only historical session IDs.
- **Permissions & boundaries**: Managed sessions use the host default agent preset. Coaching and team sessions can use the host's configured MCP servers, browser, network, shell, and workspace tools under the selected native permission mode. Native cross-session lookup tools (`session_search`, `list_session`, etc.) and direct file-tool access to private role/session storage remain blocked, while workspace hardlinks and explicit user session references are allowed. Choose an agent mode in a blank coaching chat or when creating a team (DSH locks the mode after the first turn); child seats mirror the lead's permission preset or underlying custom sandbox/approval knobs.
