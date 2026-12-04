# dsh-role-team

<p align="center">
  <strong>像培养真人专家一样培养你的 AI 团队 · Train and run a plain-text AI specialist team in DeepSeek Harness</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-role-team"><img src="https://img.shields.io/npm/v/dsh-role-team?color=4f46e5&label=npm" alt="npm version" /></a>
  <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.4"><img src="https://img.shields.io/github/v/release/ZhangjiaxinGZS/dsh-role-team?color=059669" alt="GitHub Release" /></a>
  <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/ZhangjiaxinGZS/dsh-role-team/release.yml?branch=main&label=CI" alt="CI Status" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="#中文">中文</a> ·
  <a href="#english">English</a> ·
  <a href="#实测效果为什么这样设计有效">实测效果</a> ·
  <a href="#30-秒安装与上手">快速上手</a> ·
  <a href="docs/BENCHMARKS.md">完整评测</a> ·
  <a href="docs/HOST-API.md">开发者与 Host API</a>
</p>

---

## 中文

### 为什么需要 `dsh-role-team`？

当你真的开始用 AI 做长期项目，通常会撞上三堵墙：

1. **教过的规矩留不住**：每次开新对话都要重新交代代码风格、审核红线和踩过的坑；
2. **单窗口越塞越笨越贵**：把所有领域规范都塞进同一个 Agent，上下文越来越长，规则互相打架；
3. **多 Agent 协作内耗严重**：拉几个 AI 一起干活，需求一改全员缓存失效，还没干活先互相寒暄刷屏。

**`dsh-role-team` 的解法很简单**：像带一支真实团队一样带 AI——**先 1 对 1 把专家教明白，把经验存成你能看能改的 Markdown，干活时按需拉人组队、各自只读与自己相关的经验。**

![工作流总览](docs/assets/workflow-overview.svg)

| 常见问题 | 单个通用 Agent | 临时 Subagent | **`dsh-role-team`** |
|---|---|---|---|
| 跨项目复用踩坑经验 | 每次靠手动复制 Prompt | 用完即弃，不沉淀 | **明文 Markdown 经验库，支持 Diff 审核与 10 版回滚** |
| 规则越来越多，上下文爆炸 | 全量塞进单窗口，互相污染 | 靠临时拼提示词 | **按领域分角色 + 先看任务输入再按需翻经验卡** |
| 项目做到一半改需求 | 改系统提示词导致缓存失效 | 逐个手动重传 | **共享简报增量追加同步，保住系统前缀 KV 缓存** |
| 团队干完活复盘迭代 | 很难沉淀成结构化规范 | 无回流通道 | **从席位一键跳转角色库复盘，下一轮自动生效** |

---

### 你的角色与经验长什么样？（纯明文，可直接用 Git 管理）

所有角色设定和长期经验默认存放在 `~/.dsh-role-team/roles/`，没有任何黑盒数据库，你可以随时在工作台编辑、看 Diff，或者直接用编辑器 / Git 管理：

```markdown
# ~/.dsh-role-team/roles/reviewer/role.md
---
id: reviewer
name: 代码审查专家
summary: 专注接口兼容性、边界条件与回归风险审查
---
审查代码改动时，优先核对对外 API 兼容、错误处理边界与测试覆盖，再看命名与风格。
```

```markdown
# ~/.dsh-role-team/roles/reviewer/memories/api-compat.md
---
id: api-compat
title: 禁止破坏已有导出字段
---
修改共享返回结构时，新增字段可以向后兼容，禁止删除或改名已有字段；
遇到行为变更必须先补回归测试再放行。
```

---

### 核心能力一览（`v0.4.4`）

- **角色库与 1 对 1 培养**：像带新人一样在对话中打磨角色，保存前支持逐行 Diff 预览与最近 10 个版本一键恢复；可为每个角色预设默认模型和权限档位。
- **团队工作台（单栏 / 多栏并发）**：按需拉入队长与多位专家，用 `@成员` 点名协作；支持团队内联重命名、软移除空闲成员（不唤醒在岗成员）、队长精准单目标中断（`interrupt_agent`）与席位一键回流培养。
- **优先委派与共享工具边界**：在优先委派模式下，队长默认把可匹配的专项与执行工作分派给花名册中的对应成员（成员共享同一工作目录及宿主已配置的工具与 MCP 服务），仅在无匹配角色、事实快问或用户明确要求亲自执行时才由队长兜底完成。
- **团队面板三件套**：共享简报（增量同步保缓存）、共享任务板（按需用于多阶段依赖跟踪）、定时任务。
- **低噪声、低内耗运行**：新成员静默入队（零开场寒暄消耗）、聊天区隐藏宿主静默同步卡片（轨迹视图与右侧面板仍全量可审计）、多层团队按上下级关系折叠例行汇报。

---

### 实测效果：为什么这样设计有效？

我们用真实模型与隔离外部判分器回答了开发者最关心的 3 个问题（完整数据与复现步骤见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)）：

#### 1. 把经验教给角色后，做同类任务差别有多大？

![经验库有效性与按需读卡实测](docs/assets/chart-experience-impact.svg)

#### 2. 项目做到一半改需求，怎么同步全队最省钱？

![增量同步缓存命中与成本对比](docs/assets/chart-cache-savings.svg)

#### 3. 怎么干掉多 Agent 的「无效内耗」？

![v0.4.3 内耗清除与降本提速实测](docs/assets/chart-overhead-reduction.svg)

#### 诚实选型：什么时候用单角色，什么时候拉团队？

| 你的任务类型 | 推荐用法 | 原因 |
|---|---|---|
| **单点明确任务**（改一个模块、查一个问题、写一份文档） | **直接用教好的单个角色** | 更快、更省 Token，无需额外协作调度成本 |
| **跨领域复杂任务**（需要不同专业标准隔离，防止规则互相污染） | **拉多角色团队** | 各自独立上下文 + 只读本领域 `12.7%` 相关经验 |
| **长周期多阶段项目**（中途频繁改需求、多方独立核签、需保留审计轨迹） | **拉多角色团队 + 共享简报** | 增量简报保住 `93%+` 缓存命中，全员口径自动对齐 |

---

### 30 秒安装与上手

环境要求：**DeepSeek Harness `0.2.2-rc.5`（或兼容 `0.2.x`）** + **Node.js `24.9+`**。

#### 方式一：在 DSH 中直接安装（推荐）

打开 DeepSeek Harness 的 **「插件」** 页面，在安装框输入 `dsh-role-team` 并确认即可；或使用命令行：

```sh
dsh plugin --profile web add dsh-role-team
```

> Desktop 与 Web 使用各自独立的 profile。安装后工作台右上角会在有新版本时提示「有新版本」，点击即可直达插件页完成更新（在配置中设 `checkUpdates: false` 可关闭检查）。

#### 方式二：从 GitHub Release 离线安装

从 [v0.4.4 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.4) 下载压缩包与校验文件，放在固定目录后执行：

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.4.4.tgz"

# macOS Desktop
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.4.4.tgz"
```

#### 3 步开始用

1. **建一个角色**：重启宿主，打开 **「角色团队 → 角色库与培养」**，新建一个角色并写清职责。
2. **教它一条经验**：在 1 对 1 培养对话里让它记住一条你最常强调的规则，确认 Diff 保存。
3. **拉队开干**：打开 **「团队工作台」**，选择项目工作目录（独立于角色库）、选好队长和成员，直接派发任务或 `@成员` 协作。

---

## English

### Why `dsh-role-team`?

Working with AI on real, multi-week projects usually hits three walls:

1. **Lessons don't stick**: You repeat the same review standards, domain constraints, and pitfalls every new chat.
2. **One bloated window degrades fast**: Stuffing every discipline's rules into a single prompt bloats context and causes cross-domain interference.
3. **Ad-hoc multi-agent runs burn tokens on chatter**: Mid-project spec changes bust everyone's prompt cache, while boot greetings and redundant status pings waste turns.

**`dsh-role-team` lets you train AI the way you build a real specialist team**: coach each role 1-on-1, store its profile and long-term lessons as readable Markdown, and spin up focused teams where each seat loads only the experience it actually needs.

| Pain point | Single generic agent | Ad-hoc subagents | **`dsh-role-team`** |
|---|---|---|---|
| Reusable domain lessons | Manual copy-paste | Ephemeral | **Plain-text Markdown library with diff preview & 10-rev rollback** |
| Growing rule sets | Bloated single context | Fragile inline prompts | **Role-isolated contexts + input-first selective experience recall** |
| Mid-project spec changes | Busts system prompt cache | Manual re-briefing | **Append-only brief sync that preserves prompt cache prefix** |
| Post-task continuous improvement | Hard to capture | No feedback loop | **One-click seat-to-library coaching roundtrip** |

### Key Features (`v0.4.4`)

- **Plain-text role library & 1-on-1 coaching**: Save roles (`role.md`) and lessons (`memories/*.md`) under `~/.dsh-role-team/roles/` with diff confirmation, 10-revision history, and per-role default model/permission presets.
- **Multi-pane team workspace & delegation-first orchestration**: Run single-pane or side-by-side conversations, mention members with `@name`, rename teams inline, soft-remove idle seats without waking active ones, interrupt an off-track seat cleanly (`interrupt_agent`), and jump straight from any seat back into role coaching. In delegation-first mode, leaders prioritize delegating specialist execution to matching roster roles (sharing the same workspace and host tools/MCP servers) and step in directly only when no role covers the task or personal execution is explicitly requested.
- **Cache-safe collaboration & low overhead**: Append-only shared briefs keep prompt cache hit rates high across revisions (`93.3%` vs `85.2%`, cutting discounted input cost by `34.6%`); zero-LLM silent member admission and converged delivery prompts cut team solve time by up to `37.6%`.
- **Honest guidance**: Use a single trained role for focused, self-contained tasks (faster and cheaper). Spin up a team when you need domain isolation, independent sign-offs, shared mid-project requirement updates, or parallel work.

### Install & Quickstart

Requires **DeepSeek Harness `0.2.2-rc.5` (or compatible `0.2.x`)** and **Node.js `24.9+`**.

- **Registry install**: Enter `dsh-role-team` in DSH **Plugins** and confirm, or run `dsh plugin --profile web add dsh-role-team`.
- **Offline install**: Download `dsh-role-team-0.4.4.tgz` and `SHA256SUMS.txt` from the [v0.4.4 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.4.4), verify checksums, and add it to your Web or Desktop profile.
- **Source build**: Run `npm ci && npm run build && npm pack`.

1. Open **Role teams → Roles & training** and create a specialist role.
2. Coach it on a recurring rule and confirm the Markdown diff.
3. Open **Team workspace**, pick your project directory, choose a lead and members, and start delegating.

---

## 更多文档 · Documentation

- [完整评测报告与数据说明 / Benchmarks & Methodology](docs/BENCHMARKS.md)
- [评测复现指南 / Benchmark Reproduction Guide](benchmarks/README.md)
- [Host 运行时与 RPC 接口文档 / Host Runtime & API](docs/HOST-API.md)
- [设计文档 / Architecture Design](docs/DESIGN-v0.2.0.md) · [评测协议 / Evaluation Protocol](docs/EVALUATION.md)

## License / 许可证

[MIT](LICENSE) · Copyright © 2026 ZhangjiaxinGZS
