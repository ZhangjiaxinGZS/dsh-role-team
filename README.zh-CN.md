<p align="center">
  <img src="docs/assets/hero-banner.svg" alt="dsh-role-team — DeepSeek Harness 明文 AI 专家团队插件" width="100%" />
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="#核心范式培养与执行分离的复利飞轮">核心理念</a> ·
  <a href="#四大框架级核心设计">架构设计</a> ·
  <a href="#真实数据说话">实测数据</a> ·
  <a href="#30-秒上手">快速开始</a> ·
  <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.4">版本发布</a>
</p>

> **别再雇「每次开窗都失忆的临时工 AI」了。**
> 像带真实专家团队一样一对一培养 AI，把经验沉淀为完全归你所有的明文 Markdown，再拉起一支**改需求不烧缓存、协作零内耗**的多角色团队。

<p align="center">
  <img src="docs/assets/product-workbench.svg" alt="dsh-role-team 工作台总览 — 多席位团队对话、明文角色库、实时 Diff 培养与缓存友好简报面板" width="100%" />
</p>

---

## 为什么今天的 AI 协作总在两头堵？

只要你真正拿 AI 跑过超过一周的复杂项目，几乎都会掉进同一条恶性循环：

1. **失忆逼你反复重教** —— 每次新开会话，代码规范、业务红线、踩过的坑全部清零重讲；
2. **塞进单窗导致上下文污染** —— 把所有领域的规矩全堆进一个 Agent，窗口越聊越长、成本越来越高，不同领域的规则开始互相打架；
3. **拆成多 Agent 又死在「调度税」** —— 很多多代理框架在 Demo 里很酷，一上真实长任务就现原形：中途改一次需求就重写系统提示词，全队 KV 缓存瞬间雪崩重算；成员一入队先烧十轮寒暄、没建任务板也反复空轮询、干完活重复汇报把队长唤醒两遍。

**真正的瓶颈从来不是模型不够聪明，而是缺一套「把经验变成可复利明文资产、把协作做到缓存友好且零内耗」的工程底座。**

---

## 核心范式：「培养」与「执行」分离的复利飞轮

`dsh-role-team` 回归了人类团队唯一经得起检验的组织方式：**把平时培养和战时干活彻底解耦**。

不再把每次对话当成用完即弃的脚本，而是养一支真正属于你的明文专家梯队——比如 **架构师**、**后端研发**、**质量审查员**：

- **平时（培养）**：像带新人一样一对一交流，把判断标准和避坑指南沉淀成可读、可逐行看 Diff、可随时回滚的 Markdown 文件；
- **战时（执行）**：按需拉人进入 DeepSeek Harness 原生工作台并肩干活；中途改需求时，通过共享简报增量同步全队，系统提示词前缀纹丝不动；
- **战后（回流）**：干完一个阶段，直接从任意成员席位一键跳回角色库复盘，把刚踩过的新坑写成经验卡——**下一轮会话、下一个项目自动生效，让你的团队越打越强。**

<p align="center">
  <img src="docs/assets/architecture-flywheel.svg" alt="培养与执行分离的复利飞轮与 Cache-First 缓存架构" width="100%" />
</p>

---

## 四大框架级核心设计

`dsh-role-team` 的每一项功能都围绕以下 4 个底层架构判断展开：

### 1. 明文分层记忆 & 输入先行按需加载

黑盒向量库不可审计、经常召回一堆似是而非的噪音；把全部经验硬塞进系统提示词，则在经验攒到几十条后迅速失控。

我们在 `~/.dsh-role-team/roles/` 下采用**纯明文 UTF-8 Markdown** 存放角色设定与长期经验——工作台内自带逐行 Diff 审核与最近 10 个版本一键回滚，同时天然支持你用任何编辑器或 Git 协作管理：

```markdown
# ~/.dsh-role-team/roles/backend/role.md
---
id: backend
name: 后端研发专家
summary: 负责接口架构、数据一致性与回归测试把关
---
优先保证对外接口向后兼容、写操作幂等与可复现测试，不做无收益的过度抽象。
```

```markdown
# ~/.dsh-role-team/roles/backend/memories/idempotency.md
---
id: idempotency
title: Webhook 写接口必须校验 Idempotency-Key
---
所有修改状态的 Webhook 接口必须校验 Idempotency-Key，并补充 HTTP 409 重放场景回归测试。
```

运行时，成员**绝不一次性预载全库正文**——上下文只挂轻量索引，要求角色**先查看当前任务输入确认具体场景，再仅对命中的条目按需调用 `skill` 查阅全文**。在跨领域盲测中，团队成员平均跳过了 **87.3%** 的无关经验，错域误用率为 **0%**。

### 2. Cache-First 后缀增量同步架构

传统多 Agent 框架里，一旦中途改需求并写进系统提示词，所有成员的 KV 缓存前缀立刻失效，整段长历史全部按全价重算。

`dsh-role-team` 将不变的角色身份与协作契约钉死在**冻结的静态系统前缀**中，而把动态变化的 **团队共享简报（Team Brief）** 与协作策略演进做成 **Append-only 消息后缀增量同步**：
- 运行中的席位在下一步无缝拿到最新修订；空闲席位绝不被提前唤醒，等到真正干活时顺带同步；
- 内置 **局部压缩防重注守卫（Partial Compaction Guard）**：长对话发生局部上下文压缩时精确校验被覆盖区间，原简报仍存活就绝不重复塞入，仅在真正被压缩出窗时恢复一次。

### 3. 第一性原理「零调度税」协议

我们从真实长程生产会话日志中逐项抓出多 Agent 的隐形内耗并从底层根治：

- **零模型调用静默入队**：新成员入队直接宿主短路完成，**0 步开场寒暄消耗**，彻底消灭“刚拉人就弹出陈旧完成通知”的幽灵唤醒；
- **优先委派 + 共享宿主工具透明化**：在优先委派模式下，队长第一优先级是将可匹配的专项与执行工作分派给对应成员，并显式共享同一工作目录及宿主已配置的工具与 MCP 服务——只有花名册无对应角色、事实快问或用户明确要求亲自执行时才由队长兜底；
- **单路径交付 & 对话区降噪**：直属成员把完整终稿写在最终回复并停工，由宿主自动送达上级，大幅消除冗余 `send_message` 与队长双唤醒；静默同步卡片沉淀进 **轨迹** 与右侧 **团队面板**，主对话流保持干净聚焦；
- **精准外科手术式管控**：某位成员跑偏或卡死时，队长用 `interrupt_agent` 精准叫停单目标而不掀翻全队；支持软移除空闲成员（零唤醒同步在岗成员）与团队内联重命名。

### 4. 原生共生与物理隔离边界

拒绝再造一套封闭的 Agent 孤岛。`dsh-role-team` 直接生长在 **DeepSeek Harness** 原生会话、权限体系、工具与 MCP 生态之上：每个席位都是独立原生会话，同时在文件与工具边界上将**角色经验库**与**项目工作区**物理隔离，既保护你的长期经验资产不被误改，也保证数据永远以纯文本留在你的本地磁盘。

---

## 真实数据说话

以下结果全部来自真实模型、隔离临时宿主与确定性外部判分器（完整数据表、配对统计检验与复现脚本见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)）：

<p align="center">
  <img src="docs/assets/benchmark-bento.svg" alt="dsh-role-team v0.4.3 核心实测总览 — 经验增益、缓存命中与内耗清除" width="100%" />
</p>

### 诚实选型：什么时候用单角色，什么时候拉团队？

| 你的任务特征 | 推荐用法 | 原因 |
|---|---|---|
| **单点明确任务**（改一个模块、查一个 Bug、写一份文档） | **直接用教好的单个角色** | 更快更省——在我们 8 道盲测题上，单个教好的角色同样拿到 `8/8 (100%)`，且成本低 `3.5×`。 |
| **跨领域复杂任务**（需要不同专业红线隔离，防规则互相污染） | **拉多角色团队** | 独立上下文 + 按需仅加载 `12.7%` 相关经验，零错域干扰。 |
| **长周期动态项目**（中途频繁改需求、多方独立核签、多线推进） | **多角色团队 + 共享简报** | 后缀增量简报保住 `93%+` 缓存命中，且零入队/空查板内耗。 |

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

前往 [v0.4.4 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.4) 下载 `dsh-role-team-0.4.4.tgz` 与 `SHA256SUMS.txt` 放在固定目录后执行：

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.4.4.tgz"

# macOS Desktop 端
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.4.4.tgz"
```

</details>

### 3 步开启你的第一支 AI 团队

1. **建一个专家角色** —— 重启宿主，打开 **「角色团队 → 角色库与培养」**，创建角色并可预设默认模型与权限。
2. **教它一条长期经验** —— 在 1 对 1 培养对话中让它记住一条你常强调的规则，确认 Markdown Diff 保存。
3. **拉队开干并复盘** —— 打开 **「团队工作台」**，选择独立于角色库的项目目录，选好队长与成员开始委派；干完活随时从席位点回角色库沉淀新经验。

---

## 深入文档

- **English Documentation**: [README.md](README.md)
- **完整评测报告与账本**: [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · [评测协议](docs/EVALUATION.md) · [复现指南](benchmarks/README.md)
- **架构与开发者文档**: [设计说明](docs/DESIGN-v0.2.0.md) · [Host 运行时与 RPC 接口](docs/HOST-API.md)

## 许可证

[MIT](LICENSE) © 2026 ZhangjiaxinGZS
