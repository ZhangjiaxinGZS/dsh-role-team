# Benchmarks & Evaluation (`v0.3.2` – `v0.5.0`)

[English summary below](#english-summary) · [评测协议](./EVALUATION.md) · [复现指南](../benchmarks/README.md)

本页汇总 v0.3.2 至 v0.5.0 的隔离宿主实测。除第 5 节的 Terra 对照外，求解模型为 `openai-codex:gpt-6.2-astra / high`。费用按模型用量估算。平价按每百万输入 $5、输出 $25，缓存折价将缓存读按 $0.50 计。每节给出对应版本、判分单位及样本范围。

## 外部公开基准 · AppWorld（v0.3.2）

从 8 个场景冻结 24 道题。每题在独立的单会话中各运行三次，分别使用基础职责 A、等长通用指导 G12 和培养得到的真实经验 M12，共 72 场。TGC 要求单题通过全部官方检查，SGC 要求同场景三个变体全部通过。

| 划分 | TGC 通过题（M12 / G12 / A） | M12−G12 | SGC 全过场景（M12 / G12 / A） | 实测首轮输入差（M12−G12，平均 token） |
|---|---|---:|---|---:|
| dev（开发核验） | 6/6 · 0/6 · 0/6 | +100 pp | 2/2 · 0/2 · 0/2 | 0.00 |
| test_normal | 9/9 · 0/9 · 0/9 | +100 pp | 3/3 · 0/3 · 0/3 | −0.11 |
| test_challenge | 5/9 · 0/9 · 0/9 | +55.6 pp | 1/3 · 0/3 · 0/3 | +0.33 |

冻结时，相同空载消息上 G12 和 M12 各增加 **1,021 token**。表中首轮差来自带实际题面的配对请求。两个测试划分各有三个场景，每个条件仅运行一次。归档保留分组得分和逐请求用量，逐题官方断言明细未留存。72/72 场取得分数，819 笔请求与用量回执对齐，平价估值 $23.95。冻结记忆清单和聚合账本的 SHA-256 前缀分别为 `2e2266713559`、`537831caea3e`。

---

## 1. 经验库有效性与按需读卡（32 场跨领域盲测 · `v0.4.3`）

> 模型：`openai-codex:gpt-6.2-astra` (`high`) · 8 道完全独立的跨领域盲测题 × 4 种配置（`k = 1`，共 32 场真机） · 外部确定性判分器。

![Experience Impact](assets/chart-experience-impact.svg)

| 配置 | 严格通过（6/6 断言全中） | 错域误用 | 平均实读经验卡 | 8 题求解总耗时 | 8 题总费用（平价 / 0.1× 缓存折价） |
|---|---:|---:|---:|---:|---:|
| 未教经验 · 单 Agent | `0 / 8 (0%)` | `0 / 48` | — | `224.6 s` | `$0.55 / $0.33` |
| 未教经验 · 通用团队 | `0 / 8 (0%)` | `0 / 48` | — | `877.9 s` | `$10.67 / $3.57` |
| **教过经验 · 单 Agent** | **`8 / 8 (100%)`** | `0 / 48` | 全部注入 | `229.3 s` | `$1.59 / $0.72` |
| **教过经验 · 分域团队** | **`8 / 8 (100%)`** | `0 / 48` | **`55 / 432 (12.7%)`** | `624.7 s` | `$6.18 / $2.53` |

- **统计检验**：无论单角色还是团队，引入培养好的经验库均带来 **`+100 pp` 严格通过率提升**（双向精确配对检验 `p = 0.00781`，Holm 校正 `p = 0.03125`）。
- **按需读卡纪律**：团队模式下 **24 / 24 席位**全部先读任务输入，再仅调用 `skill` 查阅命中的经验卡（`8/8 selective`，平均仅加载 `12.7%` 经验卡，跳过 `87.3%` 无关内容）。
- **诚实边界**：在这 8 道盲测题上，教过经验的单角色与分域团队均达到 `8/8`（100%），团队未产生额外准确率增益；对于单点可控任务，直接用教好的单角色更快更省。

---

## 2. 中途改需求：双场景增量后缀同步 vs 重写系统前缀（`C3` + `C4`）

> 模型：`openai-codex:gpt-6.2-astra` (`high`) · 两场独立三波动态需求变更（各提交 8 版简报、4 版进入专家真实请求） · 外部文件核验 + 独立语义裁判（DeepSeek Flash）。

![Cache Savings](assets/chart-cache-savings.svg)

| 场景（构建版本） | 同步策略 | 三波文件核验 | 真实 KV 缓存命中率 | 未命中缓存输入 | 总请求 | 估算成本（平价 / 0.1× 折价） |
|---|---|---:|---:|---:|---:|---:|
| **C3**（`v0.4.3`） | 传统：直接改系统提示词（前缀） | `6 / 6` | `85.22%` | `199,253 tok` | `76` | `$6.86 / $1.69` |
| **C3**（`v0.4.3`） | **本插件：增量追加同步（后缀）** | **`6 / 6`** | **`93.26% (+8.04 pp)`** | **`82,683 tok (−58.5%)`** | **`69`** | **`$6.25 / $1.10 (−34.6%)`** |
| **C4**（`v0.4.4`） | 传统：直接改系统提示词（前缀） | `6 / 6` | `88.67%` | `129,326 tok` | `46` | `$4.08 / $0.89` |
| **C4**（`v0.4.4`） | **本插件：增量追加同步（后缀）** | **`6 / 6`** | **`94.09% (+5.42 pp)`** | **`77,564 tok (−40.0%)`** | **`46`** | **`$4.22 / $0.79 (−11.2%)`** |

- 两个独立动态变更多波场景一致复现了后缀增量同步的缓存优势：真实命中率稳定在 **`93.26%`–`94.09%`**，未命中缓存输入下降 **`40.0%`–`58.5%`**，缓存折价成本下降 **`11.2%`–`34.6%`**，且两场三波全部 `6/6` 通过。

---

## 3. 工程降本与零调度税实测（`v0.4.3` – `v0.4.4`）

针对真实长程会话日志暴露的典型内耗（开场入队寒暄、局部压缩重注简报、无建单空查任务板、直属成员冗余发信、以及工具型任务中队长越位替专家执行），`v0.4.3`–`v0.4.4` 完成了全量验证：

![Overhead Reduction](assets/chart-overhead-reduction.svg)

| 观测维度 | 优化前 | `v0.4.3`–`v0.4.4` 实测 | 变化 |
|---|---:|---:|---:|
| 成员首次入队模型步（G5 四专家 / 15 格全量 8 团队臂） | `11` 步 | **`0` 步（8/8 团队臂）** | 零模型调用静默入队 |
| 开场空闲唤醒 / 无建单任务板空轮询（G2 / G4 / G5 / C4） | `20 / 16 / 24 / 43` 次 | **`0 / 0 / 0 / 0` 次** | **全部归零（8/8 团队臂）** |
| 初始专责成员委派率（`v0.4.4` 15 格全量 8 团队臂） | — | **`18 / 18 (100%)`** | 全部经队长优先委派落地 |
| 事实忠实度 `groundedF1`（`v0.4.4` 15 格全量） | — | **`15 / 15 (1.000)`** | 严判 `13/15`（两处失败见下注） |
| 专家给队长冗余发信（32 格盲测 D 臂） | `27` 次 | **`11` 次** | **`−59.3%`**（提交后多余唤醒 `3 → 0`） |
| 32 格盲测总请求 / 总费用（平价 / 0.1× 折价） | `865` / `$25.52` / `$9.84` | **`701` / `$19.00` / `$7.15`** | **请求 `−19.0%` · 费用 `−25.6% / −27.4%`** |
| 32 格盲测团队臂总求解耗时 | `1001.4 s` | **`624.7 s`** | **`−37.6%`** |

- **15 格全量复测两处严判失败说明（诚实披露）**：`G2 单体` 未写出 `delivery.json` 交付文件；`G5 团队后缀` 在 `coverage` 字段写为 `"weekends only"`，而严判器仅匹配字面 `"weekends"`（两格 `groundedF1` 均为 `1.000`）。

---

## 4. Vue 3 三 Issue 并发 Sprint（v0.4.4 候选、v0.5.0）

同一组 `vuejs/core` 冻结数据行 #11761、#11694、#11854，每轮比较单体顺序求解和一名队长带三名工程师并行求解。单题严格通过要求官方 F2P（回归用例）与 P2P（原有用例）全部通过，测试进程正常退出。

| 版本 / 格 | 严格通过 | 端到端 / 求解秒 | 请求 | 工程师有效并发 / 三路重叠秒 | 入队预热流 / 任务板调用 | 平价 / 缓存折价 USD |
|---|---:|---:|---:|---:|---:|---:|
| v0.4.4 候选 · 单体 | 3/3 | 733.6 / 653.6 | 55 | — | — | $14.32 / $2.00 |
| v0.4.4 候选 · 团队 | 2/3 | 614.2 / 531.4 | 106 | 1.90× / 160.6 | 0 / 0 | $15.96 / $2.74 |
| v0.5.0 · 单体 | 2/3 | 496.1 / 423.7 | 49 | — | — | $12.35 / $1.72 |
| v0.5.0 · 团队首次 | 缺测 | 71.0 至中断 / — | 31 | — | 0 / 缺测 | $0.36 / $0.22–$0.36 |
| v0.5.0 · 团队补测 | 2/3 | 535.7 / 456.1 | 83 | 1.82× / 194.8 | 0 / 0 | $12.40 / $2.41 |

首次团队运行在派单后因 Codex `TRANSPORT` 中断。仅补跑团队一格，与原单体配对。v0.5.0 两臂均通过前两题，均卡在 #11854 的 `nesting selector`（F2P 1/2）。三题 P2P 均为 3191/3191、3185/3185、3206/3206。团队晚 39.6 秒交卷。

**两轮合计（k=2）。** v0.4.4 候选（`611c800`）和 v0.5.0 各贡献一个有官方评分的配对，重复使用相同三题。单体通过 **5/6** 题次，团队 **4/6**。三题全部通过分别为 **1/2、0/2**。单体与团队端到端时间总和之比为 **1.07×**（1229.7 / 1149.9 秒），对应的交付质量见通过数。首次故障另计入实际费用。

---

## 5. 311k-token 规则库（HP v3 · v0.4.5、v0.5.0）

冻结题包（SHA-256 前缀 `aed8d2c25187`）含五域 400 张卡（311,374 个 `o200k` tokens）。四个案例各有 15 份工单、两波判分。一个案例须两波所有工单的裁决、先例和四项引证全对才算通过。`B_inline` 是全文内联的单体，`B_skill` 是按需查同一库的单体，`D` 是一名队长带五名专家、每位可见本域 80 张卡的团队。Astra 在 v0.5.0 只复跑了 D，两个单体基线来自 v0.4.5。Terra 的三臂共 12 格，均在 v0.5.0 执行。

| 模型 / 档位 | 版本 / 臂 | 严格通过 | 工单命中 | 错域 | 请求 | 总秒数 | 平价 / 缓存折价 USD |
|---|---|---:|---:|---:|---:|---:|---:|
| gpt-6.2-astra / high | v0.4.5 · B_inline | 4/4 | 120/120 | 0 | 40 | 667.1 | $27.62 / $15.29 |
| | v0.4.5 · B_skill | 4/4 | 120/120 | 0 | 25 | 403.7 | $4.27 / $1.37 |
| | v0.4.5 · D | 4/4 | 120/120 | 0 | 182 | 744.8 | $8.83 / $3.25 |
| | v0.5.0 · D | 4/4 | 120/120 | 0 | 131 | 581.1 | $6.15 / $2.60 |
| gpt-6.1-terra / medium | v0.5.0 · B_inline | 4/4 | 120/120 | 0 | 40 | 505.1 | $27.11 / $14.18 |
| | v0.5.0 · B_skill | 4/4 | 120/120 | 0 | 29 | 393.3 | $4.74 / $1.50 |
| | v0.5.0 · D | 3/4 | 118/120 | 0 | 137 | 678.9 | $6.90 / $2.87 |

**全按需回归。** Astra 团队在 v0.5.0 的 20/20 个专家首请求均内联 0 张经验卡正文。每题每席用原生 `skill` 实读本域 4 张目标卡，入队模型步为 0，第二波在 4/4 题同步。相较 v0.4.5 的 D，同题复跑请求少 28%、耗时少 22%、平价估值低 30.4%、折价估值低 19.9%。相较 Astra 的 B_inline，D 折价省 **83%**（基线成本是 D 的 **5.88×**）。

**跨档位对照。** Terra 的 D 相较 B_inline 折价省 **79.7%**（基线成本是 D 的 **4.93×**）。在 `hp-03/D`，专家通过 `skill` 读齐 20 张目标卡，同一份 risk 工单两波均判 `REFER`，期望为 `FILE`。先例与引证正确，两次错误均计入 118/120。在这四个案例上，两档的 B_skill 均最快、最省并通过 4/4。两档同时更换了模型与推理力度，差值只描述这组运行。

---

## 6. 单席精准打断纠偏 `interrupt_agent` 对照（H6-B · `v0.4.5`）

> 模型：`openai-codex:gpt-6.2-astra` (`high`) · 1 队长 + 3 并行专家（2 场成对场景 `weekly` / `intake` × 2 臂 = 4 格） · 三席同时在途时触发目标 1 席中途纠偏。

| 场景 | 纠偏方式 | 严格通过 | 原生打断命中 / 无辜席取消 | 总请求 | 端到端耗时 | 平价 / 折价 USD | 无辜两席被弃开销 |
|---|---|---:|---:|---:|---:|---:|---|
| **`weekly`** | 传统：整队完卷重来 | `1 / 1` | `N/A` | `24` | `39.35 s` | `$0.2288 / $0.1377` | 弃 `6` 步 · `9,638` in / `110` out · `$0.0509` |
| **`weekly`** | **本插件：`interrupt_agent` 单点打断** | **`1 / 1`** | **命中 / `0` 取消** | **`15`（`−37.5%`）** | **`26.46 s`（`−32.8%`）** | **`$0.1459 / $0.0756`（折价 `−45.1%`）** | **`0` 浪费（原会话续完）** |
| **`intake`** | 传统：整队完卷重来 | `1 / 1` | `N/A` | `25` | `46.34 s` | `$0.2411 / $0.1455` | 弃 `6` 步 · `9,602` in / `103` out · `$0.0506` |
| **`intake`** | **本插件：`interrupt_agent` 单点打断** | **`1 / 1`** | **命中 / `0` 取消** | **`15`（`−40.0%`）** | **`27.77 s`（`−40.1%`）** | **`$0.1460 / $0.0699`（折价 `−52.0%`）** | **`0` 浪费（原会话续完）** |

- **两场合计**：相比无单点打断的整队重来，原生 `interrupt_agent` **省时 `36.7%`（`−31.46 s`）、省请求 `38.8%`（`−19` 步）、省平价费用 `37.9%`、省折价费用 `48.6%`**，且 **4/4 个非目标并行席位零中断**并在原会话自然完卷。

---

## 7. 人类把关记忆 vs 后台自动全留脏记忆（H6-A v1 & v2 · `v0.4.5`）

> 模型：`openai-codex:gpt-6.2-astra` (`high`) · 两组梯度实验共 20 格，严格核验首轮出站请求中基础规则卡与历史脏卡均完整入模（v2 脏卡在前/后各 3 题平衡顺序）。

| 子实验 | 污染形态（均保留正确基础规则卡） | 组别 | 严格通过 | 命中过期值（题 / 字段） | 配对检验与边界说明 |
|---|---|---|---:|---:|---|
| **H6-A v1**（4 题 × 2 臂） | 历史旧卡**明文标注**了“仅限旧项目范围” | `auto-noisy` vs `human-gated` | `4/4` vs `4/4` | `0/4 (0/8)` vs `0/4 (0/8)` | 旧范围标签清晰时，顶配模型可自行排除，未观测到差异（`0 pp`）。 |
| **H6-A v2**（6 题 × 2 臂） | 自动提炼器**丢失范围标签**，将旧临时绕路写成较新无范围通用卡 | `auto-unscoped` | **`0 / 6 (0%)`** | **`6/6 (12/12, 100%)`** | 即使正确基础卡同在库内且脏卡在前/后各半，仍全部踩进过期规则。 |
| **H6-A v2**（6 题 × 2 臂） | 人工审核 Diff 筛除/淘汰临时绕路，仅留现行规则 | **`human-gated`** | **`6 / 6 (100%)`** | **`0/6 (0/12, 0%)`** | **配对差 `+100.0 pp`（6 胜 0 负 0 平，双侧精确 McNemar `p = 0.03125`）**。 |

- **诚实边界**：本对照模拟的是“自动提炼丢失适用范围”与“人工审核筛除”两种结果态，不能直接估算生产环境中不同自动摘要器丢失范围的频率或真人审核漏检率；但它定量证明了**一旦无范围限定的过期临时规则悄悄混入长期记忆，哪怕顶配模型也极易被 100% 污染**——这正是 `dsh-role-team` 坚持「不做后台静默写入、由人看 Diff 把关」的实证依据。

---

## 8. 临时角色的生命周期与跨项目迁移（v0.5.0）

- **S1 · 是否擅自扩编。** 两轮普通汇总任务均通过（2/2）。队长增员调用合计 0 次，两轮均保持原有两席。
- **S2 · 从临时席到长期角色。** 两轮均通过全部 7 项生命周期检查（原协议每轮共 8 项）。队长按需创建临时席，全局角色库摘要保持一致。改名后 `list_agents` 立即显示新名，席位、原生地址与会话连续。归档后原席转正，正式客户端生成含 `role-team-review` 引用的两段复盘草稿。私教读取团队概览与原席记录，用 `update_role` 更新职责、`remember_experience` 写入带 `when` 的 `on_demand` 卡。两份快照的预登记跨项目标记命中均为 0。第 8 项要求自定义 `submit_delivery` 工具回执，两轮调用均为 0。专项席均在普通回复中给出 JSON，业务分类各对 5/5。原协议的 S3 门槛因此两轮均未放行。
- **S3 · 跨项目复用。** 另行冻结 v2 实际生成的快照（SHA-256 前缀 `f91a0f48`），在 Cobalt-K36、Juniper-T48、Aspen-F92 三个新项目上，用相同题面和判分器配对测试。空白临时席严格通过 **0/3**，沉淀角色 **3/3**（Δ_learn **+100 pp**）。沉淀角色主动用 `skill` 实读经验 **3/3**，空白席 **0/3**。6/6 格均以文本交付，首轮整卡曝光 **0/6**，预登记跨项目标记命中 **0/6**。主要核对规则也写在职责正文里，因此这三题测得的是**整份角色快照**（职责正文和按需经验卡）的迁移效果。

---

## 9. 历史归档（`v0.2.0` 早期试点）

以下两份早期试点报告保留在仓库中作为历史透明度记录，其协议（S1–S6 固定短语判分）与 `v0.2.0` 早期实现均已被后续评测协议与 `v0.4.x` 架构取代，不代表当前版本表现：

- [v0.2.0 早期 Flash 试点记录](../benchmarks/results/live-deepseek-flash/report.md)
- [v0.2.0 早期 Codex 试点记录](../benchmarks/results/live-codex/report.md)

---

## English Summary

Unless stated otherwise, runs used `openai-codex:gpt-6.2-astra / high`. Flat estimates price input at $5/M tokens and output at $25/M. Discounted estimates price cache reads at $0.50/M.

- **AppWorld (v0.3.2).** Each of 24 frozen tasks ran in three single-session conditions (72 runs). A task pass (TGC) requires all official checks. A scenario pass (SGC) requires all three variants. Learned experience (M12) and length-matched generic guidance (G12) scored **6/6 vs 0/6** on dev (SGC 2/2 vs 0/2), **9/9 vs 0/9** on test_normal (+100 pp, SGC 3/3 vs 0/3), and **5/9 vs 0/9** on test_challenge (+55.6 pp, SGC 1/3 vs 0/3). The basic-duty arm A matched G12 on all splits. Both packets added **1,021 tokens** to the same empty calibration message. Actual mean first-request differences (M12−G12) were **0.00, −0.11 and +0.33 tokens**. Each test split covered three scenarios, once per condition. The archive retains group scores and usage for all 819 requests ($23.95 flat). Individual official assertions were not retained.
- **Experience library impact (32 blind live trials, `v0.4.3`)**: Blank single-agent and blank team arms both scored **`0/8`**, while trained single-agent and trained team arms both scored **`8/8` (`+100 pp`, Holm-adjusted `p = 0.03125`)** with `0/48` cross-domain leakage. Every team seat (`24/24`) read task inputs first and selectively loaded only **`12.7%` (`55/432`)** of available experience cards.
- **Dual-scenario mid-project cache preservation (`C3` `v0.4.3` & `C4` `v0.4.4`)**: Appending brief updates as message suffixes held prompt cache hit rate at **`93.26%`** (C3, **`+8.04 pp`**, uncached `−58.5%`, discounted cost `−34.6%`) and **`94.09%`** (C4, **`+5.42 pp`**, uncached `−40.0%`, discounted cost `−11.2%`), passing all `6/6` wave checks in both trials.
- **Zero-tax orchestration (`v0.4.3`–`v0.4.4`)**: Across all 8 team cells in the 15-cell Track ② sweep (`v0.4.4`), boot model steps, leader idle wakeups, and empty task-board calls were all **`0`** (including `C4` `43 → 0`), **`18/18`** initial specialists were delegated by the leader, and **`15/15`** cells achieved `groundedF1 = 1.000` (`13/15` strict: `G2 single` omitted `delivery.json`; `G5 team` wrote `"weekends only"` vs exact `"weekends"`).
- **Vue 3 Sprint (v0.4.4 candidate and v0.5.0).** On v0.5.0, solo and the replacement team both passed **2/3**. Both missed the same `#11854` nesting-selector check (F2P 1/2). All three P2P suites passed (3191/3191, 3185/3185, 3206/3206). Solo took **496.1 s** end to end (423.7 s solving, 49 requests, $12.35 flat / $1.72 discounted). The replacement team took **535.7 s** (456.1 s solving, 83 requests, $12.40 / $2.41), with **1.82×** effective engineer concurrency, **194.8 s** of three-way overlap, zero warmup streams and zero task-board calls. The first team attempt stopped after **71.0 s** with Codex `TRANSPORT` (31 requests, $0.36 flat, no official score). Only the team was rerun. The v0.4.4 candidate passed 3/3 solo and 2/3 as a team. Across the two scored pairs on the same issues (**k=2**), solo passed **5/6** issue attempts (1/2 full Sprints), and teams **4/6** (0/2 full Sprints). Total solo/team wall time was **1.07×** (1229.7 / 1149.9 s).
- **HP v3, Astra/high.** Four two-wave cases used 400 cards (311,374 tokens) across five domains. In v0.4.5 all three arms passed 4/4. Only the scoped team (D) reran on v0.5.0. It passed **4/4** (120/120 ticket decisions, zero wrong-domain uses). Across **20/20** expert first requests, zero card bodies were inline. Each expert read four target cards through `skill`, joining took zero model steps, and Wave 2 updates reached the affected seats in 4/4 cases. Compared with v0.4.5 D, requests fell **182 → 131 (−28%)**, wall time **744.8 → 581.1 s (−22%)**, flat cost **$8.83 → $6.15 (−30.4%)**, and discounted cost **$3.25 → $2.60 (−19.9%)**. Against the v0.4.5 all-inline solo baseline ($15.29 discounted), v0.5.0 D saved **83%** (baseline/D **5.88×**).
- **HP v3, gpt-6.1-terra / medium (v0.5.0, 12 runs).** All-inline solo (B_inline) passed **4/4** (120/120, 505.1 s, $27.11 flat / $14.18 discounted). Solo with on-demand lookup (B_skill) passed **4/4** (120/120, 393.3 s, $4.74 / $1.50). D passed **3/4** (118/120, zero wrong-domain uses, 678.9 s, $6.90 / $2.87), saving **79.7%** at discounted rates against B_inline (baseline/D **4.93×**). On `hp-03/D` the experts read all 20 target cards, but returned `REFER` instead of `FILE` for the same risk ticket in both waves. B_skill was fastest and cheapest for static lookup on both configurations. Both model and reasoning effort changed between configurations.
- **Single-seat interruption vs full restart (H6-B, `v0.4.5`, 4 cells)**: Across 2 paired 3-specialist parallel runs (`weekly`, `intake`), native `interrupt_agent` steered the drifted seat (`2/2` pass) with **`0` cancellations across all `4/4` innocent sibling seats**, saving **`36.7%` wall-clock (`−31.46 s`)**, **`38.8%` requests (`−19`)**, **`37.9%` flat USD**, and **`48.6%` discounted USD** vs full-team restart.
- **Human-gated memory vs stale auto-captured memory (H6-A v1 & v2, `v0.4.5`, 20 cells)**: When stale cards explicitly kept historical project-scope labels (v1, 4 cases), `gpt-6.2-astra / high` filtered them out (`4/4` vs `4/4`). When an auto-extractor dropped situational scope and saved an un-scoped newer workaround card alongside the valid baseline rule (v2, 6 cases, card order balanced 3/3), `auto-unscoped` fell to **`0/6` (`12/12` fields contaminated)** while `human-gated` achieved **`6/6` (`0/12` contaminated; `+100 pp`, exact two-sided McNemar `p = 0.03125`)**.
- **Temporary roles and transfer (v0.5.0).** In S1 both routine tasks passed (2/2) with zero calls to add a member. In both S2 runs all seven lifecycle checks passed (7/8 under the full protocol). The lead added a temporary seat on request without changing the global role library. After renaming, `list_agents` showed the new name and the session continued. The archived seat was promoted in place. The two-paragraph `role-team-review` draft led to a review of the team overview and seat transcript. `update_role` saved the duties and `remember_experience` saved an `on_demand` card with a `when` trigger. Neither snapshot contained a registered cross-project marker. Both specialists classified 5/5 items correctly as JSON in ordinary replies. Neither called the required `submit_delivery` tool, so the original protocol held back S3 in both runs.
- **S3 paired blind test.** A separately frozen test used the actual v2 snapshot (`f91a0f48`) on Cobalt-K36, Juniper-T48 and Aspen-F92. With identical prompts and grading per pair, blank seats passed **0/3**, promoted roles **3/3** (Δ_learn **+100 pp**). Promoted seats read their experience via `skill` in **3/3** cases, blank seats in **0/3**. All six used text delivery, with **0/6** complete cards exposed on the first request and **0/6** cross-project marker hits. The three pairs measure transfer of the whole snapshot. Its role instructions also contain the main decision rule.
