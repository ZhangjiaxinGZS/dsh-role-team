<div align="center">
  <img src="icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>面向 DeepSeek Harness 的明文专家团队与分层长期记忆插件。</strong></p>
  <p>
    <a href="README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="#系统架构">系统架构</a> ·
    <a href="#角色库与培养">角色培养</a> ·
    <a href="#实测基准">实测基准</a> ·
    <a href="#安装与上手">快速开始</a> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.5">v0.4.5</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/zh/workbench.png" alt="dsh-role-team 在 DeepSeek Harness 中的多栏团队工作台实拍" width="100%" />
</p>

`dsh-role-team` 将**平时 1 对 1 角色培养**与**多角色组队执行**解耦。每个专家角色的职责与长期经验都以纯明文 Markdown 保存在本地 `~/.dsh-role-team/roles/` 中，可读、可逐行看 Diff、可直接纳入 Git 管理；团队协作直接运行在 DeepSeek Harness 原生底座之上，保持系统提示词前缀冻结与零调度内耗。

---

## 系统架构

`dsh-role-team` 不另造平行运行时，也不引入黑盒向量库，而是直接挂载在 DeepSeek Harness 的原生 Cordis 宿主服务之上——每个席位透明继承宿主的模型路由、权限策略、工具链与 MCP 生态。

<p align="center">
  <img src="docs/assets/zh/architecture.png" alt="dsh-role-team 原生嵌入 DeepSeek Harness 系统架构图" width="100%" />
</p>

### 核心机制

- **每席位独立 Cordis 子作用域（`v0.4.5`）**：每个在活席位与培养会话的工具、钩子、提示词段与技能提供者均挂载于 `agent.ctx` 的独立子 Fiber。插件热升级时先摘除旧钩子并排空在途写入，重载后自动重绑所有在活会话，无需重启桌面端。
- **明文分层记忆与按需读卡**：角色设定（`role.md`）与长期经验（`memories/*.md`）配原子文件锁和最近 10 版快照。成员运行时不预载全库正文，而是先阅读任务输入，再通过席位隔离的 `role-exp-*` 技能按需加载命中条目。
- **缓存优先的后缀增量同步**：静态角色设定与协作契约固定在系统前缀中；中途的**团队简报（Team Brief）**与**队长策略**变更作为 Append-only 消息后缀增量送达，并配局部压缩防重注守卫，避免长对话局部压缩后重复塞入。
- **零调度税原生协作协议**：新成员入队由宿主短路完成（`0` 次模型调用，无开场寒暄与空闲唤醒）；队长默认优先委派并显式共享宿主工作区与 MCP；直属成员结束回合自动汇报上级；`interrupt_agent` 支持单目标纠偏而不中断全队。
- **硬边界物理隔离**：在工具层拦截跨会话查询与引用泄露，物理隔离 `~/.dsh-role-team/` 与项目工作区，无目录培养会话自动运行在独立沙盒中。

---

## 角色库与培养

项目前可 1 对 1 打磨专家角色，项目结束后也可从任意在活席位直接回流到角色库复盘。所有档案与经验修改均展示逐行 Markdown Diff、支持 10 版一键回滚，并在下一轮对话自动生效。

<p align="center">
  <img src="docs/assets/zh/role-library.png" alt="dsh-role-team 在 DeepSeek Harness 中的角色库与 1 对 1 培养分栏实拍" width="100%" />
</p>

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

## 实测基准

以下数据全部来自真实隔离宿主与外置确定性判分器，零 Docker、零重试（`v0.4.3`–`v0.4.4`，`openai-codex:gpt-6.2-astra / high`）。完整原始账本、统计检验与失败细节见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)。

| 评测项 | 对照基线 | `dsh-role-team` 实测 | 适用边界与说明 |
|---|---|---|---|
| **分层经验库**（32 场跨领域盲测） | `0 / 8` 严格通过（`0%`） | **`8 / 8`（`100%`）** · 仅实读 `12.7%` 卡片 · 错域 `0/48` | Holm 校正 `p = 0.031`。本题集上单角色带库同为 `8/8` 且成本低 `3.5×`。 |
| **中途改需求 · C3**（8 版简报，3 波变更） | `85.22%` 缓存命中（改前缀） | **`93.26%`（`+8.04 pp`）** · 未命中 `-58.5%` · 折价 `-34.6%` | 两臂三波文件核验均 `6/6` 通过（`v0.4.3`）。 |
| **中途改需求 · C4**（8 版简报，3 波变更） | `88.67%` 缓存命中（改前缀） | **`94.09%`（`+5.42 pp`）** · 未命中 `-40.0%` · 折价 `-11.2%` | 两臂三波文件核验均 `6/6` 通过（`v0.4.4`）。 |
| **零调度税协议**（15 格全量，8 个团队臂） | `11` 步入队 · `16–43` 次查板 | **`0` 步入队 · `0` 次空查板 · `18/18` 专责委派** | `15/15` `groundedF1 = 1.0`，严判 `13/15`（两处失败见完整报告）。 |
| **Vue 3 三题并发 Sprint**（`#11761/#11694/#11854`） | `733.6 s` 端到端 · `3/3`（单体） | **`614.2 s`（快 `1.19×`）** · 有效并发 `1.90×` · `0` 次查板 | 团队通过 `2/3`（`#11854` 嵌套选择器 `1/2`，P2P `3206/3206`），非等质加速。 |

### 诚实选型建议

- **单领域明确任务**：直接使用培养好的单个角色——更快、更省。
- **跨领域且规则容易串味的任务**：使用多角色团队，各席位仅按需加载本域经验（平均 `12.7%`），隔离上下文干扰。
- **中途频繁变更或多线并行项目**：使用多角色团队配合**团队简报**，保持 `93–94%` 缓存命中且无入队/轮询内耗。

---

## 安装与上手

环境要求：**DeepSeek Harness `0.2.2-rc.5`（`0.2.x`）** + **Node.js `24.9+`**。

在 DeepSeek Harness **「插件」** 页面输入 `dsh-role-team` 确认安装，或使用命令行：

```sh
dsh plugin --profile web add dsh-role-team
```

<details>
<summary>离线安装（GitHub Release 压缩包 + SHA-256 校验）</summary>

前往 [v0.4.5 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.5) 下载 `dsh-role-team-0.4.5.tgz` 与 `SHA256SUMS.txt` 后执行：

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.4.5.tgz"

# macOS Desktop 端
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.4.5.tgz"
```

</details>

### 3 步开始

1. 打开 **「角色团队 → 角色库与培养」**，创建专家角色并可预设默认模型与权限。
2. 在 1 对 1 培养对话中教它一条长期规则，确认逐行 Markdown Diff 保存。
3. 打开 **「团队工作台」**，选择独立于角色库的项目目录，组建席位并开始委派。

---

## 深入文档

- **English Documentation**: [README.md](README.md)
- **实测基准与账本**: [docs/BENCHMARKS.md](docs/BENCHMARKS.md) · [评测协议](docs/EVALUATION.md) · [复现指南](benchmarks/README.md)
- **架构与接口**: [设计说明](docs/DESIGN-v0.2.0.md) · [Host 运行时与 RPC 接口](docs/HOST-API.md)

## 许可证

[MIT](LICENSE) © 2026 ZhangjiaxinGZS
