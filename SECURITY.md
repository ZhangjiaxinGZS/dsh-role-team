# Security Policy

## Supported Versions

Security fixes are maintained on the latest `0.5.x` release line targeting DeepSeek Harness `0.2.x` (`>=0.2.2-rc.5 <0.3.0`).

| Version | Supported |
| --- | --- |
| `0.5.x` | Yes |
| `< 0.5.0` | No — please upgrade to the latest release |

---

## Security Architecture & Built-In Isolation Boundaries

`dsh-role-team` runs inside the DeepSeek Harness (DSH) host runtime and enforces explicit isolation boundaries for every managed coaching session, team seat, temporary seat, and temporary subagent (`src/host/isolation/index.ts`):

1. **Cross-session lookup tool blocking**
   - Eight host lookup tools are masked from the tool registry and denied at execution time in all role/team sessions:
     `session_search`, `session_event_search`, `session_trace`, `session_event_trace`, `session_event_read`, `session_reference`, `list_workspace`, and `list_session`.
   - Generated mention titles and migration prompts escape `dsh-session:` markers so stored labels are treated strictly as data.
2. **Physical filesystem fencing (built-in file tools)**
   - Built-in DSH file tools (`read`, `read_image`, `write`, `edit`, `glob`, `grep`, `str_replace_editor`, `apply_patch`) are blocked at `tools/pre-execute` from accessing:
     - The role library (`~/.dsh-role-team/roles/` or custom `roleStoreDir`),
     - Team metadata and briefs (`~/.dsh-role-team/teams/`),
     - The DSH home directory (`$DSH_HOME` or `~/.dsh`),
     - Foreign training sandboxes belonging to other roles or sessions.
   - Team workspace creation rejects any directory overlapping with `roles/` or `teams/`.
3. **Seat-scoped memory & leader-only tool boundaries**
   - Scenario-triggered role experiences are registered as seat-scoped native skills (`role-exp-*`) bound strictly to `options.scope === agent`, preventing child or sibling seats from reading another seat's memory library.
   - Only team leaders may execute `update_team_brief`, `add_team_member`, or manage team schedules (`team_schedule_*`); `interrupt_agent` is restricted to active descendants in the caller's own team.
4. **Isolated coaching sandboxes**
   - Directory-free 1-on-1 coaching sessions automatically run inside a fresh empty sandbox under `<roleStoreDir>.training-sandboxes/<roleId>/session-*`.

---

## Permission Defaults & External Tool Risk Boundaries

Please review these intentional defaults and platform boundaries before running untrusted prompts or repositories:

- **First coaching chat defaults to Full access (`danger-full-access`)**: Unless a role defines an explicit `defaultPermission`, its very first 1-on-1 coaching conversation starts with Full access so you can interactively test tools and refine workflows. You can switch to a read-only or workspace-restricted permission preset directly in the composer at any time, or set a restrictive **Default permission** on the role profile before starting coaching or creating a team.
- **Team permission inheritance**: Child team seats mirror the team lead's permission preset (including custom permission settings since `v0.4.7`). Setting a stricter preset on the lead propagates across active seats.
- **Shell commands, browser tools, and external MCP servers**: `dsh-role-team`'s path guards operate at the DSH built-in file-tool boundary. Shell/terminal commands, browser automation, and third-party MCP servers execute under the OS/sandbox permissions granted by DeepSeek Harness and your operating system—they are **not** sandboxed by this plugin's file-tool filter. Use restricted DSH permission presets and OS sandboxing when working with untrusted codebases or external inputs.
- **Update checks**: By default, the host checks `https://api.github.com/repos/ZhangjiaxinGZS/dsh-role-team/releases/latest` every 6 hours without credentials (`credentials: 'omit'`). Set `checkUpdates: false` on the `role-team` plugin entry to disable outbound update checks completely.
- **Offline artifact verification**: Every GitHub Release publishes `SHA256SUMS.txt` alongside the `.tgz` archive so you can verify integrity with `shasum -a 256 -c SHA256SUMS.txt` before installation.

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub issues or pull requests.**

Instead, report them privately using either of the following channels:

1. **GitHub Security Advisories (preferred)**: Open a private report at
   `https://github.com/ZhangjiaxinGZS/dsh-role-team/security/advisories/new`
2. **Direct email**: Send details to `zhangjiaxingzs@foxmail.com` with the subject `[SECURITY] dsh-role-team: <short summary>`.

Please include:
- The affected `dsh-role-team` and DeepSeek Harness versions,
- Steps to reproduce or a minimal proof of concept,
- Any relevant tool call trajectories or sanitized logs, and
- The potential security impact.

We aim to acknowledge private reports within **72 hours** and will coordinate remediation and disclosure with you once confirmed.
