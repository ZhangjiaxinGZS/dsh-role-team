# 联邦多层级协作理论、设计原则与数据驱动决策

> 本文档承接 [`DESIGN.md`](./DESIGN.md) 与 [`FEDERATION-IRON-LAWS.md`](./FEDERATION-IRON-LAWS.md)，基于 `v4` 至 `v7.5` 多阶段公开基准与专项实弹对照（`Commit0-Lite Cookiecutter 2.6.0`、`Commit0 Jinja 851`、`Multi-Repo SWE 12`、`AutomationBench 1.5` 及 `v7.4 / v7.5` 解耦汇合、长尾早释、零点击热演化与真实压缩恢复实测），把协作过程中的经验规律抽象为可追溯的理论模型，并以**统一三标尺**（防漏任务 / 控墙钟耗时 / 防衍生缺陷）给出每项机制演进的数据裁决。

---

## 1. 产品设计初衷与适用范围

`dsh-role-team` 的定位不是“专为写代码定制的流水线”，而是**通用多角色协作平台**（覆盖研发、SEO 建站、内容营销、运营增长、多阶段调研等业务）。所有机制设计必须服从四条底层原则：

1. **核心资产优先**：角色库、按需经验库（`role-exp-*`）、自由编排的 N 层组织树，以及“人类默认只对总队长说话、必要时可直聊任意席位”的交互形态不可破坏。
2. **工具面极简**：大模型天然走最短路径。凡是需要模型“在主动作之外额外填一张表”才能生效的治理机制，实际采用率趋近于 0，必须尽量合入主路径或由宿主自动托管。
3. **承接三条联邦铁律**（见 [`FEDERATION-IRON-LAWS.md`](./FEDERATION-IRON-LAWS.md)）：
   - **球权守恒**：派单开边，交付/请示交还控制权，绝不出现无主边或漏读请示；
   - **汇合口径唯一**：自动结算与显式 `report` 共用缓冲与唤醒规则；
   - **一件事只进一次上级上下文**：禁止重复投递，也禁止去重吞掉新增事实。
4. **任何机制改动必须过三标尺检验**：
   - **标尺 ①（完整性）**：会不会导致任务、交接、SOP 步骤或阻塞被漏掉？
   - **标尺 ②（时效性）**：会不会拖长关键路径与端到端墙钟时间？
   - **标尺 ③（稳健性）**：会不会引入新的衍生问题（token 雪崩、重复唤醒、压缩死循环、误杀正常协作、污染生产产物）？

---

## 2. 协作理论模型：十条第一性公式与实测标定

### 公式 1：多 Agent 协作总成本守恒式

$$C_{\text{total}} = \underbrace{\sum_{i=1}^{N} \sum_{t=1}^{T_i} \Big(\alpha \cdot L_{i,t} + \Delta_{i,t} + \beta \cdot O_{i,t}\Big)}_{\text{执行成本（单席上下文 } L \text{ 越长，缓存重读近似 } O(T^2) \text{ 膨胀）}} \;+\; \underbrace{C_{\text{coord}}(M_{\text{msg}}, W_{\text{wake}})}_{\text{协调税（跨席消息与唤醒）}} \;+\; \underbrace{C_{\text{rework}}(K_{\text{conflict}}, R_{\text{audit}})}_{\text{返工税（撞单覆写 + 无效复核）}}$$

- **净收益判据**：拆分团队在账单上跑赢单 Agent，当且仅当：
  $$\Delta C_{\text{拆上下文省下的 } O(T^2) \text{ 雪球}} \;>\; C_{\text{coord}} + C_{\text{rework}}$$
- **真实数据标定**（`v5`，`gpt-6.1-terra medium`，加权公式：`非缓存输入 + 0.1 × 缓存读 + 5 × 输出`）：

| 场景与对比 | 单席峰值上下文 | 原始 Token | 加权成本 | 核心驱动项 |
|---|---:|---:|---:|---|
| `SWE12 S0 / S1`（单人 12 题） | `98.2k / 167.5k` | `7.14M / 9.44M` | `893k / 1,207k` | 单大脑 $O(T^2)$ 缓存雪球爆炸 |
| `SWE12 B`（2 层 1+12） | `32.0k` | `2.29M` | **`574k`** | 拆上下文净省 **36%～52%**，协调与返工税极低 |
| `SWE12 C-clean`（3 层 1+3+12） | `34.5k` | `4.55M` | `1,022k` | 额外返工税 $R_{\text{audit}}$ 占 `+1.76M` 原始 / `+302k` 加权，吞掉全部收益 |
| `Cookiecutter C`（3 层） | `43.5k` | `8.57M` | `1,453k` | 撞单冲突 $K_{\text{conflict}}$（6 次过时摘要、46 次横向扯皮）推高成本 |
| `Cookiecutter D`（4 层） | `33.3k` | `5.03M` | **`951k`** | 边界清晰（0 撞单、8 次横向问），比 3 层 `C` 反省 **35%** |

### 公式 2：端到端耗时公式（Agent 协作版 Amdahl 定律）

$$T_{\text{wall}} = T_{\text{critical\_path}} + \sum_{k \in \text{serial\_gates}} \Big(T_{\text{wait\_wake}}(k) + T_{\text{rework}}(k)\Big)$$

- 并行提速的理论上限由关键路径决定：`SWE12 B` 用 **7.1 分钟**跑完单人 **25.7～27.2 分钟**的活（**快 3.6×**）；`Cookiecutter D` 4 层用 **7.3 分钟**拿全场第一（比单人快 **24%～33%**）。
- 但**串行卡口会吞噬全部并行红利**：
  - `Cookiecutter C` 因文件归属扯皮对 `F` 连续 4 次暂停/放行/叫停，总耗时被拖到 **10.6 分钟**（比 4 层 `D` 慢 **193.5 秒 / +44%**）；
  - `SWE12 C-clean` 首轮全员交卷后，`L0` 触发的 10 席二轮 + 2 席三轮空转硬生生多拖 **313 秒**（占总耗时 795 秒的 **39.4%**），总耗时变为 `B` 的 **1.86×**。

### 公式 3：最优组织深度定律

定义任务规模比 $M = L_{\text{task}} / L_{\text{safe}}$（单席舒适上下文 $L_{\text{safe}} \approx 40\text{k}$）与子任务耦合度 $\kappa \in [0, 1]$（跨子任务共享同一代码库、接口契约或同一交付物的比例）：

$$D^* \approx \begin{cases} 1 \text{（单人）}, & M \le 1.5 \\ 2 \text{（1 队长 + N 执行）}, & M > 1.5 \text{ 且 } \kappa \approx 0 \text{（独立批量任务）} \\ 1 + \lceil \log_b N \rceil \text{（3～4 层，扇出 } b \approx 2\text{–}4\text{）}, & M \gg 1.5 \text{ 且 } \kappa > 0 \text{（强耦合系统）} \end{cases}$$

- **中层存在性定理**：中层主管的唯一正收益来源，是**把局部耦合 $\kappa_{\text{local}}$ 吸收在子树内部，并向上暴露干净的边界与契约**。当 $\kappa = 0$ 时，中层无耦合可吸收，边际收益为 0，而沟通与审核税严格大于 0；若团队固定为 3 层结构，面对 $\kappa \approx 0$ 任务时中层必须退化为**一次性轻路由 + 一次性汇总**，不得逐项二次质询。

### 公式 4：协作认知守恒律（压缩免疫公理）

$$\text{Seat State} = \underbrace{\text{Control Plane（宿主托管 · 压缩免疫）}}_{\text{身份 / 规则 / 邻域 / 总纲与简报 / 活跃委派 / 资源归属 / 当前回合已读经验}} \;\oplus\; \underbrace{\text{Working Memory（对话流 · 可被压缩）}}_{\text{过程推理 / 试错日志 / 工具长输出}}$$

- **公理**：任何“被压缩摘要抹掉就会导致下一步犯错（重复派单、撞写文件、遗漏业务 SOP 步骤、忘了下属阻塞）”的协作状态，都不允许只存在于聊天记录中，必须由宿主在 `Control Plane` 持久化并在压缩后按需重建投影。

### 公式 5：分布式归属与视图对称律（由 `v6` 3/4 层复验补齐）

公式 4 仅覆盖“单席跨时间（压缩/重启）”的状态不丢失；在**并发执行 + 邻域隔离 + 共享可写资源**的多层组织中，跨席位空间与因果一致性还必须满足三条子公理：

1. **契约双向对称公理（Symmetric Contract View）**：
   $$\forall e = (u \xrightarrow{\text{assign/handoff}} v,\; S,\; \text{rev}):\quad \text{View}_u(e) \equiv \text{View}_v(e)$$
   发送方在一条边上登记的任何结构化范围（`scopes`）与约束版本，必须如实呈现在接收方收件内容中，严禁出现“发方以为划了 5+5、收方完全看不见”的单向盲写。
2. **单一归属账本与三态公理（Single Ownership Ledger · 3-State Machine）**：
   $$\text{State}(r) \in \big\{\,\underbrace{\text{Unknown（未核实）}}_{\neq\;\text{Unclaimed!}},\;\; \text{Claimed}(\text{seat}, \text{gen}, \text{rev}),\;\; \text{Released}\,\big\}$$
   - 在邻域隔离的多层树里，“上级首次派单未列出某项”只表示 **`Unknown`**，绝不等于全树无人认领；
   - **消灭账外特权通道**：管理者自领（`ownScopes`）与子委派（`assign/handoff scopes`）必须查同一本宿主归属账本；
   - **严格区分两种祖先-后代重叠**：祖先向后代合法细分下派（`R→T→G`）为 0 告警；但**祖先自领（`ownScopes`）与下级活跃委派重叠**（无论先子派后自领，还是先自领后子派）均属于真实冲突，绝不能被“祖先委派排除规则”误放行。
3. **乐观版本与局部止损公理（Bounded Causal Convergence）**：
   在异步并发下不靠全树大锁同步；发现版本或归属冲突时仅暂停/纠偏受影响的重叠项，无关分支保持并行。
4. **平台结构硬事实与用户语义边界公理（1 跳部门封装律 · Structural Fact vs. User Semantics Separation）**：
   - **归平台管（`canDelegate: boolean` 是硬天花板）**：平台向直属上级仅投射 1-bit 动态组织职权事实——该直属下属在当前运行态拓扑中是否拥有活跃下属（`canDelegate: boolean`）。用户复用同一角色库角色当主管或叶席时，绝不能依赖静态文案猜测职权；但平台**严禁向上泄露或聚合任何后代的岗位标题、职能摘要（禁止 `subtreeCapabilities` 等聚合字段）、身份、会话或运行状态**；
   - **归用户管（部门对外接口归属主管自身角色定义）**：在任何分层组织中，主管自身的角色定义（`title / summary / duty`）就是其所属部门对外的职责接口，理应由用户/组织设计者写清（覆盖其整个子树的对外业务域），而不是由平台越权做“后代职能冒泡兜底”。遇到用户职责描述缝隙时，靠运行时轻量“提议-确认”与统一归属账本兜底，绝不以破坏 1 跳封装为代价打补丁（详见决策 9）。

### 公式 6：回合与因果隔离律（Turn vs. Causal Thread Isolation & Delivery-Boundary Honesty）

在多席并发协作中，每个席位的单个**执行回合**（Execution Turn：`turn/start → turn/end`）与一条向上级承担交付责任的**因果线程**（Causal Thread）在结算层绑定为原子单位——自动结算只在 `turn/end` 触发，且仅取本轮最终无工具正文作为对外交付。若把不具备当前回合控制权的外部来信硬插进进行中的回合（`steer`），就会导致**执行回合与因果线程混用**；而在合法纵向打断时若不显式揭示交付边界，又会导致**交付边界静默脱节**。因此必须满足两条底层公理：

$$\text{Queue}(e_{\text{in}}) = \begin{cases} \text{steer（next-step，同回合实时接管）}, & \big(\text{rel}(e_{\text{in}}) = \text{child} \lor e_{\text{in}}.\text{urgent}\big) \text{ 且非 } \text{notice} \text{ 且目标 } \text{running} \\ \text{followup（next-turn，回合边界隔离排队）}, & \text{rel}(e_{\text{in}}) = \text{sibling} \text{，或非紧急上行 } \text{rel}(e_{\text{in}}) = \text{parent} \text{，或非 } \text{notice} \text{ 唤醒 } \text{idle} \\ \text{inject（next-step，静默附着不唤醒）}, & \text{intent} = \text{notice（仅 } \text{running}\text{）或单跳被动 } [\text{静默同步}] \end{cases}$$

1. **公理 ①（因果权威归位律，经 `v0.7.0-rc.2` 纯异步内核进一步收紧）**：
   - **同级**（`sibling`，含 `question` 与 `handoff`）与**普通非紧急上行**（`parent` 常规汇报/请示）均不拥有粗暴打断运行中目标回合的因果权威：对运行中席位一律走 `followup`（`next-turn`）回合边界排队，等当前回合干净 `turn/end` 后再启新回合消费（其中空闲主管收到的并发非紧急上行 `question` 在宿主进入 **1.5s 固定窗口合批**，遇人类输入、紧急中断或波次齐收 **0ms 抢占**）；`handoff` 仅在接收方实际消费该交接的新回合中承接并关闭转移边；同时移除“发问后必须 0 字节空文本”脆弱约定（发问后零后续工作工具且未收上级回复时，纵有等待语也保持委派挂起）；
   - **下行控制与紧急中断**（`child` 下行派单/急令改向，或 `urgent: true` 异常崩溃急报）保留 `steer`（`next-step`），确保上级改向与异常中断实时送达运行中席位；
   - **`notice` 与人类私聊写入触发的单跳被动 `[静默同步]`**保持 `inject`（`running` 静默附着，`idle` 拒发 `notice`；纯人类私聊无写入则 `silent`，有写入仅向直属上级投递非唤醒 `[静默同步]`，不吵醒空闲上级、不惊动总队长）；普通屏障先完工汇报不再借用 `inbox.nextStep`，改由宿主持久化独立缓冲箱 `stagedReports` 托管。
2. **公理 ②（交付边界显式诚实律，`v7.3` → `v7.3.1` 泛化与对偶守卫）**：
   - 当**任意非环境 `next-step` 消息（`isTranscriptMessageSource`）**——不仅包括直属上级 `question`/`assign` 或人类直聊插话（`steer`），还包括同级/上级 `notice`（`inject`）、缓冲子结算（`inject`）等一切真正阻断 `turn/end` 并延长当前回合的转录消息——落在有活跃上级成员（非 `L0`、非单人队）已吐出非空无工具 `assistant/message` 之后、`turn/end` 之前、且其后尚未发出已确认的显式 direct `report` 给上级时，前段正文并未送达上级；
   - **严禁事后拼接历史正文**：在 `settlement.ts` 中拼接同轮多段历史输出会把已撤销、改向或纠错前的作废草稿一并泄露给上级，直接违背铁律 3（“一件事只进一次上级上下文”）；
   - **严格对偶门控（`!hasOpenChildren && turnWillSettleUpward`）**：仅当当前席位无开放子委派且本轮按 `settlement.ts` 因果规则确将向上结算（`human`、可上报 `scheduleIds`、非纯 notice 系统工作、含父级非 notice 来信、有效 `inboundHandoff`，或非纯 `fromSiblingOnly` 且 `owesParent`）时，宿主才在消费该 `next-step` 消息的 `pre-step` 注入一行运行时事实提醒（`visibleInChat: false`，不进静态前缀与 `neighborhoodHash`，零 KV 缓存破坏；同一 `(turn, lastUndeliveredSeq)` 至多提醒一次，观察到含 `tool-call` 的 `assistant/message` 即清空 `lastUndeliveredSeq` 防把工具前导说明误当终稿）。纯同级 `fromSiblingOnly` 回合（如 `v7.3 D` 臂 `P Turn 2`）、混合 `{sibling + child}` 且无父级义务回合（如 `C-clean Q@816`）、有开放子委派的缓冲暂停态以及 `L0`/单人队均保持 **0 注入**。
   - **混合非父级来信对偶闭环（`v7.3.1`）**：`settlement.ts` 在完整保留 `scheduleIds`、`human && !relay`、`!human && !relay`（如非 notice `subagent-settled`）、`fromSiblingOnly && !hasInboundHandoff`、`owesParent` 与 `hasOpenChildren` 等全部历史语义的前提下，新增 `fromNonParentRelaysOnly = !human && relay && relaySenders.every(s => !s.parent && (s.child || s.sibling))`，当 `fromNonParentRelaysOnly && !owesParent && !hasInboundHandoff` 时返回 `silent`，使 `settlement.ts` 与公理 ② 的 `turnWillSettleUpward` 严格数学同构。

### 公式 7：1 跳部门封装投射方程（One-Hop Department Encapsulation Projection）

$$P(v) = \big\{\,\text{duty}(u),\; \text{canDelegate}(u)\,\big\}_{u \in N_1(v)}, \qquad \forall w \notin N_1(v):\; \text{title}(w),\; \text{summary}(w),\; \text{skills}(w) \notin P(v)$$

- 平台向席位 $v$ 投射的组织视图严格限定在其 1 跳直连邻域 $N_1(v)$ 内；对每个直属下级 $u$，结构事实投射以 1-bit `canDelegate(u) ∈ {true, false}` 为硬天花板，**形式化禁止后代岗位标题、职能摘要或技能清单（如 `subtreeCapabilities`）向上冒泡**。
- 部门对外可承接的业务域严格归属主管 $u$ 自身的角色定义 $\text{duty}(u)$，彻底阻断“财务部与研发部底层皆有程序员”引发的跨部门误派，并将拓扑投射复杂度锁死在 $O(|N_1(v)|)$ 常量级（与树深无关）。

### 公式 8：解耦汇合与尺度自适应长尾早释方程（Decoupled Fan-In & Scale-Adaptive Straggler Guard）

对父席 $p$ 当前全部开放直属委派边 $E_{\text{open}}(p)$，定义参与常规批汇合的**普通屏障边集合**：

$$E_{\text{barrier}}(p) = \big\{\,e \in E_{\text{open}}(p) \mid \neg e.\text{independent}\,\big\}$$

1. **纯异步派单 + 宿主独立缓冲箱（`stagedReports`）+ 显式独立边零阻塞**：
   - `v0.7.0-rc.2` 起，联邦席位彻底移除同步等待工具 `wait_agent`（仅当该席位运行原生私有子智能体时为私有子智能体保留）；主管派完单直接结束本轮进入空闲，先完工的普通屏障汇报持久化写入 `delegations-<hash>.json` 中的宿主独立缓冲箱 `stagedReports`（与会话 `inbox.nextStep` 彻底解耦，中途插问或人类私聊零抽干）；
   - 当某次派单或交接显式声明 $e.\text{independent} = \text{true}$ 时，该边不阻塞常规屏障；一旦 $E_{\text{barrier}}(p) = \emptyset$，宿主立刻将 `stagedReports` 打包为单条幂等 `followup` 唤醒父席，即使仍有独立长任务在途也不拖慢快批交付；仅关闭独立边的结算直接唤醒父席，绝不进入普通屏障缓冲。
2. **尺度自适应长尾等待窗（有限次新交付早醒）**：当 $E_{\text{barrier}}(p) \neq \emptyset$ 且已有 $k \ge 1$ 份快报进入 `stagedReports`、首份快报自派单至结单的实测耗时为 $d_1$ 时，宿主计算气泡早释窗口：
   $$W(k, d_1) = \text{clamp}\!\Big(\min\!\big(B / k,\; \alpha \cdot d_1\big),\; W_{\min},\; W_{\max}\Big)$$
   生产默认参数 $B = 180\text{s},\; \alpha = 2,\; W_{\min} = 30\text{s},\; W_{\max} = 180\text{s}$。短平快任务（如 $d_1 \approx 20\text{–}25\text{s}, k=1$）自动收缩至 $40\text{–}50\text{s}$ 止损（哪怕模型未传 `independent: true` 也能早释）；真实大型工程（$d_1 \approx 80\text{–}300\text{s}$）自动拉宽至 $167\text{–}180\text{s}$ 保持零误早醒。
3. **有限次新交付退避、跨回合定时义务与中层守门不变量**：仅当有新的下属完工入箱且仍有慢兄弟在跑时才允许触发早醒，单波次上限 `maxWakes = 3`（无新交付绝不按闹钟空醒）；中层可上报定时任务在 `hasOpenChildren` 时登记进持久化 `pendingSchedules` 跨回合义务表，待子结果收齐后再汇报真汇总；中层主管的 `hasOpenChildren` 与 `ReportGuard` 始终检查完整 $E_{\text{open}}(p)$ 以及活跃的 `ctx.jobs` 后台命令与原生私有子智能体，防止在仍有后台工作运行时提前向上级谎报完工。

### 公式 9：前缀缓存守恒与两级简报 1 跳可见性方程（Prefix Cache Conservation & Two-Tier 1-Hop Scoped Visibility）

$$\text{CacheHit} = \frac{L_{\text{static\_prefix}}}{L_{\text{total\_input}}}, \qquad \Delta P_{\text{static}} \equiv 0$$

$$\text{Vis}(\text{Charter}) = \{L_1\} \cup \text{Children}_1(L_1)\;\text{（即 } L_1 + L_2 \text{ 严格 1 跳，仅 } L_1 \text{ 可写）}, \qquad \text{Vis}(\text{Brief}_s) = \{s\} \cup \text{Children}_1(s)$$

- **前缀冻结与后缀增量**：静态角色前缀与基础协作规则在同代内永不原地改写（$\Delta P_{\text{static}} \equiv 0$）；动态拓扑、总纲与小组简报更新全部走消息流尾部轻量增量追加，避免原地重写系统提示词击穿 Prompt Caching（两场连改 8 版简报实测缓存命中稳在 `93.26%–94.09%`，未命中输入直降 `40.0%–58.5%`）。
- **两级真源与 1 跳严格可见性**：团队总纲（`Charter`，500 字上限）严格仅对总队长及其直属主管（$L_1 \cup L_2$）1 跳可见（总队长 $L_1$ 独占写权），绝不越层透传给 $L_3/L_4$ 基层，避免跨层噪音与双头口径打架；$L_2$ 直属主管负责消化并只将本组相关约束、路径与验收口径翻译写入小组简报（`Brief_s`，800 字上限，仅主管自身及直属下属 1 跳可见）；同轮同时更新简报与派单时强制简报先落盘再投递，消除“新派单配旧简报”的并发竞态。

### 公式 10：同代前缀不可变与零点击版本热演化方程（In-Generation Prefix Immutability & Zero-Click Role/Memory Evolution）

设席位在当前逻辑代 $g$ 初始化时锁定的不可变系统前缀为 $P_0(g)$、初始快照为 $S_{\text{base}}$、已送达最新快照为 $S_{\text{delivered}}$、磁盘当前已发布快照为 $S_{\text{latest}}$：

1. **同代前缀不可变 + 静态让权条款**：
   $$P_0(g) \equiv \text{const}, \qquad P_0(g) \ni \text{DelegationClause}\big(\text{latest } \langle\text{role-upgrade-delta}\rangle \succ \text{conflicting lines in } P_0(g)\big)$$
   不在同代原地改写 $P_0(g)$（守住高前缀缓存命中），同时在初始 `system` $P_0(g)$ 固定附带一句静态版本让权条款（仅约 `+21 tokens` 一次性成本），从指令层级根治 OpenAI Instruction Hierarchy（`system > user`）下 `user` 级升级增量无法撤销 `system` 旧强约束的双头折中问题。
2. **尾部精确哈希差量与零噪音过滤**：当且仅当 $\text{hash}(S_{\text{delivered}}) \neq \text{hash}(S_{\text{latest}})$ 时，宿主在下一 `pre-step` 以静默不可见后缀（`team-role-upgrade`，`visibleInChat: false`）注入精确差量 $\Delta(S_{\text{delivered}}, S_{\text{latest}})$；未变更席位保持 0 注入、0 缓存抖动。
3. **同名旧卡作废集合与预算分流**：记本代已通过 `skill` 读入的经验卡集合为 $R_{\text{read}}$，本次变更中原地更新的卡集合为 $U$、删除的卡集合为 $D$，则**必须显式作废的旧卡集合**为：
   $$I = R_{\text{read}} \cap (U \cup D)$$
   宿主对 $I$ 注入红线作废声明（`RED LINE`）；新卡/改卡体积在预算内（$\le 3{,}000$ 字）直接内联新正文，超预算超大卡（如 14KB SOP）仅附截断预览并指令模型二次调用 `skill` 读入最新全文，防止爆窗。
4. **压缩驱逐与溢出重试恢复不变量**：一旦 `compaction/summary` 将早先 `team-role-upgrade` 压入 `shadowedSeqs`（或触发 `CONTEXT_WINDOW_EXCEEDED` 溢出重试），`SeatPromptJournal` 自动按 $\Delta(S_{\text{base}}, S_{\text{latest}})$ 重新补发完整恢复增量，确保高压缩后绝不静默退回 $P_0(g)$ 旧规范。

---

## 3. 用数据说话：十一项核心机制的数据裁决

以下 11 项决策依据 `v4` 至 `v7.5` 各阶段的运行记录与架构边界审定，按完整性、时效性和稳健性逐项核验。

---

### 决策 1：`notice` 通道 —— 保留 `running` 静默投递，**禁止对 `idle` 席位发送 `notice`**

#### 实测数据证据（全 5 支 `v5` 团队共 84 条 `notice`）

| 臂 | 发出 `notice` | 命中 `running` | 命中 `idle` | `running` 漏读 | `idle` 永久丢弃（`canceled`） |
|---|---:|---:|---:|---:|---:|
| `Commit0 B` | 25 | 17 | 8 | **0 / 17 (0%)** | **5 / 8 (62.5%)** |
| `Commit0 C` | 41（含 1 上行被拒） | 36 | 4 | **0 / 36 (0%)** | **2 / 4 (50.0%)** |
| `Commit0 D` | 18 | 17 | 1 | **0 / 17 (0%)** | **1 / 1 (100%)** |
| `SWE12 B / C-clean` | 0 | 0 | 0 | 0 | 0 |
| **合计** | **84（有效 83）** | **70** | **13** | **0 / 70 (0%)** | **8 / 13 (61.5%)** |

- 被丢弃的 8 条空闲 `notice` **并非全是无关客套**，其中多条包含实质完工结果、接口解除阻塞或汇报要求（如 `B` 的 `G1→G` 完工汇报、`F2→F` 要求将调用方上下文变更写入终稿、`A→E1` 与 `G→I` 告知上游依赖已修好、`C` 的 `A→G` 转达 `T` 的临时目录清理裁决）。
- 尽管现有 [tools.ts](../src/host/federation/tools.ts) 已在回执中写入 `deliveryEffect: "queued_without_wake"`，模型看到 `accepted: true, status: "confirmed"` 后仍一律当作已送达并结束回合；同时 [transport.ts](../src/host/federation/transport.ts) 同级来信头部的提示 `"Use intent: 'notice' for acknowledgments"` 直接诱导模型用 `notice` 回复同级提问结果。

#### 三标尺裁决：为什么选“拒绝发给 `idle` 席位”而非“仅加告警”或“自动唤醒”

| 候选方案 | ① 会不会漏任务？ | ② 会不会拖长时间？ | ③ 衍生问题 | 裁决 |
|---|---|---|---|---|
| 现状（`accepted: true` + 静默挂起） | **严重漏交**（61.5% 空闲通知永久丢弃） | 若解阻塞通知丢失会导致其他分支空等 | 假成功回执误导模型 | **否决** |
| 仅加 `warning` 但仍 `accepted: true` | **仍会漏**（LLM 对带 `accepted: true` 的软警告惯性忽略） | 同上 | 仍留 `canceled` 死信 | **否决** |
| 让 `notice` 自动唤醒空闲席位 | 不漏 | **可能拖长**（纯客套“收到/谢谢”会唤醒空闲席位空转 1 轮） | 退化为 `question`，破坏无唤醒原语 | **否决** |
| **`running` 允许静默投递；`idle` 直接返回 `accepted: false, reason: 'recipient_idle'` + 删除同级来信诱导语** | **0% 死信**：实质结果/交接被拒后立刻改用 `question`/`handoff` 唤醒对方；纯客套则自然放弃 | **极优**：85% 命中 `running` 零影响；解阻塞通知不再沉底 | 零新原语；`running→idle` 极短竞态若入队后刚结束，可随下一次正常激活消费或于回执如实反映 | **采纳** |

---

### 决策 2：上行通道与 `wait_agent` 早醒 —— **数据否决“新增上行异步贴条”，坚守禁止上行 `notice` 铁律**

#### 实测数据证据（`Cookiecutter D` 全部 38 条上行 `question` 逐条归类）

- 表面看，`D` 的 `wait_agent` 25 次里有 19 次是 `input_arrived` 早醒（看起来像“频繁吵醒主管”）。
- 但逐条核查 38 条上行 `question` 原文后发现：**超过 85%（33+/38）是决定项目成败与速度的跨分支实时协同**：
  - **依赖发现与认领**：`F1@78`、`G1@88`、`G2@87` 及时上报 `config.py`/`utils.py` 全为空壳，逐级经 `F/G → I/T` 在几秒内促成 `I` 认领并补齐；
  - **跨分支缺陷前置消雷**：`E1@96/@109/@122` 在跑 CLI 测试时实时指出 `main.py` 和 `generate.py` 的 3 处真实缺陷，`G2@182` 指出 `create_tmp_repo_dir` 空目录泄漏，直接让 `T` 和 `I` 在**首轮并行期间就地修复**；
  - **接口契约与解除阻塞同步**：`A1@85/@98` 同步 `unzip` 临时父目录归属、`G2@104` 同步 `run_pre_prompt_hook` 返回值契约、`G1@120` 告知 `generate_context` 已就绪可供 `I/F` 联调。
- 正是这种“发现即上报、实时跨支路由”，让 4 层 `D` 在总加权成本最低（`951k`，三队最省）的同时，跑出了 **440.5 秒全场最快**（比单人快 24%～33%）。
- 历史反证（见 [`FEDERATION-IRON-LAWS.md`](./FEDERATION-IRON-LAWS.md)）：先前允许上行 `notice` 时，赛道 B 曾出现 **76 次上行双份重复投递** 与 **7 次中途打断汇合**。

#### 三标尺裁决

- 若新增“不唤醒主管的上行异步进度贴条”：
  - **标尺 ①（漏任务）**：模型容易把“依赖阻塞/缺陷告警”误标成非阻塞贴条，导致跨分支依赖延迟暴露；
  - **标尺 ②（拖时间）**：原本在首轮并行期 10 秒内就能跨分支修掉的接口/缺陷，被延后到下属全部交卷后才曝光，直接演变为全队二轮串行返工，**反而大幅拖长墙钟时间**；
  - **标尺 ③（衍生问题）**：重开上行重复投递风险，并增加模型选择原语的认知负担。
- **数据裁决**：**不新增上行异步通道，保持 `assign / question / handoff / notice` 四原语极简不动，继续严守“禁止上行 `notice`”铁律。**

---

### 决策 3：共享资源防撞 —— **在 `send_message` 主路径加可选 `scopes?: string[]`（冲突软告警），不再指望 `team_task_*` 承担即时防撞**

#### 实测数据证据

- **任务板采用率 = `0 / 6` 支团队**：即使 `v5` 已在策略里注入 `taskBoardGuidance` 并提供 `writeScopes`，模型在 6 次真实团队运行中调用 `team_task_*` 的次数全为 **0**（原因：主动作是 `send_message`，再额外调一个任务板工具对模型而言路径过长）。
- **无防撞的真实代价**：`Cookiecutter C` 因 `R` 给 `I` 与 `T` 派发模糊职能、6 秒内 `T→G2` 与 `R→I` 撞单 `environment.py`/`extensions.py`，随后 `main.py`、`generate.py` 连锁冲突，导致 **6 次过时摘要写入失败**、`F` 被来回折腾 4 次、耗时多花 **193.5 秒（+44%）**、成本多烧 **+502k 加权（+53%）**。
- **独立工单零冲突**：`SWE12` 12 题各自独立工作区，冲突数为 0。

#### 三标尺裁决：为什么选“主路径可选 `scopes` + 冲突软告警”

| 候选方案 | ① 会不会漏任务？ | ② 会不会拖长时间？ | ③ 衍生问题 | 裁决 |
|---|---|---|---|---|
| 继续靠提示词劝模型用 `team_task_*` | 不会直接漏，但撞单导致改派丢归属（`v4 D` 曾出现 `cli.py` 失主） | **严重拖长**（`C` 多花 193.5s） | 采用率 0%，形同虚设 | **否决** |
| 强制所有派单必填 `scopes` + 冲突硬拒绝 | **会误阻断合法派单**（如纯调研、讨论、两人约定顺序协作同一文档） | 参数报错重试拖慢节奏 | 对非代码/探索性业务极其不友好 | **否决** |
| **`send_message`（`assign`/`handoff`）新增可选 `scopes?: string[]`，宿主记入活跃委派账本；重叠时返回 `scopeConflicts` 软告警，不硬拦截** | **防失主/防撞单**：派单第 1 秒即告知当前持有者，且不误杀合法协作 | **大幅提速**：仅增 ~10 输出 token，避免事后几十条消息擦屁股 | 通用字符串标签（兼容文件路径、页面 slug、站点/文章 ID）；原有 `team_task_*` 退回长程看板与 UI 追踪用途 | **采纳** |

- **附带边界治理（针对 `Cookiecutter B` 假平铺）**：在政策与工具说明中明确，同级 `question` 仅用于短咨询与验证，**涉及实质工作移交必须用 `handoff` 或上报共同上级 `assign`**，避免绕开派单账本和自动结算。

---

### 决策 4：上下文压缩防失忆 —— **补齐 Control Plane 最后 3 块拼图（跨回合活跃委派快照 + 经验卡全历史驱逐知情与同轮小卡直注 + 全席溢出兜底）**

#### 现状源码审计（基于 [`prompt-sync.ts`](../src/host/federation/prompt-sync.ts) 与 [`memory-layering.ts`](../src/host/team-runtime/memory-layering.ts)）

| 状态类别 | 当前压缩后表现 | 风险评估 |
|---|---|---|
| 静态身份与基本收发规则（`buildStaticSeatPrefix`） | 常驻 `systemPrompt`，**免疫压缩** | 安全 |
| `team-topology` / `team-policy` / `team-charter` / `scoped-brief` | `SeatPromptJournal` 监听 `compaction/summary.shadowedSeqs`，**驱逐后下一 `pre-step` 自动重注入** | 安全 |
| **活跃委派账本**（谁在跑、持有何 `scopes`、谁已结单） | **未随压缩重注入** | **高危**：长任务压缩后主管可能重复派单、漏等或提前汇总撞 `delegations_pending` |
| **按需角色经验卡（`role-exp-*` via `skill`）** | 仅 `inline` 经验常驻；通过 `skill` 读入的 SOP 正文在 `tool/result` 中，**压缩后正文被压扁且模型误以为已读** | **高危**：直接破坏私有业务 SOP（如 SEO 上站步骤、发版检查单）的精确执行 |
| **`CONTEXT_WINDOW_EXCEEDED` 溢出重试应急提醒** | 仅对 `hasReports && mode === 'delegate'` 触发 | **中危**：叶席及 `balanced`/`custom` 主管在溢出重试当步无兜底提示 |

- 注：`v5` 两套基准 9 臂因单席峰值被多层压在 `16.9k–43.5k`（仅单人 `S1-sprint` 冲到 `167.5k`），本次实测 `compactions = 0`；但在桌面长程多日团队会话或单次超长研发/运营任务中，压缩必然发生，属于**必须前置设计好的防线**。

#### 三标尺裁决：为什么经验卡选“全历史驱逐显式告知 + 同轮内小卡预算直注”而非“全量重注”或“只盯单轮”

先澄清两个边界概念：
- **单回合（Turn）**：指一次用户输入或上级来信触发的 `turn/start → turn/end` 执行周期；一个真实业务（如 SEO 上站分阶段推进）往往横跨多个回合（Turn 1 读 SOP 做选词，Turn 2 做内链时触发压缩，Turn 3 做上线）。
- **压缩不是静默抹除，但存在“知情盲区”**：DSH 触发 `compaction/summary` 时会生成摘要，并通过 `shadowedSeqs` 精确列出被压掉的历史事件序号；摘要通常会笼统写一句“此前查阅了某经验”，但把细则压扁了——如果只追踪“当前单轮加载的卡”，那么 **Turn 1 读过、Turn 2 被压掉的 SOP 就会变成模型不知道自己已失忆的盲区**。

| 候选方案 | ① 会不会漏 SOP 步骤？ | ② 会不会拖长时间？ | ③ 衍生问题 | 裁决 |
|---|---|---|---|---|
| 放任不管（现状） | **必然漏**：长 SOP 被压成模糊摘要，模型误以为还记得 | 无额外耗时 | 核心产品卖点（角色经验库）在长对话失效 | **否决** |
| 只追踪“当前单轮”加载的卡 | **跨回合仍会漏**：Turn 1 读卡、Turn 2 压缩时模型不知情 | 无 | 无法覆盖真实多轮业务推进 | **否决** |
| 压缩后把历史上所有读过的经验卡全文无脑重注入 | 不漏 | **拖长推理** | 桌面长会话可能攒 5～10 张跨周旧卡（数万 token），直接触发**连续压缩死循环**与缓存费暴涨 | **否决** |
| **双层防失忆**：① **全历史知情（绝不失明）**：凡本会话任意历史回合调 `skill` 读过的 `role-exp-*` 卡，只要其 `tool/result` 命中 `shadowedSeqs` 被压缩驱逐，下一 `pre-step` 必注入 1～2 行轻通知点名列出“哪些已读经验原文已被压出上下文，若当前任务仍涉及请先调 `skill` 重读”（重新读入后即解除驱逐标记）；② **同轮中途压缩小卡直注**：若某张卡是在**本轮尚未结束的中途**刚读过就被压缩掉、且在严格预算内（如单卡 ≤ 1,500 字、总重注 ≤ 4,000 字），直接原样带回省去额外工具轮次；③ **跨回合活跃委派无损重建**：无论派单发自第几轮，只要委派边尚未结单，压缩后从宿主账本重建 3～6 行活跃委派与 `scopes` 快照；④ 溢出重试兜底放宽至全席。 | **全历史不漏且不失明**：当前正在做的 SOP 绝不因跨回合压缩被悄悄忘掉，跨回合在途派单也永不断片 | **极低损耗**：未压缩时 0 token；跨回合只多 ~50–100 token 目录提醒，仅命中当前业务时才按需重读 | 绝不把上周无关旧卡的全文塞回来引发压缩雪崩 | **采纳** |

---

### 决策 5：全层级停止准则、客观边界合法化与 Player-Coach 规范

#### 实测数据证据（`SWE12 B` vs `C-clean` 与 `Cookiecutter D` 对比）

- **无效复核的实测账单**：`SWE12 C-clean` 首轮已全部完成（`7/12`），随后 `L0` 因沙箱禁改测试文件这一客观限制向 3 位中层施压，中层用 **6 条 `assign` + 6 条 `question`** 绕过原仅限制中层 `question` 的停止准则，造成 **10 席二轮 + 2 席三轮**：
  - 墙钟多拖 **+313 秒**（占总时长 **39.4%**）；
  - 成本多烧 **+1,760,590 原始 / +301,839 加权 token**；
  - 3,610 个测试键 **0 个翻盘**（`7→7`）；
  - 中层诱导工程师“临时修改生产代码插探针绕过测试只读限制”，在前次中断现场中导致 **169 个原本通过的 P2P 回归测试全部被打挂**。
- **正向追问与无效追问的清晰分水岭**：
  - 所有**正收益返工**（如 `Cookiecutter D` 里针对 `replay=True`、`create_tmp_repo_dir`、`OutputDirExistsException` 的修复）都指向**可证伪的具体代码/产出缺陷，且在当前权限内可直接修正**；
  - 所有**零收益且高危返工**（如 `SWE12 C-clean` 的 12 次追加验证）都属于**无具体缺陷反证、仅因环境/沙箱/权限客观限制而强行催办自证**。
- **管理席亲写代码的真实定位**：`Cookiecutter D` 中 4 名中层（`I/T/A/E`）共写入 19 次（占 32%），但因分工清晰实现 **0 撞车、全场最快**，证明 **Player-Coach（带队干活的技术组长）** 在无人认领的公共/胶水模块上是高效且合理的。

#### 三标尺裁决

- **会不会漏真 Bug（标尺 ①）？** **不会**——只要存在可证伪的规格违背、漏项或具体反例，且在当前权限内可修，管理层依然允许定向打回一次；
- **会不会拖时间（标尺 ②）？** **直接砍掉 39% 级无效尾拖**——把约束范围从“仅中层 `question`”扩展为**全管理层（含 `L0` 总队长）+ 双通道（`question` 与二次 `assign`）**；
- **会不会生新坑（标尺 ③）？** **彻底封堵生产污染风险**——明文确立：
  1. **客观边界合法结案**：当成员明确汇报工具/沙箱/账号权限/外部依赖等客观不可达限制，且已在允许范围内完成最大验证，**上级必须认可该限制并结案向用户如实披露**，严禁反复施压返工；
  2. **红线禁令**：**严禁为了凑验证证据而临时修改生产代码/线上配置/正式交付物插入探针**；
  3. **低耦合轻路由**：当任务各子项彼此独立（$\kappa \approx 0$）时，中层仅做一次性分发与汇总，不做逐项预防性复核；
  4. **Player-Coach 合法化（限定中层与有依据补位）**：中层小组主管在不抢已有专责归属的前提下，核实未重叠并显式登记归属后可承担跨组胶水或无人认领公共模块；`L0` 总队长默认只协调派发，仅在无匹配专责、下属尝试受阻或显式交回后自领兜底。

---

### 决策 6：双向透传 `scopes`、统一自领归属账本与 10 类极端边界工况兜底（`v7`）

#### 实测数据证据（`v6` Commit0 `C` 与 `D` 专项取证）

- `v6` 3 层 `C`（`R@45` 写 7 次）与 4 层 `D`（`R@50` 对同 6 模块写 16 次 + 后期 `zipfile.py` 1 次）**100% 复现**总队长单方自留 6 模块，而 `v6 B`（可见全员 12 席）与 `v5 D`（先问再分）均为 `R = 0` 写。
- 根因并非单一提示词或第四层独有，而是三环耦合：① `R@34/36` 传给 `I/T` 的 5+5 `scopes` 未进入 `I/T@15` 收件正文；② `I/T@36/38` 在 +25s 已把 `find/environment/extensions/replay/log` 派出，而 `R@50` 在 +27.3s 通过 `update_scoped_brief` 自由文本自留完全绕过 `settlement` 归属账本（0 冲突提示）；③ 策略未区分“未列举 ≠ 子树已接 ≠ 确认无主”。

#### 机制修法（3 步协同）

1. **派单 `scopes` 双向透传**：`send_message(assign/handoff)` 携带非空 `scopes` 时，一并渲染进收件人可读头/正文与结构化 `source`（标明未列举不等于排除或自动归属他人）；不传 `scopes` 100% 保持原样。
2. **统一自领与子委派归属账本**：`update_scoped_brief` 增加可选 `ownScopes?: string[]`（传 `undefined` 保持原自领不变，显式传 `[]` 清空，回执返回当前生效 `ownScopes`），持久化于宿主归属账本并与 `activeDelegations` 双向互检：
   - 管理者自领撞上直属子树内孙席占用 → 仅返 `subtreeScopeConflicts: [{ childSeat, scopes }]`（绝不泄漏隐藏孙席名）；撞上其他隐藏分支 → 仅返 `externalScopeConflict: true`；
   - 子席派单撞上上级自领（`ownScopes`）→ 必须报冲突（不可按“祖先委派细分”误排除！）。
3. “**未知先核实、无主需证据**”：`L0` 与中层职责分层，明确首次派单未列举为 `Unknown` 而非无主；保留合法补位（旧委派结单交回后 0 冲突自领）与非代码通用性。

- **统一归属账本与 1-bit 结构职权投影**：
  - `team-topology` 与 `list_agents` 的 `children` 项新增 `canDelegate: boolean`（`true` 表示带子树的直属主管，`false` 表示无派单权的独立叶席），并纳入 `neighborhoodHash` 随改组自动刷新；绝不暴露隐藏孙席姓名、人数或底层摘要；
  - 其余 10 类极端边界工况：

| 极端工况 | 系统不变式与防呆设计 |
|---|---|
| **1. 单人团队（仅 `L0` 1 人，`children = []`）** | `hasReports === false` 时不挂载 `update_scoped_brief`、不注入团队委派策略与“先问直属”约束，零干扰退化为纯单 Agent；若团队中途动态缩编至 1 人，撤席时自动清空所有残留派单与 `ownScopes`。 |
| **2. 1+1 极简团队 / 极窄 4 层单链（无同级）** | `siblings = []` 正常工作；单链 4 层 `A→B→C→D` 中 `A` 细分下派 0 误报，`A` 自领撞上 `D` 时只向 `A` 投影直属 `B` 的 `subtreeScopeConflicts`，严守邻域隔离。 |
| **3. 全员不匹配 / 纯总队长交付 / `balanced` & `custom` 模式** | `balanced`、`custom` 模式、简单单步任务与用户显式指定总队长执行不受“禁止自领”硬卡死；仅在 `delegate` 模式下要求对可能落入直属领域的未列余项先核实。 |
| **4. 混用 `scopes` / 路径粒度差异 / 粗粒度根目录** | 路径归一化（去前导 `./`、统一 `/`、去尾 `/`、去重）；不传 `scopes` 零假冲突；祖先给目录 `a/`、后代给 `a/b.py` 0 误报；自领 `.` 立刻命中所有活跃子委派并弹出 `subtreeScopeConflicts`。 |
| **5. 连续改简报 + 异步 Fan-In 生命周期（防过早释放与跨天僵尸锁）** | `update_scoped_brief` 省略 `ownScopes` 时保留当前自领，显式传 `[]` 或清空简报时释放；`turn/end` 时若本席位**已无活跃子委派且无未结父委派**（彻底收尾回到空闲）自动释放 `ownScopes`，若仍有未结委派（异步 Fan-In 等待期）则保持存活；换代（`generation+1`）/撤席/归档立即释放。 |
| **6. 压缩恢复 + 崩溃重启 + 定时任务唤醒** | `ownScopes` 持久化于 federation store（非纯内存），压缩后与 `activeDelegations` 一并重建进 `team-delegation-state`；已收尾任务自动清空，不污染次日定时任务。 |
| **7. 同名席位（如两个直属都叫“开发”）** | `scopeConflicts` 与 `subtreeScopeConflicts` 遇同名席位时按既有邻域规则附带唯一 `seatId`，避免歧义。 |
| **8. 叶席权限边界** | 叶席无 `update_scoped_brief`，无法越权登记 `ownScopes`；叶席同级 `handoff` 带 `scopes` 正常纳入归属账本。 |
| **9. 双向冲突对称性（先子派后自领 vs 先自领后子派）** | 先子派后自领触发 `subtreeScopeConflicts`；先自领后子派触发对上级自领的冲突告警（绝不被祖先委派排除规则误放行）。 |
| **10. 用户直接插话改向 + 并发双认领 / 幂等重试** | 全程软告警不硬拦截（保障用户直聊任意席位最高优先级）；同 `deliveryId` 重试严格幂等；并发双认领按账本串行队列顺序裁决。 |

### 决策 7：v7.2 只在调度时提供负载与冲突事实，业务 SOP 优先

#### 跨套件证据与否决项

原生 session.v4.jsonl 按物理行号计，工具往返按 callId 配对。以下是历史观察，不能直接折算成可节省的用量。

- **否决定时攒批**。Jedi D 的 135 次等待有 115 次提前返回，其中 107 次在当步已有上行问题，25 次在调用等待前已入箱。结果后 1 秒内仅 4 个窗口又有上行问题。下一动作仅再次等待的 22 个请求加权 76,395.1，占全队 0.93%。AutomationBench B/C 同样窗口命中均为零。定时延迟会拖慢紧急撤回和跨支解阻，违背决策 2。Jedi 的 197 次检查没有一次成功收集测试，73 次 No result 4 还受 stderr 截断影响，不能归咎于等待。
- **否决开放上行 notice**。保留[三条铁律](FEDERATION-IRON-LAWS.md)及决策 1–2。旧样本已有 76 次双投。真实请示立即上行，普通进展合入终稿，维持自动汇合和单次交付。
- **否决新增 evidenceRefs 及禁止跨席重读**。AutomationBench 八场每臂 B/C 的 127/108 次同参重读包含写后确认。限制为本席首次、前席已返回、同文且期间无成功写才有 113/83 次候选，C 其中 48 次跨邻域。不能据此推定可共享权限或免除独立合规复核、写前最新态核验。S1 峰值输入 22,650，公开四题 S1/B/C 同为 79/81，串行授权开销还需用公式 2–3 判断，不能为单一套件扩充工具面。

#### 三项升级与三标尺

1. **只在调度回执看直属负载**。Jedi D 的 K@118 收到 A 交付后仍有 40 次成功写入而未再派 A，I→T 有 20 条派单。这只提示检查匹配机会，不能推出主观遗忘。主管的 wait_agent、向下 assign/handoff、update_scoped_brief 回执附 directReportsLoad，list_agents 放在每个直属项。仅展示本代直属的运行态、未结委派笔数和本席收件箱未读报告数。idle 且有未结按待审批或待决定对待，禁止当作已完成。仅 idle 且两数为零才可考虑匹配专岗，仍须检查授权和交付质量。
2. **只在冲突回执标记 pending_release**。Commit0 C 的 T@94 比 E1@89 首次确认早 25.030 秒放行，G@102 实写晚于确认。T@49 有 main.py 范围，T@94 未带 scopes，只有前者或带范围的复查能返回告警。E1@89、96 是 question，账本释放以实际结单为准。Jedi 的 Q@161 与 U@82 也有重叠。沿用决策 3、6 的范围告警，附 ownershipTransferState，不新增锁或持久化第二份状态。决定归属不能证明旧主已停写。冲突期间仅只读准备，除用户显式覆盖，等旧主明确停写释放或旧委派结单再写交集。口头确认不会篡改账本，后续回执按当时未结边和自领重新计算。
3. **先守门再合并进度**。用户及角色 SOP 的审批、首样、独立复核、写前读新态优先。真实阻塞与冲突即时请示。已确认且无新事实或待决事项的全局阻塞不逐层复述。暂不能处理的确凿次级阻塞写入既有简报待办，或派给匹配且可用的直属，沿用决策 4 的压缩恢复和决策 5 的停止准则。

**完整性**看审批停机、异步汇合、未读缓冲、次级阻塞恢复和最终闭边。负载是调度时的快照，不能替代待决消息和审批确认。**时效性**看紧急解阻延迟，禁止轮询、额外等待和每步广播。等待复用已有快照，其余调度点增加账本读取，回执长度随直属数增长，实际净收益须另测。**稳健性**看同名消歧、隐藏子树、重试幂等、撤席换代及缩编。无新工具、无新必填参数，负载不入系统前缀、静态拓扑或邻域哈希。单人和叶席不注入负载或管理策略。二至四层只读一跳，balanced/custom 保持原分工权限，任何模式都不得拿节省消息作越过业务门控的理由。

---

### 决策 8（`v7.3` / `v7.3.1`）：同级回合隔离（`followup`）、泛化交付边界显式诚实与对偶结算守卫

#### 跨套件实证证据（`v72-fast-verify-process-audit.md` 18 例 + `v73-jinja-v3-dcb-process-audit.md` 39 席 / 2,818 流实证）

跨 `AutomationBench`（`HR` / `PTO` / `ACK`）与 `Commit0`（`C` / `D` / `D-clean` / 原 `D`）共 **18 例**冻结会话样本（涵盖 `v7` / `v7.1` / `v7.2`，证明为底层架构共性而非单版回归）均精确复现同一退化模式：成员在生成 1,000–5,500 字无工具终稿期间（结束前 `1.58–17.42 s`）收到入箱 `steer`，下一步作为同轮新输入消费后仅输出短答，导致 `settlement.ts` 按末段结算把前段长报告静默遮蔽；随后在 `v7.3` `commit0-jinja-v3`（D / C-clean / B，39 席 / 2,818 流）全量逐流法医审计中，公理 ① 实现 **0 违规**，同时精准暴露出公理 ② 仅覆盖纵向 `steer` 时的最后两处微边界（`B K@347→351→352` 与 `B E@581→585→586` 两例同级 `notice` 尾插吞稿、`D P Turn 2` 纯同级尾插反例，以及 `C-clean Q@816` 混合 `{sibling + child}` 无父级义务穿透）：

| 类别与代表样本（来源：`v72-fast-verify-process-audit.md` 第 1 节复核表） | 原答 → 末答（字符） | 根因机制 | 实测返工代价 |
|---|---:|---|---|
| **同级 `steer` 劫持父委派回合**（`7.2 HR` `Controls@64→74`、`Communications@51→61`、`Operations@72→77`；`7.2 PTO` `Records@53→63`；`7.2 ACK` `Records@65→75`；`7.1 HR/PTO/ACK` 6 例；`Commit0` `F2/A/E1/G2/F` 多例） | `2959→248`、`3448→482`、`2720→217`、`3682→186`、`2191→86`、`5527→305` | `tools.ts`/`transport.ts` 将同级来信打入运行中席位的 `next-step`（`steer`），劫持正在收尾的父委派回合 | `7.2 HR` 4 处主管补要完整成果，仅 `#64/#69/#77` 单流就烧 **56.8 流秒 / 17.2k 加权**；`7.2 PTO` `Records #36`（31.5s）+ `Policy #37`（22.6s）推迟放行 |
| **合法纵向 `steer` 静默吞稿**（`7.2 HR` `Policy@99` 产出 3,308 字完整政策答复期间 `L0@83` 核对 16k 并在 `Policy@98` 入箱、`@103` 消费，`@104` 仅回 596 字核对短答） | `3308→596` | 合法纵向 `steer` 必须同回合消费，但宿主未告知 `@99` 因回合未结束并未送达 `L0`，模型误以为前稿已交付 | `L0@106#75` 再次派单补索完整政策，新增 1 整个长流返工 |
| **首次正常派发前的多余 `list_agents`**（`v72-fast-verify-process-audit.md` 第 2 节 9 次正常查人：`D-clean` 两次独占流 `T@30`、`A@29`） | — | `schedulingRules` 要求查 `directReportsLoad` 与原 `roster` 并列，诱发初派前专门查人 | 两次独占流耗 3.7 流秒 / 1,325.2 加权，精炼措辞即可消除 |

#### 为什么否决在 `settlement.ts` 中事后拼接历史正文

| 候选方案 | ① 会不会漏任务/误报？ | ② 会不会拖长时间？ | ③ 衍生问题 | 裁决 |
|---|---|---|---|---|
| 在 `settlement.ts` 事后拼接本轮全部无工具 `assistant/message` | 表面不丢前文，但**把已撤销/改向/纠错前的作废草稿一并塞给上级** | 上级上下文膨胀并引发口径冲突 | **直接违背铁律 3**（重复与作废草稿污染上级上下文），把本应由模型自主裁决的草稿去留硬做成宿主盲拼 | **否决** |
| 把所有来信（含上下级）都改成 `followup` | 不会遮蔽前文 | **严重拖长**：下属上行 `question` 无法实时唤醒 `wait_agent`，上级急令/叫停无法即时中断运行中下属 | 直接推翻决策 2（跨分支实时解阻退化为二轮串行返工） | **否决** |
| **公理 ①（同级运行中与空闲一律 `followup`，纵向保持 `steer`，`notice`/缓冲保持 `inject`）+ 公理 ②（合法纵向 `steer` 落于未交付无工具正文后注入一次性双语交付边界提醒）+ `schedulingRules` 措辞精炼** | **0 静默吞稿、0 丢边**：同级来信不再劫持父委派回合；合法纵向 `steer` 显式告知未送达边界；`handoff` 未认领边不被旧回合提前关闭 | **砍掉跨套件补索返工流**：同级提问不打断父单结算，纵向 `steer` 当步合并完整结论，初派免多余 `list_agents` | 零新工具、零静态前缀/哈希变动（KV 缓存零破坏）；单人队与 `L0` 零注入；重试严格幂等 | **采纳** |

#### 三标尺与极端工况检验

- **完整性（标尺 ①）**：
  - 同级 `question` 在运行中席位刚产出长终稿时到达 → 走 `followup`（`next-turn`），Turn 1 完整交付终稿并关闭父委派边，Turn 2 独立启动处理同级提问并以 `fromSiblingOnly → silent` 干净结束；
  - 同级 `handoff` 在运行中席位到达 → 走 `followup`（`next-turn`），即使原发方先于接收方 Turn 1 完成结算并创建 `transfer` 边，接收方 Turn 1 也会依据 `unclaimedDeliveries` / `deferredDelegations` 绝不提前关闭尚未认领的 `handoff` 边，待 Turn 2 真正认领并完成后再精确闭边并唤醒共同上级（无丢边、无双闭）；
  - 合法纵向 `steer`（直属上级 `question`/`assign` 或人类直聊插话）落在无工具非空终稿后 → 仅向**有上级**（非 `L0` / 非单人队）席位在消费该 `steer` 的 `pre-step` 注入一次双语交付边界提醒。
- **时效性（标尺 ②）**：
  - 下属上行 `question` 与上级下行 `assign`/`question` 仍走 `steer`，`wait_agent` 实时早醒零回退（完整守护决策 2）；
  - 空闲席位收到同级 `question`/`handoff` 经 `followup` 立即唤醒，零额外延迟；
  - `schedulingRules` 明示“优先读取最近调度回执中的 `directReportsLoad`，首次正常派发无需专门调用 `list_agents`”，降低初派额外工具轮次。
- **稳健性（标尺 ③）与极端工况**：

| 极端工况 | 不变式与宿主防呆保障 |
|---|---|
| **1. 单人团队与总队长 `L0`** | 无活跃上级（`leader === true` 或 `parentSeatId === null`）时 **0 注入** `team-delivery-boundary`，零干扰。 |
| **2. 连续多条同级来信到达运行中席位** | 按 FIFO 顺序依次排入 `next-turn` 队列，Turn 1 完整结算后由驱动依次开启 Turn 2、Turn 3 逐条独立消费，零漏读、零错闭父边。 |
| **3. 断连/崩溃后 `followup` 幂等重试** | `accepted()` 同时扫描 `agent/inbox/spliced`（含 `next-turn` 与 `next-step`）与 `user/message`；`compatibleMode` 兼容旧版未确认同级 `steer` 重试，零重复投递、零 `OPERATION_ID_CONFLICT`。 |
| **4. 仅 `tool-call` 无文本 / 过渡说明+`tool-call` / 仅 `reasoning` / 纯 `notice` 静默回合** | 含 `tool-call` 或无公开正文（空文本/纯 reasoning）的 `assistant/message` 不记录 `lastUndeliveredSeq`，且观察到含 `tool-call` 的 `assistant/message` 时主动清空先前 `lastUndeliveredSeq`；无工作输入的纯 parked `notice` 回合满足 `!turnWillSettleUpward` → 0 误触。 |
| **5. `v7.3.1` 泛化 `next-step` 与对偶门控（`notice` 尾插 / `fromSiblingOnly` / 混合 `{sibling+child}` / 缓冲子结算）** | ① 在有父级委派/人类直聊/有效 `inboundHandoff` 且 `!hasOpenChildren` 的可向上结算回合中，同级/上级 `notice`（`inject`）或末份子结算延长回合时精确触发 1 次 `team-delivery-boundary`（彻底根治 `B K@347`、`E@581` 尾插吞稿，且不改变 `notice` 非唤醒契约）；② `fromSiblingOnly` 纯同级回合（如 `D P Turn 2`）、混合 `{sibling + child}` 且 `!owesParent && !hasInboundHandoff` 回合（如 `C-clean Q@816`，同步由 `settlement.ts` `fromNonParentRelaysOnly` 判 `silent`）、仍有未结子委派（`hasOpenChildren`）的缓冲子结算暂停态均 **0 误报**；③ `scheduleIds`（`reportToParent: true`）、`human` 直聊、`subagent-settled` 非 notice 等全部历史路径 100% 保持原语义。 |
| **6. 已显式发过 direct `report` 给上级** | 若在 `lastUndeliveredSeq` 之后已向直属上级确认发出显式 direct `report`，后续延长消息不误触发交付提醒。 |
| **7. 同一 `(turn, lastUndeliveredSeq)` 多步工具循环与连续多次 `next-step` 延长** | 仅在消费延长消息的当步提醒一次并凭已提交 `team-delivery-boundary` 事件记账；后续多步工具循环不重复刷屏；若模型后续写出新的无工具终稿（更新 `lastUndeliveredSeq`）再遇新延长消息，才重新提醒一次。 |
| **8. 中途上下文压缩驱逐** | ① 在提醒前发生压缩驱逐原未交付正文：`lastUndeliveredSeq` 与 `turnInputs` 保持存活，后续延长消息仍准确提醒（不漏触）；② 在提醒后发生压缩驱逐通知：无新无工具终稿与新延长消息时不误重注（不误触）；③ 跨回合压缩：`turn/end` 已清零回合状态，新回合首步不误触。 |
| **9. `team-delivery-boundary` 可见性与缓存边界** | 登记为 `visibleInChat: false` 的 silent ambient notice，不污染聊天记录、不计入 `lastWorkSeq` 或 `origin` 判定、不进静态前缀与 `neighborhoodHash`（KV 缓存零破坏）。 |

---

### 决策 9（永久架构红线）：1 跳部门封装律 —— 严禁平台聚合冒泡后代职能摘要，子树对外职责接口归属用户角色定义

#### 永久否决项：禁止 `subtreeCapabilities` 与任何后代岗位标题/职能摘要冒泡

1. **经典反例（跨部门同岗位误派）**：多个不同业务部门（如**财务部、运营部、核心研发部**）下面都可能配有“程序员 / 数据分析师”。若平台把后代岗位标题或职能摘要自动冒泡聚合到部门主管对外视图上（例如在 `team-topology` 或 `list_agents` 上拼接 `subtreeCapabilities`），上级就会把核心研发任务误派给财务部，彻底破坏部门封装与业务职责隔离，并诱发跨部门误派、上下文膨胀与越级微观管理。
2. **`canDelegate: boolean` 是平台结构事实投射的硬天花板**：平台对直属下级只允许投射 1-bit 动态组织职权事实（`canDelegate: boolean`，表示该直属下级当前是否拥有活跃下属），绝不向上泄露或聚合任何后代的岗位标题、职能摘要、成员数量、身份、会话或运行状态。
3. **对外接口归属原则（Platform vs. User/Org Authoring）**：在任何分层组织中，主管自身的角色定义（`title / summary / duty`）就是其所属部门对外的职责接口，理应由用户或组织设计者写清（覆盖其整个子树的对外业务域），而不是由平台越权做“后代职能冒泡兜底”。
4. **实证归因（`Commit0 Jinja v2 50M Arm D`）**：当多层实验出现 **L1 囤积、L2 窄派、L3 零写闲置** 时，必须优先核查是否因上级或中层角色卡沿用了叶子级窄职责（未覆盖子树职能，或兄弟部门职责边界重叠）。这属于**角色与组织定义不恰当**，严禁以破坏 1 跳封装的方式在插件/平台侧打“后代职能冒泡”补丁。

#### 三标尺裁决

| 候选方案 | ① 会不会漏/错派任务？ | ② 会不会拖长时间？ | ③ 衍生问题 | 裁决 |
|---|---|---|---|---|
| 平台自动聚合冒泡后代岗位标题/职能摘要（如 `subtreeCapabilities`） | **严重错派**：不同部门同名通用岗位（如财务部 vs 核心研发部的“程序员 / 数据分析师”）冒泡后直接引发跨部门误派 | 上层上下文随子树规模线性膨胀并诱发越级反复拉扯 | **彻底击穿 1 跳部门封装**，把本属用户角色定义的组织契约变成平台硬编码补丁，污染高层抽象 | **永久否决** |
| **坚守 1 跳部门封装律：`canDelegate: boolean` 为投射硬天花板 + 部门对外职责接口由主管自身 `title / summary / duty` 声明** | 部门职责清晰隔离；若因中层沿用窄职责卡导致下层闲置（如 `Commit0 Jinja v2 50M Arm D`），在角色/组织定义层根治 | 拓扑投射恒为 $O(\text{direct children})$ 常量级 1-bit 事实，永不随树深膨胀 | 零跨层隐私泄露，兼容任意行业多部门复用同一通用岗位角色，守住平台与用户语义边界 | **永久确立** |

---

### 决策 10（`v7.4` / `v7.5`）：解耦汇合（`independent: true`）与尺度自适应长尾早释（`scaleFactor = 2`）

#### 实弹对照证据（Codex `gpt-6.1-terra medium` + 真实 DSH `0.3.0-rc.4`）

1. **显式解耦长短混跑 A/B（基线 `0.7.0-rc.1` vs `v7.4` 候选）**：4 席团队（`Leader → FastA, FastB, SlowC[110s 审计]`），完全同题、同角色、未提示任何内部参数名：
   - 基线 `0.7.0-rc.1`：`FastA / FastB` 完工后在缓冲区被硬卡 **107.17s / 107.20s**，快批发布文档 `fast_release.md` 直到首派后 **134.69s**（比 SlowC 完工还晚 8.79s）才得以写出，总墙钟 `155.46s`；
   - 候选 `v7.4`：`Leader` 自主看懂工具说明为 `SlowC` 标记 `independent: true` 并先调用 `wait_agent(mode="barrier")`，于 `27.38s` 立刻返回 `barrier_settled`（`activeDelegations:["SlowC"]`），将 `FastA / FastB` 缓冲卡顿砍到 **2.67s / 0.03s**（**-97.5% / -99.97%**），`fast_release.md` 提前至 **33.72s**（**提速 75.0%**、比 SlowC 完工提前 **92.83s**），总墙钟反快 **11.37s**（`144.09s`），加权 Token 几乎持平（`66,665` vs `66,431`，+0.35%），吞稿/重复唤醒/未结边/死信/`list_agents` 全 **0**。
2. **事前未知 125s 突发长尾（`v7.4` 固定预算 `B/k` 验证）**：4 席团队（`Leader → ModA, ModB, ModC[隐藏 125s 测试]`），全部走普通屏障（`independent=0`）与默认 `wait_agent()`：`ModA@32.57s` 与 `ModB@33.47s` 入缓冲后，宿主在首份入缓冲后精确 **90.02s**（理论 `180s / 2 = 90.00s`，误差仅 `+20ms`）触发唯一一次 `straggler_checkpoint`，比 `ModC` 完工提前 **27.26s** 写出 `early_checkpoint.md`，退避保护生效（全程 **0 次**重复骚扰），最终收口全绿。
3. **弱模型不传 `independent` 下的尺度自适应验证（`v7.5` `k=1` 场景）**：3 席团队（`Leader → FastA[d1=24.57s], SlowB[119.71s]`），刻意全部普通屏障（`independent=0`）且仅 1 个快活先完（`k=1`）。若沿用旧版 `180s/1 = 180s` 在 `SlowB` 完工前根本无法早释；启用公式 8 的 `2 * d1` 后，理论窗口 `49.14s`，宿主在缓冲等待 **49.10s**（误差 `-40ms`）精准触发唯一 1 次 `straggler_checkpoint`，比 `SlowB` 完工提前 **40.82s** 写出 `early_checkpoint.md`，退避后总触发数严格为 `1`，全协议指标为 **0**。
4. **4 层 13 席大型工程防误早醒回归（Commit0 Cookiecutter 367 题，完整 `v7.5` + `scaleFactor=2`）**：双判稳拿 **367/367**（逐键差 0、`audit problems=[]`、`naturalCompletion=true`），墙钟 **6.61 分钟**（`396.56s`）刷新全场最快记录，原始 `4.11M` / 加权 `818.9k`（较 v7.4 省 `35.5%`）、缓存命中 **93.64%**；全 13 席 **0 次 `straggler_checkpoint` 误早醒**（最长两段 `F←F1 [d1=83.73s → 窗口 167.46s，实等 107.61s]` 与 `I←E [d1=177.03s → 窗口 180s，实等 90.31s]` 均自然在窗口内结单，14 次结算缓冲中位数仅 `0.03s`），跨席写冲突、吞稿、重复结算、死信、冗余轮询全部为 **0**。

#### 三标尺裁决

- **完整性（标尺 ①）**：显式 `independent: true` 与 `straggler_checkpoint` 均保持未结边在账本中完整登记，绝不漏收慢任务；中层 `hasOpenChildren` / `ReportGuard` 仍全量检查所有开放边，防止提前谎报完工；
- **时效性（标尺 ②）**：显式解耦把快批交付压低 **75.0%**，未知长尾在 `k=2`（`90.02s`）与 `k=1`（`49.10s`）下均自动破除长尾卡死；
- **稳健性（标尺 ③）**：单波次清除计时器退避防骚扰；`scaleFactor=2` 在 4 层 13 席大工程中实测 **0 误早醒**。**采纳并定型。**

---

### 决策 11（`v7.5`）：同代前缀不可变 + P0 静态让权条款 + 零点击角色/记忆热演化

#### 实弹对照证据（Codex `gpt-6.1-terra medium` + 真实 DSH `0.3.0-rc.4`）

1. **老会话零点击热升级 A/B（基线 `0.7.0-rc.1` vs `v7.5` 初版 vs `v7.5` + P0 让权条款）**：Turn 1–2 实测经 `skill` 读入旧版 `note-rule-a / b`（`OLD-V1-TAG` / `+10` / `LEGACY`）并热身前缀缓存；随后零点击直接经 RoleStore 发布 v2（改 `role.md` 强制 `ROLE-V2-HDR` 并禁用 `[AUDIT-V1-HDR]`、原地改写同名 `note-rule-a / b` 为冲突公式 `subtotal * 2` + `NEW-V2-ALPHA / BETA`、新增 `note-rule-c` 含 `NEW-V2-GAMMA`），不调用 `versionDecision`：
   - 基线 `0.7.0-rc.1`：Turn 3 新版遵循 **`0/4`**，全部沿用旧公式（`310`）与旧标签（`3/3` 残留）；
   - `v7.5` 初版（无 P0 让权条款）：Turn 3 新版命中 `4/4`、3 张经验卡旧残留归 `0`、缓存命中 `83.35%`，但暴露出真实模型层边界——因 OpenAI Instruction Hierarchy（`system > user`），`system` P0 中的 `[AUDIT-V1-HDR]` 与 `user` 级 `<role-upgrade-delta>` 冲突，导致模型在 Turn 3/4 首行同时输出 `[AUDIT-V1-HDR]` 与 `ROLE-V2-HDR`；
   - **`v7.5` + P0 静态让权条款（最终定型版）**：仅在初始 `system` $P_0$ 增加 **+21 tokens** 静态版本让权声明，全程 `systemCount = 1`、`uniqueSystemHash0Count = 1`（`d0c0c631a398` 逐字节不可变），Turn 3 前缀缓存命中率稳在 **83.40%**（首步 `72.36%`），Turn 3 达成 **4/4 新版遵循 + 0 旧版残留**（`[AUDIT-V1-HDR]` 与全部 `OLD-V1-TAG` 彻底清零）。
2. **真实 `/compact` 压缩驱逐后热升级存活验证（Exp C）**：对同一活跃席位执行原生 `/compact`（`BasicCompactionEngine.compactNow`，摘要请求本身缓存命中 **97.94%**），真实压掉 20 条历史（~4,491 tokens，`summarySeq=61`）并确证驱逐 Turn 3 的升级通知（`seq=45 ∈ shadowedSeqs`）；Turn 4 时 `SeatPromptJournal` 自动于 `seq=74` 按 $\Delta(S_{\text{base}}, S_{\text{latest}})$ 补发恢复增量，模型继续 **4/4** 命中全部 `NEW-V2`（`800 + NEW-V2-ALPHA / BETA / GAMMA / ROLE-V2-HDR`）且 **0 旧版残留**。
3. **14KB 超大同名卡 `preview + skill` 强制重读 + 3 席并发零点击热升级联动（Blindspot 1+2）**：3 席团队（`Leader` 未改 → `Worker` 原地把 `13,919` 字 `note-mega-sop` 升级为 `14,091` 字且将核心新规 `MEGA-V2-TAIL-9901` 与新公式 `amount * 3 + 7` 埋在第 **13,959** 字尾部 + `Reviewer` 原地升级 `role.md` 为 `REV-V2-STRICT`）：
   - `Leader`：**0 条**升级噪音、`systemHash0` 不变、Turn 2 缓存命中 **94.43%**；
   - `Worker`：收到 `894` 字截断预览增量（确认增量不含尾部新规与公式）与 `RED LINE` 作废声明后，**Turn 2 自主二次调用 `skill("role-exp-note-mega-sop")`** 读入 14KB 新全文，精准输出 `607 | MEGA-V2-TAIL-9901`（`MEGA-V1-OLD = 0`、缓存命中 **77.98%**）；
   - `Reviewer`：零点击精准输出 `REV-V2-STRICT`（`REV-V1-OLD = 0`、缓存命中 **87.84%**）；多席协议指标全 **0**。

#### 三标尺裁决

- **完整性（标尺 ①）**：老会话零点击即可实时采用最新 `role.md` 与同名/新增经验卡，真实 `/compact` 压缩与 `CONTEXT_WINDOW_EXCEEDED` 溢出重试均自动按基线快照补发差量，不退回旧规；
- **时效性（标尺 ②）**：免去人工逐席点「下一轮生效」或整席换代的打断成本；同代 $P_0$ 逐字节不可变稳住 **83.4%–94.4%** 高前缀缓存命中；
- **稳健性（标尺 ③）**：P0 静态让权声明（+21 tok）根治 `system > user` 冲突；超大卡走截断预览 + 强制二次 `skill` 避免撑爆上下文；未改动席位零升级噪音。**采纳并定型。**

---

## 4. 演进回归验证清单（未来改动的硬验收门禁）

后续落地上述机制改动（`v6` / `v7` / `v7.2` / `v7.3` / `v7.3.1` / `v7.4` / `v7.5`）时，每项必须通过对应的自动化单测与隔离实测验收，不再靠主观体感判断：

| 验证维度 | 核心验收门禁（对应三标尺） |
|---|---|
| **1 跳部门封装与禁止聚合（永久红线）** | `team-topology`、`list_agents` 与所有调度回执对直属下级仅投射 1-bit `canDelegate: boolean`（及直属级负载/归属冲突投影），绝不出现 `subtreeCapabilities` 或任何后代岗位标题、职能摘要、身份、会话与运行态冒泡；部门对外职责严格由主管自身 `title / summary / duty` 定义；团队总纲（`Charter`）严守 `L1 + L2` 1 跳可见（不越层透传 `L3/L4`，降级/失去直属关系自动撤回），由 `L2` 主管消化翻译写入直属小组简报。 |
| **回合隔离与交付边界诚实（`v7.3` → `v0.7.0-rc.2`）** | ① 同级 `question` 到达运行中刚吐出长终稿席位走 `followup`，Turn 1 完整交付长终稿给上级，Turn 2 独立处理同级提问并 `silent` 结束；② 同级 `handoff` 到达运行中席位走 `followup`，原发方先结/后结两种时序均 0 丢边、0 双闭，重试严格幂等；③ 连续多条同级来信排队逐轮消费、空闲席位收同级来信立即唤醒；④ 在可向上结算且 `!hasOpenChildren` 的回合中，下行 `steer`、人类插话及 `notice`（`inject`）落在无工具终稿后精确触发 1 次双语交付提醒，连发不刷屏、工具调用清空 `lastUndeliveredSeq`、`L0`/单人队 0 注入、`fromSiblingOnly` 纯同级回合 0 注入、混合 `{sibling + child}` 无父级义务回合 `settlement` 判 `silent` 且 0 注入、有开放子委派/后台 `ctx.jobs`/私有子智能体 0 注入、已发 direct `report` 0 注入、真实 `BasicCompactionEngine` 压缩前后不误触/不漏触；⑤ 仅下行 `child` 与 `urgent: true` 走 `steer`，普通上行汇报/请示遇目标忙走 `followup`；空闲上级非紧急请示走 `1.5s` 合批 + `0ms` 人类/紧急抢占；发问后无后续工作工具时纵有等待语仍保持委派挂起；⑥ 人类直聊无写入 `silent`，有写入仅投递 1 跳非唤醒 `[静默同步]`。 |
| **调度事实与 SOP** | 覆盖单人、叶席、缩编、二至四层、审批停机及未读汇合。复刻 K/A 负载与 E1/G 冲突，核验重试、重启、压缩、结单及撤席换代后无残留，动态事实不刷新前缀与拓扑。 |
| **`notice` 空闲拒发** | ① `running` 席位收到 `notice` 保持 100% 送达不唤醒；② `idle` 席位返回 `accepted: false, reason: 'recipient_idle'`，会话结束时 `canceled` 死信数 = **0**；③ 上行 `notice` 仍 100% 拒绝。 |
| **上行协同保真** | 保持四原语不变；`Commit0 D` 同类强耦合场景跨分支阻塞仍可实时经 `question` 唤醒路由，不退化为二轮串行返工。 |
| **主路径 `scopes` 防撞与双向透传** | ① 不传 `scopes` 与旧行为 100% 兼容；② `assign`/`handoff` 携带的 `scopes` 完整呈现在收件人内容与 `source`；③ 跨分支重叠返回 `scopeConflicts`/`externalScopeConflict`，祖先细分下派 0 误报，结单/撤销自动释放。 |
| **统一自领账本与 10 类极端工况** | ① `update_scoped_brief({ ownScopes })` 与活跃委派双向互检（先子派后自领弹 `subtreeScopeConflicts` 不漏孙席名；先自领后子派不被祖先规则误放行）；② 覆盖单人团队、动态缩编至 1 人、1+1/单链 4 层、异步 Fan-In 存活与完全收尾自动释放、换代/重启/压缩恢复、同名席位、`balanced` 模式、`v6 C/D` 真实开局事件回放。 |
| **压缩免疫控制面** | 构造真实触发 `compaction/summary` 的集成测试：① 压缩后下一 `pre-step` 自动恢复 `topology` + `policy` + `briefs` + **跨回合未结的活跃委派与 `ownScopes`/`scopes` 快照**；② **跨回合**加载过且被压缩驱逐的 `role-exp-*` 卡必触发 1～2 行显式驱逐告知（重新调用 `skill` 后清除告知）；**同轮中途**被驱逐的小卡按预算直注，历史旧任务大卡不塞全文；③ `CONTEXT_WINDOW_EXCEEDED` 溢出重试覆盖全席。 |
| **全层级止损与防污染** | 在 `SWE12 C` 同类只读测试沙箱场景下：总队长与中层在收到明确沙箱只读说明后停止无反例二次 `assign`/`question`；**0 次**临时修改生产文件插探针；团队墙钟与二轮返工税相对 `v5 C-clean` 显著下降且不损失通过率。 |
| **纯异步宿主内核、解耦汇合与长尾早释（`v7.4` → `v0.7.0-rc.2`）** | ① 联邦席位默认不暴露 `wait_agent`（仅当拥有原生私有子智能体时保留），派单结束即空闲；② 普通屏障先完工汇报持久化存入宿主独立缓冲箱 `stagedReports`（彻底脱离 `inbox.nextStep`，中途插问或私聊零抽干），显式 `independent: true` 边不阻塞普通屏障且结单直醒父席；③ `clamp(min(180s/k, 2*d1), 30s, 180s)` 仅在有新交付到达时早醒（每波上限 `maxWakes = 3`，无新交付绝不空醒），4 层 13 席 Cookiecutter 0 误早醒；④ 中层可上报定时任务遇 `hasOpenChildren` 挂入跨回合 `pendingSchedules`，子结后再汇报真日报；⑤ `hasOpenChildren` / `ReportGuard` / `activity()` 同步纳入 `ctx.jobs` 与原生私有子智能体，`interruptTeam` 经 `interruptEpoch` + `jobs.wait` 后 `jobs.kill` + `closeAllOpenDelegations` 保证 0 僵尸边与 0 幽灵唤醒。 |
| **同代前缀不可变与零点击热演化（`v7.5`）** | ① 同代 $P_0(g)$ 逐字节不可变（`uniqueSystemHash0Count = 1`、`systemCount = 1`），且初始 $P_0$ 含静态版本让权条款（破除 `system > user` 双头残留）；② 零点击原地更新 `role.md` 与同名/新增经验卡后，未改席位 0 噪音，已改席位自动收到 `<role-upgrade-delta>` 与同名旧卡 `RED LINE` 作废声明；③ 超预算 10KB+ 大卡走截断预览并诱导模型二次调用 `skill` 读入尾部新规；④ 真实 `/compact` 压缩驱逐与 `CONTEXT_WINDOW_EXCEEDED` 溢出重试均自动按 $\Delta(S_{\text{base}}, S_{\text{latest}})$ 补发恢复增量。 |

---

## 5. 实测证据索引

- 套件 1（`Commit0-Lite Cookiecutter 2.6.0` 五臂 `v5` 实测）：`commit0-v2-v5-gpt61terra-medium/report.md`
- 套件 2（`Multi-Repo SWE 12` 四臂 `v5` 实测含 AC 电源 `C-clean`）：`swe12-v2-v5-gpt61terra-medium/report-clean.md`
- `v6` 定向三臂对照实测（`SWE12 C`、`Commit0 C`、`Commit0 B`、`Commit0 D`）：`v6-targeted-verify/{report.md,report-commit0-B.md,report-commit0-D.md}`
- `v6` 3/4 层总队长自留根因专项取证：`forensic-analysis/v6-d-leader-execution-root.md`
- `v4` 逐行取证与协议可扩展性审计：`forensic-analysis/{commit0-forensic.md,swe12-forensic.md,protocol-scalability-audit.md}`
- `v7.2` 跨套件快验过程审计（7 场原始事件与 7 场对照、18 例同轮遮蔽与 14 次 `list_agents` 取证）：`forensic-analysis/v72-fast-verify-process-audit.md`
- `v7.4` 解耦汇合与长尾早释三组实弹对照（显式解耦 A/B + 125s 未知长尾 + Cookiecutter 4 层 D 回归）：`live-runs/v74-decoupled-fanin-verify/report.md`
- `v7.5` 零点击热演化、P0 让权条款复测、真实 `/compact` 存活与 `k=1` 尺度自适应实弹对照：`live-runs/v75-role-evolution-and-scale-verify/{report.md,report-v2-delegation.md}`
- `v7.5` 盲区清零实弹验证（14KB 超大同名卡二次 `skill` 重读 + 3 席并发演化 + Cookiecutter 4 层 D `6.61m / 367/367 / 0 误早醒`）：`live-runs/v75-blindspots-verify/report.md`
- 历史铁律基线：[`FEDERATION-IRON-LAWS.md`](./FEDERATION-IRON-LAWS.md)
