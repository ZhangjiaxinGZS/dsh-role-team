<div align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>把 AI 从一次性单窗口问答，变成可长期培养、可按组织架构分工协作的专家团队。</strong></p>
  <p>
    <a href="README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="#我们到底有什么">核心能力</a> ·
    <a href="#平时怎么用">3 步上手</a> ·
    <a href="#真有用还是烧钱玩具">实测数据</a> ·
    <a href="#和其他方案有什么区别">横向对比</a> ·
    <a href="#1-分钟装上试试">立即安装</a> ·
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions">社区讨论</a> ·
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

<br />

用 AI 推进复杂项目时，最消耗精力的往往不是模型不够聪明，而是三件反复发生的小事：

- **规矩留不住**：上次踩坑定好的标准，换个新项目就得从头再讲一遍。
- **窗口塞不下**：需求、架构、编码、测试全混在一个对话里，聊久了互相串味、越跑越慢。
- **团队管不住**：多开窗口看不清进展，中途改一次需求，全员跑偏还白烧 Token。

**`dsh-role-team`** 是为 **DeepSeek Harness** 打造的原生专家团队插件。平时像带真人同事一样 1 对 1 聊出靠谱的专家岗位，做项目时直接按组织架构拉进同一个多栏工作台并行干活——**不用手写配置文件，不用折腾向量库，经验全部以纯文本 Markdown 留在你本地。**

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/workbench.png" alt="dsh-role-team 多栏团队工作台：同屏查看多层组织分工、实时进度与团队简报" width="100%" />
</p>

---

## 我们到底有什么？

10 秒看完 `dsh-role-team` 的全部核心能力：

1. **聊天养专家，记忆你把关** — 不用背提示词模板，平时 1 对 1 聊天就能把工作习惯教给角色；每次改规矩都弹出清晰对比让你确认，随时一键回退最近 10 版，绝不在后台偷偷乱写记忆。
2. **自由搭组织，从 2 人小组到多层部门** — 简单任务拉 2–3 人扁平小组，大型项目可视化编排 3 层、4 层甚至更深的部门树；支持运行中调整汇报关系、交接队长、撤销改动。部门之间天然隔离：每个成员只和自己的直属上级、直属下属、同组同事沟通，不会跨部门乱派活。
3. **每人独立会话，按岗位混搭模型** — 每个席位都是完全独立的原生会话，互不抢上下文；调研、架构、评审岗绑定强推理模型，写代码、跑测试岗绑定快编码模型，还可以随时直接 `@某位成员` 插话，或只打断跑偏的那一个人而不影响其他人。
4. **总纲与小组简报分层同步** — 全队共用的底线和目标写在 **「团队总纲」**，各部门主管维护自己管辖范围的 **「小组简报」**；中途改需求只改一处，所有在跑成员自动增量收到，既不刷屏也不破坏缓存。
5. **临时席位按需补位，好用再转正** — 项目半途缺人手，让队长临时加一个空白席位顶上（绝不污染你的长期角色库）；真用顺手了，原地一键 **「沉淀为长期角色」**，自动带好复盘草稿提炼成可复用专家。
6. **任务板、定时任务与旧版无缝并存** — 内置团队任务板、团队定时任务、桌面/网页多栏工作台与手机端适配；如果你之前用过 `0.6.x` 的旧版团队，旧团队照常打开使用，还能一键 **「复制团队阵容」** 平滑切到新版多层引擎。

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/org-tree.png" alt="dsh-role-team 可视化多层组织树编辑与调整视图" width="100%" />
</p>

---

## 平时怎么用？

整个工作流只有三步，和带真实团队完全一样：

### 1. 聊天把岗位教出来

在角色库建好常用岗位（比如架构师、后端开发、代码评审），像带新人一样直接聊天交代底线：

> *“以后设计支付接口，必须先确认数据库幂等方案；你只负责方案和接口规范，不要直接改业务代码。”*

角色会自动把你的要求整理成清晰的职责与按需经验卡片，并弹出逐行对比等你点头。

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/role-library.png" alt="dsh-role-team 角色库与 1 对 1 对话培养界面" width="100%" />
</p>

### 2. 拉进工作台分工协作

选好项目文件夹，把角色拖成平级小组或多层部门，给总队长下达任务即可开工。每个人都在自己的栏位里实时推进；想补充信息直接改总纲或小组简报，想查进度或纠偏随时 `@具体成员` 或单点打断，不用整队重来。

### 3. 干完顺手复盘，下个项目自动变顺手

项目交付后发现某个岗位漏了检查项？点回它的培养对话说一句 *“下次遇到这类接口先核对 X”*，教训立刻沉淀进它的本地 Markdown 档案，下个项目自动按场景生效。

---

## 真有用，还是烧钱玩具？

空谈架构没有意义，我们直接在真实多模块代码库、企业流程与高密度规则场景下做了盲测与外部复判。

### 大型项目里的多层分工表现

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/benchmark-multilayer.png" alt="Commit0 Jinja 多模型多层组织实测对比图：3 层与 4 层组织在通过率、耗时、沟通内耗与上下文峰值上的表现" width="100%" />
</p>

- **大型代码库提速且通关**：在 25 个模块、851 项测试的 Jinja 重建任务中（Codex，50 分钟限时），**3 层 13 人团队 19.9 分钟全部通过（851/851）**，比带全套经验卡的单人快 **2.5 倍以上**（单人 50 分钟仅完成 493/851）；在 DeepSeek 上，**3 层与 4 层团队同样全部 851/851 满分收官**。
- **分层明显压低沟通内耗与队长负担**：同样 13 个人，**3 层组织把平级沟通量压低了 85%**（17 条 vs 2 层扁平的 115 条），总耗时快了 **36%**，总队长上下文峰值只有单人的 **1/9**（23k vs 209k）。在 367 项测试的 Cookiecutter 任务中，3 层与 4 层团队均 **367/367** 零写冲突通过；在 4 项企业审批流程任务中，审批门控 **4/4** 全程守住、总耗时缩短 **22%**。
- **诚实说清适用边界**：如果只是单点改动、独立单题修 Bug 或静态查规则，**直接用一个教好的单角色更快也更省**（比如 DeepSeek 凭借 1M 超长窗口，单人也能跑通 Jinja 且总 Token 更低；独立单 Issue 修复中单人通过率也高于团队）。**只有当任务跨多个模块、需要多专业并行或明确审批分工时，拉团队才真正划算。**

### 人类把关记忆与缓存成本实测

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/benchmark-memory.png" alt="人类把关记忆、按需读卡省费与增量简报缓存命中率实测图" width="100%" />
</p>

- **人工把关挡住脏记忆**：当后台自动提炼丢掉旧变通方案的适用条件时，自动全留组在两组模型上全部踩坑（**0/6**），而经人工看对比筛选的组全部通过（**6/6**）；跨项目复用转正后的临时角色，通过率同样从空白席的 **0/9** 跃升至 **9/9**。
- **按需读卡 + 增量同步稳住账单**：面对 400 张规则卡（311k tokens），分域按需读卡的团队比全文硬塞给单人省 **80%–83%** 费用；中途连续修改 8 版简报，增量同步依然把真实缓存命中率稳在 **93.3%–94.1%**，单席打断纠偏比整队重来最多省近一半费用。

> 想看完整原始账本、每组参数、失败样本披露与复现方法？请参阅 [**完整实测报告（docs/BENCHMARKS.md）**](docs/BENCHMARKS.md)。

---

## 和其他方案有什么区别？

| 核心体验 | 单窗口 AI<br/>*(Claude Code / Cursor)* | 多 Agent 框架<br/>*(CrewAI / AutoGen / OpenClaw)* | **`dsh-role-team`** |
|---|---|---|---|
| **怎么教规矩** | 手改规则文件 | 写代码 / YAML 或自动抓进向量库 | **直接聊天教，看对比确认** |
| **记忆谁来把关** | △ 靠手动维护，容易忘或越写越乱 | △ 全自动塞进向量库，难辨真假 | **✓ 人拍板记什么，10 版一键回退** |
| **多专业不串味** | ✗ 所有规矩混在同一上下文 | △ 需手写状态路由或串行交接 | **✓ 每人独立会话，按部门自然隔离** |
| **同屏盯盘与纠偏** | ✗ 单线串行 | ✗ 终端/脚本为主，难中途插话 | **✓ 多栏同屏，单点打断不停全队** |
| **混搭模型与工具** | ✗ 单一模型或手动切换 | △ 另起运行时，需重配 MCP | **✓ 按岗位绑模型，原生复用 MCP** |

### 为什么我们刻意不做「全自动盲记」？

不少多 Agent 工具喜欢宣传“后台全自动沉淀长期记忆”，但真用到业务项目里很快就会碰壁：**大模型很难分清什么是长期铁律，什么是当时为了救急写的临时绕路。** 一旦过期假设被默默塞进记忆库，两周后它会悄无声息地污染新项目，出问题连源头都找不到。

所以 `dsh-role-team` 坚持一条简单的分工：**人决定“值不值得记”，AI 负责“怎么整理清楚”。** 平时干活绝不静默改写你的长期记忆；只有你主动培养或复盘时，角色才起草更新并弹出清晰对比等你批准，哪条过时了随时删掉或一键回退。

---

## 1 分钟装上试试

`v0.7.0-rc.1` 兼容 **DeepSeek Harness `0.3.x`**（`^0.3.0-0`，已在 `0.3.0-rc.2`–`0.3.0-rc.4` 全量验通），需要 Node.js `^24.22.3 || >=26.13.1`。使用 DSH `0.2.2-rc.5` 请留在 [0.5.4 版](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4)。跨大版本试用建议使用独立的数据目录。

一行命令直接安装（按需指定 `--profile web` 或 `--profile desktop`）：

```sh
# 安装到当前默认配置
dsh plugin add dsh-role-team@0.7.0-rc.1

# 或按端分别安装（Web / 桌面端）
dsh plugin --profile web add dsh-role-team@0.7.0-rc.1
dsh plugin --profile desktop add dsh-role-team@0.7.0-rc.1
```

> **中国大陆网络加速**：如果拉取 npm 较慢，在命令前加上国内镜像即可：
>
> ```sh
> npm_config_registry=https://registry.npmmirror.com dsh plugin add dsh-role-team@0.7.0-rc.1
> ```

<details>
<summary>从本地源码构建并隔离试用（开发者）</summary>

在本地仓库目录执行以下命令，会在临时目录打包并启动一个仅监听本机的隔离 Web 配置：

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

### 旧版团队平滑升级

- **新旧并存无损打开**：升级后，此前在 `0.6.x` 创建的旧团队依然可以正常查看和继续运行，不做强制覆盖。
- **一键迁移阵容**：在任意在活或已归档团队的菜单里点 **「复制团队阵容」**，即可把原来的组织层级、协作方式和各席位模型配置一键带入全新的多层团队草稿，自动过滤掉旧简报、旧定时任务和临时席位。

**装好后，前 3 分钟只做三件事：**
1. 打开 **「角色团队 → 角色库与培养」**，先建 2 个岗位（比如「方案设计师」「开发工程师」），各写两句话说明边界。
2. 跟它们各聊两句交代习惯，点确认保存。
3. 打开 **「团队工作台」**，选一个项目目录，拉进这两个角色（或摆出多层树），发一个真实任务跑一遍。

> 想直接照着抄作业？看看我们准备的 [**10 分钟对话养成实战教程 & 5 人产品研发 Starter 角色包**](examples/starter-roles/README.md)（统筹队长 / 产品体验架构师 / MVP 工程师 / 红队评审官 / UI 设计工程顾问，开箱即改）。

### 把角色和多层团队带顺手的 5 句口诀

1. **先说「什么不归你管」** — 建角色别写长篇大论，两句话定职责，补一句边界（*“你只管评审方案，不直接改代码”*），组队绝不抢活。
2. **中层主管要写清整个部门管什么** — 就像现实公司里，财务部和研发部下面可能都有程序员，上级排任务看的是“部门主管对外承接什么业务”，而不会跳过主管去翻手下花名册。排多层团队时，别拿单一执行岗的窄职责直接充当中层主管，把主管角色卡写清整个小组对外的业务范围，派单才不会错位。
3. **踩一个坑教一条，旧规矩随时作废** — 不用提前憋规范文档，干活中发现漏查直接补一句 *“下次做 X 前先查 Y”*；流程变了就说 *“以前那条作废，改按新规则”*，或者一键回退历史版本。
4. **不同岗位配不同模型，再养一个专门「挑刺」的角色** — 调研和评审配强推理模型、实现配快编码模型；告诉评审岗 *“没看到一手证据直接打回”*，避免全队互相客气、一路绿灯走偏。
5. **拿不准的新岗位先用「临时席位」试水** — 临时缺人让队长加个空白席位即可，跑顺手了再原地转正沉淀进角色库，没必要一上来把角色库塞满。

---

## 系统架构与深入文档

`dsh-role-team` 原生嵌入在 DeepSeek Harness 内部，**不另起平行运行时、不依赖向量数据库**：每个团队席位都跑在独立的原生根会话里，所有角色档案与长期经验全部以可读、可 Git 托管的纯文本 Markdown 保存在 `~/.dsh-role-team/roles/`，插件热升级时自动重绑在活会话。

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/architecture.png" alt="dsh-role-team 原生嵌入 DeepSeek Harness 的独立多根会话与本地 Markdown 架构图" width="100%" />
</p>

- **English README**: [README.md](README.md)
- **深入长文（上下篇）**：[上篇 · 为什么用角色记忆和多层组织，而不是给单 Agent 堆 Skill](docs/articles/01-roles-memory-and-layers.zh-CN.md) · [下篇 · 支撑 13 个 AI 同工作区并行的五套底层机制](docs/articles/02-runtime-mechanisms-under-the-hood.zh-CN.md)
- **新手教程与角色范例**：[10 分钟对话养成教程 & 5 人研发 Starter 角色包](examples/starter-roles/README.md)
- **实测数据与复现**：[完整实测报告](docs/BENCHMARKS.md) · [评测协议](docs/EVALUATION.md) · [复现指南](benchmarks/README.md)
- **深入设计与接口**：[架构设计总纲](docs/DESIGN.md) · [协作原则与铁律](docs/FEDERATION-IRON-LAWS.md) · [多层协作理论](docs/FEDERATION-COLLABORATION-THEORY.md) · [临时角色设计](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host 运行时与 RPC 接口](docs/HOST-API.md)

---

## 反馈与发版节奏

使用心得、工作流交流和角色卡分享欢迎发到 [GitHub Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions)；可复现的问题与具体建议请提 [GitHub Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues)。

- **合并发版，不频繁打扰**：小修与体验打磨会先合入 `main` 定期打包发布，仅在出现安装失败、崩溃或数据风险时立即发布热修。
- **大改动先聊再写**：随时欢迎 Bug 修复 PR；如计划新增功能或调整结构，建议先开 Issue / Discussion 对齐方向。
- **报 Bug 附带信息**：请尽量写明插件版本、DeepSeek Harness 版本、操作系统、使用端（`web` / `desktop`）及复现步骤。

## 许可证

[MIT](LICENSE) © 2026 ZhangjiaxinGZS

*基于 DeepSeek Harness 构建并兼容其生态；独立社区开源插件，未经 DeepSeek 官方背书或授权。*
