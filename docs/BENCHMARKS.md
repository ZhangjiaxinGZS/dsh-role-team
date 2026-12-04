# Benchmarks & Evaluation (`v0.4.3`)

[English summary below](#english-summary) · [评测协议](./EVALUATION.md) · [复现指南](../benchmarks/README.md)

本页汇总 `dsh-role-team` 在 `v0.4.3` 上已完成同口径真机核验的核心实验结果，并诚实标明每项结论的适用边界。所有实验均在隔离临时宿主与只读外部判分器下执行，零 Docker 依赖、零重试、零历史归档篡改。

---

## 1. 经验库有效性与按需读卡（32 场跨领域盲测）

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

## 2. 中途改需求：增量追加同步 vs 重写系统前缀

> 模型：`openai-codex:gpt-6.2-astra` (`high`) · 三波动态需求变更（共 8 版简报、4 版进入专家真实请求） · 独立语义裁判（DeepSeek Flash）。

![Cache Savings](assets/chart-cache-savings.svg)

| 同步策略 | 三波文件核验 | 严格通过 | 真实 KV 缓存命中率 | 未命中缓存输入 | 总请求 | 估算成本（平价 / 0.1× 折价） |
|---|---:|---|---:|---:|---:|---:|
| 传统：直接改系统提示词（前缀） | `6 / 6` | 通过 | `85.22%` | `199,253 tok` | `76` | `$6.86 / $1.69` |
| **本插件：增量追加同步（后缀）** | **`6 / 6`** | **通过** | **`93.26% (+8.04 pp)`** | **`82,683 tok (−58.5%)`** | **`69`** | **`$6.25 / $1.10 (−34.6%)`** |

- 注：当前 `v0.4.3` 已完成单次配对实测，更多双场景与多模型（含 DeepSeek）同口径复测正在按序推进并持续补充到本页。

---

## 3. `v0.4.3` 工程降本与内耗清除实测

针对真实生产团队日志暴露的 4 类典型内耗（开场入队寒暄、局部压缩重复注入简报、无建单场景空查任务板、直属成员冗余发信导致队长双唤醒），`v0.4.3` 落地了系统性收敛：

![Overhead Reduction](assets/chart-overhead-reduction.svg)

| 观测维度 | 优化前 | `v0.4.3` 实测 | 变化 |
|---|---:|---:|---:|
| 成员首次入队模型步（G5 四专家） | `11` 步 | **`0`** 步 | 零模型调用静默入队 |
| 无建单任务板空轮询（G2 / G5 / 32 格盲测 D 臂） | `20` / `24` / `19` 次 | **`0` / `0` / `0`** | **全部归零** |
| 专家给队长冗余发信（32 格盲测 D 臂） | `27` 次 | **`11`** 次 | **`−59.3%`**（提交后多余唤醒 `3 → 0`） |
| 32 格盲测总请求 / 总费用（平价 / 0.1× 折价） | `865` / `$25.52` / `$9.84` | **`701` / `$19.00` / `$7.15`** | **请求 `−19.0%` · 费用 `−25.6% / −27.4%`** |
| 32 格盲测团队臂总求解耗时 | `1001.4 s` | **`624.7 s`** | **`−37.6%`** |
| G2 团队复测（请求 / 耗时 / 平价费用） | `50` / `204.7 s` / `$2.54` | **`36` / `128.5 s` / `$1.76`** | **请求 `−28%` · 耗时 `−37.2%` · 费用 `−30.8%`** |

- 注：32 格盲测新旧轮对比同时包含 `v0.4.3` 插件优化与四臂公用计算工具说明修正，总体降本增速为二者共同作用。

---

## 4. 历史归档（`v0.2.0` 早期试点）

以下两份早期试点报告保留在仓库中作为历史透明度记录，其协议（S1–S6 固定短语判分）与 `v0.2.0` 早期实现均已被后续评测协议与 `v0.4.x` 架构取代，不代表 `v0.4.3` 表现：

- [v0.2.0 早期 Flash 试点记录](../benchmarks/results/live-deepseek-flash/report.md)
- [v0.2.0 早期 Codex 试点记录](../benchmarks/results/live-codex/report.md)

---

## English Summary

- **Experience library impact (32 blind live trials on `v0.4.3`)**: Blank single-agent and blank team arms both scored **`0/8`**, while trained single-agent and trained team arms both scored **`8/8` (`+100 pp`, Holm-adjusted `p = 0.03125`)** with `0/48` cross-domain leakage. Every team seat (`24/24`) read task inputs first and selectively loaded only **`12.7%` (`55/432`)** of available experience cards.
- **Mid-project revision cache preservation (`v0.4.3`)**: Appending brief updates as message suffixes kept prompt cache hit rate at **`93.26%`** vs **`85.22%`** when mutating system prefixes (**`+8.04 pp`**), cutting uncached input by **`58.5%`** and cache-discounted cost by **`34.6%`** while passing all `6/6` wave checks.
- **`v0.4.3` orchestration overhead reduction**: Eliminated boot-ack calls (`11 → 0`), empty task-board polls (`20–24 → 0`), and post-submit stray wakeups (`3 → 0`), reducing redundant `send_message(lead)` calls by **`59.3%`** and team solve wall time across the 8-case suite by **`37.6%`**.
- **Honest scope**: On self-contained tasks where a single trained role fits comfortably in one context window, a single role is faster and cheaper. Multi-role teams shine when you need role/context isolation, independent domain sign-offs, mid-project shared requirement updates, or parallel execution.
