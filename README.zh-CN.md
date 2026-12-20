<div align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>DeepSeek Harness 原生联邦多根多 Agent 协作引擎：本地明文角色资产、任意深度 1 跳封装组织树与宿主管控并发状态机。</strong></p>
  <p>
    <a href="README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="#设计理念">设计理念</a> ·
    <a href="#核心架构与-7-大底层机制">核心架构与机制</a> ·
    <a href="#双判实测与诚实边界">实测与边界</a> ·
    <a href="#横向架构对比">架构定位</a> ·
    <a href="#1-分钟安装与迁移">1 分钟安装</a> ·
    <a href="#深度文档与形式化理论">深度文档</a> ·
    <span>v0.7.0-rc.1</span>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/dsh-role-team"><img src="https://img.shields.io/npm/v/dsh-role-team?style=flat-square&amp;color=4b6fff&amp;label=npm" alt="npm 版本" /></a>
    <img src="https://img.shields.io/badge/DSH-0.3.x-4D6BFE?style=flat-square" alt="DeepSeek Harness 兼容版本" />
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/stargazers"><img src="https://img.shields.io/github/stars/ZhangjiaxinGZS/dsh-role-team?style=flat-square" alt="GitHub Stars" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/ZhangjiaxinGZS/dsh-role-team?style=flat-square&amp;label=%E8%AE%B8%E5%8F%AF" alt="MIT 许可证" /></a>
    <a href="https://dshfind.com/zh/plugins/ZhangjiaxinGZS/dsh-role-team?ref=badge"><img src="https://dshfind.com/api/badge/ZhangjiaxinGZS/dsh-role-team?lang=zh" alt="dshfind 收录" /></a>
  </p>
</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/workbench.png" alt="dsh-role-team 多栏联邦团队工作台：同屏并行推进多层组织、实时成员结构与四标签团队面板" width="100%" />
</p>

---

## 设计理念

`dsh-role-team` 不是“往聊天框里多塞几个提示词”，也不是靠脚本硬编排的闭源黑盒。整套引擎建立在三条明确的工程立场之上：

- **资产复利与认知独立，而非玄学拔高单题智商** — 单窗口不断堆叠 Skill 必然撞上三道物理墙：每轮重读历史按 $\frac{1}{2}T^2$ 二次方膨胀、规则过载引发注意力稀释（RAG-MCP 评测选对工具率跌至 **13.6%**），以及同上下文内的自辩与奉承锚定。拆分独立岗位，是为了让教出的工程规矩跨项目复利，并让未读过前序讨论的独立审查官敢按底线直接打回。
- **纯本地 Markdown + 人审 Diff 闸门，刻意拒绝黑盒向量库** — 后台全自动记忆提炼很难区分“长期铁律”与“一次性临时绕路”，脏记忆会在后续项目里静默投毒。每个角色都是 `~/.dsh-role-team/roles/` 下的纯明文三层目录：`role.md` 钉死前缀职责与边界、`memories/*.md` 仅挂目录按需加载、`snapshots/` 自动留存最近 10 版一键回退。干活期间零静默写入，由人决定留什么、AI 负责写清楚，确认 Diff 后落盘。
- **联邦多根平权架构**（`federated-roots-v1`） — 传统“父生子”子代理树把成员生命周期死绑在父会话上，删父即毁子、无法热调岗也插不了嘴。我们将**组织拓扑**与**会话生命周期**彻底解耦：每个席位都是完全平权的 DeepSeek Harness 原生根会话，原生复用 MCP 与权限体系，支持多栏同屏直连 `@任意成员`、按岗位混搭模型、运行中拖拽改树与热换帅、单席精准打断、逻辑席位换代（清噪续接）以及临时席位按需补位并原地转正。

```text
~/.dsh-role-team/roles/<role-id>/
├── role.md            # 钉死系统前缀：岗位职责、边界禁区、默认模型与推理档位
├── memories/*.md      # 按场景触发的独立经验卡：仅挂轻量目录，命中时经 skill 按需加载
└── snapshots/         # 自动只读快照：任意修改经人审 Diff 落盘，最近 10 版一键回退
```

---

## 核心架构与 7 大底层机制

`dsh-role-team` 原生运行在 DeepSeek Harness 宿主内部，零平行运行时、零外部向量库；所有跨席协作由宿主持久化状态机管控，而非自由文本聊天。

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/architecture.png" alt="dsh-role-team 原生嵌入 DeepSeek Harness 的联邦多根架构与本地 Markdown 存储总览" width="100%" />
</p>

1. **1 跳部门封装** · `P(v) = {duty(u), canDelegate(u)}`
   平台仅向直属上级投射 1-bit 带队事实，严禁将后代岗位标题或技能摘要向上冒泡，部门对外接口归属主管自身角色卡；无论扩到 3 层还是 4 层都绝不跨部门误派，总队长上下文峰值压轻 **9×–18×**。
2. **共享工作区乐观并发** · `{Unknown ≠ Unowned, Claimed, Released}`
   文件或业务实体范围登记直接融进派单与小组简报主路径，软预警零死锁；断流、报错、换代、裁撤四类异常自动释占并急报上级。不绑死 Git worktree，代码仓库与非代码审批 SOP 通用。
3. **解耦汇合与尺度自适应长尾早释** · `W(k, d₁) = clamp(min(180s/k, 2×d₁), 30s, 180s)`
   普通屏障边等齐一次合并唤醒，长程独立任务挂 `independent: true` 绕过屏障直传（快批交付提速 **75%**）；事前未知突发长尾按首份耗时自适应触发唯一一次早醒并立即退避，杜绝反复骚扰；派单与等待回执顺带直属负载，实现 **0 轮询**。
4. **回合与因果隔离 + 交付边界诚实** · `sibling → followup · vertical → steer`
   同级提问与交接统一排队下轮（`followup`），仅上下级控制流允许当轮实时插队（`steer`）；绝不在结算层盲拼作废草稿，而是向模型显式递交交付边界提醒，令跨套件实测中的 **18 例**静默吞稿彻底归 **0**。
5. **静态前缀冻结 + 两级简报 1 跳可见** · `Vis(Charter) = L1 ∪ L2 · Vis(Brief) = 1-hop`
   团队总纲仅 `L1 + L2` 可见、小组简报仅主管与直属下级 1 跳可见；修改简报与派单同轮并发时强制先落盘再投递以消除竞态，所有变更走对话尾部增量追加，连改 8 版简报真实缓存命中率稳在 **93%–94%**。
6. **控制面压缩免疫 + 经验卡双轨恢复** · `SeatState = ControlPlane ⊕ WorkingMemory`
   组织邻域、总纲简报、活跃委派与写域由宿主持久化重建；被压缩驱逐的已读经验卡分轨处理：当轮小卡无损直注、跨轮或超长卡显式点名重读，彻底杜绝假记忆盲区与压缩死循环。
7. **同代前缀不可变 + 零点击角色/记忆热演化** · `P₀(g) ≡ const + Δ(tail)`
   同代会话初始静态前文 `P₀` 终身 0 字节变动（开局预埋极轻静态让权条款，理顺 `system > user` 指令层级）；磁盘保存新版角色或经验卡后零点击在尾部自动推精确 Diff、红线作废同名已读旧卡、3K 内联 / 14KB 超长卡强制二次重读，且 `/compact` 压缩驱逐后自动从 `P₀` 重算补回。

---

## 多栏工作台与角色培养

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/org-tree.png" alt="dsh-role-team 工作台顶部实时展开的多层组织树与四标签团队面板" width="100%" />
</p>

- **实时多层组织操控**：工作台顶部直接展开 2–4 层实时成员结构树，支持运行中拖拽调整汇报关系、热换帅、插入或裁撤席位并一键撤销；右侧四标签面板统一托管「团队总纲 / 小组简报 / 任务 / 定时」，Web、Desktop 与移动端共享同一套原生宿主状态。

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/role-library.png" alt="dsh-role-team 本地 Markdown 角色库、1 对 1 对话培养与行级 Diff 审核界面" width="100%" />
</p>

- **可审计的本地资产库**：1 对 1 对话沉淀岗位职责与按需经验卡，所有写入经行级 Diff 审核落盘并支持最近 10 版快照恢复；首次上手可直接参考 [10 分钟对话养成教程 & 5 人研发 Starter 角色包](examples/starter-roles/README.md)。

---

## 双判实测与诚实边界

全部核心机制均在隔离真实 DeepSeek Harness 宿主下完成外部确定性双判与跨模型复核，仓库自动化测试套件 **1,223 / 1,223** 全量通过（完整账本、参数与失败样本披露见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)）：

| 评测维度与基准 | 关键实测结果 | 工程意义 |
|---|---|---|
| **Commit0 Jinja**（25 模块 · 851 项测试） | Codex 3 层 13 席 **19.9 分钟 851/851**（沟通降 **85%**，原始 Token 比带卡单人还省 **23.5%**）；DeepSeek 4 层 **851/851**（总队长上下文降为单人 **1/18**） | 强耦合大工程压短单席对话，兼得提速、省费与顶层减压 |
| **Commit0 Cookiecutter**（367 项测试） | Codex 4 层 13 席 **6.61 分钟 367/367**（缓存 **93.6%**、跨席写冲突 **0**、长尾误早醒 **0**） | 多层深度分工全量零回归，并发控制面零噪音 |
| **解耦汇合与尺度自适应**（长短混跑 A/B） | 显式 `independent: true` 快批交付 `134.69s → 33.72s`（**-75.0%**）；无标注突发 115s 慢任务 **49.10s** 唯一早醒（误差 `-40ms`、0 骚扰） | 长短混跑快批零卡顿，弱模型忘标独立边亦有兜底 |
| **零点击热演化与压缩存活**（老会话实弹） | 盘上原地改规与同名卡，遵循度 **0/4 → 4/4**（旧规 **0** 残留、缓存 **83.4%–94.4%**）；14KB 大卡末尾新规二次 `skill` 命中；原生 `/compact` 后仍 **4/4** | 改规范不重启、不炸缓存、压缩不回退旧版 |
| **记忆治理、按需读卡与非代码 SOP** | 人类 Diff 闸门挡脏记忆 **0/6 → 6/6**；400 卡按需读卡省 **80%–83%**；连改 8 版简报缓存 **93.3%–94.1%**；4 项企业审批 SOP **4/4** 零越权（省时 **22%**） | 兼顾账单可控、跨项目复用（**0/9 → 9/9**）与非代码场景落地 |

**诚实适用边界**（不鼓吹万能拓扑）：
- **单点改代码 / 独立修 Bug / 静态查规则 → 选 1 个教好的角色**：单角色更快更省，独立单 Issue 深度调试通过率往往高于团队。
- **彼此独立的批量子任务 → 选 2 层扁平**：耦合度近 0 时 2 层可快 **3.6×**，强加中层只会平添审核税。
- **十几人强耦合大型工程 → 选 3 层联邦**：最均衡的敏捷与沟通压缩比，消除 $O(N^2)$ 平级消息风暴。
- **追求顶层极致减压或更细领域分工 → 选 4 层联邦**：将总队长上下文压至极低并保持底层专岗零冲突并行。

---

## 横向架构对比

| 维度 | 单 Agent + Skill | Claude Code Agent Teams | Cursor / Gas Town | LangGraph / CrewAI | **`dsh-role-team`** |
|---|---|---|---|---|---|
| **运行时底座** | 单会话窗口 | 2 层平铺进程 + 邮箱 | 独立 Git worktree 副本 | 独立编排框架 / 状态机 | **DSH 原生联邦多根会话**（零平行运行时） |
| **并发防撞机制** | 无并发 | 共享任务列表 + `.lock` 文件锁 | Git 分支物理隔离 | 开发者手写状态路由 | **三态乐观写域账本**（软预警零死锁） |
| **非代码场景适用性** | 高（受窗口上限限制） | 中 | 低（强绑定 Git 仓库） | 高（需代码开发维护） | **高**（代码、文档、表格、审批 SOP 通用） |
| **长期记忆治理** | 手动维护规则文件 | 静态项目文档 | 代码库 / 外部脚本 | 向量库自动写入为主 | **纯本地三层 Markdown + 人审 Diff + 10 版回退** |
| **运行中角色热演化** | 改提示词易炸缓存 | 需重启或重开会话 | 需重建执行实例 | 需改代码重新部署 | **同代 `P₀` 不可变 + 零点击尾部热升级 + 压缩补回** |
| **有效组织深度** | 1 层 | 2 层平铺 | 平铺工单工厂 | 代码静态定义 | **可视化 2–4+ 层 1 跳封装，运行中热调树** |

---

## 1 分钟安装与迁移

`v0.7.0-rc.1` 兼容 **DeepSeek Harness `0.3.x`**（`^0.3.0-0`，已在 `0.3.0-rc.2`–`0.3.0-rc.4` 全量验通），需要 Node.js `^24.22.3 || >=26.13.1`（DSH `0.2.2-rc.5` 请使用 [0.5.4](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4)）。

```sh
# 安装到当前默认配置（或通过 --profile web / --profile desktop 分端安装）
dsh plugin add dsh-role-team@0.7.0-rc.1

# 中国大陆网络加速镜像
npm_config_registry=https://registry.npmmirror.com dsh plugin add dsh-role-team@0.7.0-rc.1
```

<details>
<summary>从本地源码隔离构建并试用（不触碰现有 ~/.dsh）</summary>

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

- **`0.6.x` 旧版团队平滑迁移**：升级后旧版 `subagent` 团队与新版联邦引擎无损并存、照常打开；在任意旧团队菜单点击「**复制团队阵容**」即可一键把正式层级、协作策略与席位模型带入新多层草稿（自动剥离旧简报、定时任务与临时席位）。
- **开箱示例与教程**：[10 分钟对话养成实战教程 & 5 人产品研发 Starter 角色包](examples/starter-roles/README.md)。

---

## 深度文档与形式化理论

- **深度工程长文**（推荐先读）：
  - [上篇 · 别再给单 Agent 硬塞 Skill 了：角色记忆、联邦多根与多层组织](docs/articles/01-roles-memory-and-layers.zh-CN.md)
  - [下篇 · 把 13 个 AI 放进同一个工作区并行干活：支撑多层团队不崩盘的底层机制](docs/articles/02-runtime-mechanisms-under-the-hood.zh-CN.md)
- **形式化理论与核心规范**：[十条协作公式与数据裁决](docs/FEDERATION-COLLABORATION-THEORY.md) · [五条联邦协作铁律](docs/FEDERATION-IRON-LAWS.md) · [架构设计总纲](docs/DESIGN.md) · [临时席位设计](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host 运行时与 RPC 接口](docs/HOST-API.md)
- **评测账本与复现**：[完整双模型实测报告](docs/BENCHMARKS.md) · [评测协议](docs/EVALUATION.md) · [基准复现指南](benchmarks/README.md) · [更新日志](CHANGELOG.md) · [English README](README.md)

问题反馈与架构建议欢迎提交 [GitHub Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues) 或前往 [GitHub Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions)；常规迭代按合并周期发版，严重缺陷优先热修。

[MIT](LICENSE) © 2026 ZhangjiaxinGZS · *独立社区开源插件，基于 DeepSeek Harness 构建并兼容其生态，未经 DeepSeek 官方背书或授权。*
