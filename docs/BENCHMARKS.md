# Benchmarks & Evaluation (`v0.4.3` – `v0.4.5`)

[English summary below](#english-summary) · [评测协议](./EVALUATION.md) · [复现指南](../benchmarks/README.md)

本页汇总 `dsh-role-team` 在 `v0.4.3` 至 `v0.4.5` 上已完成同口径真机核验的全量 Codex（`openai-codex:gpt-6.2-astra / high`）实验结果，并诚实标明每项结论的适用边界、打平记录与失败细节。所有实验均在隔离临时宿主与只读外部判分器下执行，零 Docker 依赖、零重试、零历史归档篡改。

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

## 4. 开源真实仓三 Issue 并发 Sprint（Vue 3 · `v0.4.4`）

> 仓库：Vue 3 (`vuejs/core`) 3 个独立真实 Issue（`#11761`, `#11694`, `#11854`）同仓并发求解 · 单体 Agent vs 1 队长 + 3 工程师团队 · 离线 base/gold 6 组全数校准（base F2P `0/6`，gold `6/6`，P2P 全过）。

| 指标 | 单体 Agent | `v0.4.4` 团队（1 队长 + 3 工程师） | 对比与说明 |
|---|---:|---:|---|
| 端到端耗时 / 求解耗时 | `733.6 s` / `653.6 s` | **`614.2 s` / `531.4 s`** | 团队快 `119.4 s`（**`1.19×` / `1.23×`**） |
| 工程师有效并发 / 峰值并发 | `1.00×` / `1` | **`1.90×` / `3`**（含队长 `2.23×` / `4`） | 三工程师同时推理重叠 **`160.6 s`** |
| 开考前预热流 / 任务板调用（查询） | — | **`0` / `0 (0)`** | 旧版为 `3` 流 / `39` 次调用（`20` 次查询） |
| 三个 Issue 通过情况 | **`3 / 3`** | **`2 / 3`** | `#11761` 与 `#11694` 双臂全过；`#11854` 团队 `1/2`（`nesting selector` 未过），双臂 P2P 均 `3206/3206` |
| 总费用（平价 / 0.1× 缓存折价） | `$14.32` / `$2.00` | `$15.96` / `$2.74` | 加权用量比 `1.35×`（较旧版 `1.40×` 改善） |

- **诚实边界**：团队臂在本轮实现了 `1.19×–1.23×` 耗时提速并将流程内耗清零（`39 → 0` 次任务板调用、`3 → 0` 次开场流），但在 `#11854` 的一个边缘 CSS 嵌套选择器测试上少过 1 项，因此速度提升不能直接等同于等质交付。

---

## 5. 超大规模 311k 规则库 Formal 盲测（HP v3 · `v0.4.5`）

> 模型：`openai-codex:gpt-6.2-astra` (`high`) · 5 域 400 张规则卡（`311,374` 实测 `o200k` tokens，字节级等价 `B_inline === B_skill === ⋃ D`） · 4 道独立预封存 Formal 盲测题（`hp-01`–`hp-04`，封存 SHA `aed8d2c25187`）× 3 臂 = 12 格（每题两波共 30 份工单，含 Wave 2 中途翻转）。

| 臂 | 严格通过 | 工单命中 | 错域 | 合计请求 | 合计耗时 | 平价 USD | 缓存折价 USD | `D` 相对对比 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| **`B_inline`**（311k 全塞单体） | `4 / 4` | `120 / 120` | `0 / 120` | `40` | `667.1 s` | `$27.62` | `$15.29` | **`D` 平价省 `68%`（`0.32×`）、折价省 `79%`（`0.21×`，便宜 `4.71×`）**；墙钟 `1.12×` |
| **`D`**（`dsh-role-team v0.4.5` 1+5 团队） | `4 / 4` | `120 / 120` | `0 / 120` | `182` | `744.8 s` | **`$8.83`** | **`$3.25`** | 4/4 全部 `0` 入队步、每席严格 `80` 卡 / `0` 外域、Wave 2 简报全部同步 |
| **`B_skill`**（单体 + 400 卡按需 `skill`） | `4 / 4` | `120 / 120` | `0 / 120` | **`25`** | **`403.7 s`** | **`$4.27`** | **`$1.37`** | 顶配长窗模型下静态读卡最快最省（`D` 平价 `2.07×`、折价 `2.38×`、墙钟 `1.85×`） |

- **核心结论与边界**：当跨领域规则库膨胀到 30 万+ tokens 量级时，**相比把全量规则直接塞进单一上下文（`B_inline`），分域隔离团队 `D` 将实际折价成本压低 `79%`（便宜 `4.71×`）**且全程 `0` 外域泄露；但诚实标明：在 `gpt-6.2-astra / high` 这类顶配推理模型上，如果任务本质是静态查卡裁决，单体配合按需 `skill`（`B_skill`）每题仅需 6–7 步加载 20/400 卡，仍是最快最省的选择。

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

## 8. 历史归档（`v0.2.0` 早期试点）

以下两份早期试点报告保留在仓库中作为历史透明度记录，其协议（S1–S6 固定短语判分）与 `v0.2.0` 早期实现均已被后续评测协议与 `v0.4.x` 架构取代，不代表当前版本表现：

- [v0.2.0 早期 Flash 试点记录](../benchmarks/results/live-deepseek-flash/report.md)
- [v0.2.0 早期 Codex 试点记录](../benchmarks/results/live-codex/report.md)

---

## English Summary

- **Experience library impact (32 blind live trials, `v0.4.3`)**: Blank single-agent and blank team arms both scored **`0/8`**, while trained single-agent and trained team arms both scored **`8/8` (`+100 pp`, Holm-adjusted `p = 0.03125`)** with `0/48` cross-domain leakage. Every team seat (`24/24`) read task inputs first and selectively loaded only **`12.7%` (`55/432`)** of available experience cards.
- **Dual-scenario mid-project cache preservation (`C3` `v0.4.3` & `C4` `v0.4.4`)**: Appending brief updates as message suffixes held prompt cache hit rate at **`93.26%`** (C3, **`+8.04 pp`**, uncached `−58.5%`, discounted cost `−34.6%`) and **`94.09%`** (C4, **`+5.42 pp`**, uncached `−40.0%`, discounted cost `−11.2%`), passing all `6/6` wave checks in both trials.
- **Zero-tax orchestration (`v0.4.3`–`v0.4.4`)**: Across all 8 team cells in the 15-cell Track ② sweep (`v0.4.4`), boot model steps, leader idle wakeups, and empty task-board calls were all **`0`** (including `C4` `43 → 0`), **`18/18`** initial specialists were delegated by the leader, and **`15/15`** cells achieved `groundedF1 = 1.000` (`13/15` strict: `G2 single` omitted `delivery.json`; `G5 team` wrote `"weekends only"` vs exact `"weekends"`).
- **Vue 3 open-source 3-issue parallel sprint (`v0.4.4`)**: Team finished **`119.4 s` faster** (`614.2 s` vs `733.6 s`, `1.19×` e2e / `1.23×` solve; `1.90×` engineer effective concurrency, `160.6 s` 3-way overlap; pre-boot streams `3 → 0`, task-board calls `39 → 0`; weighted cost ratio `1.35×`, discounted `$2.74` vs `$2.00`), with an honest quality caveat: single passed **`3/3`** while team passed **`2/3`** (`#11854` nesting selector `1/2`, P2P `3206/3206`).
- **311k-token large-library formal holdout (HP v3, `v0.4.5`, 12 cells)**: Across 4 pre-sealed unseen cases (`hp-01`–`hp-04`, 400 cards / `311,374` `o200k` tokens, 120 tickets), all 3 arms scored `4/4` (`120/120`, `0` cross-domain leaks). Scoped team `D` cut flat cost by **`68%` (`0.32×`)** and discounted cost by **`79%` (`0.21×`, `4.71×` cheaper: `$3.25` vs `$15.29`)** vs cramming all cards inline (`B_inline`), with `0` boot steps, `80` scoped cards / `0` leaks per seat, and `4/4` Wave 2 brief sync. Honest boundary: on static lookup with `gpt-6.2-astra / high`, single-agent on-demand `B_skill` remained fastest (`403.7 s` vs `744.8 s`) and cheapest (`$1.37` vs `$3.25`).
- **Single-seat interruption vs full restart (H6-B, `v0.4.5`, 4 cells)**: Across 2 paired 3-specialist parallel runs (`weekly`, `intake`), native `interrupt_agent` steered the drifted seat (`2/2` pass) with **`0` cancellations across all `4/4` innocent sibling seats**, saving **`36.7%` wall-clock (`−31.46 s`)**, **`38.8%` requests (`−19`)**, **`37.9%` flat USD**, and **`48.6%` discounted USD** vs full-team restart.
- **Human-gated memory vs stale auto-captured memory (H6-A v1 & v2, `v0.4.5`, 20 cells)**: When stale cards explicitly kept historical project-scope labels (v1, 4 cases), `gpt-6.2-astra / high` filtered them out (`4/4` vs `4/4`). When an auto-extractor dropped situational scope and saved an un-scoped newer workaround card alongside the valid baseline rule (v2, 6 cases, card order balanced 3/3), `auto-unscoped` fell to **`0/6` (`12/12` fields contaminated)** while `human-gated` achieved **`6/6` (`0/12` contaminated; `+100 pp`, exact two-sided McNemar `p = 0.03125`)**.
