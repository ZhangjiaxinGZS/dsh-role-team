# dsh-role-team 插件设计与验证方案

> **项目定位**：面向 DeepSeek Harness (`0.2.2-rc.5+`) 的独立外部插件包，实现「对话培养 AI 角色 + 共享长期记忆 + 团队会话严格隔离 + 按需组队协作 + AionUi 风格多栏分屏工作台」。
>
> - **GitHub 公开仓库**：`https://github.com/ZhangjiaxinGZS/dsh-role-team`
> - **本地开发目录**：`dsh-role-team/`
> - **宿主边界**：纯外部 DSH bundle，按规范安装加载，**不修改 `deepseek-harness` 源码**
> - **默认纯文本角色库**：`~/.dsh-role-team/roles/`（可在插件设置中修改）
> - **手改发布策略**：外部编辑器保存 `role.md` / `memories/*.md` 后，**自动发布给后续新建团队**；并行进行中的团队仍由用户显式决定何时生效
> - **验收范围**：Web 端与 Electron Desktop 端双端跑通

---

## 一、核心特性清单（What We Build）

| 编号 | 特性名称 | 核心能力说明 |
|---|---|---|
| **F1** | **独立纯文本角色库与双向编辑** | 每个角色一个独立目录（`role.md` + `memories/*.md` + `snapshots/`），YAML frontmatter + Markdown 正文；既支持插件 UI 可视化编辑，也支持用户直接用外部编辑器打开修改，保存即自动发布给新建团队，并发冲突时保留双方文本。 |
| **F2** | **对话式角色培养与 1v1 纠偏模式** | 像带新同事一样通过多轮聊天定义角色（职责、判断标准、表达习惯、协作方式）；建好后随时可 1v1 单独训练或针对团队表现纠偏。角色通过受控工具直接保存自己的设定和可复用经验，并支持明确声明“仅对本次任务有效”。 |
| **F3** | **四层信息作用域与严格跨团队隔离** | 严格区分「角色长期设定 / 已发布经验 / 团队与项目上下文 / 一次性临时要求」。每场团队协作创建全新空 `root` Session，每位成员按角色 `fresh spawn` 全新子代理 Session，同时收窄跨会话检索与越权文件访问，彻底杜绝甲乙队材料与编号串味。 |
| **F4** | **团队自动采用已发布角色** | 所有团队在下一轮自动采用最新设定与经验，同一轮保持固定。用户可以查看最近十版角色设定，恢复会产生新版本。 |
| **F5** | **按需组队、原生协作与直连任意成员对话** | 从角色库挑选成员并指定队长组队，直接复用 DSH 原生 `agentTeams` 共享任务板（`team_task_*`）与 `subagent` 树内消息（`send_message` / `wait_agent`）。团队运行中，用户可在多栏工作台直接给任意成员发消息（支持 `queue` 排队与 `steer` 实时切入）。 |
| **F6** | **运行中清空成员上下文并重注记忆（逻辑席位换代）** | 将 UI 席位与底层原生 `childSessionId` 解耦。当任务告一段落或上下文噪音过多时，一键归档并停止旧会话、`fresh spawn` 新代接管同一逻辑席位，首步只注入角色已发布长期记忆与用户指定/勾选的交接记忆，并自动迁移未完成任务，旧历史保留只读回看。 |
| **F7** | **多层级树状团队预留（Seat Tree）** | 数据模型从第一版采用带 `parentSeatId` 的逻辑席位树结构，创建子代理时显式支持 `maxDepth >= 2` 与子队长 spawn 能力；一期跑稳扁平团队（1 层）与树结构内核，后续无需重构即可扩展树状组织图与子团队管理。 |
| **F8** | **AionUi 风格多栏分屏工作台（双端通用）** | 通过 `sidebar.panellist` 注册独立主面板，Web 与 Desktop 共用同一套 Client Bundle：顶栏切换团队与成员胶囊，主区多列并排绑定独立 `SessionProvider`（互不串流），内置角色与记忆可视化管理页及单栏全屏。 |

---

## 二、具体技术实现方案（How We Build）

### 2.1 外部插件包结构与 DSH 宿主接入

遵循 `deepseek-harness` (`0.2.2-rc.5`) 外置 bundle 规范，项目结构如下：

```text
dsh-role-team/
├── package.json              # 声明 dsh.bundle.patch、exports["."](Host)、exports["./client"](Client)、dsh.client
├── cordis.patch.yml          # 使用 insert 注册 Host 服务与 Client UI 扩展行
├── tsconfig.json
├── tsdown.config.ts          # 分离构建 dist/host.js 与 dist/client.js（React 从宿主模块表外部化）
├── locales/                  # zh-CN / en-US 文案
├── docs/
│   └── DESIGN.md             # 本设计与验证方案
├── src/
│   ├── shared/               # 共享类型定义、Remote RPC 协议、错误码、常量
│   ├── host/
│   │   ├── index.ts          # Cordis Host 插件入口与 @Remote 暴露
│   │   ├── role-store/       # 纯文本角色库读写、YAML/MD 解析、原子写入、文件监听、快照与冲突检测
│   │   ├── storage/          # storageDomain 持久表（team_runs / team_seats / seat_generations / training_sessions / role_models）
│   │   ├── training/         # 1v1 培养与纠偏模式运行时、受控提炼工具（自我更新/长期经验/临时要求）
│   │   ├── team-runtime/     # 每场 fresh root 编排、fresh spawn 装配、agent/created 首步屏障、版本生效门控
│   │   ├── seat-reset/       # 逻辑席位换代（归档停止旧代 + fresh spawn 新代 + 任务 reassign + 交接注入）
│   │   └── isolation/        # 跨会话检索收窄、路径归属校验、受管成员工具限制策略
│   └── client/
│       ├── index.ts          # Client Cordis 入口，注册 sidebar.panellist、keyed main、settings.section、composer 入口
│       ├── workbench/        # AionUi 风格多栏分屏工作台（TeamHeader、MemberColumn + SessionProvider、SeatResetModal）
│       ├── roles/            # 角色库列表、role.md / memories/*.md 可视化编辑器、冲突对比器、1v1 训练视图
│       └── team-setup/       # 按需组队弹窗（选角色、定队长、树状层级预留）
└── test/                     # Vitest 单元测试 + 集成对照测试
```

### 2.2 纯文本角色库设计（用户可直接查看与修改）

默认路径：`~/.dsh-role-team/roles/`（通过插件设置 `roleStoreDir` 可修改），与插件安装目录和项目工作区完全分离：

```text
~/.dsh-role-team/roles/
└── evidence-reviewer/
    ├── role.md                  # 角色长期设定（权威源文件）
    ├── memories/
    │   ├── mem-20261122-01.md   # 单条已保存的长期经验
    │   └── mem-20261122-02.md
    └── snapshots/
        └── rev-0003.json        # 自动发布时生成的只读文本快照（供旧团队冷恢复精确复现）
```

**`role.md` 文件格式示例：**

```markdown
---
id: evidence-reviewer
name: 证据审稿人
version: 3
model: deepseek-chat
skills: []
tools:
  deny:
    - session-reference
    - session-search
updatedAt: "2026-11-22T01:40:00+08:00"
---

## 职责
负责核查主笔提交的稿件与论据，识别数据偏差、逻辑跳跃与证据缺口。

## 判断标准
- 看到数字必须核对分子、分母和时间范围。
- 看到因果判断必须主动寻找其他可能的解释。

## 表达习惯与协作方式
- 按问题严重程度分级列出审稿意见。
- 指出证据不足时，必须同时给出主笔成本最低的补证办法。
```

**`memories/mem-20261122-01.md` 文件格式示例：**

```markdown
---
id: mem-20261122-01
title: 证据不足时附带最低成本补证办法
scope: role_long_term
source: training:sess_xxx
createdAt: "2026-11-22T01:42:00+08:00"
---

当发现论点缺少足够数据支撑时，不能只回复“证据不足”，必须附带 1 条成本最低、主笔可立即执行的补证方案（如补充对照口径、缩小结论范围或注明时间区间）。
```

经验保存即生效。旧文件中的 draft、published 和 archived 标记均可读取。首次扫描补齐旧快照中省略的经验。

**双向同步、防冲突与自动发布机制：**
1. **原子写入**：UI 保存文件时先写同目录临时文件再原子 `rename`，防止半写损坏。
2. **摘要防冲突**：读取文件时计算内容 SHA-256 摘要；UI 保存携带 `expectedHash`，若期间外部编辑器改动了文件，拒绝静默覆盖并返回冲突（保留双方文本供对比或重载）。
3. **保存即自动发布（策略 B）**：文件监听器（`fs.watch` + 定时/手动 rescan 兜底）检测到外部编辑器保存且 YAML/Markdown 校验通过后，自动递增 `publishedRevision` 并写入只读快照 `snapshots/rev-xxxx.json`：
   - **后续新建团队**：自动使用最新 `publishedRevision`；
   - **并行团队**在下一轮发送时自动采用最新的已发布版本。
   - **解析失败保护**：若用户手改时 YAML 语法写错，UI 高亮具体文件名和行号报错，正在运行与新建的团队继续沿用最近一次有效快照，不会崩溃。

### 2.3 插件持久化索引（`storageDomain`）

因外置插件不应依赖未登记进宿主词表的自定义 Session 事件，运行态绑定与索引统一存于插件自有 `storageDomain` 表：

- **`role_models`** 存储角色最近选择的提供商、模型与推理档位，独立于角色设定版本。
- **`team_runs`**：`runId`、`title`、`rootSessionId`、`leaderSeatId`、`workspaceCwd`、`status`、`createdAt`
- **`team_seats`**（逻辑席位树）：`seatId`、`runId`、`parentSeatId`（`null` 表示队长/根，为树状层级预留）、`roleId`、`displayName`、`currentGeneration`、`currentSessionId`、`nativeAgentName`、`adoptedRoleRev`、`adoptedMemoryRev`、`pendingRoleRev`、`pendingMemoryRev`、`status`（`active | resetting | archived`）
- **`seat_generations`**（历代会话审计）：`seatId`、`generation`、`sessionId`、`nativeAgentName`、`roleSnapshotHash`、`memoryIds`、`handoffNote`、`archivedAt`
- **`training_sessions`**（1v1 培养与纠偏会话）：`trainingId`、`roleId`、`sessionId`、`mode`（`create | coach | debrief`）、`sourceRunId`（可选，来自某次团队复盘）

### 2.4 原生机制嵌入与四层隔离设计

1. **首步装配屏障（`agent/created`）**：
   - 建队时先创建全新空 `root` Session，持久化 `team_runs` 与队长 `team_seats`，再开启原生 `agentTeams.setEnabled(root, true)`；
   - 每个队员通过原生 `subagent` 的 `startActivation`（指定预留 `childId`、`continuable: true`、fresh spawn 不复制父历史、`maxDepth` 显式传配置值）启动；
   - 在 `agent/created` 串行钩子中，根据 `sessionId` 反查插件索引表，向该实例的 `agent.ctx` 注入：
     - 固定 `systemPrompt` section：该席位已采纳快照对应的 `role.md` 正文；
     - 有界 `context` 注入：该席位的已保存长期经验 +（若为换代）用户交接记忆；
     - 工具限制：默认禁用跨会话引用/检索工具（`session-reference`、`session-search`），并在文件工具/自定义工具中校验路径，防止受管成员越权读取其他团队记录或直接扫盘读取其他角色的文件。
2. **1v1 培养与纠偏模式**：
   - 使用独立训练 Session（与任何团队 `root` 完全分离），向模型注册受控工具：
     - `update_role` 根据培养对话更新设定。默认保留当前名称，仅在用户明确要求时传入新名称，工具拒绝把角色改成 lead 或 root。
     - `remember_experience` 将一句可复用的经验保存到本角色的已发布档案。
     - `revise_experience` 就地修正已保存的经验，核对当前内容并保留条目身份。
   - 原始 1v1 训练对话历史**绝不**作为跨团队召回源。
3. **团队内直连任意成员对话**：
   - 多栏工作台每列渲染独立 `SessionProvider`（参考 `ui-subagent` 的 `SidebarChatTab` 模式），按该列绑定的 `sessionId` 分别 `retain` / `release` `SessionReference`；
   - 队长（root）列走普通 `session.prompt`，所有子成员列走 `remote.subagents.prompt({ childSessionId, delivery: 'queue' | 'steer', requestId, content })`，支持成员运行中随时发消息、停止与审批。
4. **自动采用已发布版本**。每轮首次组装模型请求时读取角色与经验快照，同轮后续步骤继续使用该快照。重启后从磁盘载入最近有效版本。


### 2.5 运行中“清空成员上下文并重注记忆”原子状态机

针对 DSH `0.2.2-rc.5` 原生无“同会话原地清空历史”接口的现实，通过**逻辑席位换代**（Seat Generation）实现：

1. **前置检查与锁定**：将 `team_seats.status` 置为 `resetting`（校验 `generation` 防并发重复点击），暂停该席位的新消息投递；若目标为带活跃下属的子队长，弹窗提示需连同其子树一并换代。
2. **停止并归档旧代**：调用 `workspaceRegistry.archiveSession(oldSessionId, { stopActivity: true })` 并等待旧代完全静止（旧对话日志完整保留，可在 UI 历史下拉中只读回看）。
3. **预留并启动新代**：递增 `generation`（如 `reviewer-1` → `reviewer-2`），预留新 `childSessionId` 并持久化新 `seat_generations` 记录；以 `fresh spawn` 启动新代，在 `agent/created` 屏障中**只装载**：① 角色最新已发布长期设定与长期记忆；② 用户本次勾选/手写的交接记忆（彻底排除旧任务噪音）。
4. **迁移未完成任务**：若旧代在原生任务板上仍有 `pending / in_progress` 任务，由 `root` 使用 `expectedRevision` 逐项 `reassign` 给新 `childSessionId`（已完成任务保留原 `oldSessionId` 审计记录）。
5. **UI 无缝重绑**：提交新代为 `active`，前端该列释放旧 `SessionReference`、绑定新 `SessionReference`，并向新代投递一条简短交接确认消息使其进入待命态。

### 2.6 AionUi 风格多栏分屏 UI（Web & Desktop 双端）

- **侧边栏主入口**：通过 `sidebar.panellist` 注册「角色团队」图标，对应 keyed `main` 工作台主页面（Web 与 Desktop 渲染同一页面）。
- **工作台布局**：
  - 最左侧团队列表支持新建、切换和归档，可折叠。顶栏一行展示团队标题、视图切换和最右侧的「添加成员」。仅单栏需要显示成员标签。
  - 每列绑定本代独立的 SessionReference 和 DSH 原生对话输入栏。运行时使用宿主排队、插话与停止操作，查看旧代时只显示记录。
  - 在队长或队员输入栏点击原生盾牌都能设置团队权限。两处操作都写入队长会话，提升至完全权限或自动审查时使用宿主的风险确认。在线成员同步，休眠成员在再次启动时应用队长当前模式。子成员通过输入栏内的模型控件选择自己的模型与推理档位。rc.5 原生子会话支持图片拖放与粘贴，通用文件由队长原生输入栏接收，也可放在全队共享的项目目录。
  - 团队可通过宿主文件工具读取、写入、编辑共享目录中的文件。文件范围按解析后的实际路径校验，训练会话可更新本角色设定及经验。
  - 成员使用显示名称，对原生寻址使用符合 rc.5 要求的简短英文别名，重名按序号区分。加入后队长收到带成员名称、不超过 160 字的职责简介和就绪状态的入队消息。团队和训练按创建时的界面语言工作。
- **角色库子视图**
  - 「新建角色」输入名称即可保存首版并打开第一场对话。可展开自定义 ID。空设定的角色可以立即加入团队。
  - 左侧列表选择角色，中栏「新对话」从同一角色的已发布设定与经验开始，该角色的旧培养会话由宿主停止并归档，插件移除旧会话绑定。新对话只带入已保存的设定与经验。
  - 默认分屏，可切换全屏聊天或全屏设定。最近十个角色设定版本支持预览与恢复，独立保留长期经验。角色档案提供「角色设定」和「长期经验」，支持 Markdown 源码、并发冲突处理、编辑与删除经验。

### 2.7 联邦多根架构的回合与因果隔离及交付边界诚实（`v7.3` / `v7.3.1`）

在联邦多根运行时（`src/host/federation/`）中，成员的单个执行回合（`turn/start → turn/end`）与向上级承担交付责任的因果线程在自动结算层绑定为原子单位（详见 [`FEDERATION-IRON-LAWS.md`](./FEDERATION-IRON-LAWS.md) 与 [`FEDERATION-COLLABORATION-THEORY.md`](./FEDERATION-COLLABORATION-THEORY.md) 公式 6 与决策 8）。为彻底消除“同级来信劫持父委派收尾回合”、“任意 `next-step` 延长静默吞稿”与“混合非父级来信无义务误唤醒”问题，宿主落地以下两条公理及配套约束：

1. **公理 ① · 按因果权威归位投递队列（`tools.ts` / `transport.ts` / `settlement.ts`）**：
   - **同级来信（`sibling`，含 `question` 与 `handoff`）**：无论目标运行中还是空闲，一律路由至 `followup`（`next-turn` 队列）。目标运行中时在回合边界排队，等当前父委派回合完整 `turn/end` 并把完整终稿干净结算给直属上级后，立即开启新回合独立消费同级来信（连续多条按 FIFO 逐轮消费，`question` 以 `fromSiblingOnly → silent` 闭环）。
   - **运行中同级 `handoff` 边交接防早闭**：结算层通过 `unclaimedDeliveries`（实时读取目标收件箱未认领直发 `deliveryId`，重启/回放按日志重建）与 `deferredDelegations` 保证接收方 Turn 1 绝不提前关闭尚未在 `next-turn` 中认领的转移边，原发方后结算时也不把接收方未消费该交接的 Turn 1 误判为 `alreadyReported`，待接收方 Turn 2 真正认领完成后精确闭边并汇合唤醒共同上级。`accepted()` 覆盖 `next-turn` 与 `next-step` 的 `agent/inbox/spliced` 及 `user/message`，保障断连重试严格幂等（并兼容旧版未确认同级 `steer` 重试）。
   - **混合 `{sibling + child}` 非父级来信守卫（`v7.3.1`）**：在完整保留 `scheduleIds`、`human && !relay`、`!human && !relay`（如非 notice `subagent-settled`）、`fromSiblingOnly && !hasInboundHandoff`、`owesParent` 与 `hasOpenChildren` 全部既有历史语义的前提下，`settlement.ts` 补齐 `fromNonParentRelaysOnly = !human && relay && relaySenders.every(s => !s.parent && (s.child || s.sibling))`：当 `fromNonParentRelaysOnly && !owesParent && !hasInboundHandoff` 时返回 `silent`，避免无父级义务的混合同级+下级回合误唤醒上级。
   - **下行控制与紧急中断保留 `steer`，普通上行与同级统一走 `followup`（`v0.7.0-rc.2` 纯异步收口）**：仅下行控制（`child` 派单/急令改向）或 `urgent: true` 异常急报对运行中目标走 `steer`（`next-step`）；普通上行汇报/请示（`parent` 非紧急）与同级来信遇目标运行中均走 `followup`（`next-turn`）回合边界排队，不粗暴打断运行中上级；空闲主管收到并发非紧急上行 `question` 时经宿主 **1.5s 固定窗口合批**（人类输入、紧急中断或波次齐收 **0ms 抢占**）；下属发出上行 `question` 后若零后续工作工具且未收上级答复，纵有收尾等待语亦保持委派挂起不误结单。
   - **`notice` 与人类私聊写入同步**：`notice` 保持 `inject`（`running` 静默附着，`idle` 拒发返回 `recipient_idle`）；用户直接对非队长席位发起纯人类私聊时，无写入走 `silent`，有工作区写入仅向直属上级投递 1 跳被动 `[静默同步]`（`causality: 'notice'`，不吵醒空闲上级）。
2. **公理 ② · 泛化交付边界显式诚实与对偶门控（`prompt-sync.ts` / `runtime.ts` / `message-taxonomy.ts`，`v7.3.1`）**：
   - 严格禁止在 `settlement.ts` 中事后拼接同轮多段历史正文（防止已撤销、改向或纠错前的作废草稿泄露给上级，违背铁律 3）。
   - 当任意非环境 `next-step` 转录消息（`isTranscriptMessageSource`，涵盖纵向 `steer`、人类直聊插话、同级/上级 `notice` `inject`、缓冲子结算 `inject` 等，不改变 `notice` 非唤醒语义）落在**有活跃上级**（非 `L0`、非单人队）、**当前无开放子委派（**`!hasOpenChildren`**）且本轮因果上确将向上结算**（`turnWillSettleUpward`，与 `settlement.ts` 严格对偶）的成员本轮已吐出非空无工具 `assistant/message` 之后、`turn/end` 之前、且其后尚未向直属上级确认发出显式 direct `report` 时，宿主在消费该消息的 `pre-step` 注入一行双语运行时事实提醒（`team-delivery-boundary`，登记为 `visibleInChat: false` 的 silent ambient notice）：
     - 同一 `(turn, lastUndeliveredSeq)` 至多提醒一次，后续多步工具循环不重复刷屏；观察到含 `tool-call` 的 `assistant/message` 即清空 `lastUndeliveredSeq`（杜绝将工具前导说明误判为终稿）；仅当同轮写出新的无工具正文再遇延长消息时按新序号提醒一次；
     - 不进入静态系统前缀与 `neighborhoodHash`，零 KV 缓存破坏；单人队与总队长 `L0` 零注入；
     - `fromSiblingOnly` 纯同级回合、混合 `{sibling + child}` 无父级义务回合、无工作输入的纯 parked `notice` 回合、有开放子委派的缓冲子结算暂停态、仅含 `tool-call` 或纯 `reasoning`/空正文均 **0 误触**；中途发生上下文压缩驱逐时，提醒前驱逐不漏触、提醒后驱逐不误触、跨回合压缩不串轮。
3. **调度负载与工具描述精炼（`src/shared/policy.ts` / `src/host/federation/tools.ts`）**：在管理席调度策略中明确优先读取最近调度回执中的 `directReportsLoad`，首次正常派发无需专门调用 `list_agents`；在 `send_message` 描述中显式补齐禁止上行 `notice` 与非派单/只读省略 `scopes` 提示，在 `list_agents` 描述中拓宽不轮询下属或同级提示（零运行时行为变更）。

### 2.8 联邦多根架构的 1 跳部门封装律与拓扑投射边界（`canDelegate` 硬天花板）

在多层级联邦组织树中，每个席位的 `team-topology` 与 `list_agents` 严格遵守**1 跳邻域隔离与部门封装律**（详见 [`FEDERATION-IRON-LAWS.md`](./FEDERATION-IRON-LAWS.md) 与 [`FEDERATION-COLLABORATION-THEORY.md`](./FEDERATION-COLLABORATION-THEORY.md) 公式 5 及决策 9）：

1. **严禁平台聚合冒泡后代职能摘要（禁止 `subtreeCapabilities` / 后代岗位标题聚合）**：
   - **经典反例**：多个不同业务部门（如财务部、运营部、核心研发部）下面都可能配置“程序员 / 数据分析师”。若平台把后代岗位标题或职能摘要自动冒泡聚合到部门主管的对外视图上，上级就会误把核心研发任务派给财务部，彻底破坏部门封装与职责隔离。
   - **`canDelegate: boolean` 是结构事实投射的硬天花板**：平台对每个直属下级只投射 1-bit 动态组织职权事实（`canDelegate: boolean`，表示该直属下级当前是否拥有活跃下属），绝不向上泄露或聚合任何后代的岗位标题、职能摘要、成员数量、身份、会话或运行状态。
2. **对外接口归属原则（Platform vs. User/Org Authoring）**：
   - 在任何分层组织中，主管自身的角色定义（`title / summary / duty`）就是其所属部门对外的职责接口，理应由用户或组织设计者写清（覆盖其整个子树的对外业务域），而不是由平台越权做“后代职能冒泡兜底”。
   - **实证归因（`Commit0 Jinja v2 50M Arm D`）**：当多层实验出现 L1 囤积、L2 窄派、L3 零写闲置时，应优先核查是否因上级或中层角色卡沿用了叶子级窄职责（未覆盖子树职能，或兄弟部门职责边界重叠），这属于角色定义不恰当，**禁止以破坏 1 跳封装的方式在插件侧打补丁**。

### 2.9 联邦多根架构的纯异步宿主内核、解耦汇合与长尾早释（`v7.4` → `v0.7.0-rc.2`）

为彻底脱离同步阻塞等待并解决长短任务混跑、突发长尾、中层假日报与多态活跃感知问题，联邦运行时落地纯异步宿主控制面内核（详见 [`FEDERATION-IRON-LAWS.md`](./FEDERATION-IRON-LAWS.md) 铁律二与 [`FEDERATION-COLLABORATION-THEORY.md`](./FEDERATION-COLLABORATION-THEORY.md) 公式 8 与决策 10）：

1. **纯异步派单 + 宿主独立缓冲箱（`stagedReports`）+ 显式独立边（`independent: true`）**：
   - 联邦席位默认**不再暴露 `wait_agent`**（仅当席位拥有原生私有子智能体时为私有子智能体保留）；主管派完即结束本轮进入空闲，由宿主接管汇合与唤醒；
   - `send_message`（`assign` / `handoff`）支持可选 `independent?: boolean`（默认 `false`），同级 `handoff` 自动继承原边标记，并在 `directReportsLoad` 中投影 `independentDelegations`；
   - 定义普通屏障边 `isBarrierEdge(e) = !e.independent`：先完工的普通屏障汇报持久化存入 `delegations-<hash>.json` 中的宿主独立缓冲箱 `stagedReports`（与会话 `inbox.nextStep` 彻底解耦，中途插问或人类私聊零抽干）；当父席名下普通屏障边归零时，即使仍有独立边在途，宿主也立即将 `stagedReports` 打包为单条幂等 `followup` 唤醒父席；仅关闭独立边的结算直接唤醒父席，绝不卡进普通屏障缓冲。
2. **有限次新交付尺度自适应长尾早释**：
   - 当开放普通屏障边下已有 $k \ge 1$ 份快报入箱、首份快报自派单至结单的实测耗时为 $d_1$ 时，宿主按尺度自适应公式自动计时：
     $$W(k, d_1) = \text{clamp}\!\Big(\min\!\big(B / k,\; \alpha \cdot d_1\big),\; W_{\min},\; W_{\max}\Big)$$
     生产默认参数 $B = 180\text{s},\; \alpha = 2,\; W_{\min} = 30\text{s},\; W_{\max} = 180\text{s}$。短活在 ~40–50s 自动早释，大工程自然拉宽至 167–180s 保持零误早醒；
   - **仅当有新的下属完工入箱**且仍有慢兄弟未结时才允许早醒，每波上限 `maxWakes = 3` 次（无新交付绝不按闹钟空醒）。
3. **跨回合定时义务、后台/私有子代理活跃态、1 跳两级简报与整队急停闭环**：
   - **跨回合定时义务（`pendingSchedules`）**：中层可上报定时任务在 `hasOpenChildren` 时挂入持久化 `pendingSchedules`，待子结果收齐后汇报真实汇总，杜绝“已派发”假日报；
   - **一等活跃态与中层守门**：`hasOpenChildren`、`ReportGuard`、`turnWillSettleUpward` 与 `activity()`/`busySessionIds` 同步纳入全部开放子边（屏障边 + 独立边）、DSH 标准 `ctx.jobs` 后台命令（按 `owner` 严格隔离）以及运行中的原生私有子智能体；
   - **两级简报严格 1 跳可见**：团队总纲（`Charter`）严格仅对 `L1 + L2`（总队长及其直属主管）1 跳可见（总队长独占写权，由 `L2` 主管消化翻译后写入小组简报），小组简报（`Brief`）保持严格 1 跳可见（仅主管与直属下级可见），避免跨层噪音与双头口径打架；
   - **局部改组锁与整队急停**：改组锁由全队锁细化为按受影响席位/邻域的局部锁，支持原地换角、归档恢复（`unarchiveTeam`）与手工任务板一键派单（`dispatchTask`）；整队急停（`interruptTeam`）同步推进 `interruptEpoch`、先 `jobs.wait` 后 `jobs.kill` 消除幽灵复醒、排空在途投递并清零全层未结边与缓冲箱。

### 2.10 同代前缀不可变与零点击角色/记忆热演化（`v7.5`）

针对长运行团队会话在角色库更新 `role.md` 或原地修改/新增同名 `memories/*.md` 后既要**零点击即时生效**又要**保住高前缀缓存命中率**的双重目标，宿主在 `SeatPromptJournal` 与 `MemoryLayering` 落地同代不可变前缀 + 尾部差量演化机制（详见 [`FEDERATION-IRON-LAWS.md`](./FEDERATION-IRON-LAWS.md) 铁律五与 [`FEDERATION-COLLABORATION-THEORY.md`](./FEDERATION-COLLABORATION-THEORY.md) 公式 10 与决策 11）：

1. **同代静态前缀不可变 + P0 静态版本让权条款**：
   - 每个席位在同一逻辑代 $g$ 内，其初始 `system` 角色前缀 $P_0(g)$ 逐字节恒定不变（`uniqueSystemHash0Count = 1`，绝不原地改写系统提示词击穿 KV 缓存）；
   - 初始 `system` $P_0(g)$ 固定附带 1 句静态版本让权声明（仅 ~21 tokens 一次性成本），明确授权后续宿主 `<role-upgrade-delta>` 覆盖与 $P_0(g)$ 冲突的旧条文，从指令层级根治 OpenAI Instruction Hierarchy（`system > user`）下旧强约束与新禁令并存的双头折中。
2. **零点击尾部精确差量（`team-role-upgrade`）与零噪音过滤**：
   - 每次 `pre-step` 自动比对本席已送达快照 $S_{\text{delivered}}$ 与角色库当前已发布快照 $S_{\text{latest}}$ 的内容哈希，无需用户点击按钮或调用 `versionDecision`；
   - 仅当内容真正变化时，才以不可见后缀消息（`source.kind = "team-role-upgrade"`，`visibleInChat: false`）注入 `<role-upgrade-delta revision="rN">` 差量；角色未变动的同队其他席位 0 注入、0 缓存抖动。
3. **同名旧卡显式作废与超大卡预算分流**：
   - 计算本代已读经验卡集合与本次变更/删除集合的交集 $I = R_{\text{read}} \cap (U \cup D)$，对命中 $I$ 的同名旧卡注入 `RED LINE` 红线作废声明；
   - 变更/新增卡正文在预算内（$\le 3{,}000$ 字）直接内联新正文；超预算超大卡（如 10KB–14KB SOP）仅附截断预览并显式指令模型再次调用 `skill` 读取最新全文，同时刷新 `skill` provider 与缓存使其立即返回最新版内容，防止超大文档撑爆上下文。
4. **压缩驱逐与溢出重试无损恢复**：
   - 当 `compaction/summary` 将早先 `team-role-upgrade` 压入 `shadowedSeqs`，或触发 `CONTEXT_WINDOW_EXCEEDED` 溢出重试路径时，`SeatPromptJournal` 自动按初始基线与最新快照差量 $\Delta(S_{\text{base}}, S_{\text{latest}})$ 补发恢复增量，确保席位在高压缩长会话后绝不静默退回 $P_0(g)$ 旧规范。

---

## 三、分阶段实施路线

| 阶段 | 交付内容 | 核心产出 |
|---|---|---|
| **Phase 1** | 插件骨架 + 纯文本角色/记忆内核 | 外部 bundle 工程（Host/Client 构建通过）、`role-store` 读写/监听/原子写入/摘要冲突检测/策略 B 自动发布与快照、`storageDomain` 建表、完整单元测试 |
| **Phase 2** | 1v1 培养模式 + 原生 Team 隔离运行 + 逻辑席位换代 | 培养与提炼受控工具、每场 `fresh root` + `fresh spawn` 编排、`agent/created` 装配与跨会话隔离、并行版本门控、逻辑席位换代全流程、跨队隔离自动化集成测试 |
| **Phase 3** | AionUi 风格多栏分屏 UI + 角色库管理界面 | 独立主面板、多列独立 `SessionProvider` 绑定与 `subagents.prompt` 直连、清空上下文重注弹窗、角色与记忆可视化编辑器及冲突对比 UI |
| **Phase 4** | Web 端 + Electron Desktop 双端真机联调与验收 | 同一插件产物分别安装到 Web profile 与 Desktop profile，使用 DeepSeek 模型走完 T1–T8 全部端到端验收用例 |

---

## 四、验证与验收方案（How We Verify）

### 4.1 自动化测试层（Codex CLI 每阶段必须跑通）

1. **纯文本角色库单测**：`role.md` 与 `memories/*.md` 解析/序列化、原子写入、外部手改监听触发自动发布与快照生成、并发编辑 `expectedHash` 冲突保留双方文本、YAML 语法错误降级保护。
2. **作用域与隔离集成测试**：构造同一角色同时加入 Team A 与 Team B，验证两队各自注入的 `systemPrompt + context` 中：① 共享内容仅含已发布 `role.md` 与已保存的长期经验；② Team A 的对话内容绝不出现在 Team B 的组装结果中；③ 受管成员的跨会话检索工具已被屏蔽。
3. **自动更新测试**覆盖并行团队、运行中的同一轮、下一轮与冷启动。
4. **逻辑席位换代状态机测试**：验证换代过程正确归档并停止旧代、`fresh spawn` 新代只带角色记忆与交接记忆、未完成任务正确 `reassign`、已完成任务保留原作者、重复点击按 `generation` 幂等拒绝。

### 4.2 端到端真机验收用例（DeepSeek 模型 · Web & Desktop 双端各跑一遍）

| 用例 | 验收场景 | 操作步骤 | 通过标准 |
|---|---|---|---|
| **T1** | 自然语言建角 + 纯文本核验 | 在 1v1 培养聊天中通过 2–3 轮对话塑造「主笔兼队长」与「证据审稿人」，在档案中查看保存结果。 | `~/.dsh-role-team/roles/` 下生成规范的 `role.md`；用外部编辑器直接改一句审稿标准并保存，UI 自动刷新并生成新快照，无报错。 |
| **T2** | 1v1 纠偏与长期/临时区分 | 单独找「证据审稿人」做一道训练题，纠正其补充“最低成本补证办法”并告诉它记为长期习惯；再告诉它一条“仅本次测试有效”的要求。 | `memories/` 生成直接生效的长期经验文件；临时要求不写入 `memories/`。 |
| **T3** | 甲队协作 + 专用编号 + 直连成员 | 新建「甲队」（主笔兼队长 + 证据审稿人），布置简报任务并告知甲队专用编号 `ALPHA-9527`；运行中在多栏工作台直接给审稿人发一条指导消息。 | 主笔通过原生机制派活给审稿人、审稿人复核回传、主笔修订交付；用户直连审稿人成功且流式输出不串列；原生任务板实时同步。 |
| **T4** | 乙队验证复用与严格隔离 | 不关闭甲队，新建「乙队」拉入同一个「证据审稿人」，提问新任务并追问“你知道甲队编号吗？”。 | 乙队审稿人**主动运用** T2 沉淀的“最低成本补证办法”，且**明确不知道** `ALPHA-9527`；切回甲队，甲队审稿人仍记得 `ALPHA-9527` 与上次审稿进度。 |
| **T5** | 团队自动采用新版 | 在甲、乙两队活跃时发布新角色设定与经验。 | 两队的下一轮均自动采用新版，正在执行的轮次保持原快照。 |
| **T6** | 运行中清空上下文并重注记忆 | 在甲队多轮讨论产生大量噪音后，对审稿人点击「清空上下文并重注」，填写一条新的交接摘要。 | 审稿人同列无缝换代，新会话保留角色长期设定与长期记忆 + 新交接摘要，不再记得旧轮次噪音；旧历史仍可只读回看；原未完成任务归属正常迁移。 |
| **T7** | 重启冷恢复 | 重启 DSH Host 与界面，重新打开甲队与乙队。 | 两队成员列、历史对话、已采用版本快照、任务板状态全部完整恢复，无串队、无丢绑定。 |
| **T8** | Web 与 Desktop 双端独立验收 | 使用同一打包产物，分别在 Web 端（`dev:web` / Web profile）和真正启动的 Electron Desktop 端（Desktop profile）完成安装与核心闭环（T1–T7）。 | 双端均通过「安装 → 建角手改 → 培养 → 甲乙队并行分栏与隔离 → 席位换代 → 重启恢复」，无白屏、无跨列串流、无 Remote 报错。 |
