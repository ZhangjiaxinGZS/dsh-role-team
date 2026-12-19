<div align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/icon.svg" alt="dsh-role-team" width="48" height="48" />
  <h1>dsh-role-team</h1>
  <p><strong>把 AI 当成真正的长期同事来带：平时聊天教规矩，项目里直接组队干活。</strong></p>
  <p>
    <a href="README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="#用起来是什么体验">实际体验</a> ·
    <a href="#和其他方案有什么区别">横向对比</a> ·
    <a href="#真有用还是烧钱玩具">实测数据</a> ·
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
    <!-- awesome-dsh-plugin PR 合并后取消注释：
    <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin" /></a>
    -->
  </p>
</div>

<br />

用 AI 做复杂项目时，你多半遇到过这三件烦心事：

- **每次开新对话都得重头教一遍**：上次踩过的坑、定好的规范，换个项目它全忘了。
- **所有规矩全塞进一个窗口**：产品、架构、代码、测试的要求混在一起，聊久了互相串味。
- **想并行干活却管不住**：开好几个窗口看不清进度，中途改一次需求，全员跑偏还狂烧 Token。

**`dsh-role-team`** 是面向 **DeepSeek Harness** 的专家团队插件。它让你像带真人团队一样，平时 1 对 1 聊出各自靠谱的专家角色，做项目时直接拉进同一个多栏工作台分工协作——**不用手写配置文件，也不用折腾向量库，越用越懂你的工作方式。**

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/workbench.png" alt="dsh-role-team 多栏团队工作台实拍：同屏查看队长与专家分工协作" width="100%" />
</p>

---

## 用起来是什么体验？

整个流程只有三步，跟现实里带团队完全一样：

### 1. 平时聊天，把每个岗位「教出来」

打开角色库，建几个你常用的岗位（比如架构师、后端开发、代码审查），直接在右侧像带新人一样跟它聊天：

> *“以后做支付接口设计，必须先确认数据库幂等方案；你只负责方案和接口文档，不要直接改业务代码。”*

**怎么整理、归类、什么时候调用这些经验，全部由角色自己完成。** 每次更新都会弹出清晰的修改对比，你扫一眼点确认就行；改偏了随时一键退回最近 10 个版本。

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/role-library.png" alt="dsh-role-team 角色库与 1 对 1 对话培养界面实拍" width="100%" />
</p>

### 2. 做项目时，一键拉进联邦工作台并行干活

- **多栏同屏看得清**：队长怎么拆活、每个成员正在干什么、卡在哪里，一屏全看见；每个席位均运行在独立的 DSH 根会话中（`federated-roots-v1`）。
- **按岗位配不同模型**：调研、架构、把关类角色绑定强推理模型，写代码、跑测试的角色绑定快编码模型，各干最擅长的活。
- **任意深度可视化组织树**：自由编排 2 层扁平小组或 3 层/4 层多部门架构，支持运行中热重组、队长交接与一键撤销。
- **随时插话、单点打断**：可以直接 `@某位成员` 追问；发现谁跑偏了，**只打断这一个人**，其他成员照常推进。
- **总纲与小组简报分层同步**：全队共用只读 **「团队总纲（Charter）」**，各层主管独立维护本子树的 **「小组简报（Scoped Brief）」**，以缓存友好的消息后缀增量下发，不破坏静态系统前缀。
- **按需临时补位、好用再沉淀**：项目半途缺人手时，直接跟队长开口拉角色库已有专家，或建一个仅存活于本队的 **「临时角色」**（默认继承队长模型，绝不污染角色库）；用顺手了在菜单里点 **「重命名」** 或 **「沉淀为长期角色」**，原地转正并为你预填好带 `@团队` 引用的复盘草稿，确认发出即可按需提炼成长期专家。

### `v0.7.0-rc.1` 新特性：联邦多根架构

- **全席独立根会话（`federated-roots-v1`）**：每个成员都拥有完整独立的 DSH 根会话、独立压缩生命周期、独立模型与权限配置，以及直接人类对话入口，彻底解除子代理深度上限与上下文串台。
- **1 跳部门封装律**：每个席位只看得见直属上级、直属下级（附带 1-bit `canDelegate: boolean` 事实标志）与同父级兄弟席位。平台**严禁向上冒泡聚合后代岗位标题**（防止因财务部、研发部下都有“数据分析师/程序员”而把核心研发任务误派给财务部）；部门对外的职责接口由主管自身的角色定义清晰声明。
- **写入范围重叠账本与软性 `pending_release`**：派单可选声明写入范围 `scopes`，在调度回执中显式暴露同级重叠（`externalScopeConflict`）与刚结单的释放中范围（`pending_release`），不引入死锁型硬锁也能避免盲写覆盖。
- **同级回合因果隔离（`followup`）与交付边界诚实提醒**：当目标席位正在执行父级委派回合时，同级消息自动排入下一回合（`followup`），绝不中途劫持收尾中的父级回合；当纵向 `steer` 或其他延长当前回合的消息落在无工具终稿之后时，宿主仅向有上级的席位注入一次静默的 `team-delivery-boundary` 事实提醒，避免前文被静默吞稿。

### 3. 干完顺手复盘，下个项目自动变聪明

项目结束发现某个角色漏了检查或判断偏了？点回它的培养对话说一句 *“下次遇到这种情况先查 X”*，教训立刻沉淀进这个角色的长期经验，下个项目直接生效。

---

## 和其他方案有什么区别？

一眼看懂 `dsh-role-team` 与常见 AI 协作方案的差别：

| 核心体验 | 单窗口 AI<br/>*(Claude Code / Cursor)* | 多 Agent 框架<br/>*(CrewAI / AutoGen / OpenClaw)* | **`dsh-role-team`** |
|---|---|---|---|
| **怎么教规矩** | 手改规则文件 | 写代码 / YAML 或自动抓进向量库 | **直接聊天教，看对比确认** |
| **记忆谁来把关** | △ 靠手动改文件，容易忘或堆乱 | △ 全自动写入向量库，难辨真假 | **✓ 人定该记什么，10 版一键回退** |
| **多专业不串味** | ✗ 规则全混在同一上下文 | △ 需手动隔离或串行交接 | **✓ 每人只看自己专业经验** |
| **同屏盯盘与纠偏** | ✗ 单线串行 | ✗ 终端/脚本为主，难中途插话 | **✓ 多栏同屏，单点打断不停全队** |
| **混搭模型与工具** | ✗ 单一模型或手动切 | △ 独立运行时，需重配 MCP | **✓ 按岗位绑模型，原生复用 MCP** |

> 简单来说：如果你只需要偶尔改几行代码，单窗口 AI 就够用了；但只要你希望**积累一批长期复用的专业帮手，并在复杂项目里可视化分工协作**，`dsh-role-team` 省掉了几乎所有配置与管理成本。

### 为什么我们刻意不做「全自动长期记忆」？

很多多 Agent 底座都在强调“后台自动提炼长期记忆”，但在真实项目里用久了就会发现一个硬伤：**大模型很难把握「什么该记、什么不该记」**——一次临时绕路、一句随口假设、或者已经废弃的旧方案，很容易被它默默写进记忆库，过两周开始悄悄污染你的新项目，出了错还查不到源头。

**这个分寸感很难交给模型自己拿捏，应该由人来拍板。**

所以 `dsh-role-team` 选择了一个更克制、也更稳的平衡点：
- **不搞后台静默写入**：普通干活不会偷偷篡改角色的长期记忆；
- **人定“值不值得记”，AI 管“怎么写清楚”**：只有你在培养对话或战后复盘里明确交代时，角色才会把教训整理落盘，并弹出清晰的修改对比给你把关；哪条过时了，一句话删掉或一键回退。

---

## 真有用，还是烧钱玩具？

### `v0.7.0-rc.1` 联邦多层跨模型实测亮点

以下全部数据来自冻结底座与外部双判器端到端复核：

- **Commit0 Jinja（25 模块、851 项测试，50 分钟墙钟 / 200M Token 护栏）：**
  - **Codex（`gpt-6.1-terra / medium`，5 臂对照）：** 3 层联邦团队 **C** 在 **19.9 分钟**内自然完赛 **851/851**（原始 `31.57M` / 加权 `4.50M`，总队长上下文峰值仅 `23.0k`）。2 层扁平团队 **B** 同样通过 **851/851**，但 12 个叶席平级直连触发 **115 条**同级消息风暴（C 臂的 6.8 倍），耗时拖慢至 **31.0 分钟**（`36.23M` / `4.91M`）。4 层联邦团队 **D** Token 成本最低（`31.16M` / `4.37M`，3 个 L3 专岗全部独立落地且 0 跨席覆盖），但在 50 分钟墙钟上限处停在 **805/851**（除 4 层通信链路外，还叠加了约 36 分钟的评测脚手架 `check_suite` 串行超时干扰）。单人+13 张经验卡（**S1**）在 50 分钟上限处停在 **493/851**（原始 `41.25M`，上下文峰值飙升至 `209.0k`）；裸单人（**S0**）因词法器死循环触发官方 180s `pytest timeout`（官方通过 **0/851**；21 个非挂起簇只读诊断仅 35/851）。
  - **DeepSeek（`deepseek-flash / high`，4 臂对照，1M 上下文窗口）：** 3 层 **C-clean**（**851/851**，`31.1m`，加权 `29.58M`）与 4 层 **D**（**851/851**，`32.4m`，加权 `27.00M`，总队长峰值仅 `38.4k`）均自然满分完赛；2 层扁平 **B** 撞上 200M 预算上限停在 **848/851**（66 条同级消息）。单人+13 卡（**S1**）借助 DeepSeek 的 1M 上下文窗口也跑到 **851/851**（`34.1m`，加权 `10.43M`，峰值 `696.4k`），但耗时仍慢于 3/4 层团队，且单席峰值是 D 臂根节点的 18 倍。
- **Commit0 Cookiecutter（367 项测试，Codex `gpt-6.1-terra / medium`）：** 3 层 **C**（`591.7s`，加权 `1.14M`）与 4 层 **D**（`550.2s`，加权 `1.33M`）双双外部双判 **367/367**（0 差异、0 跨席写冲突；D 臂实弹命中 2 次 `externalScopeConflict` + `pending_release` 协同）。
- **AutomationBench 1.5（4 项公开企业 SOP 任务，3 层 C，Codex `gpt-6.1-terra / medium`）：** `pto` **7/7（1.00）**、`ack` **20/20（1.00）**、`finance` **24/29（0.83）**、`hr` **7/25（0.28）**（单次运行中模型漏查 16 个 Google Sheets ID；0 协议故障）。**4/4** 审批门控链路完整无破（0 审批前越权写入、0 跨岗写入），总耗时下降 **21.9%**（`1,236.0s → 965.8s`）。
- **协议实弹遥测（跨 11 场真机）：** 终稿被静默吞稿 **`18 → 0`**（`team-delivery-boundary` 精准命中 10/10 次，对总队长和静默回合 0 误触）、同级因果隔离 **`197/197`（100%）**、静默结算守卫 **`189/189`（100%）**、**`0`** 死信、**`0`** 次冗余 `list_agents` 轮询、**`0`** 次跨席文件覆盖。

### 早期角色记忆与单点纠偏实测（`v0.3.2`–`v0.5.1`）

- **人工把关。** 自动提炼丢掉旧变通方案的适用范围时，人工筛选在 Astra/high 和 Terra/medium 上均通过 **6/6**，自动全留均为 **0/6**（同六题）。范围清楚时，Astra 两组均为 4/4。
- **AppWorld。** 72 场单会话盲测（v0.3.2）中，真实经验 M12 与等长通用规则 G12 在普通集分别通过 **9/9、0/9**，挑战集为 **5/9、0/9**。每个测试集覆盖三个场景。
- **400 张规则卡（311k tokens）。** 相对全量内联单体，v0.5.0 团队在 Astra/high 上省 **83%** 缓存折价费用（均为 4/4），在 Terra/medium 上省 **79.7%**（团队 3/4，单体 4/4）。静态查卡时，按需读卡的单体在两档均最快、最省。
- **临时角色复用。** 两轮普通任务均未触发增员。三个新项目各测三轮，空白席通过 **0/9**，沉淀角色通过 **9/9**，每次均主动读卡。迁移的是含职责正文和经验卡的整份快照。
- **中途改令。** 相比整队重来，单席打断在 Astra 三轮共省 **100.66 秒**（首轮省时 36.7%、省缓存折价费用 48.6%）。Terra 少用 19 个请求，但慢 **140.06 秒**，含一次 178.218 秒的上游等待。独立测试中，各改八版简报的场景缓存命中率为 **93.3%–94.1%**，八个团队组均为零入队预热、零任务板空轮询。四波交接中，两版简报均在旧长度上限内，**v0.5.0 和 v0.5.1 均通过 3/3**。
- **Vue 3 并行开发。** 同三题跑两轮（v0.4.4 候选、v0.5.0），单体通过 **5/6** 题次，团队 **4/6**，单体与团队总交卷时间之比为 **1.07×**。v0.5.0 团队首次传输中断，补测与原单体均为 2/3。

任务边界清楚或只需查规则时，优先用一个教好的角色；需要跨专业并行、多模块协同或相互复核时再组队，用交付质量衡量收益。[docs/BENCHMARKS.md](docs/BENCHMARKS.md)

---

## 1 分钟装上试试

`0.7.0-rc.1` 适配 DeepSeek Harness **`0.3.x`**（`^0.3.0-0`，已在 `0.3.0-rc.2`–`0.3.0-rc.4` 实测通过），需要 Node.js `^24.22.3 || >=26.13.1`。DSH `0.3.0-alpha.1` 请保留插件 `0.6.0-alpha.1`；DSH `0.2.2-rc.5` 请继续使用 [0.5.4 版](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4)。跨大版本测试时建议使用独立的数据目录。

在本地源码目录中运行以下命令，即可在临时 Web 配置中加载并仅在本机回环地址启动：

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

### 旧版团队升级说明

- **双引擎无痛并存**：`0.6.x` 创建的旧版 `subagent` 团队与新版 `federated-roots-v1` 团队可并存打开与继续运行，不做破坏性强制迁移。
- **一键复制团队阵容**：在任意在活或已归档团队的菜单中点击 **「复制团队阵容」**，即可把原有正式层级、协作策略与席位模型配置一键克隆到新建联邦团队草稿中（自动剔除旧简报、定时任务与临时席位）。

**装好后，第一次只做这 3 件事：**
1. 打开 **「角色团队 → 角色库与培养」**，先建 2 个角色（比如「方案设计师」「开发工程师」），各写两句话说明分工。
2. 跟它们各聊两句交代底线，确认保存。
3. 打开 **「团队工作台」**，选一个项目文件夹，把这两个角色拉进团队（或拖出多层组织树），发一个真实任务试试看。

> 想直接抄作业上手？查看我们整理的 [**10 分钟对话养成实战教程 & 5 人产品研发 Starter 角色参考包**](examples/starter-roles/README.md)（统筹队长 / 产品体验架构师 / MVP 工程师 / 红队评审官 / UI 设计工程顾问，零配置、直接对话按需改写）。

---

## 进阶：把角色与多层团队养顺手的 6 句实战口诀

装好开始用之后，照着下面 6 种方式来带角色与团队，很快就能进入状态：

1. **先说「什么不归你管」** — 建角色别写几千字大百科，两句话写职责，**补一句边界**（*“你只管方案评审，不直接改代码”*），组队绝不抢活。
2. **主管角色要覆盖整棵子树的对外业务域** — 受 1 跳部门封装律保护，平台绝不向上冒泡后代岗位标题，主管自身的 `title / summary / duty` 就是整个部门对外的职责接口。排多层团队时，切忌拿叶子专岗的窄职责卡直接充当中层主管，务必在主管卡里写清该部门承接的完整业务范围。
3. **踩一个坑教一条** — 不用提前憋文档，干活中哪次漏查了，直接说*“记住：以后做 X 前先核对 Y”*，角色自己整理归纳，你确认对比就行。
4. **不同岗位配不同模型** — 在角色设置里给调研/把关岗配强推理模型、给实现岗配快编码模型，配一次永久复用。
5. **养一个专门「挑刺」的角色，旧规矩随时「忘掉」** — 告诉评审或测试角色*“没看到一手证据直接打回”*；流程变了直接说*“以前关于 X 的做法作废，现在改按 Y”*，或点历史记录一键回退最近 10 版。
6. **新方向先用「临时角色」试水** — 不确定某个岗位值不值得长期养，直接在团队里让队长加一个空白临时角色（你不开口，队长绝不会主动推荐或擅自加人）；真跑顺手了再在菜单里点 **「沉淀为长期角色」**，按需复盘提炼职责与可复用方法，没有真经验就不必硬凑。

---

## 架构与深入文档

想了解底层机制的开发者：`dsh-role-team` 直接原生嵌入 DeepSeek Harness，不另起平行运行时、不引入向量库；所有角色档案和长期经验以纯明文 Markdown 存放在 `~/.dsh-role-team/roles/`（可直接 Git 托管），联邦团队基于独立 DSH 根会话（`federated-roots-v1`）运行，支持插件热升级自动重绑在活会话。

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/architecture.png" alt="dsh-role-team 原生嵌入 DeepSeek Harness 系统架构图" width="100%" />
</p>

- **English Documentation**: [README.md](README.md)
- **新手教程与角色范例**: [10 分钟对话养成教程 & 5 人研发 Starter 角色包](examples/starter-roles/README.md)
- **完整实测数据与复现**: [实测报告与原始账本](docs/BENCHMARKS.md) · [评测协议](docs/EVALUATION.md) · [复现指南](benchmarks/README.md)
- **联邦架构设计与理论**: [架构设计总纲](docs/DESIGN.md) · [联邦架构铁律](docs/FEDERATION-IRON-LAWS.md) · [协作理论与公式](docs/FEDERATION-COLLABORATION-THEORY.md)
- **其他接口参考**: [临时角色设计](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host 运行时与 RPC 接口](docs/HOST-API.md)

---

## 反馈与发版节奏

使用交流、工作流讨论和角色卡模板分享欢迎前往 [GitHub Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions)；可复现的 Bug 与明确的功能建议请提交 [GitHub Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues)。

- **小修合并发版，避免频繁弹窗打扰**：不影响正常使用的小问题与体验打磨会先合入 `main`，累积到定期 Patch / Minor 版本统一发布，不再为单条小改动高频发版；仅当出现安装失败、崩溃或数据风险等 P0 问题时才会立即发 Hotfix。
- **新功能请先讨论再提 PR**：欢迎随时提交 Bug 修复 PR；如果计划新增功能或调整结构，建议先开 Issue / Discussion 对齐场景与边界，避免方向偏差白费工夫。
- **报 Bug 建议附带信息**：请尽量写明 `dsh-role-team` 版本、DeepSeek Harness 版本、操作系统、使用端（`web` / `desktop`）以及复现步骤（附截图或日志更佳）。

## 许可证

[MIT](LICENSE) © 2026 ZhangjiaxinGZS

*基于 DeepSeek Harness 构建并兼容其生态；独立社区开源插件，未经 DeepSeek 官方背书或授权。*
