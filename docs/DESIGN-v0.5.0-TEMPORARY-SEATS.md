# dsh-role-team `v0.5.0` 设计方案：队长被动增员与本队临时角色

> **状态**：已实现于 `v0.5.0`（含原生 `@ 团队` 胶囊草稿、2 段精简按需复盘提示词、`list_agents` 名称实时同步与多栏菜单锁靶修复）。
>
> **核心原则**：被动克制、零界面强感知、零冗余上限、人工把关长期记忆。

---

## 1. 产品原则与边界

1. **零主动打扰、零擅自拉人**
   - `src/shared/policy.ts` **零改动**：绝不向队长灌输“人数不够时主动建议加人”的策略。
   - 队长专用工具的说明里直接写死硬边界：**仅当用户明确提出补充成员或创建临时角色时调用；用户未提，严禁调用、严禁擅自加人，也严禁主动提议增补角色**。
2. **零界面强感知**
   - 普通用户的手动 `+ 添加成员` 弹窗保持 100% 原样，不加引导条、不加扩编提案弹窗。
   - 没开口使用该能力的用户，界面与体验与当前版本完全一致。
3. **临时角色 = 本队里的一个空白角色**
   - **不设人为人数上限**（与现有手动加成员一致，不做单队人数上限、不做临时席位上限）。
   - **不需要强制填写摘要（`summary`）或长人设（`instructions`）**：本质上就是一个在本队临时存在的空白角色，只需要一个名称（`name`），具体任务由队长像平时一样通过 `send_message` 直接派发。
   - **零污染全局库**：临时角色仅存活于当前团队，绝不写入 `~/.dsh-role-team/roles/`，切换模型仅落当前席位 `seat.selection`，绝不写入全局 `role_models`。
4. **人工把关长期沉淀**
   - 队长无权替临时角色改名，也无权将临时角色写入全局角色库；**改名与沉淀长期角色均仅由用户在 UI 手动触发**。
   - 沉淀经验绝不做后台黑盒自动总结，而是通过「原子转正 + 预填复盘提示词到输入框（不自动发送）」交由用户审阅触发、确认落盘。

---

## 2. 完整生命周期与交互链路

```text
[阶段 1 · 被动入队]
用户主动开口（不提就绝不触发、绝不推荐）
  └─ 队长调用唯一工具 add_team_member
       ├─ 拉角色库已有角色 ──▶ 按角色名 / roleId 匹配拉入（与现有长期席位 100% 一致）
       └─ 建本队临时角色 ────▶ 仅需 name（空白角色，roleId: null）
                              默认继承队长当前模型（用户明确指定则用指定模型），跟随团队权限

[阶段 2 · 团队内运行与手动改名]
成员栏临时席位显示低调「临时」徽章；右键 /「…」菜单仅对临时席位展示：
  ├─ 重命名 ────────▶ 仅临时角色可改名（长期角色不能改名）；仅 UI 手动改，队长无改名工具
  │                    renameSeat 原地改 displayName，保持底层 nativeAgentName 路由地址不变
  ├─ 换模型 / 重置 / 移除 ──▶ 换模型仅落 seat.selection，重置保留空白设定与 handoff
  └─ 沉淀为长期角色 ──▶ 进入阶段 3（活跃团队、已归档团队均支持）

[阶段 3 · 按当前名原子转正]
点「沉淀为长期角色」：
  ├─ 角色库无同名冲突 ──▶ 直接按当前 displayName 沉淀（无多余表单）
  └─ 角色库已有同名角色 ──▶ 提示冲突并让用户输入新名称后再沉淀
Host 执行 promoteSeat（团队串行队列内原子完成）：
  1. 读取该临时席位当前实际使用的模型（defaultModel）与当前团队权限档位（defaultPermission）
     调用 RoleStore.createRole 写入 ~/.dsh-role-team/roles/<newRoleId>/role.md（发布 rev-0001）
  2. 原地转正席位：roleId: null → newRoleId
     保留原 seatId / currentSessionId / currentGeneration / nativeAgentName（零中断、零失忆）

[阶段 4 · 预填复盘提示词（严控范围、不擅自发送）]
转正完成后：
  1. 自动为新角色创建 1 对 1 复盘会话（createTraining, mode: 'debrief', sourceRunId: runId）
  2. 跳转角色库（顶部保留「← 返回团队」横幅，记住原团队、原席位、布局与抽屉状态）
  3. 调用 DSH 原生草稿初始化 API（conversation.input.requestDraftInitialization）
     把复盘提示词直接预填进下方输入框（不自动发送），由用户审阅微调后回车发送：
     • 附带 @原团队 只读授权引用 + 指定仅读取本 seatId 自己的历史记录
     • 严禁读取或混入团队其他成员的工作与经验
     • 严禁写入具体业务 case、一次性项目名或临时路径；只提炼角色职责描述与通用方法论
     • 先给「角色设定 + 按需经验卡（on_demand）」草案，待用户确认后再落盘
  4. 用户确认保存后点「← 返回团队」，已原地转正的席位下一轮自动热加载新设定与新经验
```

---

## 3. 技术方案细则

### 3.1 队长工具（仅 1 个：`add_team_member`）
- **不额外增加 `list_available_roles` 工具**：避免膨胀队长工具列表。
- **成员端隔离**：[src/host/isolation/index.ts](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/host/isolation/index.ts) 中 `team === 'member'` 彻底禁用 `add_team_member`（原生与 PTC 均屏蔽）。
- **参数设计**：
  - `source: 'library' | 'temporary'`
  - 当 `source === 'library'`：传 `roleId` 或 `name`（按角色库 `name` 忽略大小写精确匹配）；若未命中，错误信息中附带当前角色库可用角色名列表供队长核对。
  - 当 `source === 'temporary'`：必填 `name`（1–80 字，去首尾空格）；可选 `model`（`{ provider, model, reasoningEffort? }`），**未传时默认读取并继承队长当前实际使用的模型**。
- **工具描述硬约束（中/英）**：明确规定“仅当用户明确提出补充成员或创建临时角色时调用；用户未提严禁调用、严禁擅自加人或主动提议”。

### 3.2 数据模型与向后兼容（[src/shared/index.ts](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/shared/index.ts)）
- `team_seats.roleId` 改为 `fileId.nullable()`（`null` 即代表本队临时空白角色，存量非空 `role_team.json` 100% 兼容、零迁移）。
- 运行时通过统一的 `resolveSeatSnapshot(row)` 收口：
  - `row.roleId !== null`：沿用现有已发布角色快照逻辑。
  - `row.roleId === null`：构造轻量内存虚拟快照（`publishedRevision: 0`、`role.meta = { id: row.seatId, name: row.displayName }`、`role.body = ''`、`memories = []`）。
- 模型记忆隔离：`selectSeatModel` 与 `observeSessions` 增加 `if (s.roleId)` 守卫，确保临时席位换模型只更新 `seat.selection`，绝不写入全局 `role_models`。

### 3.3 新增 Host RPC（[src/shared/runtime.ts](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/shared/runtime.ts) & [src/host/team-runtime/index.ts](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/host/team-runtime/index.ts)）
1. **`renameSeat({ runId, seatId, displayName })`**
   - 串行队列 `this.ordered(runId)` 内校验：`run.status === 'active'`、`seat.roleId === null`（**严禁长期角色调用**）、`seat.status === 'active'`、`!seat.joining && !seat.removing`。
   - 仅更新 `seat.displayName`（1–80 字），**保持 `seat.nativeAgentName` 不变**（不打断在途 `send_message`，不重启子会话）。
2. **`promoteSeat({ runId, seatId, name? })`**
   - 串行队列 `this.ordered(runId)` 内校验：席位属于 `runId`、`seat.roleId === null`；允许 `run.status === 'active' || run.status === 'archived'`；活跃团队下要求 `!seat.joining && !seat.removing`。
   - 默认名称取 `name?.trim() || seat.displayName`。
   - 自动解析该临时席位**当前实际使用的模型**（`seat.selection` 优先，其次该席位 live session / 队长当前模型）及**当前权限档位**（`run.permissionPreset` 若属于 `permissionPresetId` 合法值则带入 `defaultPermission`）。
   - 调用 `roles.createRole(finalName, undefined, { defaultModel, defaultPermission })` 原子创建并发布 `rev-0001`；若命中 `duplicateRoleName` 重名冲突，直接返回冲突错误，**不改动任何席位状态**。
   - 成功后原地更新 `team_seats[seatId]`：`roleId = newRoleId`、`displayName = finalName`、`adoptedRoleRev = 1`、`adoptedMemoryRev = 1`、`pendingRoleRev = null`、`pendingMemoryRev = null`，保留 `currentSessionId` / `currentGeneration` / `nativeAgentName` 不变。

### 3.4 团队复盘增强（[src/host/training/team-review.ts](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/host/training/team-review.ts)）
1. 将 `overviewOutput.seats[].roleId` 的 JSON Schema 改为 `{ oneOf: [{ type: 'string' }, { type: 'null' }] }`，避免团队存在临时席位时调用 `inspect_team_overview` 触发 Schema 校验失败。
2. 为 `read_team_transcript` 增加可选参数 `generation?: number`（默认当前代次），确保临时席位即便在队内曾被重置，也能完整回读历史代次的工作记录。

### 3.5 客户端交互与草稿预填（`src/client/`）
- **[Workbench.tsx](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/client/workbench/Workbench.tsx)**：
  - `SeatLabel`：仅对 `seat.roleId === null` 显示低调 `临时` 角标。
  - `MemberBar` `...` / 右键菜单：
    - 长期席位（`seat.roleId !== null`）：保持原样（`去角色库培养` / `重置会话` / `移除成员`），**无重命名**。
    - 临时席位（`seat.roleId === null`）：显示 `重命名`（仅活跃席位）、`沉淀为长期角色`（活跃与归档团队均可用）、`重置会话`、`移除成员`。
  - `SeatRenameModal`：轻量改名弹窗（1–80 字，回车提交）。
  - `SeatPromoteModal`：无冲突时直接按当前名称确认沉淀；与现有角色库重名时内联提示并展示改名输入。
- **[registration.tsx](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/client/registration.tsx) / [App.tsx](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/client/App.tsx) / [coach-roundtrip.ts](file:///Users/zjx/Desktop/code/dsh-插件开发/dsh-role-team/src/client/coach-roundtrip.ts)**：
  - 封装 `prefillTrainingDraft(binding, prompt)` 调用 DSH 原生 `ctx.conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'replace' })`。
  - 沉淀成功后：`createTraining({ roleId: newRoleId, mode: 'debrief', sourceRunId: runId })` → retain 新会话 → 预填 `buildPromoteDebriefPrompt(...)` 到输入框草稿 → 跳转角色库并携带 `coachReturn`（顶部展示「← 返回团队」）。
  - **预填提示词硬约束**：
    - 附带 `@[团队名](role-team-review:runId)`（用户回车发送时自动触发 `installTeamReview` 授予只读复盘权限）；
    - 明确指定只读取 `seatId` 本人记录，**禁止读取或吸收团队其他成员的经验**；
    - 明确禁止把具体业务 case、一次性项目名或临时路径写进档案，**只提炼角色职责描述（`role.md`）与通用跨项目方法论（`on_demand` 按需经验及 `when` 触发条件）**；
    - 要求先给出草案与改动建议，经用户确认后再保存。

---

## 4. 验收测试矩阵

1. **Host & 隔离**：队长按名拉库内角色 / 名称未命中返回可用角色名提示；队长建空白临时席位默认继承队长模型且无人数上限；成员调用 `add_team_member` 被拦截；临时席位换模型不写 `role_models`；`renameSeat` 拒绝长期席位、保持 `nativeAgentName` 不变；`promoteSeat` 重名拦截不脏写、继承当前模型与权限、原地转正（活跃 & 归档团队）且下一轮自动热加载新发布版本。
2. **Team Review**：含临时席位的团队调用 `inspect_team_overview` 通过 Schema 校验；`read_team_transcript` 支持按 `generation` 回读重置前的代次。
3. **Client UI**：普通界面零新增强感知入口；仅临时席位显示 `临时` 徽章与 `重命名` / `沉淀为长期角色`；沉淀后跳转角色库且复盘提示词已预填在输入框（未自动发送），点击「← 返回团队」恢复原席位。
