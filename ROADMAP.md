# ROADMAP — OpenTTD LLM Agent Framework

> **本文件只收录「未完成的进度与计划」**：里程碑状态、下一步做什么、验收标准。
>
> **不收录**（按 `AGENTS.md` §9 的文档职责表，冲突以该表为准）：
> - 各版本**已经做了什么** → `CHANGELOG.md`（唯一权威）
> - 开发准则 / 铁律 / 提交卫生 → `AGENTS.md`
> - 系统事实与协议细节 → `SPEC.md`、`docs/`
> - 踩过的坑与教训 → `MEMORY.md`
> - **已完成阶段的过程叙述**（旧的 A/B 记录、冻结判定、完成史、一次性交接手册）→ `CHANGELOG.md`
>   与 `SPEC.md` §10.x；本文件只留指针，不再复述。

---

## 里程碑（SPEC §9）

| 里程碑 | 内容 | 状态 |
|---|---|---|
| **M0** | 环境钉死（二进制 / 隔离 data dir / admin auth） | ✅ |
| **M1** | 观测闭环（规范事件 + Web 仪表盘） | ✅ |
| **M2** | 最小决策闭环（bridge GS + executor + Pi Agent 决策） | ✅ |
| **M3** | 进化闭环（局终结算 + 反思 + lessons + 注入下局 + 对比图） | 🔵 引擎完成；**记忆无收益**是当前唯一有效对照结论（`SPEC.md` §10.43） |
| **M4** | 打磨（策略库 / replay / 自愈 / 多模型基线） | ⬜ 并入阶段 D |

---

## 🔵 当前阶段：阶段 D —— scaffold 成熟化 + 模型基准评测模式

> **契约正文（唯一权威）：`docs/SCAFFOLD-CONTRACT.md`**；执行清单：GitHub Issue #1
> （跟踪）与 #2–#13（逐项）。
> 所有者定调（2026-10-08）：**同一套脚手架，两种模式**——A 单机游玩（接任意 pi-ai
> 模型玩一局，不是评测），B 模型基准评测（固定世界下比较不同模型）。两种模式的
> **共用内核必须逐字相同**（提示词、工具、观测面、反馈面、协议），否则"基准"测的
> 是脚手架差异而不是模型能力。
> **先把 scaffold 打磨到足够优秀（信号足、反馈全、优雅不冗余），再做评测面。**

| 阶段 | 做什么 | 验收 | 状态 |
|---|---|---|---|
| **D0** | 契约文档 + 文档地图 + 执行清单落成 Issue | `docs/SCAFFOLD-CONTRACT.md` + `docs/README.md` + 登记守卫；Issue #1–#13 | ✅ |
| **D1** | **脚手架信号缺口**：S1 自身分数可见、S3 增量不折零、S5 历局成绩注入 | 真机打印 `score` 块且与度量同值；缺读数为 `null`；注入含历局每游戏日交付 | ✅（`SPEC.md` §10.114） |
| **D2** | **脚手架降噪**：S2 同一事实多套实现 → **唯一 canonical 投影**（上下文与 `observe()` 同源同序；transcript 不留第二份全量状态） | 上下文与 `observe()` 同字段同序（单测）；真机实测 observe() -17.4%、prompt +0.8%（新增 loan） | ✅（`SPEC.md` §10.114） |
| **D3a** | **反馈成对（连接点）**：S4 相位→`job`→**订下它的动作**（GS ack 为唯一真源，run 级连接） | 真机：相位事实带 `job` + `action`（实测 payload） | ✅（`SPEC.md` §10.114） |
| **D3b** | **run manifest + 结果分类**：S9 served model / 旋钮 / 脚手架指纹；S8 0 分必带成因（派生不存盘） | 度量行含 manifest（真机实测）；0 分记录经分类得具名成因 | ✅（`SPEC.md` §10.114） |
| **D4** | **旋钮与成熟度**：S6 思考档位 / 工具预算 / provider 进 CLI+config；S9 脚手架指纹（D3b 已落地） | 真机：`--thinking low --tool-budget 5` 生效并进 manifest；非法值报错 | ✅（`SPEC.md` §10.114） |
| **D5** | **评测面**：矩阵规划（每格独立目录 + 预登记闸）/ 四轴分数卡 / 配对统计 / JSON+MD 报告 | 真机 2×1×1 矩阵跑通并出报告；预登记双向自证（拒绝/放行） | ✅（`SPEC.md` §10.114） |
| ~~D6c~~ | 全量替换自研 `session-store`/`telemetry` | **否决**：对可比性零增益、回归面覆盖 5 页 + E2E | ❌ |
| **D6d** | 反事实 fork（同存档同决策点换模型） | **探针已过**（Issue #106）：同一存档读两次 ⇒ 同一资金轨迹 ⇒ 引擎侧可复现；但**脚本状态不随存档存取** ⇒ 两臂必须都从存档起步 | ⏸（待办 #2） |
| **F4** | **货运归因**：GS 逐 (货种,产业) 读数 → 台账装得下"产业对" → Compare/History 货运轴 | History 能说"这条决策运了多少货"；Compare 画出货物/客运拆分 | ✅（`SPEC.md` §10.126；Issue #13） |
| **P3** | 卫生：DOM churn 降噪（`v02-runner` 是**活**的 CLI 模式不是死代码；`AdminProbeClient` 已删除；shazam 的 35 个 orphan 全是**误报**：TS 的是同文件引用、JS 的是 `window.UI` 上的导出） | ✅ **已做**（真浏览器实测 **8,205 → 445 次 DOM 变更/秒**；事件列表从整段重建变成增量；根因是**两条 WebSocket**（Alpine 自动调用 `init()` + 页面又写 `x-init`）与**重复的 `seq`** ⇒ 页面不写 `x-init`、事件身份归写列表的写者拥有；`dashboard:smoke` 守住连接数） | 冒烟检查数连接数（至多 1 条） |

**D6 的方案（唯一权威）**：`docs/HARNESS-MIGRATION.md`（含已核实的库事实与三条不变量）。

**依赖与顺序**：D1–D4 是**共用内核**，必须先于 D5；D6 与 D1–D5 可并行但每步独立提交。
S7（世界事实补洞）**已做**（`SPEC.md` §10.126、`docs/PER-LINE-DELIVERY-FEASIBILITY.md`）。

**明确不做**：不在脚手架未成熟前堆评测面；不因"模型清单未定"而阻塞脚手架
（模型走 pi-ai 目录，评测时再指定）；不用 LLM 裁判打分；不把策略写进脚手架。

---

## 待办（未完成，按可执行性排序）

| # | 事 | 验收 | 位置 |
|---|---|---|---|
| 0 | **B 基准决策与新矩阵**（Issue #1）：已按新脚手架**重跑** ⇒ 结论仍是**能力类读数全部不可判定**（跨种子 CV≈1.1 ⇒ 检出 +20% 需 ≈480 局/臂）⇒ 下一步是**换更窄的问题**（E3：同一策略能否反复赚钱）与**修 prebuilt 装置**（蓝图按 seed 确定性失败 —— 2026-11-18 已修：harness 自己挑**最近**的城镇对并按距离依次试多对，GS 修寻路缓存与探针方向；**多 seed 的装置失败率还没测**）⇒ 不是「多跑几局」 | 选定轴的配对 CI 不含 0，或写明 n 与「不可判定」 | `SPEC.md` §10.126 / Issue #1 |
| 2 | **同存档反事实 fork（正式 run mode）**：**探针已做**（Issue #106，`scripts/determinism-probe.ts`）：同一存档复制两份各自 `-g` 开局、发同一条命令 ⇒ **资金档位集合与顺序完全相同** ⇒ 引擎侧可复现；且**脚本自身的状态不随存档存取**（GS 与 ExecutorV1 都没有 `Save()`/`Load()`）⇒ **两臂必须都从存档起步**（不能一臂续跑、一臂读档）。下一步：把"两臂都从存档起步 + 同一确定性触发点换模型"做成正式 run mode | 两臂同存档、同触发点、同 scaffold/config，只换模型；复用现有 manifest / route ledger / 配对比较 | `SPEC.md` §10.113 / Issue #106 |
| 5 | **P2-1 / P2-2 实验待跑**：预建场景 + 300 日短局多跑；M4b 选择压力 + M5 学习曲线 | 每小时局数 ≥3×；斜率 CI 或「不可判定」声明 | 需所有者先定**模型与预算**（P2-3 的功效闸会拒绝样本不足的比较） |
| 6 | **未测旋钮**（不得声称已有效果）：`sessionId` 缓存收益、`deliberation off-vs-low` 的质量-成本权衡 | 各跑一次受控对比并报出结论 | D4（旋钮可达后） |
| 7 | **D3(b) UnoCSS CLI 是否放行**（唯一可能划算的形态） | 所有者决定；不放行则保持现状 | `docs/FRONTEND.md` §6.6 |

### 已完成的实验（E1 / E2 / E3 —— 只留指针）

| 实验 | 结论 | 记录 |
|---|---|---|
| **E1** 工具预算 | 默认 12 → **24**（12 截断的是模型动作，不是探索） | `SPEC.md` §10.75 / `MEMORY.md` D126 |
| **E2** 模型矩阵 | 8 格、6 有效、3 对；**能力类读数全部不可判定**（CV≈1.1-1.3 ⇒ +20% 需 ≈480-601 局/臂）⇒ **这个脚手架在可行预算下分不开模型** | `SPEC.md` §10.126 |
| **E3** 晋升证明 | 同一张卡 3 局连跑 ⇒ 运营利润/日 −1.26 → +16.36 → +48.92 ⇒ 平均 **+21.34/日** 过阈 16.67 ⇒ **闸打开**（⚠ rising **不是** A/B 证据） | `SPEC.md` §10.126 / `docs/EVOLUTION.md` §2.2 |

### N1（2026-11-18 预登记 → 已跑完）：记忆有没有用？

**问什么**：上一局学到的教训注入下一局，会不会让下一局更赚钱？（主读数 `operatingProfitPerDay`，
配对差 treatment − control；预登记的完整判据见 `SPEC.md` §10.126 与 `CHANGELOG.md`）

**结果**：**2 对作废**（trt-first 的对 ⇒ treatment 臂**没有可注入的记忆** ⇒ 干预没到达 ⇒ 那一对
什么都没测；seed 22 两臂还都 aborted）⇒ **只剩 2 对有效**（seed 11/33），逐对差 **+8.11 / +8.59/日**
⇒ **n=2 ⇒ 不可判定**。**唯一的硬事实**：配对 CV ≈ **1.12** ⇒ 要检出 +20% 需 **~500 对 ≈ 12.5 亿
token** ⇒ **这个问题在当前脚手架下买不起** ⇒ 下一步是**降每局成本**与**修可比性**，不是加局数。
**附带发现**：seed 44 的 treatment 17 次决策 vs control 5 次 ⇒ 运营利润/**日** **+19.12** 但运营利润/
**决策** **−3.22** ⇒ **「每游戏日」把「动作了多少」和「动作得多好」混在一起**（`MEMORY.md` D137）。

### 未完成的实验工作（2026-12-04 起；已做完的部分见 `CHANGELOG.md`）

**为什么是这个顺序（第一性原理）**：一局的 token 成本 = Σ（每次决策的上下文）⇒ 成本随决策数**近似二次增长**
⇒ **成本是脚手架的属性，不是模型的属性**；而**可比性**决定读数能不能解释 ⇒ ⇒ **前两件是前提**：不修它们，
每一轮实验都在为「测量装置」付钱，而结论会被分母污染（历史证据：seed 44 的 treatment 17 次决策 vs
control 5 次 ⇒ `/日 +19.12` 但 `/决策 −3.22` ⇒ 「每游戏日」把「动作了多少」和「动作得多好」混在一起）。

| # | 事 | 状态 | 还差什么 / 验收 |
|---|---|---|---|
| 1 | **降每局 token 成本** | 🔵 **成本那一半已做完**（−77%；transcript 不再留过时世界副本、决策事实紧凑 JSON、上下文 token 上界、工具目录瘦身） | **质量那一半**：同一 seed 前后各 3 局 ⇒ **token/局 ≤ 1/3** 且决策数与每决策读数**不显著变差** ⇒ 才算「同样的活儿更便宜」 |
| 2 | **可比性：动作预算 + 决策节拍 + 冻结** | 🔵 **代码已做完**（预算 12、节拍 0 默认、节拍开启即冻结、每决策读数、阈值 2,222/决策、Compare 计划带预算与节拍） | **标定**：固定制度（400 日 / 预算 3 / 节拍 30 日）下的阈值与方差（D154b/c 已标 3 局 ⇒ n=3 只证明闸可达） |
| 3 | **N2 装置失败率** | ✅ **10/10 有效**（中位 23s / 最长 61s，零 token 测的） | —— |
| 3.5 | **工具目录按请求裁剪** | ✅ **评估完成：净亏，不做**（D161：缓存前缀命中时目录的有效成本只有标称的约五分之一 ⇒ 裁剪 = 让缓存失效） | 仍开着：**裁剪 = 砍能力面** ⇒ 若要做必须**单独标定质量损失** |
| 4 | **N1 记忆 A/B** | 🔵 **八对已跑、六对有效，六对都在盘上**（判决：**不可判定**，均值 +12.71，CI [−2.00, 27.01]） | ① **样本量**：CI 的下限已达（3 对），但 **CV 从 14% 涨到 62%** ⇒ 检出预登记 +20% 需 **158 对** ⇒ 结论只能是「不可判定」⇒ **下一步要么继续收，要么改口径**（剂量可控成结构化的一张卡）② **目标效应要现实**（结论只能是「大效应在/不在」，**不得**写成「记忆有用/无用」） |
| 5 | **价目表** | ✅ **已做**（`<dataDir>/prices.json`；缺文件 = 没有价目表 ⇒ 上限被**具名拒绝**，不静默无效） | 有价目表 ⇒ 花费可测、上限真的会停（真机已验） |

**跑数与根因**（已落地 ⇒ 细节见 `CHANGELOG.md` 与 `MEMORY.md` D179）：六对逐对差 **+0.99 / −18.76 / +35.10 /
+9.26 / +34.01 / +15.65**（每游戏日）⇒ 均值 **+12.71**、**95% CI [−2.00, 27.01]**（含 0）⇒ **不可判定**、
paired CV **62.8%**、需 **158 对**；重跑前后的读数差 **32.6/日** ⇒ 旧读数不可信。seed 11 / 33 的度量行
**从盘上消失**：全仓库搜过 `unlink`/`rmSync`/`rm(` ⇒ 仓库代码**只删自己的 data dir 与记忆台账** ⇒
**原因在仓库之外**（D179）。早先的四对与两对的作废记录见 `CHANGELOG.md`。

#### 顺序与代价

| 顺序 | 事 | 代价 | 阻塞什么 |
|---|---|---|---|
| PR-1 | 工具结果瘦身 + 上下文预算 | 改脚手架 ⇒ **旧数据作废** | 所有结论的可比性 |
| PR-2 | 决策预算 + 每决策读数 + 闸换口径 | 同上 | 读数的解释力 |
| PR-3 | 新基线（矩阵 / 晋升证明重跑） | 成本降后反而更便宜 | 记忆 A/B 的底座 |
| PR-4 | 记忆 A/B（底座 + 可控剂量 + 大效应） | ~8–80 对 | "记忆有没有用" |
| ⚠ **配额** | **Token Plan 配额是速率限制**（不是总量上限）：一局计入 token **0.29M–1.82M**（跨度 6× ⇒ 成本由模型转了多少轮决定）⇒ 一个窗口 ≈ **2M** ⇒ 429 后 ≈ **20 分钟**恢复（2026-12-02 实测）⇒ 批量实验必须**按「一批 1–2 局」编排**（配额耗尽会挡掉 preflight ⇒ 那一格是缺样本）⇒ 矩阵（8 格）≈ 数小时、记忆 A/B（≥5 对）≈ 更久 | —— | 一切需要多局的实验 |

⇒ **一句话**：**先花钱把测量装置修对（成本 + 分母），再花钱买答案；否则买回来的每个数字都要打折** （N1 就是范例：5 对、2 对有效、一张 12.5 亿 token 的账单）。

---

---

## 🔴 代码级 P0（2026-12-11 全面审计发现；**都是行为变更**，修法待决）

| # | 事 | 事实（已回代码复核） | 影响面 | 修法的取舍 |
|---|---|---|---|---|
| P0-a | **serve 路径丢弃退出码** ⇒ 配额用完的格被记成「完成样本」 | `src/agent/serve.ts:544` 用 `void launch(...)` ⇒ resolve 出来的**退出码没有接收者**；`src/agent/plan-queue.ts:147` 只要 runner 不抛就 `cell.status = "done"`、`state.failed` 不增 ⇒ `EXIT_RATE_LIMITED = 3`（`src/agent/provider-failure.ts:26`）在这条路径上**失效** | **只影响 `--serve` 的 Compare 批次**（CLI 路径 `src/cli/run.ts` 直接 `return await runAgent(...)` ⇒ 正确）⇒ 被限流打断的格**被静默吞掉**：25 分钟的槽位白费且不可见 | ① 退出码进 `RunStatus` ⇒ cell runner 在 `waitForIdle()` 后检查 ⇒ 限流 ⇒ 该格**可重试**而不是「完成」；② 需要一个新的**具名状态**（不是「failed」）⇒ 闭集 id + 词条 + 守卫 |
| P1-a | **落盘的 `meta.totals.usage.costUnknownReason` 被覆盖抹掉** | `src/agent/session-store.ts:583` 的 `update()` 是**整体替换** `totals`；`src/agent/runner-helpers.ts::totalsFromTelemetry` **只写 `costKnown`** ⇒ `src/agent/reflect-run.ts:193` 与 `src/agent/decision-loop.ts:531` 每次都把 `saveTelemetry` 刚写的 `costUnknownReason` 抹成 `undefined` | **页面不受影响**（`sessions-view.js` 有 fallback 读 `meta.telemetry.brain.costUnknownReason` ⇒ 「缺价目表 / 半张表」仍能显示）⇒ 但**只读 `meta.json` 的消费者拿不到**（导出、离线分析、其它工具）⇒ 且这是「同一份数据两个写者，后者是损失性的」 | ① `totalsFromTelemetry` 补写 `costUnknownReason`；或 ② `saveTelemetry` 不再写 `totals`（只写 `telemetry.json`）⇒ **只留一个写者** |
| P1-b | **被人按停（页面按钮）的局不会被标 `blockedByPause`** ⇒ 留在 A/B 平均里 | `src/agent/runner.ts:423` 的 `agentPause` **只在 `onPauseChanged` 回调里赋值**，而该回调的**唯一**调用点是 agent 的 `set_pause` 工具（`src/agent/tools/index.ts:581`）⇒ 页面按钮走的 `control.pause()`（`runner.ts:797-803`）**不碰它**；`src/agent/reflect-run.ts:280` 的 `blockedByPause` 因而只覆盖 agent 自停 ⇒ `src/evolution/metrics.ts:1119-1121` 的 `comparableMetrics` 过滤不到它。**注释（`runner.ts:378-384`）自己写着「三条路径都会按住世界，全部写这里」** ⇒ 承诺与实现不符 | **污染 A/B 平均**（一个被人停掉的局被当成「没学会」的局进均值）⇒ 且与 P0-b 叠加 | ① `control.pause()` 也要设置 `agentPause`；② `agentPause` 要带**来源**（`dashboard` / `agent`）—— `pausedBy` 现在**永远只能是 "agent" 或 undefined**，而类型（`session-store.ts:153`）与前端（`sessions.js:318`）都按两种准备 |
| P0-b | **`compareArms` 的两臂机会窗口不对称** | `src/evolution/metrics.ts:1193-1200`：treatment 臂用 `measured`（剔除未达视界与 prebuilt 未就绪），control 臂用 `real`（**全保留**）⇒ 两臂的**观测机会长度不同** ⇒ `moneyDelta`/`incomeDelta`/`deliveredDelta`/`meanDelivered`/Fisher/Mann-Whitney/bootstrap CI **全在不同窗口上比较**；披露计数也取自 `real`（含 control 臂的短局） | **只影响 Compare 页的 arms 面板**（with/without lessons 的两臂均值差）⇒ **N1 的配对结论不受影响**（`src/evolution/paired-arms.ts` **不调用** `compareArms`，它自己按 seed 配对） | ① control 臂也用 `measured` ⇒ **所有已发布的 arms 数字会变**（须重新解读历史结论）；② 披露计数按臂分别统计 |

## 5. Dashboard 呈现面（2026-12-04 用真实实验数据重做的一次审计）

**权威**：`docs/DASHBOARD-VISUALIZATION-PLAN.md`（缺陷证据 + 信息架构 + P0–P3 的验收）⇒ 本节只留**未完成**的。

| 优先 | 事 | 状态 | 验收 |
|---|---|---|---|
| P2 | **回放面板的步骤摘要按 id 化**（判决/排除/结局三类已做） | ⏳ **未做**：**回放面板**的步骤摘要（"1955-05-08: 8 decisions, 198 tool calls (0 failed, 23 refused), 31751 events, 4,830,258 token"）是**服务端散文带数字** ⇒ 整串永远翻不了 ⇒ 要么服务端给结构化字段 + 页面按 id 翻，要么服务端给**占位符模板**。**实测（2026-12-09，真实数据）**：中文界面下 `/sessions` 有 **945** 个英文节点 ⇒ 其中大部分是**技术标识符**（`company_stats`/`gamescript`/`aborted`/`token` 这类 id 与字段名，**本就该保留原文**），真正要翻的是步骤摘要与其同类 | 中文界面里**没有散文**（技术标识符不算）；英文界面也不出现 `provider_failed` 这种 id |
| P4 | **运行面（Live 页）以外的页面还没审完**（2026-12-09 第一轮）：Compare 的四轴/局表、History 的跨局表、Configure 的预览**已审**（条形 + 刻度语义 + 旋钮取值按 id 翻）；**未审**：Compare 的**归一化表**（每条线/每辆车/每决策的均值与中位数）与 History 的**回放面板** | 🔵 **未做**：归一化表按 §4b 的规则补条形（注意它有三套分母 ⇒ 一次只画一套）；回放面板的步骤摘要仍是服务端散文 ⇒ 归到待办 #2 | 两处都补上条形，且**服务端裁决不许挪到页面** |
| P4 | **单局/少局时的图**（Sessions 的「跨局」只有一个局时，图只画得出一个点） | 🔵 **未做**：点已画出，但**一个点的图没有可读的趋势** ⇒ 需要一句明说「只有 N 局，看不出趋势」 | 一个局时图旁有一句「样本不足，看不出趋势」 |

---

## 已知的环境事实

- 凭证/remote/清理/门禁/端口等易变事实**不在本文件**：见 `MEMORY.md` §0.4 与 `docs/STARTUP-AND-LIFECYCLE.md`（本文件曾复制一份，重复即漂移）。本地测试 serve（8187）默认数据目录里的 demo 局是**旧代码**跑的贪心线路 ⇒ 新证据一律用隔离目录的局。

---

## 怎么跑（实测过的命令；交接文档里的命令必须能直接执行）

```bash
# 真机单局（隔离目录/端口；不碰本机 8187 serve）
OPENTTD_DATA_DIR=/tmp/pXX OPENTTD_ADMIN_PORT=3991 OPENTTD_GAME_PORT=3993 \ pnpm run cli --agent --demo-seconds 300 --game-days 150 --web-port 8198 --seed 11

# 记忆 A/B（两臂同 seed；功效不足会被跑前拒绝，见 scripts/run-experiment.ts）
pnpm exec tsx scripts/run-experiment.ts --dir /tmp/abXX --n 5 --game-days 300 --seed 7

# 学习曲线（同一 agent 连续 N 局、记忆累积；N 上限 10）
pnpm exec tsx scripts/run-experiment.ts --dir /tmp/seqXX --mode sequential --sessions 10

# 基准矩阵（每格独立 data dir；--credentials 把仓库外的 key 复制进每一格）
pnpm exec tsx scripts/bench.ts --root /tmp/pB7 --models MiniMax-M3.1-Flash,MiniMax-M2.5 \
  --seeds 11,22,33 --repeats 1 --game-days 250 --credentials /tmp/pCred/credentials.json --dry-run

# 同存档确定性探针（Issue #106：同一存档读两次 ⇒ 同一资金轨迹）
pnpm exec tsx scripts/determinism-probe.ts --data-dir /tmp/pDetXX --seed 4242 \
  --checkpoint-day 60 --window-days 30
```

- 门禁：`pnpm run gate`（typecheck + lint + vendor 校验 + 单测）。
- 看板回归：`pnpm run dashboard:smoke`（真实 Chrome + 全部控制台级别）。
- 真机实验的隔离/清理/禁则见 `MEMORY.md` §0 与 `docs/STARTUP-AND-LIFECYCLE.md`。
