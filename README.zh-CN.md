<div align="center">
  <img src="icon.svg" alt="dsh-role-team" width="52" height="52" />
  <h1>dsh-role-team</h1>
  <p><strong>把 AI 练成可复用的本地专家团队：纯明文 Markdown 角色记忆 + 原生联邦多根协作引擎，嵌入 DeepSeek Harness。</strong></p>
  <p>
    <a href="README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="#为什么做-dsh-role-team">为什么做</a> ·
    <a href="#纯本地明文角色与人审-diff-记忆">角色与记忆</a> ·
    <a href="#联邦多根与多栏工作台">多栏工作台</a> ·
    <a href="#引擎底层架构与-7-大运行机制">底层机制</a> ·
    <a href="#双判实测与诚实适用边界">实测数据</a> ·
    <a href="#横向架构对比">架构对比</a> ·
    <a href="#快速开始与升级迁移">快速开始</a> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions">讨论区</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/dsh-role-team"><img src="https://img.shields.io/npm/v/dsh-role-team?style=flat-square&amp;color=4b6fff&amp;label=npm" alt="npm 版本" /></a>
    <img src="https://img.shields.io/badge/DSH-0.3.x-4D6BFE?style=flat-square" alt="DeepSeek Harness 兼容版本" />
    <img src="https://img.shields.io/badge/tests-1%2C277%20passing-10b981?style=flat-square" alt="1,277 项自动化测试通过" />
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/stargazers"><img src="https://img.shields.io/github/stars/ZhangjiaxinGZS/dsh-role-team?style=flat-square" alt="GitHub Stars" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/ZhangjiaxinGZS/dsh-role-team?style=flat-square&amp;label=%E8%AE%B8%E5%8F%AF" alt="MIT 许可证" /></a>
    <a href="https://dshfind.com/zh/plugins/ZhangjiaxinGZS/dsh-role-team?ref=badge"><img src="https://dshfind.com/api/badge/ZhangjiaxinGZS/dsh-role-team?lang=zh" alt="dshfind 收录" /></a>
    <!-- awesome-dsh-plugin PR 合并后取消注释：
    <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin" /></a>
    -->
  </p>
</div>

> **先看一组反直觉的实测**（25 个模块、851 项测试的真实开源库 **Jinja** 从零重写，同模型、50 分钟限时）：
> - **1 个带全套规范的 AI 单干**：熬到超时，只过了一半（`493/851`）
> - **13 个 AI 平铺成 2 层**：同级互发 `115` 条消息吵成一团，跑了 **31.0 分钟**
> - **13 个 AI 排成 3 层部门**：消息直接砍掉 **85%**（只剩 `17` 条），**19.9 分钟 `851/851` 全通**——总原始 Token 甚至比单人还省 **23.5%**

![dsh-role-team 多栏联邦团队工作台：同屏并行推进多层组织、实时成员结构与四标签团队面板](docs/assets/zh/workbench.png)

```sh
# 10 秒装进 DeepSeek Harness（0.3.x），零外部依赖、零向量库
dsh plugin add dsh-role-team@0.7.0-rc.2
```

> 中国大陆加速镜像、Web / Desktop 分端安装、本地源码隔离试跑及 `0.6.x` 一键迁移，见文末 [快速开始与升级迁移](#快速开始与升级迁移)。

---

## 为什么做 `dsh-role-team`

多 Agent 不是为了靠玄学把单道题的智商拔高。只论一道孤立题目，给单个强模型灌同一套 SOP 照样能拿高分。

我们从零工程化这套插件，只为了解决**单窗口与传统子代理在严肃长程项目里撞上的三道物理墙**：

1. **单窗口堆 Skill 的二次方税与自审失明** — 对话跑满 $T$ 轮，累计重读历史近似 $\frac{1}{2}T^2$ 二次方膨胀；规则塞多后注意力被摊薄（[RAG-MCP](https://arxiv.org/abs/2505.03275) 测出选对工具率跌至 **13.6%**）；更致命的是，刚在窗口里拍板方案的模型已被几千字前文锚死，转头让它“当严格评审挑刺”几乎不可能真正打回——必须由**未读过这段讨论的独立岗位**按底线验收。
2. **后台自动向量记忆的静默投毒** — 全自动记忆提炼分不清“长期铁律”和“某次迁移的应急绕路”。我们在跨项目盲测里把历史临时变通交给自动提炼器，它把前提弄丢写成通用规则，一换新项目两档模型通过率直接跌成 **0/6**。
3. **父生子代理树的生命周期绑死与 $O(N^2)$ 沟通爆炸** — 传统子代理的命死绑在父会话上：父重置即全毁、半途改不了架构、人也插不进底层对话；强耦合工程平铺十几个同级代理，两两通道高达 $\frac{N(N-1)}{2}$ 条，很快演变成消息风暴与文件互相覆盖。

---

## 纯本地明文角色与人审 Diff 记忆

`dsh-role-team` 刻意**不用黑盒向量库**，也不在执行期间静默篡改长期记忆。每个角色都是你电脑上 `~/.dsh-role-team/roles/` 里的一个纯明文目录——放进 Git 就能跨设备带走，用 VS Code 或 Obsidian 也能直接编辑。

```text
~/.dsh-role-team/roles/red-team-reviewer/
├── role.md            # 钉死系统前缀：岗位职责、边界禁区、默认模型与推理档位
├── memories/          # 按场景触发的独立经验卡：平时仅挂目录，命中时经 skill 按需读全文
│   ├── ev-and-cognitive-biases.md
│   └── staged-gates-and-red-flags.md
└── snapshots/         # 自动只读快照：每次人审落盘留档，最近 10 版一键回退，手改写坏自动兜底
```

一张真实的角色文件与按需经验卡长这样（取自仓库内置的 [5 人研发 Starter 角色包](examples/starter-roles/README.md)）：

```markdown
<!-- role.md：明确“管什么”，更写清“什么不归你管” -->
---
id: red-team-reviewer
name: 红队评审官
summary: 专职防守与可行性终审：用一手事实与最坏情景压测致命假设，拥有一票否决权。
---
你是团队的红队评审官……（只打回不代改代码，天然不与执行席抢活）
```

```markdown
<!-- memories/mvp-scope-and-veto.md：仅靠 when 字段挂轻目录，命中场景才经 skill 读正文 -->
---
id: mvp-scope-and-veto
title: 工程否决后的最小替代方案与任务基线验收
when: 评审数据驱动的查询、诊断或工具类 MVP 范围、行使工程否决权或界定上线验收边界时
scope: role_long_term
---
1. 从用户决策反推最小实现：否决无根据的承诺，而不是粗暴否决整个需求……
```

<p align="center">
  <img src="docs/articles/assets/fig10-role-memory-layers.png" alt="角色三层本地 Markdown 记忆与人类 Diff 写入闸门" width="88%" />
</p>

- **按需读卡，不替无关规则付钱**：400 张规则卡实测中，角色平均只加载真正相关的 **12.7%**，Token 费用直省 **80%–83%**。
- **人定留什么，AI 管写清楚**：团队干活期间零静默写入；复盘时在 1 对 1 对话里用大白话交代要留哪些教训、哪些只限本次任务，角色整理好规则后弹出**行级 Diff** 经你确认才落盘——记忆污染盲测从自动提炼的 **0/6** 直接拉满到 **6/6**。

![dsh-role-team 本地 Markdown 角色库、1 对 1 对话培养与行级 Diff 审核界面](docs/assets/zh/role-library.png)

---

## 联邦多根与多栏工作台

`dsh-role-team` 采用自研 **联邦多根架构（`federated-roots-v1`）**，把**组织拓扑**与**会话生命周期**彻底解耦：底层每个席位都是完全平权的 DeepSeek Harness 原生根会话，原生复用宿主的 MCP 工具与权限审批，**零平行运行时**；谁向谁汇报只是一张挂在上面、随时可热调整的组织树。

<p align="center">
  <img src="docs/articles/assets/fig11-federated-vs-subagent.png" alt="传统父生子代理树与联邦多根架构对比" width="88%" />
</p>

这一步解耦直接为工作台解锁了 **7 项高频实操能力**：

- **多栏同屏直连任意一层，随时介入却不脑裂** — 点进任意席位栏位排队或插话，不用隔着总队长传话；只读私聊 0 打扰上下级，若私聊真正改动了工作区文件，宿主自动向直属主管投递 1 跳被动 `[静默同步]` 备忘，不吵醒空闲主管、不惊动总队长。
- **按岗位混搭模型 + 纯异步四态工作台** — 架构师与评审绑强推理模型、编码与测试绑高速模型；工作台实时区分四态，并以真完工白点、私有子智能体/后台命令（`ctx.jobs`）同步转圈与待审批一键传送门清晰呈现在途状态。
- **局部锁热改树、原地换角与归档一键恢复** — 单席忙跑时不锁整队，空闲席位照常加人、改名、原地换角、重置或改简报；运行中拖拽改树、热换帅可一键撤销，已归档团队亦支持一键恢复（`unarchiveTeam`）。
- **单席精准打断 + 整队一键急停** — 仅后端跑偏时单停该席纠偏（实测比整队重来**省时超三分之一、省费近一半**）；需全局叫停时一键急停整队（`interruptTeam`），连同后台 `ctx.jobs` OS 进程一并击杀且彻底零僵尸边。
- **逻辑席位一键换代** — 某席位试错太多变噪，一键归档旧代、干净重启新代，只注长期记忆与交接笔记，未完成委派自动接续。
- **手工任务板一键派单（`dispatchTask`）** — 人类在任务板写下的待办一键转真委派推给对应席位，下属完工结单后任务板自动回写完成。
- **临时席位按需补位，好用原地转正** — 队长随时增设临时席位不污染角色库；跑完值得复用时一键「**沉淀为长期角色**」（跨项目复用实测通过率 **0/9 → 9/9**）。

![dsh-role-team 工作台顶部实时展开的多层组织树与四标签团队面板](docs/assets/zh/org-tree.png)

---

## 引擎底层：架构与 7 大运行机制

在 `dsh-role-team` 里，13 个 AI 并发干活靠的**不是自由聊天互相喊话**，而是嵌入 DeepSeek Harness 宿主的**持久化控制面状态机**。

![dsh-role-team 原生嵌入 DeepSeek Harness 的联邦多根架构与本地 Markdown 存储总览](docs/assets/zh/architecture.png)

宿主只向模型暴露极简的结构化协作原语，把校验、归属、汇合、缓存保活和恢复全部沉进引擎层：

```ts
// 1. 纯异步派单与交接：派完即结束本轮进入空闲，宿主自动托管汇合、独立缓冲箱与长尾早醒
send_message({
  agent: "backend-lead",
  intent: "assign",                     // assign | handoff | question | report | notice
  scopes: ["src/payments/ledger.ts"],   // 可选，不限代码路径（也可填页面 slug、工单或审批 ID）
  independent: true,                    // 可选，显式声明长程独立任务，不阻塞当前快批汇合
  message: "重构支付幂等流水并补齐边界单测"
})

// 2. 手工任务板一键派单（Host RPC）：将 pending 待办转为真实委派，结单自动标完成
dispatchTask({ runId, taskId, message: "实现幂等流水并补齐边界单测" })

// 3. 分层简报：总纲严守 L1+L2 1 跳可见（队长独占写权），小组简报 1 跳可见并可登记自领范围 ownScopes
update_team_charter({ text, expectedHash })
update_scoped_brief({ text, ownScopes: ["src/payments/index.ts"], expectedHash })
```

下面 7 套底层机制，全部源自真实多模型长程压测里踩出的硬伤与第一性原理修复（完整 10 条形式化公式与数据裁决见 [docs/FEDERATION-COLLABORATION-THEORY.md](docs/FEDERATION-COLLABORATION-THEORY.md)）：

### 1. 1 跳部门封装墙：禁止后代花名册向上冒泡
- **真问题**：扩到 3–4 层时，财务部、运营部、核心研发部下面往往都有“程序员”。若平台把后代岗位标题汇总冒泡给顶层，总队长一眼扫到“财务部也有程序员”，顺手就会跨部门派错活，还会把顶层上下文重新撑爆。
- **机制**：平台向直属上级投射的视图严格封死在 1 跳——只传直属下级及 **1-bit 带队事实**（`canDelegate: boolean`），绝不泄露后代岗位、人数或状态；部门对外能接什么活，由主管自己的 `role.md` 写清。
- **实测**：4 层 Jinja 跨部门串台归零并拿到 **851/851**，总队长上下文峰值压至单人的 **1/9–1/18**（`38.4k` vs `696.4k`）。

<p align="center">
  <img src="docs/articles/assets/fig3-one-hop-wall.png" alt="1 跳部门封装墙：只投射 1-bit 带队事实，严禁后代岗位向上冒泡" width="84%" />
</p>

### 2. 共享工作区乐观并发：三态写域账本 + 异常自动释占
- **真问题**：外挂独立任务板在连续 6 支实测团队中调用率均为 **0**（模型天然走最短路径）；全局文件硬锁极易把整队卡死；Git worktree 又只适合纯代码工厂，换到财务审批、文档或运营 SOP 立马失效。
- **机制**：把范围语义从两态改为**三态**（`Unknown ≠ Unowned`、`Claimed`、`Released`），范围登记直接融进 `send_message(scopes)` 与 `update_scoped_brief(ownScopes)` 主路径，并双向透传给收件方。重叠时宿主仅在回执亮黄灯软预警（跨层撞上隐藏孙席时只提示直属部门占用，绝不泄密、绝不死锁）。一旦成员遇到**断流、报错、席位换代或撤席**，宿主立刻自动释放其全部占坑并携带部分结果急报上级（同时严守诚实边界：绝不擅自回滚磁盘半成品）。
- **实测**：Cookiecutter 跨席写冲突从 **6 次归 0**；人事/财务/休假/合规 4 项非代码企业审批 SOP **4/4** 零越权且提速 **22%**。

<p align="center">
  <img src="docs/articles/assets/fig4-unknown-vs-claimed.png" alt="未知不等于无主：跨层盲写与宿主三态归属账本" width="84%" />
</p>

### 3. 纯异步宿主控制面：独立缓冲箱 + 长尾早醒 + 请示合批 + 跨回合义务
- **真问题**：同步等待原语常把主管死绑在活跃回合里；把先完工汇报暂存在会话 `inbox.nextStep` 中，一旦中途穿插提问或人类私聊又会被意外抽干；中层定时任务派完活若立刻发回执，会向上级吐出毫无价值的“已派发”假日报；单个 2 分钟慢活还会把同波快活活活拖死。
- **机制**：
  - **彻底纯异步 + 宿主独立缓冲箱（`stagedReports`）**：联邦协作默认移除同步 `wait_agent`（仅当席位运行原生私有子智能体时保留），主管派完即空闲。普通屏障边先完工汇报落入宿主持久化独立缓冲箱 `stagedReports`，与会话邮箱彻底解耦，中途插问或私聊零抽干；齐收后一次性合批唤醒，事前已知解耦慢活挂 `independent: true` 直接绕过屏障。
  - **有限次尺度自适应长尾早醒**：若事前未知慢活或模型忘了标注，宿主启用尺度自适应窗口
    $$W(k, d_1) = \text{clamp}\!\big(\min(180\text{s}/k,\; 2 \times d_1),\; 30\text{s},\; 180\text{s}\big)$$
    其中 $k$ 是已完工干等的份数，$d_1$ 是首份快报耗时（30 秒保底、180 秒封顶）；**仅当有新的下属完工交卷**且仍有慢兄弟在跑时才允许早醒（每波最多 3 次），无新交付绝不按闹钟空醒。
  - **1.5s 请示合批 + 跨回合义务表 + 后台忙碌感知**：空闲主管收到并发非紧急上行请示时，走 **1.5s 固定窗口合批**（人类输入或紧急事件 **0ms 立刻抢占**，实测 5ms）；中层定时任务引入**跨回合待交付义务表（`pendingSchedules`）**，有未结子委派时不发“已派发”假日报，待子结果收齐后再一次汇总真日报；宿主同时将 **`ctx.jobs` 后台命令**与**原生私有子智能体**纳入一等活跃/结算/急停状态。
- **实测**：13 席 Jinja 宿主内核重构后，总消息从 **`462 → 81`（-82.5%）**、总队长轮数从 **`81 → 16`（-80.2%）**、KV 缓存高达 **`99.14%`**；长短混跑 A/B 快批交付 **`134.69s → 33.72s`（-75.0%）**；无标注 115s 慢活在 **`49.10s`** 精准早醒（误差 `-40ms`）；4 层 13 席 Cookiecutter **0 次误早醒**。

<p align="center">
  <img src="docs/articles/assets/fig5-fanin-barrier.png" alt="解耦汇合：普通屏障、独立边与尺度自适应长尾早释" width="84%" />
</p>

### 4. 回合与因果隔离 + 交付边界诚实
- **真问题**：在“回合结束自动交卷”下，下属刚写完 3,000 字汇报，同事顺口插一句“环境好了吗？”，下属回了个“好的”，系统竟只把“好的”交给了老板——实测日志曾出现 **18 例**静默吞稿；此外，模型发问请示后习惯附一句“等待答复”，若硬性要求“0 字节空文本”极易误判结单。
- **机制**：按因果权威收紧入队不变量——**仅下行控制（`child`）与紧急中断（`urgent: true`）允许当轮 `steer`**；**普通上行汇报/请示与同级来信遇目标忙一律排下轮 `followup`**，不再粗暴打断正在干活的上级或劫持当前委派回合。同时移除脆弱的“发问后必须 0 字节空文本”约定（发问后零后续工作工具且未收答复时，纵有等待语也保持委派挂起）。若未送达的收口正文被合法 `next-step` 消息延后，宿主显式下发**交付边界提醒**，让模型自己保留有效结论并完整重收口。
- **实测**：跨基准静默吞稿从 **18 例彻底归 0**，DeepSeek 请示等待语误结单归 0。

### 5. 静态前缀冻结 + 两级简报 1 跳可见
- **真问题**：需求一变就改写 System Prompt，会瞬间炸光全队前缀缓存（输入成本暴涨 10×）；把全局总纲直接广播给 L3/L4 基层，既会灌入无关全局噪音，又容易与直属主管的小组简报产生双头口径打架。
- **机制**：简报结构随组织深度自然演进——单人不建简报，2 层只用一份团队总纲；3–4 层拆为两级并锁死 **1 跳可见性**：**「团队总纲」仅对 `L1 + L2`（总队长及其直属主管）可见**（总队长独占写权），由直属主管消化翻译后，只把本组相关约束与交付细则写入**「小组简报」（严格 1 跳，仅主管与直属下级可见）**。同轮改简报与派单强制**先落盘再投递**消灭读竞态，所有变动一律走对话尾部轻量增量，开头一字不动。
- **实测**：中途连续重写 **8 版**简报，真实缓存命中率稳守 **93.3%–94.1%**（对比原地改开头掉到 85%–88%），新输入费用直降 40%–60%。

### 6. 控制面压缩免疫 + 经验卡双轨恢复
- **真问题**：长对话触发上下文压缩后，组织关系与在途派单容易漂移；更隐蔽的是“假记忆盲区”——摘要里写着“此前已读支付幂等规范”，模型以为自己还记得，其实细则早被压丢了；可若把历史读过的所有旧卡全文塞回来，立刻又把窗口撑爆陷入压缩死循环。
- **机制**：把席位状态硬劈为 `控制面（宿主持久化，压缩后无损重建） ⊕ 工作记忆（可压缩）`。被压缩驱逐的 `role-exp-*` 经验卡按**双轨恢复**：当轮刚读的小卡（≤ 1,500 字）无损原样带回；跨轮旧卡或超长卡绝不硬塞，改为在下一步显式点名提醒“哪些卡片正文已被压出窗口，若仍涉及请调 `skill` 重读”，重读后自动解除。
- **实测**：未触发压缩时 **0 Token 额外开销**；真撞上压缩既不漏 SOP 细则，也绝不陷入连续压缩死循环。

<p align="center">
  <img src="docs/articles/assets/fig8-control-plane.png" alt="控制面压缩免疫与经验卡双轨恢复机制" width="84%" />
</p>

### 7. 同代前缀不可变 + 零点击角色与记忆热演化
- **真问题**：8 个席位已经跑了几天，你在磁盘或角色库里改了某岗职责和同名经验卡——一个个点刷新太反人类，直接改开头系统提示词 $P_0$ 会把几十万字缓存一把炸光；即便走尾部发增量，主流模型天生服从 `system > user` 指令层级，常把新旧两套规矩混在一起打架。
- **机制**：锁定**同代初始静态前文 $P_0$ 终身 0 字节变动**，并在开局 $P_0$ 里预埋一句极轻的**静态让权条款**（声明后续宿主下发的 `<role-upgrade-delta>` 增量对初始条款拥有最高覆盖权）。磁盘保存新版后**零点击**生效：下一轮由宿主按内容哈希自动算差量，在尾部推送精确 Diff、对本会话读过的同名旧卡划红线作废（`≤ 3K` 直接内联新版，`14KB` 超长卡给截断预览并强制二次 `skill` 全量重读），未改动席位 **0 噪音**；即使后续再撞上 `/compact` 或上下文溢出重试，宿主也会从 $P_0$ 基准自动补回，绝不回退旧规。
- **实测**：Codex 老会话实弹对照中，新版遵循度从 **0/4 拉满到 4/4**（旧规 **0** 残留）、缓存稳守 **83.4%–94.4%**、`14KB` 大卡末尾新规经二次 `skill` 100% 命中，真实 `/compact` 压缩后仍稳拿 **4/4**。

<p align="center">
  <img src="docs/articles/assets/fig16-zero-click-evolution.png" alt="同代前缀不可变与零点击角色记忆热演化机制" width="84%" />
</p>

---

## 双判实测与诚实适用边界

全部数据均产自隔离真实 DeepSeek Harness 宿主、外部确定性评测器与独立复核（零挑样本），并配有 **1,277 / 1,277** 项全绿自动化测试（37 个测试文件）。完整原始账本、失败样本与复现脚本见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)。

<p align="center">
  <img src="docs/articles/assets/fig9-layers-contrast.png" alt="单人 vs 2 层 vs 3 层 vs 4 层在 Jinja 851 与 Cookiecutter 367 上的实测对比" width="88%" />
</p>

### A. 多层拓扑缩放实测（真实开源代码库重写、多仓修 Bug 与多步办公编排）

| 基准套件 | 组织形态与模型 | 通过率 | 墙钟耗时 | 关键工程指标 |
|---|---|---:|---:|---|
| **Commit0 Jinja**（851 项测试） | 带规范单人（Codex） | `493/851` | `50.0 min` *(超时)* | 单窗口二次方重读触顶 |
| **Commit0 Jinja**（851 项测试） | 2 层平铺 13 席（Codex） | `851/851` | `31.0 min` | 同级互发 `115` 条消息（沟通风暴） |
| **Commit0 Jinja**（851 项测试） | **3 层联邦 13 席（Codex）** | **`851/851`** | **`19.9 min`** | 同级消息 **-85%**（`17` 条），总原始 Token 比单人还省 **23.5%** |
| **Commit0 Jinja**（851 项测试） | **3 层联邦 13 席（DeepSeek 4.1 Flash `low`）** | **`851/851`** | `32.9 min` | 自然停稳，KV 缓存 **`99.14%`**，总消息 **`462 → 81`（-82.5%）**，总队长 **`81 → 16` 轮（-80.2%）** |
| **Commit0 Jinja**（851 项测试） | **4 层联邦 13 席（DeepSeek）** | **`851/851`** | `32.4 min` | 总队长峰值上下文 **`38.4k`** vs 单人 `696.4k`（**1/18** 负载） |
| **Commit0 Cookiecutter**（367 项测试） | **4 层联邦 13 席（Codex）** | **`367/367`** | **`6.61 min`** | 前缀缓存 **`93.6%`**，跨席冲突 **`0`**，长尾误早醒 **`0`** |
| **Commit0 Cookiecutter**（367 项测试） | **4 层联邦 13 席（DeepSeek 4.1 Flash `low`）** | **`367/367`** | **`6.40 min`** | 仅 **`104`** 次请求，总队长 **`4` 轮 / 0 空转**，KV 缓存 **`97.49%`** |
| **AutomationBench**（81 题非代码多步办公） | **3 层联邦（DeepSeek 4.1 Flash `low`）** | **`81/81 (100.0%)`** | **`16.22 min`** | **4/4 全满贯**（较 RC2 Codex `78/81` +3 项且快 **12.8%**），缓存 **`91.46%`**，0 协议违例 |
| **Multi-Repo SWE**（12 道独立题） | **2 层扁平 13 席（Codex）** | 持平单人 | **`7.1 min`** | 比单人（`25.7m`）**快 3.6×**，加权费用省 **36%–52%** |

### B. 核心机制与治理 A/B 实弹验证

| 验证机制 | 对照基线 | 启用 `dsh-role-team` | 实测收益与硬指标 |
|---|---|---|---|
| **纯异步宿主内核（独立缓冲箱 + 1.5s 合批 + 跨回合义务）** | `462` 消息 / 总队长 `81` 轮 | **`81` 消息 / 总队长 `16` 轮** | 总消息 **-82.5%**、总队长轮数 **-80.2%**、KV 缓存 **`99.14%`**、人类抢占 **`5ms`** |
| **解耦汇合（显式 `independent: true`）** | `134.69s`（快批被慢席拖死） | **`33.72s`** | 快批交付提速 **-75.0%**，快席缓冲等待 `107.2s → 0.03s` |
| **尺度自适应长尾守卫（无标注 115s 慢活）** | 死等 `115s` | **`49.10s`** 唯一早醒 | 误差 `-40ms`，**0** 次反复骚扰，大工程 **0** 误早醒 |
| **零点击角色/记忆热演化 + `/compact`** | `0/4` 新版遵循 | **`4/4`**（升级首轮 & 压缩后） | 旧规 **0** 残留，缓存 **`83.4%–94.4%`**，`14KB` 末尾新规二次 `skill` 命中 |
| **人类 Diff 闸门 vs 自动记忆提炼** | `0/6`（跨项目脏记忆投毒） | **`6/6`** | 执行期间零静默写盘，10 版快照随时回滚 |
| **400 张规则卡按需加载** | 全量塞入提示词 | 平均仅读 **`12.7%`** | Token 开销直省 **80%–83%** |
| **连改 8 版简报（后缀增量）** | `85%–88%`（原地改前缀） | **`93.3%–94.1%`** | 非缓存新输入成本直降 **40%–60%** |
| **非代码企业审批 SOP & 跨项目转正** | 单人 / 空白临时席 | **`4/4`** 零越权 / **`9/9`** | 审批提速 **-22%**；临时席沉淀转正跨项目复用 **`0/9 → 9/9`** |

### 诚实适用边界：什么时候该用几层，什么时候**别**组队

没有万能拓扑（我们在 12 道独立题上强套 3 层，反而拖慢近四成）。按任务规模与耦合度选最轻的一档：

| 任务特征 | 推荐形态 | 原因 |
|---|---|---|
| 单文件修改、独立修 Bug、静态查规则 | **1 个教好的角色** | 更快、更省；1M 窗口未触压缩的单题场景下，单人加权成本更低 |
| 彼此独立的批量子任务（耦合度 $\kappa \approx 0$） | **2 层扁平团队** | 提速可达 **3.6×**，强加中层只会平添审核税 |
| 10+ 席强耦合大型系统工程 | **3 层联邦组织** | 敏捷度与沟通压缩比最均衡，彻底消除 $O(N^2)$ 平级消息风暴 |
| 需要极致顶层减压或更细领域部门切分 | **4 层联邦组织** | 总队长上下文压至极低（**1/18**），底层专岗零冲突高并发 |

---

## 横向架构对比

| 维度 | 单 Agent + Skill | Claude Code Agent Teams | Cursor / Gas Town | LangGraph / CrewAI | **`dsh-role-team`** |
|---|---|---|---|---|---|
| **运行时底座** | 单会话窗口 | 2 层平铺进程 + 邮箱 | 独立 Git worktree 副本 | 外部编排框架 / 代码图 | **DSH 原生联邦多根会话**（零平行运行时） |
| **并发防撞机制** | 无并发 | 共享任务列表 + `.lock` 锁 | Git 分支物理隔离 | 手写状态锁与路由 | **三态乐观写域账本**（软预警零死锁） |
| **非代码场景** | 高（受上下文上限限制） | 中 | 低（强绑定 Git 仓库） | 高（需编码维护流程） | **高**（代码、文档、表格、审批 SOP 通用） |
| **长期记忆治理** | 手动维护规则文件 | 静态项目文档 | 代码库 / 外部脚本 | 向量库后台自动写入 | **纯本地三层 Markdown + 人审 Diff + 10 版回退** |
| **运行中角色热演化** | 改提示词易炸缓存 | 需重启或重开会话 | 需重建执行实例 | 需改代码重新部署 | **同代 `P₀` 不可变 + 零点击尾部热升级 + 压缩补回** |
| **有效组织深度** | 1 层 | 2 层平铺 | 平铺工单工厂 | 代码静态定义 | **可视化 1–4+ 层 1 跳封装，运行中拖拽热调** |

---

## 快速开始与升级迁移

- **环境要求**：**DeepSeek Harness `0.3.x`**（`^0.3.0-0`，已在 `0.3.0-rc.2`–`0.3.0-rc.4` 全量验通）与 Node.js `^24.22.3 || >=26.13.1`。若仍停留在 DSH `0.2.2-rc.5`，请安装 [`v0.5.4`](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4)。

```sh
# 安装到当前默认配置
dsh plugin add dsh-role-team@0.7.0-rc.2

# 或分别指定 Web / Desktop 配置
dsh plugin --profile web add dsh-role-team@0.7.0-rc.2
dsh plugin --profile desktop add dsh-role-team@0.7.0-rc.2

# 中国大陆 npm 镜像加速
npm_config_registry=https://registry.npmmirror.com dsh plugin add dsh-role-team@0.7.0-rc.2
```

> **DSH 桌面端可视化安装**：侧栏打开 **插件 → 添加插件**，输入 `dsh-role-team@0.7.0-rc.2` 即可安装（中国大陆用户可直接在安装源中选择「中国大陆镜像源」`registry.npmmirror.com`；桌面端与 Web 端各自使用独立 profile）。

<details>
<summary>从本地源码隔离构建并试跑（零触碰你现有的 ~/.dsh）</summary>

```sh
npm ci
npm run build
(
  export DSH_HOME="$(mktemp -d)"
  archive=$(npm pack --ignore-scripts --silent --pack-destination "$DSH_HOME")
  ./node_modules/.bin/dsh plugin --profile web add "$DSH_HOME/$archive" --ignore-scripts
  ./node_modules/.bin/dsh web --host 127.0.0.1 --port 0 --no-open
)
```

</details>

- **新手 10 分钟上手**：仓库自带 [5 人产品研发 Starter 角色包与 1 对 1 对话养成实战教程](examples/starter-roles/README.md)，照着导入即可体验完整流程。
- **`0.6.x` 老团队无损并存与一键迁移**：升级后旧版 `subagent` 团队与新版联邦引擎和平共存、照常打开；在任意旧团队菜单点击「**复制团队阵容**」，即可一键将正式层级、协作策略与各岗位模型带入新多层草稿（自动剥离旧简报、定时任务与临时席位）。

---

## 深度文档与形式化理论

| 分类 | 文档入口 | 内容说明 |
|---|---|---|
| **深度工程长文** | [上篇 · 角色记忆、联邦多根与多层组织](docs/articles/01-roles-memory-and-layers.zh-CN.md)<br />[下篇 · 支撑多层团队不崩盘的底层机制](docs/articles/02-runtime-mechanisms-under-the-hood.zh-CN.md) | 推荐首次深入阅读：以多米诺骨牌式的真实踩坑因果，配 17 张极简原理图讲透全部设计 |
| **形式化理论与铁律** | [十条协作公式与数据裁决](docs/FEDERATION-COLLABORATION-THEORY.md) · [五条联邦铁律](docs/FEDERATION-IRON-LAWS.md) | 成本守恒、Amdahl 耗时、最优深度、1 跳封装、长尾早释与热演化等 10 条公式及极端工况表 |
| **架构与接口规范** | [架构设计总纲](docs/DESIGN.md) · [临时席位设计](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host 运行时与 RPC](docs/HOST-API.md) | Cordis 插件接入、持久化表结构、控制面工具协议与双向 RPC 规范 |
| **评测账本与复现** | [完整双模型实测账本](docs/BENCHMARKS.md) · [评测协议](docs/EVALUATION.md) · [复现指南](benchmarks/README.md) | 全部原始耗时、Token、缓存命中率、失败样本与可复现脚本 |
| **入门与社区** | [5 人 Starter 角色包](examples/starter-roles/README.md) · [更新日志](CHANGELOG.md) · [English README](README.md) | 实战角色模板、发版记录；欢迎提 [Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues) 或在 [Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions) 交流 |

**发版与贡献说明**：常规非阻塞修复按周期合入 `main` 统一发版，严重回归优先热修；欢迎直接提交 Bug 修复 PR，重大架构变更建议先开 Issue / Discussion 对齐。

[MIT License](LICENSE) © 2026 ZhangjiaxinGZS · *独立社区开源插件，基于 DeepSeek Harness 构建并兼容其生态，未经 DeepSeek 官方背书或授权。*
