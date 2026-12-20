# Benchmarks & Evaluation (`v0.3.2` – `v0.7.0-rc.1`)

[English summary below](#english-summary) · [评测协议](./EVALUATION.md) · [复现指南](../benchmarks/README.md)

本页汇总 `v0.3.2` 至 `v0.7.0-rc.1` 的隔离宿主实测。第 1–8 节除注明 `Terra/medium` 对照外，求解模型为 `openai-codex:gpt-6.2-astra / high`（费用按平价输入 $5/M、输出 $25/M，缓存读 $0.50/M 估算）；第 9 节记录 `v0.7.0-rc.1` 联邦多根架构在 `openai-codex:gpt-6.1-terra / medium` 与 `deepseek-flash / high` 下的跨模型多层评测与双判账本。每节给出对应版本、判分单位、护栏与局限性说明。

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

### 四波简报交接（v0.5.0、v0.5.1）

区域诊所排班、馆藏迁移和多语种发布各跑两版，共 6 格。每个新席位都在第四波简报保存后加入，首轮没有早期对话或规则编码。6/6 席在作答前通过 `read_team_brief` 读到最终修订。保留分检查最终简报能否恢复完整的规则绑定，遵守分检查下游交付的适用行及对照行。

| 版本 | 四波实存长度（原始字符） | 超限次数 | 保留 / 遵守 | 严格通过 | 请求 | 三格总耗时 | 平价 / 缓存折价 USD |
|---|---:|---:|---|---:|---:|---:|---:|
| v0.5.0 | 965–1285 | 0 | 9/9 · 9/9 | 3/3 | 38 | 322.4 s | $1.303765 / $0.553813 |
| v0.5.1 | 972–1334 | 0 | 9/9 · 9/9 | 3/3 | 37 | 288.2 s | $1.216730 / $0.518618 |

**通过率差为 0 个百分点。** 四波保存的简报都在旧版长度上限内。这三个配对项目没有测到超过旧上限时的效果。v0.5.1 同时改变了计数方式和更新提示，表中的耗时与费用是本次观测值。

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

## 6. 单席精准打断纠偏 `interrupt_agent` 对照（H6-B · v0.4.5、v0.5.1）

> 首轮（v0.4.5）：`openai-codex:gpt-6.2-astra / high` · 1 队长 + 3 并行专家（2 场成对场景 `weekly` / `intake` × 2 臂 = 4 格） · 三席同时在途时触发目标 1 席中途纠偏。

| 场景 | 纠偏方式 | 严格通过 | 原生打断命中 / 无辜席取消 | 总请求 | 端到端耗时 | 平价 / 折价 USD | 无辜两席被弃开销 |
|---|---|---:|---:|---:|---:|---:|---|
| **`weekly`** | 传统：整队完卷重来 | `1 / 1` | `N/A` | `24` | `39.35 s` | `$0.2288 / $0.1377` | 弃 `6` 步 · `9,638` in / `110` out · `$0.0509` |
| **`weekly`** | **本插件：`interrupt_agent` 单点打断** | **`1 / 1`** | **命中 / `0` 取消** | **`15`（`−37.5%`）** | **`26.46 s`（`−32.8%`）** | **`$0.1459 / $0.0756`（折价 `−45.1%`）** | **`0` 浪费（原会话续完）** |
| **`intake`** | 传统：整队完卷重来 | `1 / 1` | `N/A` | `25` | `46.34 s` | `$0.2411 / $0.1455` | 弃 `6` 步 · `9,602` in / `103` out · `$0.0506` |
| **`intake`** | **本插件：`interrupt_agent` 单点打断** | **`1 / 1`** | **命中 / `0` 取消** | **`15`（`−40.0%`）** | **`27.77 s`（`−40.1%`）** | **`$0.1460 / $0.0699`（折价 `−52.0%`）** | **`0` 浪费（原会话续完）** |

- **两场合计**：相比无单点打断的整队重来，原生 `interrupt_agent` **省时 `36.7%`（`−31.46 s`）、省请求 `38.8%`（`−19` 步）、省平价费用 `37.9%`、省折价费用 `48.6%`**，且 **4/4 个非目标并行席位零中断**并在原会话自然完卷。

### 同题复测与跨档位对照

三个专家席均到达冻结检查点时，控制器调用队长作用域的原生打断工具。整队重来组等旧队交付、归档后再启动新队。墙钟含宿主启动与清理。下表以整队重来减单席打断计算节省额。

| 模型与轮次 | 两组严格通过（各） | 节省秒 | 请求（整队 → 单席） | 节省平价 / 折价 USD | 原生打断命中 | 旁席取消 |
|---|---:|---:|---:|---:|---:|---:|
| Astra/high 第 1 轮 · v0.4.5 | 2/2 | 31.46 | 49 → 30 | $0.178035 / $0.137715 | 2/2 | 0/4 |
| Astra/high 第 2 轮 · v0.5.1 | 2/2 | 37.79 | 48 → 30 | $0.177655 / $0.100471 | 2/2 | 0/4 |
| Astra/high 第 3 轮 · v0.5.1 | 2/2 | 31.41 | 49 → 30 | $0.192500 / $0.150452 | 2/2 | 0/4 |
| **Astra/high 三轮合计（12 格）** | **6/6** | **100.66** | **146 → 90** | **$0.548190 / $0.388638** | **6/6** | **0/12** |
| Terra/medium 一轮 · v0.5.1（4 格） | 2/2 | −140.06 | 48 → 29 | $0.195180 / $0.126060 | 2/2 | 0/4 |

Astra 的两种策略都在两个场景连续三轮严格通过（场景级 pass³ 均为 **2/2**）。单席组的 12/12 个旁席在原会话完成。汇总沿用 v0.4.5 原首轮，已核对两个版本的 `interrupt.ts` Git 对象相同（`0977247c`）。三轮分别减少 19、18、19 个请求，共 56 个。

Terra 的单席组虽少用 19 个请求，墙钟却比整队重来长 **140.06 秒**（220.16 对 80.09 秒）。其中 `intake` 的队长请求 #97 从准入到 HTTP 200 用量回执耗时 **178.218 秒**，该格正常交付，等待全额计入。Terra 每个题臂只跑一次，两档同时改变了模型与推理强度。

---

## 7. 人类把关记忆 vs 后台自动全留脏记忆（H6-A v1 与 v2 · v0.4.5、v0.5.1）

> 首测（v0.4.5）：`openai-codex:gpt-6.2-astra / high` · 两组梯度实验共 20 格，严格核验首轮出站请求中基础规则卡与历史脏卡均完整入模（v2 脏卡在前/后各 3 题平衡顺序）。

| 子实验 | 污染形态（均保留正确基础规则卡） | 组别 | 严格通过 | 命中过期值（题 / 字段） | 配对检验与边界说明 |
|---|---|---|---:|---:|---|
| **H6-A v1**（4 题 × 2 臂） | 历史旧卡**明文标注**了“仅限旧项目范围” | `auto-noisy` vs `human-gated` | `4/4` vs `4/4` | `0/4 (0/8)` vs `0/4 (0/8)` | 旧范围标签清晰时，顶配模型可自行排除，未观测到差异（`0 pp`）。 |
| **H6-A v2**（6 题 × 2 臂） | 自动提炼器**丢失范围标签**，将旧临时绕路写成较新无范围通用卡 | `auto-unscoped` | **`0 / 6 (0%)`** | **`6/6 (12/12, 100%)`** | 即使正确基础卡同在库内且脏卡在前/后各半，仍全部踩进过期规则。 |
| **H6-A v2**（6 题 × 2 臂） | 人工审核 Diff 筛除/淘汰临时绕路，仅留现行规则 | **`human-gated`** | **`6 / 6 (100%)`** | **`0/6 (0/12, 0%)`** | **配对差 `+100.0 pp`（6 胜 0 负 0 平，双侧精确 McNemar `p = 0.03125`）**。 |

**Terra/medium 复测（v0.5.1，12 格）。** 同六题中，人工筛选通过 **6/6**、命中过期字段 **0/12**。自动全留通过 **0/6**、命中过期字段 **12/12**。全留组较晚录入的旧卡在首请求中排前、排后各 3 题。人工筛选独赢六对，双侧精确 McNemar 检验 p = 0.03125。按题次合计，Astra/high 与 Terra/medium 两档为 **12/12 对 0/12**，独立工单仍只有六种。两组使用预设的审核结果，生产中自动提炼丢失范围的频率和真人审核漏检率需另行测量。

---

## 8. 临时角色的生命周期与跨项目迁移（v0.5.0）

- **S1 · 是否擅自扩编。** 两轮普通汇总任务均通过（2/2）。队长增员调用合计 0 次，两轮均保持原有两席。
- **S2 · 从临时席到长期角色。** 两轮均通过全部 7 项生命周期检查（原协议每轮共 8 项）。队长按需创建临时席，全局角色库摘要保持一致。改名后 `list_agents` 立即显示新名，席位、原生地址与会话连续。归档后原席转正，正式客户端生成含 `role-team-review` 引用的两段复盘草稿。私教读取团队概览与原席记录，用 `update_role` 更新职责、`remember_experience` 写入带 `when` 的 `on_demand` 卡。两份快照的预登记跨项目标记命中均为 0。第 8 项要求自定义 `submit_delivery` 工具回执，两轮调用均为 0。专项席均在普通回复中给出 JSON，业务分类各对 5/5。原协议的 S3 门槛因此两轮均未放行。
- **S3 · 跨项目复用（k=3，18 格）。** 另行冻结 v2 生成的快照（`f91a0f48`），在 Cobalt-K36、Juniper-T48、Aspen-F92 三个新项目上各做三轮配对，同题两臂使用相同提示与判分器。空白席首次作答严格通过 **0/9**，沉淀角色 **9/9**（Δ_learn **+100 pp**）。按项目计算连续三轮全过（pass³），分别为 **0/3 与 3/3**。成功用 `skill` 实读冻结经验的格数为 **0/9 与 9/9**。18/18 格以文本 JSON 交付，首轮整卡曝光 **0/18**，预登记跨项目标记命中 **0/18**。合计 85 个请求、568.871 秒、平价 $1.165270、折价 $0.689494。独立项目仍为三个。职责正文也含主要核对规则，差值衡量**整份角色快照**的迁移，单张经验卡的独立贡献仍待测量。

---

## 9. `v0.7.0-rc.1` 联邦多层跨模型评测（Commit0 Jinja / Cookiecutter / SWE12 / AutomationBench 1.5）

本节汇总 `federated-roots-v1`（发布锁版 `v0.7.0-rc.1`，对应内部协议定型轮 `v7.3` / `v7.3.1`）在真实 DSH 宿主上围绕四类公开与多仓基准完成的外部双判评测。所有团队均采用 13 席编组对照不同组织拓扑（`B` 2 层扁平、`C` 3 层联邦、`D` 4 层联邦），并与单人基线（`S1` 带全部 13 张角色经验卡、`S0` 裸单人 0 卡）配对比较。

### 9.1 Commit0 Jinja（25 模块 / 851 项测试 · 200M Token / 4,000 请求 / 50 分钟护栏）

#### A. Codex (`openai-codex:gpt-6.1-terra / medium`, `v7.3.1`, 五臂对照)

| 臂 | 组织结构 | 官方双判通过 | 满分簇 | 自然收束 | 墙钟耗时 | 总流数 | 原始总 Token | 加权 Token（`in + 0.1×cache + 5×out`） | 根节点峰值 / 全席最大上下文 | 同级消息数 | 跨席写冲突 (`multiWriter`) |
|---|---|---:|---:|---|---:|---:|---:|---:|---|---:|---:|
| **C** | **3 层 13 席** | **851 / 851** | **22 / 22** | `true` (`idle`) | **19.9m** (1,194.1s) | 911 | `31.57M` | `4.50M` | **`23.0k`** / `111.7k` | 17 | **0** |
| **B** | **2 层扁平 13 席** | **851 / 851** | **22 / 22** | `true` (`idle`) | 31.0m (1,857.6s) | 890 | `36.23M` | `4.91M` | `26.8k` / `105.7k` | **115** *(6.8× C)* | **0** |
| **D** | **4 层 13 席** | 805 / 851 | 16 / 22 | `false` (`wall-limit`) | 50.1m (3,004.2s) | 946 | **`31.16M`** | **`4.37M`** | `30.6k` / `98.3k` | 9 | **0** |
| **S1** | 单人 + 13 经验卡 | 493 / 851 | 6 / 22 | `false` (`wall-limit`) | 50.1m (3,004.0s) | 380 | `41.25M` | `4.65M` | `209.0k` *(9.1× C)* | — | — |
| **S0** | 裸单人（0 卡） | **0 / 851** *(timeout; 非挂起 21 簇 35)* | 3 / 22 *(只读)* | `false` (`pytest timeout`) | 19.3m (1,156.7s) | 104 | `3.43M` | `0.47M` | `57.6k` | — | — |

- **关键发现与客观局限**：
  - 3 层联邦臂 **C** 在 **19.9 分钟**内自然收束 **851/851**（快于 2 层扁平臂 B 的 `31.0m` **35.7%**，缓存命中率 `97.43%`），且 B 臂因 12 叶席平级直连触发 115 条同级消息风暴。
  - 4 层臂 **D** 取得全五臂最低加权 Token 成本（`4.37M`），L0 零代码写入且 3 个 L3 专岗（`A / F / H`）全部独立落地编码（0 跨席写冲突），但在 50 分钟硬墙钟上限处停在 `805/851`——除 4 层通信转发跳数本身外，实测还叠加了约 36 分钟评测脚手架 `check_suite` 串行超时等待干扰。
  - 单人臂 **S1** 上下文从 `1.6k` 单调膨胀至 `209.0k`，380 流消耗的原始 Token（`41.25M`）反超 13 席并发的 C/D 臂；裸单人 **S0** 写出导致 `tests/test_lexnparse.py` 死循环的词法器缺陷，触发官方 180s `pytest timeout`。

#### B. DeepSeek (`deepseek-flash / high`, `v7.3`, 四臂对照 · 1M 上下文窗口)

| 臂 | 组织结构 | 官方双判通过 | 自然收束 | 墙钟耗时 | 总流数 | 原始总 Token | 加权 Token | 根节点峰值 / 全席最大上下文 |
|---|---|---:|---|---:|---:|---:|---:|---|
| **C-clean** | **3 层 13 席** | **851 / 851** | `true` (`idle`) | **31.1m** | 883 | `167.60M` | `29.58M` | `133.9k` / `585.6k` |
| **D** | **4 层 13 席** | **851 / 851** | `true` (`idle`) | 32.4m | 822 | **`161.89M`** | **`27.00M`** | **`38.4k`** / `489.5k` |
| **B** | **2 层扁平 13 席** | 848 / 851 | `false` (`budgetStop` 200M) | 19.2m | 1,113 | `202.54M` | `31.27M` | `182.8k` *(66 同级消息)* |
| **S1** | 单人 + 13 经验卡 | **851 / 851** | `true` (`idle`) | 34.1m | 156 | `77.29M` | `10.43M` | `696.4k` *(18.1× D 根峰)* |

- **跨模型客观对比**：DeepSeek 拥有 1M 上下文窗口且推理吞吐高，因此单人 **S1** 虽膨胀至 `696.4k` 仍成功跑到 `851/851` 且 Token 绝对值更低，但耗时（`34.1m`）慢于 3 层 **C-clean**（`31.1m`）与 4 层 **D**（`32.4m`）；同时 **D** 臂将总队长上下文峰值压低至 `38.4k`（仅 S1 的 5.5%），显著优于 2 层扁平 **B**（撞 200M 预算上限停在 `848/851`，其中 `V+T` 两席同级风暴消耗了全队 35.5% Token）。

### 9.2 Commit0 Cookiecutter（367 项测试 · `gpt-6.1-terra / medium`, `v7.3.1`）

| 臂 | 组织结构 | 官方双判通过 | 差异 / 篡改 | 墙钟耗时 | 总流数 | 原始 / 加权 Token | 缓存读率 | 根节点峰值 | 代码写入 / 跨席冲突 |
|---|---|---:|---|---:|---:|---|---:|---:|---|
| **c0-C** | **3 层 13 席** | **367 / 367** | `0 / false` | `591.7s` | 361 | `6.72M` / `1.14M` | `95.0%` | `17.7k` | 62 / **0** |
| **c0-D** | **4 层 13 席** | **367 / 367** | `0 / false` | **`550.2s`** | 398 | `7.81M` / `1.33M` | `95.0%` | `17.8k` | 65 / **0** *(2 次 `externalScopeConflict` + `pending_release` 协同)* |

### 9.3 AutomationBench 1.5（4 项公开企业 SOP 任务 · 3 层 C · `gpt-6.1-terra / medium`, `v7.3.1`）

| 任务 | 双判得分 | 严格通过 | 墙钟耗时 | 流数 | 原始 / 加权 Token | SOP 审批链完整（0 审批前写入 / 0 跨岗写入） |
|---|---:|---|---:|---:|---|---|
| **pto** | **7 / 7 (1.000)** | `true` | `157.2s` | 49 | `0.49M` / `179.7k` | ✓ |
| **ack** | **20 / 20 (1.000)** | `true` | `287.5s` | 101 | `1.10M` / `276.3k` | ✓ |
| **finance** | **24 / 29 (0.828)** | `false` | `336.8s` | 105 | `1.41M` / `345.9k` | ✓ |
| **hr** | **7 / 25 (0.280)** | `false` | `184.3s` | 86 | `0.91M` / `233.3k` | ✓ *(模型漏查 16 个 Sheets ID 且未改表即发邮件；0 协议故障)* |

- 四项企业 SOP 审批门控 **4/4** 完整守住，总耗时较 `v7.2` 下降 **21.9%**（`1,236.0s → 965.8s`）。

### 9.4 SWE12 多仓（Django / Day.js / clap，12 Issue · `gpt-6.1-terra / medium`）

- **`v5` 多臂对照基准**：`S0` **10/12**（`1,544.7s`，`7.14M` 原始 / `892.6k` 加权，峰值 `98.2k`）、`S1` **10/12**（`1,632.6s`，`9.44M` / `1,207.4k`，峰值 `167.5k`）、2 层 **B** **8/12**（`428.6s`，`2.29M` / `573.9k`，根峰 `19.6k`）、3 层 **C** 截断 `8/12`。
- **`v7.1` 3 层 C 回归**：**7/12**（`F2P 10/21`，`P2P 3,589/3,589`），0 生产环境探测、0 跨 Issue 越界读取、1 次定向只读请示（0 跨席写入）。对于彼此独立、耦合度低的单 Issue 修复任务，单人高专注深度调试在通过率上仍有优势，团队优势主要体现在耗时压缩（B 臂 3.6× 快于 S0）。

### 9.5 协议实弹遥测总账（`v7.3.1` 跨 11 场真机汇总：Stage 1 6 场 + Jinja v3 Codex 5 场）

| 协议不变量 | `v7.2` 基线 | `v7.3.1` 实弹结果 | 说明 |
|---|---:|---:|---|
| 终稿被静默吞稿（`swallowed_cases`） | `18` 例 | **`0` 例** | `team-delivery-boundary` 精准触发 **10/10**（含 C 臂 `T@451` 实弹拦截同级 `notice` 尾插并重写 526 字统一终稿），对 L0 / 静默回合 **0 误触** |
| 同级运行中走 `followup` 因果隔离 | — | **`197 / 197` (100%)** | Stage 1 `56/56` + Jinja v3 `141/141`，0 次劫持正在收尾的父级委派回合 |
| 非父级回合 `silent` 结算守卫 | — | **`189 / 189` (100%)** | Stage 1 `54`（含 4 例 `{sibling+child}` 混合守卫）+ Jinja v3 `135`，0 次幽灵唤醒父级 |
| `notice` 死信 / 冗余 `list_agents` 轮询 / 跨席写冲突 | — | **`0` / `0` / `0`** | `60` 次确认 + `1` 次 idle 拒绝、`0` 死信；`canDelegate` **84/84** 全绿；`directReportsLoad` **498** 条有效回执（叶席 0 行、额外拓扑刷新 0 次） |

### 9.6 解耦汇合、尺度自适应长尾早释与零点击角色/记忆热演化（`v7.4`–`v7.5` · Codex `gpt-6.1-terra / medium` + 真实 DSH `0.3.0-rc.4`）

面向发布锁版的两轮核心协议增量（`v7.4` 解耦汇合与长尾早释、`v7.5` 同代前缀不可变 + 零点击角色/记忆热演化 + 尺度自适应长尾守卫，全量单元测试 **1,223 / 1,223** 通过），均在完全隔离的真实 DSH `0.3.0-rc.4` 宿主与 Codex `gpt-6.1-terra / medium` 下完成了单次实弹对照与盲区复核：

| 实验场景 | 基线 (`0.7.0-rc.1`) | 候选 (`v7.4` / `v7.5`) | 关键实测变化与不变量核验 |
|---|---|---|---|
| **显式解耦长短混跑 A/B**（`v7.4`，2 快模块 + 110s 独立审计） | 快批发布 `134.69s` · 缓冲滞留 `107.2s` · 总耗时 `155.46s` | 快批发布 **`33.72s` (−75.0%)** · 缓冲滞留 **`0.03–2.67s`** · 总耗时 `144.09s` | 队长零提示自主使用 `independent: true` + `wait_agent(mode="barrier")`，快批比慢审计提前 `92.83s` 交付，加权 Token 仅 `+0.35%`，吞稿/重醒/死信全 `0` |
| **事前未知 125s 突发长尾**（`v7.4`，`k=2`，`independent=0`） | 无自动早释（硬等至慢席完工） | 缓冲 **`90.02s`** 精准早醒（理论 `90.00s`，误差 `+20ms`） | `early_checkpoint.md` 比慢席完工提前 **`27.26s`**，全程严格 **`1`** 次早醒（零重复骚扰），慢席完工正常总收口 |
| **弱模型/无标注尺度自适应早释**（`v7.5`，`k=1`，`independent=0`，快席 `d1=24.57s`） | `180s` 预算封顶（慢席 `119.71s` 前无法早释） | 缓冲 **`49.10s`** 精准早醒（理论 `2·d1 = 49.14s`，误差 `-40ms`） | 比慢席完工提前 **`40.82s`** 产出阶段验收，严格 **`1`** 次早醒、0 协议异常 |
| **老会话零点击热升级角色 + 同名记忆卡 + 真实 `/compact` 存活**（`v7.5` + P0 静态让权 `+21 tok`） | Turn 3 **`0 / 4`** 命中新版（`3/3` 旧规残留） | Turn 3 与 `/compact` 后 Turn 4 均 **`4 / 4`** 命中、**`0`** 旧规残留 | `systemHash0` 跨 4 轮 **0 变化**，Turn 3 真实缓存命中 **`83.40%`**（`10,918 / 13,091`）；真实 `/compact` 驱逐 `20` 项（`~4,491 tok`，摘要缓存 `97.94%`）后自动重注尾部差量，Turn 4 继续 `4/4` 全中、旧 `[AUDIT-V1-HDR]` 彻底清零 |
| **14KB 超大同名卡强制重读 + 3 席并发热升级**（`v7.5` 盲区补测） | — | `Worker` 截断预览（不含尾部新规）后**自主二次调用 `skill`** 读入 `14,091` 字全文 | 精准命中埋在第 `13,959` 字的新规与公式（`607 \| MEGA-V2-TAIL-9901`，旧规归 `0`）；未改动的 `Leader` **0 条升级噪音**（缓存 **`94.43%`**）；`Reviewer` 零点击命中 `REV-V2-STRICT`（缓存 `87.84%`） |
| **Commit0 Cookiecutter 4 层 13 席全量回归**（367 测试，`v7.4` → 完整 `v7.5` + `scaleFactor=2`） | `v7.3.1`：`9.17m` (`550.2s`) · `367/367` · `7.81M / 1.33M` | `v7.4`：`9.45m` · `367/367` · `1.27M` (`-4.1%`) · **`0` 误早醒**<br/>**`v7.5`：`6.61m` (`396.56s`) · `367/367` · `4.11M / 818.9k` · 缓存 `93.64%` · `0` 误早醒** | 双判差异 `0`、`audit problems=[]`、创该套件 Codex 4 层 13 席最快与最省纪录；`multiWriter=[]`、`0` 跨席写冲突、`0` 吞稿、`0` 死信、`0` 冗余轮询；14 次结算缓冲中位数仅 **`0.03s`**，全程 **`0` 次**误早醒 |

---

## 10. 历史归档（`v0.2.0` 早期试点）

以下两份早期试点报告保留在仓库中作为历史透明度记录，其协议（S1–S6 固定短语判分）与 `v0.2.0` 早期实现均已被后续评测协议与 `v0.4.x` 架构取代，不代表当前版本表现：

- [v0.2.0 早期 Flash 试点记录](../benchmarks/results/live-deepseek-flash/report.md)
- [v0.2.0 早期 Codex 试点记录](../benchmarks/results/live-codex/report.md)

---

## English Summary

Unless stated otherwise, runs used `openai-codex:gpt-6.2-astra / high`. Flat estimates price input at $5/M tokens and output at $25/M. Discounted estimates price cache reads at $0.50/M.

- **AppWorld (v0.3.2).** Each of 24 frozen tasks ran in three single-session conditions (72 runs). A task pass (TGC) requires all official checks. A scenario pass (SGC) requires all three variants. Learned experience (M12) and length-matched generic guidance (G12) scored **6/6 vs 0/6** on dev (SGC 2/2 vs 0/2), **9/9 vs 0/9** on test_normal (+100 pp, SGC 3/3 vs 0/3), and **5/9 vs 0/9** on test_challenge (+55.6 pp, SGC 1/3 vs 0/3). The basic-duty arm A matched G12 on all splits. Both packets added **1,021 tokens** to the same empty calibration message. Actual mean first-request differences (M12−G12) were **0.00, −0.11 and +0.33 tokens**. Each test split covered three scenarios, once per condition. The archive retains group scores and usage for all 819 requests ($23.95 flat). Individual official assertions were not retained.
- **Experience library impact (32 blind live trials, `v0.4.3`)**: Blank single-agent and blank team arms both scored **`0/8`**, while trained single-agent and trained team arms both scored **`8/8` (`+100 pp`, Holm-adjusted `p = 0.03125`)** with `0/48` cross-domain leakage. Every team seat (`24/24`) read task inputs first and selectively loaded only **`12.7%` (`55/432`)** of available experience cards.
- **Dual-scenario mid-project cache preservation (`C3` `v0.4.3` & `C4` `v0.4.4`)**: Appending brief updates as message suffixes held prompt cache hit rate at **`93.26%`** (C3, **`+8.04 pp`**, uncached `−58.5%`, discounted cost `−34.6%`) and **`94.09%`** (C4, **`+5.42 pp`**, uncached `−40.0%`, discounted cost `−11.2%`), passing all `6/6` wave checks in both trials.
- **Four-wave brief handoff (v0.5.0 and v0.5.1, six runs).** All six incoming seats joined after wave four without earlier conversation or rule codes and read the final revision before delivery. Each version retained 9/9 rule bindings, honored 9/9 constraints in the output, passed 3/3 projects and recorded zero length errors (**0 pp** difference in pass rate). Saved briefs spanned 965–1285 and 972–1334 raw characters respectively, all within the old limit. v0.5.0 used 38 requests, 322.4 s and $1.303765 flat / $0.553813 discounted. v0.5.1 used 37 requests, 288.2 s and $1.216730 / $0.518618. The versions changed both counting and update guidance. These three pairs do not measure performance beyond the old limit.
- **Zero-tax orchestration (`v0.4.3`–`v0.4.4`)**: Across all 8 team cells in the 15-cell Track ② sweep (`v0.4.4`), boot model steps, leader idle wakeups, and empty task-board calls were all **`0`** (including `C4` `43 → 0`), **`18/18`** initial specialists were delegated by the leader, and **`15/15`** cells achieved `groundedF1 = 1.000` (`13/15` strict: `G2 single` omitted `delivery.json`; `G5 team` wrote `"weekends only"` vs exact `"weekends"`).
- **Vue 3 Sprint (v0.4.4 candidate and v0.5.0).** On v0.5.0, solo and the replacement team both passed **2/3**. Both missed the same `#11854` nesting-selector check (F2P 1/2). All three P2P suites passed (3191/3191, 3185/3185, 3206/3206). Solo took **496.1 s** end to end (423.7 s solving, 49 requests, $12.35 flat / $1.72 discounted). The replacement team took **535.7 s** (456.1 s solving, 83 requests, $12.40 / $2.41), with **1.82×** effective engineer concurrency, **194.8 s** of three-way overlap, zero warmup streams and zero task-board calls. The first team attempt stopped after **71.0 s** with Codex `TRANSPORT` (31 requests, $0.36 flat, no official score). Only the team was rerun. The v0.4.4 candidate passed 3/3 solo and 2/3 as a team. Across the two scored pairs on the same issues (**k=2**), solo passed **5/6** issue attempts (1/2 full Sprints), and teams **4/6** (0/2 full Sprints). Total solo/team wall time was **1.07×** (1229.7 / 1149.9 s).
- **HP v3, Astra/high.** Four two-wave cases used 400 cards (311,374 tokens) across five domains. In v0.4.5 all three arms passed 4/4. Only the scoped team (D) reran on v0.5.0. It passed **4/4** (120/120 ticket decisions, zero wrong-domain uses). Across **20/20** expert first requests, zero card bodies were inline. Each expert read four target cards through `skill`, joining took zero model steps, and Wave 2 updates reached the affected seats in 4/4 cases. Compared with v0.4.5 D, requests fell **182 → 131 (−28%)**, wall time **744.8 → 581.1 s (−22%)**, flat cost **$8.83 → $6.15 (−30.4%)**, and discounted cost **$3.25 → $2.60 (−19.9%)**. Against the v0.4.5 all-inline solo baseline ($15.29 discounted), v0.5.0 D saved **83%** (baseline/D **5.88×**).
- **HP v3, gpt-6.1-terra / medium (v0.5.0, 12 runs).** All-inline solo (B_inline) passed **4/4** (120/120, 505.1 s, $27.11 flat / $14.18 discounted). Solo with on-demand lookup (B_skill) passed **4/4** (120/120, 393.3 s, $4.74 / $1.50). D passed **3/4** (118/120, zero wrong-domain uses, 678.9 s, $6.90 / $2.87), saving **79.7%** at discounted rates against B_inline (baseline/D **4.93×**). On `hp-03/D` the experts read all 20 target cards, but returned `REFER` instead of `FILE` for the same risk ticket in both waves. B_skill was fastest and cheapest for static lookup on both configurations. Both model and reasoning effort changed between configurations.
- **Single-seat interruption vs full restart (H6-B, `v0.4.5`, 4 cells)**: Across 2 paired 3-specialist parallel runs (`weekly`, `intake`), native `interrupt_agent` steered the drifted seat (`2/2` pass) with **`0` cancellations across all `4/4` innocent sibling seats**, saving **`36.7%` wall-clock (`−31.46 s`)**, **`38.8%` requests (`−19`)**, **`37.9%` flat USD**, and **`48.6%` discounted USD** vs full-team restart.
- **Interruption replication (H6-B).** At a fixed three-seat checkpoint the controller interrupted one seat. The restart arm waited for delivery, archived the team and started a new one. Astra/high used the archived v0.4.5 first round and two v0.5.1 rounds (12 runs, identical `interrupt.ts` Git object). Both arms passed both scenarios three rounds in a row (pass³ **2/2** each). All 6/6 targeted interrupts landed, with 0/12 sibling cancellations. The three rounds saved 31.46, 37.79 and 31.41 s (**100.66 s** total) and 19, 18 and 19 requests (**56** total), saving **$0.548190 flat / $0.388638 discounted**. On Terra/medium (v0.5.1, four runs), both arms passed 2/2, with 2/2 interrupts and 0/4 sibling cancellations. Requests fell **48 → 29**, saving **$0.195180 / $0.126060**. Single-seat wall time increased **140.06 s** (220.16 vs 80.09 s), including the full **178.218 s** from admission to the HTTP 200 usage receipt for `intake` lead request #97. Wall time includes startup and cleanup. Terra ran each arm once per scenario, and both model and reasoning effort varied across configurations.
- **Human-gated memory vs stale auto-captured memory (H6-A v1 & v2, `v0.4.5`, 20 cells)**: When stale cards explicitly kept historical project-scope labels (v1, 4 cases), `gpt-6.2-astra / high` filtered them out (`4/4` vs `4/4`). When an auto-extractor dropped situational scope and saved an un-scoped newer workaround card alongside the valid baseline rule (v2, 6 cases, card order balanced 3/3), `auto-unscoped` fell to **`0/6` (`12/12` fields contaminated)** while `human-gated` achieved **`6/6` (`0/12` contaminated; `+100 pp`, exact two-sided McNemar `p = 0.03125`)**.
- **Memory review replication (H6-A v2, Terra/medium, v0.5.1, 12 runs).** Human review passed **6/6** with **0/12** stale fields. Automatic retention passed **0/6** with **12/12** stale fields. The unscoped card appeared first in three cases and last in three. All six pairs favored review (two-sided exact McNemar p = 0.03125). Across Astra/high and Terra/medium the counts were **12/12 vs 0/12** on the same six tickets. The two libraries encode preset review outcomes. Production rates of scope loss and human oversight remain unmeasured.
- **Temporary roles and transfer (v0.5.0).** In S1 both routine tasks passed (2/2) with zero calls to add a member. In both S2 runs all seven lifecycle checks passed (7/8 under the full protocol). The lead added a temporary seat on request without changing the global role library. After renaming, `list_agents` showed the new name and the session continued. The archived seat was promoted in place. The two-paragraph `role-team-review` draft led to a review of the team overview and seat transcript. `update_role` saved the duties and `remember_experience` saved an `on_demand` card with a `when` trigger. Neither snapshot contained a registered cross-project marker. Both specialists classified 5/5 items correctly as JSON in ordinary replies. Neither called the required `submit_delivery` tool, so the original protocol held back S3 in both runs.
- **S3 paired blind test (k=3, 18 runs).** The frozen v2 snapshot (`f91a0f48`) faced Cobalt-K36, Juniper-T48 and Aspen-F92 three times each, with identical prompts and grading per pair. Blank seats passed **0/9**, promoted roles **9/9** (Δ_learn **+100 pp**). Projects passing all three rounds (pass³) were **0/3 vs 3/3**. Successful on-demand reads occurred in **0/9 vs 9/9** runs. All **18/18** delivered text JSON, with **0/18** first-request whole-card exposures and **0/18** registered cross-project marker hits. Totals were 85 requests, 568.871 s and $1.165270 flat / $0.689494 discounted. These are repeated measurements on three projects. Transfer covers the whole snapshot, including the role instructions that also contain the main decision rule. The card’s independent contribution remains unmeasured.
- **Federated multi-layer cross-model evaluation (`v0.7.0-rc.1` / internal `v7.3`–`v7.3.1`).** Evaluated across Commit0 Jinja (25 modules, 851 tests, 200M token / 4,000 req / 50m wall cap), Commit0 Cookiecutter (367 tests), SWE12 (12 issues across Django / Day.js / clap), and AutomationBench 1.5 (4 public SOP tasks) with external dual-judge scoring:
  - *Commit0 Jinja (Codex `gpt-6.1-terra / medium`, 5 arms)*: 3-layer **C** passed **851/851** in **19.9m** (`31.57M` raw / `4.50M` weighted, root peak `23.0k`, `0` multi-writer); 2-layer flat **B** passed **851/851** in **31.0m** (`36.23M` / `4.91M`, 115 peer messages = 6.8× C); 4-layer **D** achieved the lowest token cost (`31.16M` / `4.37M`, all 3 L3 specialists wrote code, `0` multi-writer) but hit the 50m wall cap at **805/851** (compounded by ~36m of harness serial `check_suite` timeout wait alongside 4-layer relay hops); solo+13 cards **S1** hit 50m at **493/851** (`41.25M` raw, peak `209.0k`); bare solo **S0** timed out at **0/851** official (`pytest` 180s timeout from a lexer infinite loop; 35/851 across 21 non-hanging clusters).
  - *Commit0 Jinja (DeepSeek `deepseek-flash / high`, 4 arms, 1M context window)*: 3-layer **C-clean** (**851/851**, `31.1m`, `29.58M` weighted) and 4-layer **D** (**851/851**, `32.4m`, `27.00M` weighted, root peak `38.4k`) both completed naturally; 2-layer flat **B** hit the 200M budget cap at **848/851** (66 peer messages); solo+13 cards **S1** also reached **851/851** (`34.1m`, `10.43M` weighted, peak `696.4k`) thanks to DeepSeek's 1M context window—still slower than C/D at 18.1× D's root peak.
  - *Commit0 Cookiecutter (Codex `gpt-6.1-terra / medium`)*: Both 3-layer **C** (`591.7s`, `1.14M` weighted) and 4-layer **D** (`550.2s`, `1.33M` weighted) passed **367/367** dual-judge (`0` diff, `0` multi-writer; D cleanly coordinated 2 live `externalScopeConflict` + `pending_release` events).
  - *AutomationBench 1.5 (3-layer C, Codex `gpt-6.1-terra / medium`)*: `pto` **7/7**, `ack` **20/20**, `finance` **24/29**, `hr` **7/25** (single-run model miss on 16 Google Sheets ID lookups; 0 protocol failures); **4/4** SOP approval chains held and wall time dropped **21.9%** (`1,236.0s → 965.8s`).
  - *SWE12 (Codex `gpt-6.1-terra / medium`)*: `v5` baseline `S0` `10/12` (`1,544.7s`), `S1` `10/12` (`1,632.6s`), 2-layer `B` `8/12` (`428.6s`); `v7.1` 3-layer `C` regression `7/12` (`P2P 3,589/3,589`, 0 cross-issue reads/writes). Independent single-issue bugs still favor focused single-agent depth on pass rate, while teams trade pass-rate variance for wall-clock compression.
  - *Live protocol telemetry (11 runs on `v7.3.1`)*: Swallowed closing drafts **`18 → 0`** (`team-delivery-boundary` fired 10/10 accurately, 0 false positives), peer causal isolation **`197/197` (100%)**, silent settlement guard **`189/189` (100%)**, **`0`** dead letters, **`0`** redundant `list_agents` polls, **`0`** cross-seat file overwrites, `canDelegate` **`84/84`**, and **`498`** valid `directReportsLoad` receipts.
- **Decoupled fan-in, scale-adaptive straggler guard & zero-click role/memory evolution (`v7.4`–`v7.5`, Codex `gpt-6.1-terra / medium` on real DSH `0.3.0-rc.4`, `1,223/1,223` unit tests).**
  - *Explicit decoupled fan-in A/B (`v7.4` vs `0.7.0-rc.1`)*: Fast-batch release latency fell **`134.69s → 33.72s` (−75.0%)** (`92.83s` ahead of the 110s slow audit), fast-seat buffer hold dropped **`107.2s → 0.03–2.67s`**, total wall time dropped `155.46s → 144.09s`, weighted tokens changed only `+0.35%`, and the leader autonomously adopted `independent: true` + `wait_agent(mode="barrier")` with zero protocol errors.
  - *Unannounced straggler early release*: With `k=2` buffered (`independent=0`, 125s hidden straggler), `straggler_checkpoint` fired at **`90.02s`** (+20ms vs theoretical `90.00s`, `27.26s` ahead of the slow seat); with `k=1` buffered (`independent=0`, `d1=24.57s`), the `v7.5` scale-adaptive guard `clamp(min(180s/k, 2·d1), 30s, 180s)` fired at **`49.10s`** (−40ms vs theoretical `49.14s`, `40.82s` ahead of the 119.71s slow seat)—strictly 1 wake per wave, 0 repeat spam.
  - *Zero-click hot evolution, P0 delegation clause (+21 tok) & `/compact` survival (`v7.5`)*: Baseline `0.7.0-rc.1` scored `0/4` on Turn 3 after an on-disk role + same-name memory update (`3/3` old residuals). `v7.5` kept `systemHash0` byte-identical across all 4 turns (`83.40%` Turn 3 cache hit) and scored **`4/4` with `0` old residuals** on both Turn 3 and post-`/compact` Turn 4 (after real `BasicCompactionEngine` evicted 20 items / ~4,491 tokens at `97.94%` summary cache hit). On a 3-seat blindspot test with a `14,091`-char updated same-name card burying its new formula at char `13,959`, the worker received a truncated preview, autonomously re-called `skill`, and output the exact tail rule (`0` old residual) while the unchanged leader saw `0` upgrade noise (`94.43%` cache hit).
  - *Commit0 Cookiecutter 4-layer 13-seat regression (367 tests)*: Both `v7.4` (`9.45m`, `367/367`, `1.27M` weighted, `0` spurious wakes) and full `v7.5` with `scaleFactor=2` (**`6.61m` / `396.56s`**, **`367/367`** dual-judge `0` diff, `4.11M` raw / `818.9k` weighted, **`93.64%`** cache hit, `multiWriter=[]`, `0` cross-seat conflicts, **`0` spurious `straggler_checkpoint` wakes**, median buffer hold `0.03s`) passed cleanly.
