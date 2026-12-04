<p align="center">
  <img src="docs/assets/zh/hero-banner.svg" alt="dsh-role-team — 面向 DeepSeek Harness 的明文 AI 专家团队插件" width="100%" />
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="#核心范式培养与执行分离的复利飞轮">核心理念</a> ·
  <a href="#系统架构原生嵌入-deepseek-harness-底座">系统架构</a> ·
  <a href="#真实实测数据">实测数据</a> ·
  <a href="#30-秒上手">快速开始</a> ·
  <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.5">版本发布</a>
</p>

> **别再雇「每次开窗都失忆的临时工 AI」了。**
> 像带真实专家团队一样一对一培养 AI，把经验沉淀为完全归你所有的明文 Markdown，再在 DeepSeek Harness 内拉起一支**改需求不烧缓存、协作零内耗**的多角色团队。

<p align="center">
  <img src="docs/assets/zh/workbench.png" alt="dsh-role-team 多栏团队工作台与右侧团队简报面板实拍" width="100%" />
</p>

---

## 为什么今天的 AI 协作总在三头堵？

只要你真正拿 AI 跑过超过一周的复杂项目，几乎都会掉进同一条恶性循环：

1. **失忆逼你反复重教** —— 每次新开会话，代码规范、业务红线、踩过的坑全部清零重讲；
2. **塞进单窗导致上下文污染** —— 把所有领域的规矩全堆进一个 Agent，窗口越聊越长、成本越来越高，不同领域的规则开始互相打架；
3. **拆成多 Agent 又死在「调度税」** —— 很多多代理框架在 Demo 里很酷，一上真实长任务就现原形：中途改一次需求就重写系统提示词，全队 KV 缓存瞬间雪崩重算；成员一入队先烧十轮寒暄、没建任务板也反复空轮询、干完活重复汇报把队长唤醒两遍。

**真正的瓶颈从来不是模型不够聪明，而是缺一套「把经验变成可复利明文资产、把协作做到缓存友好且零内耗、并原生嵌入宿主底座」的工程框架。**

---

## 核心范式：「培养」与「执行」分离的复利飞轮

`dsh-role-team` 回归了人类团队唯一经得起检验的组织方式：**把平时培养和战时干活彻底解耦**。

不再把每次对话当成用完即弃的脚本，而是养一支真正属于你的明文专家梯队——比如 **架构师**、**后端工程师**、**测试审查员**：

- **平时（1 对 1 培养）**：像带新人一样一对一交流，把判断标准、业务红线和避坑指南沉淀成可读、可逐行看 Diff、支持最近 10 版回滚的 Markdown 文件；
- **战时（多栏组队执行）**：按需拉人进入 DeepSeek Harness 原生多栏工作台并肩干活；中途改需求时，通过团队简报增量同步全队，系统提示词前缀纹丝不动；
- **战后（一键复盘回流）**：干完一个阶段，直接从任意成员席位一键跳回角色库（或在培养对话中 `@` 引用历史团队），把刚踩过的新坑写成按需触发的经验卡——**下一轮会话、下一个项目自动生效。**

<p align="center">
  <img src="docs/assets/zh/flywheel.svg" alt="培养与执行分离的复利飞轮与 KV 缓存优先上下文布局" width="100%" />
</p>

<p align="center">
  <img src="docs/assets/zh/role-library.png" alt="dsh-role-team 角色库与 1 对 1 培养分栏工作台实拍" width="100%" />
</p>

---

## 系统架构：原生嵌入 DeepSeek Harness 底座

`dsh-role-team` **绝不另造一套封闭的平行运行时或黑盒数据库**。我们直接生长在 **DeepSeek Harness** 原生 Cordis 服务容器之上——让每个席位透明继承宿主的模型路由、权限策略、终端、浏览器与 MCP 生态，同时在宿主层以插件方式精准挂载记忆分层、缓存保护、零内耗调度与物理隔离边界。

<p align="center">
  <img src="docs/assets/zh/architecture.svg" alt="系统架构图：dsh-role-team 如何原生嵌入 DeepSeek Harness 底座" width="100%" />
</p>

### 这套嵌入式架构如何一步步支撑起所有核心特性？

| DeepSeek Harness 宿主接口层 | `dsh-role-team` 插件挂载实现 | 直接落地的产品能力 |
|---|---|---|
| **每席位独立 Cordis 子作用域** | 每个在活席位与培养会话的工具、钩子、提示词段与技能提供者均挂载于 `agent.ctx` 的独立子 Fiber 中；插件卸载时自动清理、重载时自动重绑全量在活会话。 | **热升级零报错不断链**（`v0.4.5`）：在宿主内升级插件后无需重启桌面端，点回原有团队或培养会话直接续聊，不再出现旧域已关闭错误或重复注入提示。 |
| **席位级 `skills` 注册表 + 本地磁盘** | 在 `~/.dsh-role-team/roles/` 下存放纯 UTF-8 Markdown（`role.md` + `memories/*.md`），配原子文件锁与 10 版快照；按需经验以席位隔离的 `role-exp-*` 技能按场景暴露。 | **分层明文记忆 & 按需读卡**：成员先看当前任务输入再仅加载命中经验（实测仅读 `12.7%`，跳过 `87.3%` 无关噪音，错域误用 `0%`）。 |
| **`systemPrompt` 分层 + `agent/pre-step`** | 将不变的角色身份、共享工具说明与协作契约钉死在**冻结的静态前缀**中；**团队简报**与**队长策略**变更作为 Append-only 消息后缀增量同步，并配局部压缩防重注守卫。 | **KV 缓存优先同步**：中途多轮改需求仍保住 **93.3%–94.1% 真实缓存命中率**（领先改前缀方案 `+5.42` 至 `+8.04 pp`），无关局部压缩绝不重复塞入。 |
| **原生子代理树 + 工具拦截器** | 新成员入队由宿主短路完成（`0` 次模型调用）；优先委派策略显式共享宿主工作区与 MCP；支持单目标 `interrupt_agent` 精准纠偏与零唤醒软移除成员。 | **第一性原理零调度税**：`0` 步开场寒暄、`0` 次队长空闲唤醒、`0` 次无单空查任务板、直属成员单路径自动交付汇总。 |
| **存储域与路径硬围栏** | 在工具层拦截跨会话检索与引用泄露，物理隔离 `~/.dsh-role-team/` 角色资产目录与项目工作区，并为无目录培养会话分配独立沙盒。 | **硬边界隔离**：项目执行绝不会意外改坏你的长期角色档案，不同团队的上下文彼此严格隔离。 |

### 纯明文角色与分层经验格式（天然适配 Git）

```markdown
# ~/.dsh-role-team/roles/backend-engineer/role.md
---
id: backend-engineer
name: 后端工程师
summary: 负责核心接口实现、数据迁移脚本与单元/集成测试
---
先阅读团队简报与现有测试再动手改代码。所有外部支付与回调接口必须具备数据库层幂等约束。
```

```markdown
# ~/.dsh-role-team/roles/backend-engineer/memories/idempotency-ledger-lock.md
---
id: idempotency-ledger-lock
title: 幂等键必须在同一事务内落账本唯一索引
when: 实现支付扣款、订单创建或第三方 Webhook 重试处理时
load: on_demand
scope: role_long_term
---
禁止仅用内存缓存或 Redis TTL 做支付幂等判重。在账本表建立 (merchant_id, idempotency_key) 唯一约束，并发重试冲突时回放首次已提交响应快照。
```

---

## 真实实测数据

以下数据全部来自真实模型、隔离临时宿主与确定性外部判分器，零 Docker、零重试（完整多波账本、配对统计检验与 Vue 3 开源仓并发 Sprint 实测见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)）：

<p align="center">
  <img src="docs/assets/zh/benchmark-bento.svg" alt="dsh-role-team 核心实测总览 — 经验增益、缓存命中与内耗清除" width="100%" />
</p>

### 诚实选型：什么时候用单角色，什么时候拉团队？

| 你的任务特征 | 推荐用法 | 原因 |
|---|---|---|
| **单点明确任务**（改一个模块、查一个 Bug、写一份文档） | **直接用教好的单个角色** | 更快更省——在我们 8 道跨领域盲测题上，单个教好的角色同样拿到 `8/8 (100%)`，且成本低 `3.5×`。 |
| **跨领域复杂任务**（需要不同专业红线隔离，防规则互相污染） | **拉多角色团队** | 独立上下文 + 按需仅加载 `12.7%` 相关经验，错域误用率为 `0%`。 |
| **长周期动态项目**（中途频繁改需求、多方独立核签、多线并行） | **多角色团队 + 共享简报** | 后缀增量简报保住 `93.3%–94.1%` 缓存命中且零入队/空查板内耗；在真实 Vue 3 开源仓三 Issue 并发 Sprint 中达成 `1.19×–1.23×` 端到端提速（工程师有效并发 `1.90×`）。 |

---

## 30 秒上手

环境要求：**DeepSeek Harness `0.2.2-rc.5`（或兼容 `0.2.x`）** + **Node.js `24.9+`**。

### 安装

打开 DeepSeek Harness 的 **「插件」** 页面，在安装框输入 `dsh-role-team` 确认安装；或执行命令行：

```sh
dsh plugin --profile web add dsh-role-team
```

<details>
<summary>离线安装（从 GitHub Release 下载压缩包与校验文件）</summary>

前往 [v0.4.5 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.5) 下载 `dsh-role-team-0.4.5.tgz` 与 `SHA256SUMS.txt` 放在固定目录后执行：

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.4.5.tgz"

# macOS Desktop 端
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.4.5.tgz"
```

</details>

### 3 步开启你的第一支 AI 团队

1. **建一个专家角色** —— 打开 **「角色团队 → 角色库与培养」**，创建角色并可预设默认模型与权限。
2. **教它一条长期经验** —— 在 1 对 1 培养对话中让它记住一条你常强调的规则，确认 Markdown Diff 保存。
3. **拉队开干并复盘** —— 打开 **「团队工作台」**，选择独立于角色库的项目目录，选好队长与成员开始委派；干完活随时从席位点回角色库沉淀新经验。

---

## 深入文档

- **English Documentation**: [README.md](README.md)
- **完整评测报告与账本**: [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · [评测协议](docs/EVALUATION.md) · [复现指南](benchmarks/README.md)
- **架构与开发者文档**: [设计说明](docs/DESIGN-v0.2.0.md) · [Host 运行时与 RPC 接口](docs/HOST-API.md)

## 许可证

[MIT](LICENSE) © 2026 ZhangjiaxinGZS
