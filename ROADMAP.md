# ROADMAP — OpenTTD LLM Agent Framework

> **本文件只收录「未完成的进度与计划」**：里程碑状态、下一步做什么、验收标准。
>
> **不收录**（按 `AGENTS.md` §9 的文档职责表，冲突以该表为准）：
> - 各版本**已经做了什么** → `CHANGELOG.md`（唯一权威）
> - 开发准则 / 铁律 / 提交卫生 → `AGENTS.md`
> - 系统事实与协议细节 → `SPEC.md`、`docs/`
> - 踩过的坑与教训 → `MEMORY.md`
> - 2026-12-25 全仓架构与 Co-Design 审查证据与五项拍板 → `docs/CODESIGN-AUDIT-2026-12-25.md`

---

## 里程碑（SPEC §9）

| 里程碑 | 内容 | 状态 |
|---|---|---|
| **M0–M2** | 环境钉死 / 观测闭环 / 最小决策闭环（含 GS-only 执行器） | ✅ |
| **M3** | 进化闭环（结算 / 反思 / lessons / 特征层 / 对照） | 🔵 重构中（`#122`/`#123` 修复断链并转向世界无关特征 + 全量 `recall()`） |
| **M4 / D** | 脚手架成熟化 + 基准评测 + RL Co-Design 升级 | 🔵 D0–D5/D6a–b/F4/P3 完成（`SPEC.md` §10.114–§10.115）；进入 **Phase 0–3 架构升级** |

---

## 🔵 当前阶段：Phase 0–3 架构与 RL/Harness Co-Design 升级（2026-12-25 拍板）

> **审查依据与五项拍板**：`docs/CODESIGN-AUDIT-2026-12-25.md`；总跟踪 Issue `#1`（联动 `#107`）。
> **实施顺序（第一性原理）**：先止血安全与测量/反馈断链（Phase 0），再修好 GS `Save()/Load()` 与世界无关特征记忆闭环（Phase 1），随后解耦 GS 隐性策略、对齐经济目标并改造 Append-Only KV Cache + 单后端收敛（Phase 2），最后拆解巨石模块与升级前端/CI 卫生（Phase 3）。

| 阶段 | Issue | 做什么 | 验收 | 状态 |
|---|---|---|---|---|
| **Phase 0a** | `#121` | **安全与稳定性止血**：`--dry-run` 脱敏 `llm.apiKey`、随机 admin 密码、`web/server.ts` Host/Origin/CSRF/CSWSH 与 WS 背压、`FileCredentialStore` 串行写、`runner.ts`/`serve.ts` 监听与队列泄漏、`live.html` `brainIsReal()` 与 `i18n.js` 局部监听 | 单测覆盖全部安全与泄漏项；`pnpm run gate` + `dashboard:smoke` 全绿 | ✅ |
| **Phase 0b** | `#122` | **MDP / 反思 / GS / 计量 / 统计 P0 修复**：修 `sinceLastDecision.actions` 清空、`extractPlanFromMessages` 越界、`set_route_vehicles` 单线车数、`set_pause` 与冻结冲突；修反思 `convertToLlm` 保留 `toolResult` 并注入经济事实；修 GS `TryBuildStation` 死锁 / 真 FIFO / 状态机；修 Admin 帧解析与重连；解析 `old_economy[0]` 消跨季双计、修 `operating-profit` 跨年/ID 复用、`profit-meter` 读档基线、配对功效 2× 公式与 `actionAnswers` 分母 | 每项缺陷先红单测后转绿；`pnpm run gate` 绿；真机验 `since.actions` 与反思重试 | ✅ |
| **Phase 1** | `#123` (`#107`) | **真反事实 Fork + 世界无关特征记忆闭环**：`BridgeV1`/`ExecCore` 实现 `Save()/Load()`（读档保路线/队列/编号/监控）；停止跨图注入原始 ID `route-facts`，转结构化特征（距离带/人口与产能档/连续运营利润）+ 全量按需 `recall()`；实验与快照迁出 `/tmp` | 读档后可管理前缀线路且 job 不撞车；`recall()` 覆盖全量库；跨图注入零原始 ID | ✅ |
| **Phase 2a** | `#124` | **RL 环境 Co-Design**：移除 GS 强制满额借款并新增 `set_loan`；建线工具开放 `engine`/`initial_vehicles`/`order_mode(full_load_any)` 与 `cancel_job`；在线 `decision-context`/`inspect_route` 注入 `freightAttribution`；对齐 `SYSTEM_PROMPT`/分数块/反思/策略闸/基准主轴至经济口径 | J1–J4 守卫全绿；真机验证新原语与货运归因闭环 | ✅ |
| **Phase 2b** | `#125` | **KV Cache 与单后端收敛**：停改写历史消息（Append-Only 前缀缓存 + 开局一次性冻结记忆快照，消除每轮同步读盘）；补齐 `AgentHarness` 的 `AbortSignal`/`retry_end`/`thinkingBudgets`/`cacheRetention` 并收敛单后端 | 单测断言前缀不可变；真机过 `AGENTS.md` §5.1 八条并验证缓存命中 | ✅ |
| **Phase 3** | `#126` | **工程架构现代化**：拆解 `bridge-gs/main.nut`（`require("exec-core.nut")` + `SafeSend`）、`tools/index.ts` → `queries.ts`、`metrics.ts` → `stats.ts`；消 `game->agent`/`config->agent` 分层倒置；清 `blueprint.ts`/`gs-events.ts`/`v02-runner.ts` 与 `--v02`；前端渐进原生 ESM（`esm/bootstrap.js`）；修 `preflight.test.ts` 端口依赖、`tsconfig.build.json` 与脚本 bug；CI 接 `build` + `dashboard:smoke` | `gate` + `build` + `dashboard:smoke` 全绿；分层与 README 镜像守卫通过 | ✅ |

---

## 待办（非架构升级的既定后续项）

| # | 事 | 验收 | 位置 |
|---|---|---|---|
| 1 | **重跑受控实验（Phase 0–2 落地后）**：在修复计量/功效/记忆与动作面后，用固定前缀存档（Save/Load 完备）+ 对称随机臂序重跑记忆 A/B、模型矩阵与学习曲线；未测旋钮（`sessionId` 缓存、`deliberation off-vs-low`）同步标定 | 预登记固定样本或正式群体序贯边界，报出 CI 与 n（或具名不可判定） | `SPEC.md` §10.113 / `#1` |
| 2 | **Dashboard 剩余细项**：回放面板步骤摘要结构化本地化（取代服务端英文散文）、Compare 归一化表补条形、单局图旁提示「样本不足，看不出趋势」 | 中文界面无散文；`dashboard:smoke` 全绿 | `docs/DASHBOARD-VISUALIZATION-PLAN.md` |
| 3 | **D3(b) UnoCSS CLI 是否放行** | 所有者决定；不放行则保持现状 | `docs/FRONTEND.md` §6.6 |

---

## 怎么跑（实测过的命令）

```bash
# 真机单局（隔离目录/端口；不碰本机 8187 serve）
OPENTTD_DATA_DIR=/tmp/pXX OPENTTD_ADMIN_PORT=3991 OPENTTD_GAME_PORT=3993 \
  pnpm run cli --agent --demo-seconds 300 --game-days 150 --web-port 8198 --seed 11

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
- 真机实验的隔离/清理/禁则与环境事实见 `MEMORY.md` §0.4 与 `docs/STARTUP-AND-LIFECYCLE.md`。
