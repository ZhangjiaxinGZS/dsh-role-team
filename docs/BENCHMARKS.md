# Benchmarks & Evaluation (`v0.4.3` – `v0.4.4`)

[English summary below](#english-summary) · [评测协议](./EVALUATION.md) · [复现指南](../benchmarks/README.md)

本页汇总 `dsh-role-team` 在 `v0.4.3` 与 `v0.4.4` 上已完成同口径真机核验的全量 Codex 实验结果，并诚实标明每项结论的适用边界与失败细节。所有实验均在隔离临时宿主与只读外部判分器下执行，零 Docker 依赖、零重试、零历史归档篡改。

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

## 5. 历史归档（`v0.2.0` 早期试点）

以下两份早期试点报告保留在仓库中作为历史透明度记录，其协议（S1–S6 固定短语判分）与 `v0.2.0` 早期实现均已被后续评测协议与 `v0.4.x` 架构取代，不代表当前版本表现：

- [v0.2.0 早期 Flash 试点记录](../benchmarks/results/live-deepseek-flash/report.md)
- [v0.2.0 早期 Codex 试点记录](../benchmarks/results/live-codex/report.md)

---

## English Summary

- **Experience library impact (32 blind live trials, `v0.4.3`)**: Blank single-agent and blank team arms both scored **`0/8`**, while trained single-agent and trained team arms both scored **`8/8` (`+100 pp`, Holm-adjusted `p = 0.03125`)** with `0/48` cross-domain leakage. Every team seat (`24/24`) read task inputs first and selectively loaded only **`12.7%` (`55/432`)** of available experience cards.
- **Dual-scenario mid-project cache preservation (`C3` `v0.4.3` & `C4` `v0.4.4`)**: Appending brief updates as message suffixes held prompt cache hit rate at **`93.26%`** (C3, **`+8.04 pp`**, uncached `−58.5%`, discounted cost `−34.6%`) and **`94.09%`** (C4, **`+5.42 pp`**, uncached `−40.0%`, discounted cost `−11.2%`), passing all `6/6` wave checks in both trials.
- **Zero-tax orchestration (`v0.4.3`–`v0.4.4`)**: Across all 8 team cells in the 15-cell Track ② sweep (`v0.4.4`), boot model steps, leader idle wakeups, and empty task-board calls were all **`0`** (including `C4` `43 → 0`), **`18/18`** initial specialists were delegated by the leader, and **`15/15`** cells achieved `groundedF1 = 1.000` (`13/15` strict: `G2 single` omitted `delivery.json`; `G5 team` wrote `"weekends only"` vs exact `"weekends"`).
- **Vue 3 open-source 3-issue parallel sprint (`v0.4.4`)**: Team finished **`119.4 s` faster** (`614.2 s` vs `733.6 s`, `1.19×` e2e / `1.23×` solve; `1.90×` engineer effective concurrency, `160.6 s` 3-way overlap; pre-boot streams `3 → 0`, task-board calls `39 → 0`; weighted cost ratio `1.35×`, discounted `$2.74` vs `$2.00`), with an honest quality caveat: single passed **`3/3`** while team passed **`2/3`** (`#11854` nesting selector `1/2`, P2P `3206/3206`).
