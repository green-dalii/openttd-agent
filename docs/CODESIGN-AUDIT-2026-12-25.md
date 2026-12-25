# 第一性原理架构与 RL/Harness Co-Design 审查报告（2026-12-25）

> **职责**（范围以 `AGENTS.md` §9 为唯一权威）：记录 2026-12-25 全仓深度代码与 Co-Design 审查的**源码级证据、第一性原理诊断、所有者已批准的 5 项架构拍板，以及 Phase 0–3 的系统性优化设计**。
> **不收录**：实时进度与未完成追踪（→ `ROADMAP.md` 与 GitHub Issues `#121`–`#126`）；长期系统事实（→ `SPEC.md` §10）；版本变更（→ `CHANGELOG.md`）；过程教训（→ `MEMORY.md`）。

---

## 0. 核心诊断：为什么“记忆无收益、模型分不开、实验买不起”？

本仓库已具备同类 LLM Agent 项目中罕见的工程纪律（J1–J4 无策略边界、缺失 ≠ 0、三层指纹、统计预登记、实证证伪文化）。但多轮基准矩阵、N1/N2 配对实验与 14 对反事实 fork（累计消耗 ~25M+ token）反复落入“不可判定 / 记忆无 ≥+20% 收益”。从第一性原理回溯源码，根因并非单一的“模型不够强”或“种子方差大”，而是**四个耦合的结构性断层**：

1. **动作空间被 GS 隐性策略压缩**：`bridge-gs/main.nut` 替 agent 悄悄做掉了 8 个核心运筹决策（强制满额贷款、自动挑最快车型、写死 3 公交/2 货车初始车队、写死点对点 `OF_NON_STOP_INTERMEDIATE` 订单、永远 `STATION_NEW` + 每线独立车库），把模型压扁成“挑端点 + 调车数”的窄接口，技能天花板与模型区分度被同时压低。
2. **反馈、归因与反思闭环在代码层静默断链**：
   - `decision-loop.ts:527-532` 将本轮动作写进旧 `tracker` 后 4 行内即被 `emptyTrackerAfter(...)` 清空，`sinceLastDecision.actions` 恒为 `[]`；
   - `reflection-run.ts:159` 的 `convertToLlm` 过滤掉了所有 `toolResult`，直接破坏 R2b 工具验证重试闭环；
   - `buildReflectionPrompt()` 从未渲染 `operatingProfit*` / `netCashFlow` / 逐线经济；`strategies.jsonl` 在自动化实验中恒为 `enabled: false`（`strategiesInjected === 0`）；`recall()` 只搜索已经注入 prompt 的前 8 条 lesson；`fork-probe` 跨地图注入 `seed77` 原始 town/industry ID。
3. **目标函数、计量器与统计公式存在系统性偏差**：
   - `SYSTEM_PROMPT` 告诉模型按 `deliveries per game day` 计分，策略闸却读 `operatingProfitPerDay`；
   - `delivery-meter.ts` 因 `Date` 滞后于 `company_economy` 产生跨季双计（同时 `payload-parsers.ts` 丢弃了引擎自带的精确 `old_economy[0].delivered_cargo`）；`operating-profit.ts` 跨年丢首段利润且 `retired` 按可复用 `VehicleID` 覆盖；`profit-meter.ts` 在读档 fork 下假设起始净资产为 `0n`；
   - `paired-arms.ts` 将已含 $\sqrt{2}$ 的 `pairedCv` 传入双样本公式 $\lceil 16(\text{CV}/\delta)^2 \rceil$，系统性高估配对样本量 **2 倍**；小样本 naive percentile bootstrap 覆盖不足且存在方差驱动早停偏差。
4. **KV Prompt Cache 跨决策击穿 + 巨石架构债**：
   - `pruneStaleWorldDumps` 每次决策边界原地改写历史消息，击穿前缀缓存；`scoreHistoryProvider` 每轮同步读盘 `metrics.jsonl`；
   - `bridge-gs/main.nut`（4,256 LOC）无 `Save()/Load()`，导致反事实 fork 后两臂对前缀线路完全失明失控且 job ID 冲突；存在 `--dry-run` 明文打印 `llm.apiKey` 与 localhost CSRF/CSWSH 等高危安全缺口。

---

## 1. 所有者已批准的五项战略拍板（2026-12-25）

| # | 议题 | 批准决定 | 追踪 Issue |
|---|---|---|---|
| **D-A1** | Phase 0 止血边界 | 先落地纯安全/生命周期止血（`#121`），再集中落地 MDP/反思/GS/计量/统计 P0 修复（`#122`），切出清晰的基准指纹边界 | `#121`, `#122` |
| **D-A2** | 主激励目标对齐 | 将 `SYSTEM_PROMPT`、在线 `score` 块、反思输入、策略晋升闸与基准主轴统一到**经济口径（`operatingProfitPerGameDay` 为主、`deliveredRun` 为伴随）** | `#124` |
| **D-A3** | 解耦 GS 隐性策略 | 移除 GS 自动满额借款，开放 `set_loan`、`order_mode`（含 `full_load_any`）、初始车队/车型可选参数、`cancel_job`，并将 `freightAttribution` 暴露给在线决策 | `#124` |
| **D-A4** | 运行时与前端路线 | 补齐 `AgentHarness` 缺失能力后翻为默认并收敛单后端（`#125`）；前端保持无构建链但迁向原生浏览器 ES Modules（`<script type="module">`）消除全局命名空间与 `node:vm` 摩擦（`#126`） | `#125`, `#126` |
| **D-A5** | 跨局记忆下一代形态 | **优先**将记忆层收口为 **“结构化世界无关特征表征 + 全量按需 `recall()`”**，配合 GS `Save()/Load()` 解锁真反事实 fork | `#123`（联动 `#107`） |

---

## 2. 四维度源码级审核证据清单

### 2.1 Agent Harness 与 RL 环境 Co-Design（`src/agent/`）

- **P0 `sinceLastDecision.actions` 每轮被清空**（`src/agent/decision-loop.ts:527-532`）：`recordAction(tracker, a)` 写入旧 `tracker` 后立即被 `tracker = emptyTrackerAfter(...)` 覆写；同行 `baselineOf(preSnap, ctx.gameDay())` 混拼决策前快照与决策后日期。
- **P0 `extractPlanFromMessages` 跨决策串话**（`src/agent/loop.ts:313-324`）：逆序查找 `assistant` 消息未在当前 `user` 提示边界停止，预算截断（`terminate: true`）或无 JSON 回复时会重放上一决策的计划与 `wait_until`。
- **P0 `set_route_vehicles` 读全公司车数违背 J4**（`src/agent/tools/index.ts:299-350`）：以 `c0?.stats?.vehicles` 代替目标线路车数，多线路下谎报 `grow/shrink` 方向并绕过 0 车防呆。
- **P1 暂停/冻结与调度竞态**：冻结期间 `set_pause(true)` 使 `scheduler.pause()` 永久停摆而 `freeze.release()` 解冻世界（`runner.ts:391-438`）；三方共用标量 `worldHeldSince`；`wait_until` 切换不清空旧 `waitCondition`（`decision-loop.ts:243-251`）；`scheduler.ts:223-224` 在决策开始前而非完成后更新 `lastDecidedAt/Day`。
- **P1 观测/归因不对称**：`hub.getFreightAttribution()` 未暴露给模型；`runDecision` 在 `cargoTotals`/`industries` 为空时整块丢弃 `cargo`（含目录与链路，`loop.ts:125-137`）；`prebuilt` 活分数未扣 `deliveredAtReady`（`decision-loop.ts:138-149`）；`inspect_route` 文案写死 `"bus line ... passengers waiting"` 且漏接货运产业端；`capabilities()` 的 `TOOL_WIRING` 漏检 5 个 L2 工具与 `set_pause`；`SYSTEM_PROMPT:55` 仍写过时的“公司名携带相位”。
- **P1 KV Cache 击穿与每轮同步读盘**：`pruneStaleWorldDumps`（`context.ts:110-146`）每轮改写历史消息破坏 KV 前缀缓存；`scoreHistoryProvider`（`runner.ts:1055-1066`）每轮 LLM 往返同步读盘 `readMetrics()` 且叠出 3 条连续 `user` 消息；`slimOldDecisionPrompt` 漏删 `events`/`routes`/`history`。
- **P1 双后端漂移**：裸 `Agent` 无 `payloadHash` 与传输重试事件；`AgentHarness` 强制全局串行、不传 `AbortSignal`（`canceller.cancel()` 未调用）、漏接 `retry_end`、缺 `thinkingBudgets` 与显式 `cacheRetention`。

### 2.2 游戏引擎桥接、Admin 协议与 Squirrel 执行层（`src/game/`）

- **P0 `BridgeV1`/`ExecCore` 零 `Save()/Load()`**（`bridge-gs/main.nut:1723-1780`）：读档后 `_routes`/`_doneJobs`/`_retiredJobs`/`_queue`/序列号/货运累加器全清零，fork 后对前缀线路失明失控且新建 job ID 撞车。
- **P0 客运建站放弃永久死锁**（`bridge-gs/main.nut:384-387`）：`TryBuildStation` 在 `slot.tried > 24` 返回前未置 `_stage = "done"`，整个执行器永久卡死。
- **P0 伪 FIFO 队列**（`bridge-gs/main.nut:224-232`）：`FindNextJob()` 取最小 `q.job`，导致客运（`100+`）永远插队货运（`1000+`），且 `_queue` 不清理已完成项。
- **P1 执行器状态机与阻塞缺陷**：`Trim()` 用整数字节比字符串 `" "` 恒为空操作（L1804–1812）；`BuildBusRoute` 丢弃已规划 `siteD` 却在 ack 谎报（L3852–3867）；`CheckAddVehicles` 清空并丢弃施工期请求且克隆部分失败时写死 `applied = want`；`ProcessFleetRefits` 未按车 ID 追踪会泄漏/二次触发；`RetireRoute` 先发车回库再检查是否施工中；`ConnectDepotToStation` 单 tick 可跑 30 万步 AyStar；`SegmentProbe` 严格曼哈顿约束易 `rd_stuck`；`GSAdmin.Send` 无分片、无尺寸检查、忽略返回值；单文件夹杂 ~650 行历史死代码。
- **P0 协议与计量器缺陷**：
  - `FrameStreamParser`（`admin-protocol.ts:236`）遇 `size < 3` 永久卡死；`AdminClient` 重连不重置 `parser`、`rcon`/`rconAwait` 混用错配 `ServerRconEnd`、`close()` 不清定时器；`patchOpenttdCfg` 正则不支持末尾 `[network]` 节。
  - `delivery-meter.ts` + `world-state.ts:501` 因 `Date` 滞后导致跨季双计且 `quarterOf(null)` 污染 `complete`，而 `payload-parsers.ts:59` 丢弃了引擎自带的精确 `old_economy[0].delivered_cargo`。
  - `operating-profit.ts:114-127` 跨年 `delta = 0` 丢弃年初首段利润，且 `retired` Map 按可回收 `VehicleID` 键覆盖旧车利润。
  - `profit-meter.ts:184,198-200` 假设起始净资产 `0n`（不兼容存档 fork），且仅靠 `dIncome !== dNet` 判跨年易漏判。
- **P2 死代码**：`blueprint.ts`、`gs-events.ts` 生产零引用；`v02-runner.ts` 在 P1-1a 后已坏且 `teardown()` 泄漏僵尸进程；`executor-status.ts`（570 LOC）靠 `composePhaseText` 反向拼接电报字符串。

### 2.3 自进化记忆、信用分配与实验统计学（`src/evolution/`, `scripts/`）

- **P0 反思 `convertToLlm` 删光 `toolResult`**（`src/evolution/reflection-run.ts:159`）：破坏 R2b 校验重试循环，单测因 scripted faux provider 未查消息配对而漏过。
- **P0 反思对经济结果盲视**：`buildReflectionPrompt()`（`reflect.ts:198-235`）未渲染 `operatingProfit*`/`netCashFlow`/`*PerDecision`；`routeLedger.lines()` 剥离车数/候客/利润/交付；`LessonMetric` 不含 `operatingProfit`；`isSpeculative()` 生产零调用。
- **P0 策略库永不启用 & 零单线归因**：`strategies.ts:356` 固定 `enabled: false`，所有自动化实验脚本均未启用；将公司级利润硬盖章给每张策略卡；`isValidSample()` 仍查净现金流 `profitPerDay`。
- **P0 跨图 ID 污染 & `recall()` 空转**：`route-facts.ts` 无上限注入 `towns 9->12` 等地图私有 ID 到 `maxContextTokens` 之外（污染 `fork-probe`），货运文案错写 `"passengers waiting"`；`deps.recall` 仅检索已注入的 8 条 lesson（`runner.ts:963`）；`route-features.ts` 仅用于只读看板且缺距离带/人口档/连续运营利润。
- **P0 统计公式与口径偏差**：`paired-arms.ts:734` 把已含 $\sqrt{2}$ 的 `pairedCv` 传入双样本 `16*(cv/effect)^2` 高估样本量 **2 倍**；`learningCurve` 误用均值公式算斜率功效；5 处小样本 naive percentile bootstrap 覆盖不足；`mannWhitneyTwoSided` 缺 tie correction；`normalized.ts`/`scorecard.ts`/`bench-stats.ts` 除以 `m.decisions` 而非 `m.actionAnswers`；`paired-arms.ts:394` 在 `AGENT_HARNESS=1` 下会因 `payloadShapeHash` 含记忆文本把有效配对判废。
- **P0 持久化与脚本债**：实验目录与 `ledger-snapshots/` 均默认落于 macOS `/tmp`（D179/D187/D196 失文件根因）；多处无锁裸 `writeFileSync` 与固定 `.tmp` 路径；`appendStrategies` 每次全池追加 $O(k^2)$ 膨胀；`scripts/bench.ts` 漂移于 `run-experiment.ts`；`fork-probe.ts:302` 写入 `[object Object]`。

### 2.4 工程架构、CLI/Web 安全、前端与文档卫生

- **P0 `--dry-run` 明文泄露 `llm.apiKey`**（`src/cli/run.ts:505-509`）；默认 `adminPassword` 硬编码 `"openttd-admin"`。
- **P0 Localhost CSRF & CSWSH**（`src/web/server.ts`）：缺少 `Host`/`Origin`/`Content-Type` 校验与 WS `Origin`/`maxPayload`/`bufferedAmount`/心跳；`GET /api/llm/catalog/:id/refresh` 触发外发写盘；静态文件检查 `startsWith(PUBLIC_DIR)` 缺少 `path.sep`；`stop()` 未调 `closeAllConnections()`。
- **P1 并发/泄漏/前端缺陷**：`FileCredentialStore` 写竞态与共享 `.tmp`；`runner.ts`/`serve.ts` 信号监听与定时器泄漏及 `stop()` 漏调 `planQueue.cancel()`；`live.html:198` `:class="brainIsReal ? '' : 'warn'"` 漏调 `()`；`i18n.js` 监听 `document.body` 同步全树扫描与双重正则匹配。
- **P2 分层倒置、巨石文件与门禁盲区**：`game -> agent` 与 `config -> agent` 目录级分层倒置；`web/server.ts` 220 行 `unknown` hook 绕过 TS 校验；8 个 >1000 LOC 巨石文件；`pnpm run build` 因 `noEmit: true` 无产物；`test/unit/preflight.test.ts` 探测本机端口违背 `AGENTS.md` §5；`dashboard:smoke` 未接入 CI；多处文档与代码漂移（详见本次同步修复提交）。

---

## 3. 分阶段实施顺序（追踪见 `ROADMAP.md` 与 GitHub Issues）

| 阶段 | Issue | 核心目标 |
|---|---|---|
| **Phase 0a** | `#121` | 安全止血（密钥脱敏、随机密码、CSRF/CSWSH、路径穿越）、凭证/进程/监听器泄漏、前端 `brainIsReal()` 与 `i18n.js` 性能修复 |
| **Phase 0b** | `#122` | MDP 闭环（`since.actions`/`extractPlan`/`set_route_vehicles`/`set_pause`）、反思 `toolResult` 与经济事实、GS 死锁/FIFO/状态机、Admin 帧解析与计量器/配对功效公式修复 |
| **Phase 1** | `#123` | GS `Save()/Load()` 解锁真反事实 fork + 世界无关特征表征替代跨图 ID + 全量按需 `recall()` + 脱离 `/tmp` 持久化 |
| **Phase 2a** | `#124` | 解耦 GS 隐性策略（`set_loan`/`order_mode`/车型与初始车数/`cancel_job`）、在线货运归因注入、主目标统一至经济口径 |
| **Phase 2b** | `#125` | Append-Only KV Cache 友好上下文架构 + `AgentHarness` 能力补齐与单后端收敛 |
| **Phase 3** | `#126` | 拆解巨石模块、修复目录分层倒置、清理死代码、前端渐进原生 ESM、CI 接入 `dashboard:smoke` 与强化卫生守卫 |
