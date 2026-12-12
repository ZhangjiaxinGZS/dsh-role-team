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
    <a href="https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4">v0.5.4</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/dsh-role-team"><img src="https://img.shields.io/npm/v/dsh-role-team?style=flat-square&amp;color=4b6fff&amp;label=npm" alt="npm 版本" /></a>
    <img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.5%20%3C0.3.0-4D6BFE?style=flat-square" alt="DeepSeek Harness 兼容版本" />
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

### 2. 做项目时，一键拉进工作台并行干活

- **多栏同屏看得清**：队长怎么拆活、每个成员正在干什么、卡在哪里，一屏全看见。
- **按岗位配不同模型**：调研、架构、把关类角色绑定强推理模型，写代码、跑测试的角色绑定快编码模型，各干最擅长的活。
- **随时插话、单点打断**：可以直接 `@某位成员` 追问；发现谁跑偏了，**只打断这一个人**，其他成员照常推进。
- **中途改需求只改一处**：把新要求写进右侧 **「团队简报」**，全队自动同步，不用挨个窗口重新粘贴。
- **按需临时补位、好用再沉淀**：项目半途缺人手时，直接跟队长开口拉角色库已有专家，或建一个仅存活于本队的 **「临时角色」**（默认继承队长模型，绝不污染角色库）；用顺手了在菜单里点 **「重命名」** 或 **「沉淀为长期角色」**，原地转正并为你预填好带 `@团队` 引用的复盘草稿，确认发出即可按需提炼成长期专家。

当默认委派模式下的队长因上下文超限而重试同一步时，如果压缩移除了当前协作策略，插件会补一条核对分工的短提醒。它不会投递任务，也不会替代原策略和简报。正常步骤仍按原规则恢复被移出的内容。自由协作和自定义模式不触发此提醒。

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

- **人工把关。** 自动提炼丢掉旧变通方案的适用范围时，人工筛选在 Astra/high 和 Terra/medium 上均通过 **6/6**，自动全留均为 **0/6**（同六题）。范围清楚时，Astra 两组均为 4/4。
- **AppWorld。** 72 场单会话盲测（v0.3.2）中，真实经验 M12 与等长通用规则 G12 在普通集分别通过 **9/9、0/9**，挑战集为 **5/9、0/9**。每个测试集覆盖三个场景。
- **400 张规则卡（311k tokens）。** 相对全量内联单体，v0.5.0 团队在 Astra/high 上省 **83%** 缓存折价费用（均为 4/4），在 Terra/medium 上省 **79.7%**（团队 3/4，单体 4/4）。静态查卡时，按需读卡的单体在两档均最快、最省。
- **临时角色复用。** 两轮普通任务均未触发增员。三个新项目各测三轮，空白席通过 **0/9**，沉淀角色通过 **9/9**，每次均主动读卡。迁移的是含职责正文和经验卡的整份快照。
- **中途改令。** 相比整队重来，单席打断在 Astra 三轮共省 **100.66 秒**（首轮省时 36.7%、省缓存折价费用 48.6%）。Terra 少用 19 个请求，但慢 **140.06 秒**，含一次 178.218 秒的上游等待。独立测试中，各改八版简报的场景缓存命中率为 **93.3%–94.1%**，八个团队组均为零入队预热、零任务板空轮询。四波交接中，两版简报均在旧长度上限内，**v0.5.0 和 v0.5.1 均通过 3/3**。
- **Vue 3 并行开发。** 同三题跑两轮（v0.4.4 候选、v0.5.0），单体通过 **5/6** 题次，团队 **4/6**，单体与团队总交卷时间之比为 **1.07×**。v0.5.0 团队首次传输中断，补测与原单体均为 2/3。

任务边界清楚或只需查规则时，优先用一个教好的角色。需要跨专业并行或相互复核时再组队，用交付质量衡量收益。[docs/BENCHMARKS.md](docs/BENCHMARKS.md)

---

## 1 分钟装上试试

环境要求：**DeepSeek Harness `0.2.2-rc.5`（`0.2.x`）** + **Node.js `24.9+`**。

### 宿主版本兼容矩阵

| 状态 | DeepSeek Harness（`dsh`） | `dsh-role-team` | Node.js | 说明 |
|---|---|---|---|---|
| **推荐组合（已实测）** | **`0.2.2-rc.5`** | **`0.5.4`** | `>= 24.9.0` | 主力开发与评测基准版本 |
| **声明兼容范围** | `>= 0.2.2-rc.5 < 0.3.0` | `0.5.4` | `>= 24.9.0` | 已写入 `engines.dsh` 与 `peerDependencies`，可通过 DSH 插件安装兼容性校验 |
| **旧版宿主** | `< 0.2.2-rc.5` | — | — | 不支持，请先将 DSH 升级至 `0.2.2-rc.5` 及以上 |
| **后续 `0.2.3-alpha.*` / `0.3.x`** | 持续跟进上游 | 待适配 | `>= 24.9.0` | 待上游接口稳定后统一发布兼容更新 |

打开 DeepSeek Harness 的 **「插件」** 页面，输入 `dsh-role-team` 确认安装即可；或者用命令行：

```sh
# Web 端
dsh plugin --profile web add dsh-role-team
# macOS Desktop 端
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add dsh-role-team
```

> **桌面端与中国大陆镜像源提示：**
> - **DSH Desktop（桌面端）**：侧栏打开 **插件 → 添加插件**，输入 `dsh-role-team` 并点击安装（**中国大陆用户可在安装源中选择「中国大陆镜像源」** `registry.npmmirror.com`，避免拉包超时）。桌面端与 Web 端各自使用独立的 profile。
> - **命令行指定国内镜像源**（如果默认 npm 官方源较慢）：
>   ```sh
>   dsh plugin --profile web add dsh-role-team --registry=https://registry.npmmirror.com/
>   ```

<details>
<summary>离线安装（GitHub Release 压缩包 + SHA-256 校验）</summary>

前往 [v0.5.4 Release](https://github.com/ZhangjiaxinGZS/dsh-role-team/releases/tag/v0.5.4) 下载 `dsh-role-team-0.5.4.tgz` 与 `SHA256SUMS.txt` 后执行：

```sh
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add "$PWD/dsh-role-team-0.5.4.tgz"

# macOS Desktop 端
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/dsh-role-team-0.5.4.tgz"
```

</details>

**装好后，第一次只做这 3 件事：**
1. 打开 **「角色团队 → 角色库与培养」**，先建 2 个角色（比如「方案设计师」「开发工程师」），各写两句话说明分工。
2. 跟它们各聊两句交代底线，确认保存。
3. 打开 **「团队工作台」**，选一个项目文件夹，把这两个角色拉进团队，发一个真实任务试试看。

> 想直接抄作业上手？查看我们整理的 [**10 分钟对话养成实战教程 & 5 人产品研发 Starter 角色参考包**](examples/starter-roles/README.md)（统筹队长 / 产品体验架构师 / MVP 工程师 / 红队评审官 / UI 设计工程顾问，零配置、直接对话按需改写）。

---

## 进阶：把角色养顺手的 6 句实战口诀

装好开始用之后，照着下面 6 种方式跟角色说话，团队很快就会进入状态：

1. **先说「什么不归你管」** — 建角色别写几千字大百科，两句话写职责，**补一句边界**（*“你只管方案评审，不直接改代码”*），组队绝不抢活。
2. **踩一个坑教一条** — 不用提前憋文档，干活中哪次漏查了，直接说*“记住：以后做 X 前先核对 Y”*，角色自己整理归纳，你确认对比就行。
3. **不同岗位配不同模型** — 在角色设置里给调研/把关岗配强推理模型、给实现岗配快编码模型，配一次永久复用。
4. **养一个专门「挑刺」的角色** — 告诉评审或测试角色*“没看到一手证据直接打回”*，避免多角色互相客气、一路绿灯做错方向。
5. **旧规矩随时「忘掉」** — 流程变了直接说*“以前关于 X 的做法作废，现在改按 Y”*；改偏了点历史记录一键回退。
6. **新方向先用「临时角色」试水** — 不确定某个岗位值不值得长期养，直接在团队里让队长加一个空白临时角色（你不开口，队长绝不会主动推荐或擅自加人）；真跑顺手了再在菜单里点 **「沉淀为长期角色」**，按需复盘提炼职责与可复用方法，没有真经验就不必硬凑。

---

## 架构与深入文档

想了解底层机制的开发者：`dsh-role-team` 直接原生嵌入 DeepSeek Harness，不另起平行运行时、不引入向量库；所有角色档案和长期经验以纯明文 Markdown 存放在 `~/.dsh-role-team/roles/`（可直接 Git 托管），支持插件热升级自动重绑在活会话。

<p align="center">
  <img src="https://raw.githubusercontent.com/ZhangjiaxinGZS/dsh-role-team/main/docs/assets/zh/architecture.png" alt="dsh-role-team 原生嵌入 DeepSeek Harness 系统架构图" width="100%" />
</p>

- **English Documentation**: [README.md](README.md)
- **新手教程与角色范例**: [10 分钟对话养成教程 & 5 人研发 Starter 角色包](examples/starter-roles/README.md)
- **完整实测数据与复现**: [实测报告与原始账本](docs/BENCHMARKS.md) · [评测协议](docs/EVALUATION.md) · [复现指南](benchmarks/README.md)
- **设计与接口参考**: [临时角色设计](docs/DESIGN-v0.5.0-TEMPORARY-SEATS.md) · [Host 运行时与 RPC 接口](docs/HOST-API.md)

---

## 反馈与发版节奏

使用交流、工作流讨论和角色卡模板分享欢迎前往 [GitHub Discussions](https://github.com/ZhangjiaxinGZS/dsh-role-team/discussions)；可复现的 Bug 与明确的功能建议请提交 [GitHub Issues](https://github.com/ZhangjiaxinGZS/dsh-role-team/issues)。

- **小修合并发版，避免频繁弹窗打扰**：不影响正常使用的小问题与体验打磨会先合入 `main`，累积到定期 Patch / Minor 版本统一发布，不再为单条小改动高频发版；仅当出现安装失败、崩溃或数据风险等 P0 问题时才会立即发 Hotfix。
- **新功能请先讨论再提 PR**：欢迎随时提交 Bug 修复 PR；如果计划新增功能或调整结构，建议先开 Issue / Discussion 对齐场景与边界，避免方向偏差白费工夫。
- **报 Bug 建议附带信息**：请尽量写明 `dsh-role-team` 版本、DeepSeek Harness 版本、操作系统、使用端（`web` / `desktop`）以及复现步骤（附截图或日志更佳）。

## 许可证

[MIT](LICENSE) © 2026 ZhangjiaxinGZS

*基于 DeepSeek Harness 构建并兼容其生态；独立社区开源插件，未经 DeepSeek 官方背书或授权。*
