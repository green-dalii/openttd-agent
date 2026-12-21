# SPEC — OpenTTD LLM Agent Framework

> **文档边界**（范围以 `AGENTS.md` §9 为唯一权威）：本文件是**系统是什么** +
> **已验证的系统事实**（协议字节布局、游戏机制、架构取舍 ADR）。
> **不收录**：进度/待办（→ `ROADMAP.md`）、版本历史（→ `CHANGELOG.md`）、
> 过程教训（→ `MEMORY.md`）、怎么用（→ `README.md`）。

> 状态: **v0.2 — 用户已拍板（D1-D10）+ 已固化两轮可行性调研 + M0/M1 实测闭环**
> 版本: 2026-09-08
> 作者: Pi (pi-shift-router SMART tier)

---

## 0. 目标与范围

构建一个 **Node.js / TypeScript** 单体框架，让 **LLM Agent**（基于 `@earendil-works/pi-agent-core`）能够：

1. **自主玩 OpenTTD**：接管一家运输公司，构建并运营盈利的交通网络（公路/铁路/车站/车辆/订单）
2. **自进化**：跨多局游戏，通过「记忆蒸馏 + 策略库 + 指标追踪」三种机制持续改进
3. **可视化**：Web 仪表盘实时展示进度、指标、目标达成度、LLM 推理、事件流
4. **可复现实验**：相同 seed 可重放、可对比、可审计

**边界**（本版本不做）:
- 多 Agent 竞争 / 多人游戏（D8 答案: 单 Agent 起步，架构预留）
- 外部世界地图 / 真实地理（arena 的 Google Maps 集成，非核心）
- Agent 之间经济交互（付费/市场）
- 游戏内 GUI 自动化（截图 CV 识别）—— 全部走结构化 Admin/GS/AI 通道

---

## 1. 第一性原理核心矛盾与解法

### 1.1 节拍矛盾
OpenTTD 是**连续时钟仿真**（tick 驱动），LLM 是**慢思考离散推理**（一次 1-30s）。

**解法（2026-09-17 现状，勿按旧文字实现）**: 时间可控的**默认手段不是暂停**，
而是「**快照 + 增量汇报 + 队列化动作**」：
1. LLM 收到「需要决策」信号（阶段变化 / 事件 / 间隔 / 模型自定的 wait_until）
2. **决策前**采集快照（`preSnap`）——不暂停游戏
3. 喂给 LLM；同时把**思考期间世界发生的变化**如实汇报（`sinceLastDecision`：
   金额/收入/车辆/阶段/动作/事件）——模型知道世界动过，而不是以为世界没动
4. LLM 产出结构化决策（计划 / 即时命令 / 等待条件）
5. 动作经 RCON（服务器级）或 GS 通道下发，在 executor 里**FIFO 排队**执行；
   晚到的动作仍会按序落地（§10.39）
6. 动作异步执行；结果事件（含 rcon 回执，§10.59）回流；需要再决策时回到 1

> **历史**（结论与教训见 `MEMORY.md`，此处只留现状）：原设计是"决策前 `pause`"，
> 2026-09-12 废除、2026-09-17 实测翻案（§10.59/§10.60）⇒ 冻结回到**可选**的
> `--freeze`，但它要付吞吐（§10.61：frozen delivered 0/5 vs unfrozen 2/5）⇒
> **默认不冻结**；重测决策质量必须**按游戏时间对齐**。

### 1.2 动作面矛盾（本次调研最重要的发现）
OpenTTD 有**两个动作面**，能力完全不同：

| 动作面 | 能力 | 能做什么 |
|---|---|---|
| **RCON / console** (Admin Port TCP) | 服务器级 | `pause/unpause` `save/load` `newgame` `say` `money` `start_ai/stop_ai` `exec .scr` `set` `reset_engines` `give` `reload_ai` `rescan_ai`… |
| **Squirrel AI / GS API** (游戏内) | 完整 DoCommand | `AIRail.BuildRail` `AIStation.BuildStation` `AIRoad.BuildRoad` `AIVehicle.BuildVehicle` `AIOrder.*` `AIDepot` `AITile` + 完整 Pathfinder 库 |

**关键结论**: RCON **无法**铺铁轨/建站/买车/设订单。真正「玩」必须有一个**游戏内伴生 AI**（executor）充当 LLM 的「手」；LLM 是「脑」，通过管理端口下发**高层动作指令**，由 executor 用完整 AI API 落地。

**三方独立先例**（调研记录见 `MEMORY.md`）：`jplattel/openttd-llm`（外部进程写
`commands.nut` ⇒ Squirrel AI 执行）、`walter-grace/agent-openttd-arena`（Admin↔GS 双向
JSON + GSSign 标牌邮箱）、`OpenTTDLab`（受控 Squirrel AI + admin port）⇒ 模式成立。

---

## 2. 已验证的通信事实（OpenTTD 15.x）

> 首次验证在 **15.0**；2026-10-24 在 **15.3** 上复测了本文件依赖的链路
> （admin JOIN / 订阅 / GS 消息 / 事件回流：真机多局，`meta.gameVersion=15.3`）。
> 本机二进制路径与版本见 `ROADMAP.md` 的环境事实。

### 2.1 Admin Port (TCP)
- 端口默认 `3977`（`openttd.cfg: server_admin_port`），当前机器已配置
- **端口是机器级资源，同机每个使用者各占一段**（2026-12-09 真机）：**交互式 Dashboard** 用默认的 `3977`（admin）/ `3979`（game）；**批量实验 runner** 用**自己的**段 `4977`/`4979`（`scripts/lib/experiment-ports.ts`；操作者显式设 `OPENTTD_ADMIN_PORT`/`OPENTTD_GAME_PORT` 则尊重它）。⇒ 之前两者都用默认端口 ⇒ 只要有一个批次在跑，Dashboard 的「开始」就必然失败（报错点名占用者，人误以为撞上了别人的东西 ⇒ 其实撞上的是**自己的另一个使用者**）⇒ 守卫：两边的默认端口**不许**再漂回同一个（`test/unit/experiment-ports.test.ts`）
- `allow_insecure_admin_login = false` → 需 **secure auth**（authorized keys 或 PAKE password）；或用 `-p`/配置开明文调试
- 协议: 长度前缀(LE u16) + type(1B) + payload
- 订阅（push）: `DATE/COMPANY_INFO/COMPANY_ECONOMY/COMPANY_STATS/CLIENT/CHAT/CONSOLE/CMD_NAMES/GAMESCRIPT`
- 频率: `POLL/DAILY/WEEKLY/MONTHLY/QUARTERLY/ANUALLY/AUTOMATIC`
- 命令: `AdminJoin/JoinSecure`, `AdminUpdateFrequency`, `AdminPoll`, `AdminRcon`, `AdminChat`, **`AdminGameScript`** (→GS JSON), `AdminPing`

### 2.2 原生观察源（无需自建）
| 源 | 内容 |
|---|---|
| `SERVER_DATE` | 游戏日期 |
| `SERVER_COMPANY_*` | 公司信息（名/颜色/总裁），economy（现金/贷款/收入/支出），stats（车辆数/货运量/利润） |
| `SERVER_GAMESCRIPT` | GS 通过 `GSAdmin.Send(table→JSON)` 推的状态（≤1450B/条），**rich state: 城镇/工业/路线/车辆/事件** |
| `SERVER_CONSOLE` | GS/AI 的 `GSLog/AILog` 输出（macOS .app 会丢 AILog → 需规避） |
| RCON poll | 需要时主动取快照 |

### 2.3 双向 Admin↔GameScript 通道（15.x 核心）
- **Admin → GS**: `AdminGameScript` 包 (JSON 字符串) → GS 收到 `ScriptEventAdminPort`, `GetObject()` 取 JSON table
- **GS → Admin**: `GSAdmin.Send(table)` → JSON → `SERVER_GAMESCRIPT` 包
- GS 只能有一个（`one GS per game`）→ 我方 bridge GS 是唯一 GS，负责: 状态推送 + admin 命令分发 + 蓝图落地为标牌

### 2.4 AI executor 与 GS 的「标牌邮箱」
- GS 放 `GSSign` 标牌（`NUTZ:bp:<job>:S/E/W/D:...`），AI 用 `AISignList()` 轮询读到 → 按蓝图执行
- 反向 (AI 状态→外部): **AILog 在 macOS .app 被丢弃** → arena 用「公司名编码」`SetPhase()` (`"Nutz <phase> j<job> r<routes>"`) + admin 轮询 COMPANY_INFO 读回；或用 GS 转发
- AI 不能直接收 admin 消息 → 一切外部命令先到 GS，GS 转标牌/事件给 executor

### 2.5 公司沙箱/API
- AI 每公司一个，`Start() { while(true){ ...; Sleep(n);} }` 循环
- 动作全部异步排队（DoCommand），错误码经 `AIEvent` + `GetLastError()`（如 `ERR_AREA_NOT_CLEAR`）
- 可选 `AICompany.SetName/SetPresidentName`；`SetLoanAmount(GetMaxLoanAmount())` 融资
- **AI 无任意文件系统访问** → jplattel 的 `commands.nut`（**该项目的文件名**）写入 AI 包目录方案需要 AI 能 `import`/`dofile` 变体（有版本/沙箱风险）；**arena 的标牌方案是干净、跨 15.x、可观测的**（每个标牌=一个可审计事实）。→ **SPEC 采用标牌邮箱为主通道**

---

## 3. 系统架构（已收敛 D1-D3）

### 3.1 拓扑

```
┌─────────────────────────────────────────────────────────────────┐
│ Browser — Web UI (原生 HTML + Canvas, 无构建链)                  │
│  · 实时仪表盘 (经济/得分/时间线/LLM推理/事件流/地图)              │
│  · 进化视图 (指标曲线/策略库/历史局)                             │
└──────────────────────┬──────────────────────────────────────────┘
                       │ WebSocket (Server-Sent Events 也可)      D3=A
┌──────────────────────▼──────────────────────────────────────────┐
│ Agent Runner (Node.js 单进程, TS, ESM)                          │
│  ┌─────────────┐  ┌──────────────┐  ┌─────────────────────────┐ │
│  │ Pi Agent    │  │ Memory/      │  │ Evolution Engine       │ │
│  │ Core Agent  │  │ Strategy     │  │ · post-game reflection │ │
│  │ 实例         │  │ Library      │  │ · lessons 蒸馏         │ │
│  └──────┬──────┘  └──────┬───────┘  │ · strategy 模板化/检索  │ │
│         │ AgentMessage/工具          │ · metrics 记录/可视化  │ │
│  ┌──────▼───────────────────────────▼───────────────────────┐ │
│  │ Game Env Adapter (状态编码/动作编解码/事件总线)            │ │
│  │ · OpenTTDProcessManager   spawn/-D/-G/自愈/退出码          │ │
│  │ · AdminClient (TS net.Socket, 纯手写协议)                 │ │
│  │ · RCONClient / Observer  原生订阅→规范化事件              │ │
│  └──────┬─────────────────────────────────────────────────────┘ │
└─────────┼────────────────────────────────────────────────────────┘
          │ TCP Admin Port :3977 (双向)                     D1=A(直接协议)
┌─────────▼────────────────────────────────────────────────────────┐
│ OpenTTD 15.0 dedicated server (headless, 本机)                    │
│  · Company [0..n) — 我方 agent 占一家                            │
│  · Bridge GS (唯一 GS)  — 状态推送/命令分发/蓝图→标牌            │
│  · Executor AI (agent 公司) — 消费蓝图标牌, 用 AI API 施工       │
└───────────────────────────────────────────────────────────────────┘
```

### 3.2 关键组件职责

| 组件 | 职责 | 禁止 |
|---|---|---|
| **OpenTTDProcessManager** | 启动/停止/守护 dedicated server；`-c` 指向独立配置目录；seed/存档管理；崩溃自愈；干净退出 | 修改用户默认 `~/Documents/OpenTTD` 配置 |
| **AdminClient** | TS 手写 Admin Port 协议编解码；连接/认证/重连；双工事件 | 引入任何 Python 库 |
| **GameEnvAdapter** | 把 admin/GS/AI 原始事件 → 规范 `GameEvent`；把 LLM 高层动作 → GS JSON 命令 | 不在本层做 LLM 推理 |
| **Executor AI (Squirrel)** | 游戏内施工：读蓝图标牌 → `AI*` DoCommand 顺序执行 → 结果经 GS 汇报 | 不做决策；单动作失败可回滚 |
| **Bridge GS (Squirrel)** | 唯一 GS：周期 `GSAdmin.Send` rich state；收 admin JSON 命令；`GSSign` 放蓝图；转发事件/错误 | 不做决策；不碰其他公司 |
| **Pi Agent 实例** | LLM 决策循环：tools(动作), custom AgentMessage, hooks | 不直接碰 TCP/游戏细节 |
| **Memory Layer** | 跨局 lessons + 当局短期记忆注入（`transformContext`） | — |
| **Evolution Engine** | 局结束反思 → 蒸馏 lessons/策略；`metrics` 落盘 | 不做运行时主循环决策 |
| **WebServer** | WebSocket + HTTP 静态服务；把 Agent 事件镜像给浏览器 | 不持有游戏状态 |

### 3.3 目录结构

目录树与"新增文件该放哪"的规则**只有一个权威**：`CONTRIBUTING.md` §3。
此处**不再复制**（复制的副本已经腐坏过一次：曾列出 `rcon.ts` / `gs-channel.ts` /
`action-executor.ts` / `events.ts`，这些文件早已不存在或在重构中消失）。

### 4.1 为什么用 pi-agent-core
| Pi 能力 | 本项目用法 |
|---|---|
| `Agent` 类 + 事件流 | 决策循环本体；事件镜像给 Web |
| `AgentMessage` 声明合并 | 引入 `game_observation` `agent_plan` `action_result` 等自定义消息类型（UI/审计可见，经 `convertToLlm` 过滤） |
| `convertToLlm` | 只把对 LLM 有意义的 message 转出去（观察/结果摘要），避免上下文爆炸 |
| `transformContext` | 注入 lessons/策略库检索结果；剪枝历史 |
| `tools` (AgentTool) | 实际工具集（**17 个**，权威列表见 §4.3 与 `src/agent/tools/index.ts`）。`reflection` **已实现**（§10.77/§10.78）；`train`/`orders` 仍未实现 |
| `beforeToolCall` | 动作合法性预检（钱/状态/冷却），拒绝非法动作并给原因 |
| `afterToolCall` | 记录指标、审计、结果反馈给进化引擎 |
| `shouldStopAfterTurn` | 「这一 turn 结束就停」——执行器完成一轮动作后让出 |
| `steer/followUp` | 游戏中需要紧急重规划时注入 |
| session | 由本仓库的 `src/agent/session-store.ts` 持久化（每局一份）；跨局 lessons 独立存。两条等价后端：裸 `Agent`（默认）与 `AgentHarness`（`AGENT_HARNESS=1`，§10.115） |

### 4.2 决策循环（细粒度）
> **脚手架对模型的完整承诺**（观测面/反馈面/动作面/协议，以及"单机游玩 vs 模型基准"
> 两种模式如何共用同一套脚手架）见 `docs/SCAFFOLD-CONTRACT.md`。
> 本节只写**循环本身**；两处若有冲突，以契约为准（契约是唯一权威）。

每局定义「决策点」（阶段变化 / 事件 / 间隔 / 模型 `wait_until`）。循环:
1. Runner 在决策点**采集 rich state（不暂停，见 §1.1）** → 构造 `game_observation` 消息
2. Agent `prompt()`; LLM 产出 计划（JSON: `goal / plan[] / immediate_action / wait_until / rationale`）
3. 系统校验计划合法性 → 合法则 `unpause` 交给 executor 异步执行
4. executor 按计划施工（可能跨月）；Bridge GS 汇报每步结果
5. 到达下一决策点或「等待条件满足」，回 1

### 4.3 高层动作集（**17 个工具，唯一权威列表**）
以 `src/agent/tools/index.ts` 为准（`capabilities` 由 `src/agent/tools/catalog.ts` 派生，
并有"目录必须等于活工具数组"的防漂移断言）：

| 工具 | 作用 | 改状态 |
|------|------|--------|
| `observe` | 规范化状态切片 | 否 |
| `inspect_vehicle` / `inspect_town` / `estimate_route` / `inspect_route` / `recall` / `capabilities` | L2 查询、线路估算、经验检索、能力目录 | 否 |
| `diagnose_route` | 线路诊断（Issue #113 的诊断面：为什么这条线不交付） | 否 |
| `get_industries` / `get_cargo` | 全图地图面：产业分布、货种目录 | 否 |
| `build_bus_route` / `build_freight_route` | 客运 / 货运线路施工（站、路网、车库、车辆） | **是** |
| `set_route_vehicles` | 车队规模（`V:N` = 本线路应有 N 辆；可扩容/缩编/设为 N） | **是** |
| `set_route_cargo` / `set_route_engine` | 线路改装到某货种 / 换车型（P1-2，§10.110） | **是** |
| `retire_route` | 退役整条线路（卖车 + 注销登记） | **是** |
| `set_pause` | 暂停/恢复游戏 | **是** |

未实现的（`train`/`orders`）属于路线图，不在契约里；`reflection` **已实现**（§10.77–§10.78）。
工具预算：`DEFAULT_MAX_TOOL_CALLS_PER_DECISION = 24`（2026-11-15 由 12 改，见 §10.75）；执行顺序 `executionMode:"sequential"`（§10.75）。

动作统一是**异步 + 可观测**：发出即返回 ack + job_id；executor 阶段事件经 GS→Admin→Runner 回灌；失败返回结构化 error code + 理由，供 LLM 反思。

---

## 5. 自进化设计（D4=C: 三机制并存）

### 5.1 局生命周期
```
新局 (seed, config) → 加载 policy (system prompt + lessons 注入 + 候选策略)
  → 玩到终止条件 (年份/破产/价值阈值/时间预算)
  → 结算: 记 metrics (终值/利润曲线/覆盖率/效率/LLM决策质量) → 反思 (LLM 复盘: 成败归因)
  → 蒸馏: lessons (泛化教训) + strategy (表现好的动作序列模式模板化入库)
  → 下一局 (或同 seed 对比 baseline)
```

### 5.2 三机制
1. **Memory Distillation (lessons)**: 局终反思 → 短 lessons → 语义检索 → 下局开局注入 system。带置信度/来源局，可被后续局覆盖。
2. **Strategy Library**: 把「高收益动作模板」（如 `build_bus_route` 的参数化成功模式：城镇距离/人口阈值/车型选择/扩容触发）存为 strategy 卡片；开局势检索相似上下文注入。
3. **Metrics 追踪**: 每局结构化指标 JSONL；进化引擎可跑「同 seed 对照实验」（有无 lessons/不同策略），产出对比图。

### 5.3 收敛防抖
- 每 lessons 限量、去重、带来源/时间戳；反思 prompt 显式禁止臆测因果（只接受游戏事实佐证）
- 策略入库需通过「价值>阈值 且 已验证局≥2」；**价值的单位** = 本局**运营利润** ÷ 这一局经过的游戏日（阈值 = "年收入目标 5000"，§10.76；口径变更见 `docs/EVOLUTION.md`）
- 进化引擎**只读建议**，规则由人类在 UI 确认后才全局生效（guardrail）

---

## 6. 可视化 (D3=A 原生无构建)

### 6.1 页面/数据
- **WS 事件流**（从 Runner 镜像）: Agent events + GameEvents + EvolutionEvents
- **视图按四个问题组织**：Run（这一局在干什么）/ Compare（谁更强）/ History（这一局能自证）/
  Configure（跑什么）⇒ 具体页面与接口见 `docs/DASHBOARD-API.md` 与 `docs/DASHBOARD-UI.md`
  （本文件不复制那份清单）。
- 状态: Runner 持权威状态，Web 无状态只渲染；断线重连拉全量快照

### 6.2 技术
- HTTP(静态) + WS(@fastify/websocket 或原生 node:http + ws 包最小依赖)
- 前端原生 JS + Canvas：无框架、无打包；数据驱动渲染
- 一张 index.html + 少量 js/css

---

## 7. 技术选型（最终收敛 D1-D7）

| # | 决策 | 结论 |
|---|---|---|
| D1 | OpenTTD 通信 | **A. 纯 TS 手写 Admin Port TCP + 游戏内 bridge GS / executor AI（标牌邮箱）**；不引入 Python |
| D2 | 项目结构 | **A. 单 TS 包 + 清晰模块边界**（上 3.3） |
| D3 | Web UI | **A. 原生 HTML+Canvas+WS**，无构建链 |
| D4 | 进化粒度 | **C. 多机制并存**（lessons+strategy+metrics）§5 |
| D5 | 目标 | **A. 单目标起步: 到 N 年最大化公司价值**（可在 config/UI 切换为多指标面板） |
| D6 | LLM | **MiniMax-M3 主推 + 至少一个对照**（全走 pi-ai provider 抽象，首版配 deepseek/glm 任一即可；架构天然多 provider） |
| D7 | 持久化 | **JSONL（Pi 原生）+ savegame 文件 + metrics JSONL**；不引入 SQLite（除非后续跨局分析需要） |

补充决策:
| 追加 | 结论 |
|---|---|
| D8 | 多 Agent? **否（v0.1）**，但 company_id 与 runner 隔离使未来可加 |
| D9 | 一局长局 vs 短局重复? **两者都要**：CLI 支持 `--episode-length`（默认玩到 2030 或破产/价值停滞），进化靠多短局，演示靠长局 |
| D10 | Replay/录像? **是**：每局存事件 JSONL + 关键 savegame 快照；Web 可回放时间线（重放不做像素级，是结构化事件重放） |
| D11 | **Admin 认证(v0.1)**：隔离 data-dir 内 `allow_insecure_admin_login = true` + **随机强密码** + 仅绑定 127.0.0.1；不实现 secure-auth 握手（安全边界=本机回环）|

---

## 8. 鲁棒性/工程约束

1. **进程隔离**: OpenTTD 崩 → runner 存活 → 自愈重启（同 seed 续档 or 新档按策略）
2. **优雅退出**: SIGINT/SIGTERM → pause → save → flush 全部 JSONL → 关 agent → 关 server
3. **超时/重试**: 所有 admin RCON/GS 命令带超时；LLM 流式错误走 pi retry
4. **状态权威单一**: Runner 内存权威，避免双写竞态；事件带单调 seq
5. **审计**: 动作/结果/LLM 决策全落 JSONL（结构化，可 grep/回放）
6. **配置/测试/类型/模块边界** 的准则见 `AGENTS.md` §2 与 §4–§5（本文件不复制条文）：
   单 zod schema、隔离 data dir、unit→integration→e2e 三层、strict TS、共享类型单一事实源、
   每模块写明职责与禁止项。

---

## 9. 里程碑（实施顺序）

| 里程碑 | 内容 |
|---|---|
| **M0** 环境钉死 · **M1** 观测闭环 · **M2** 最小决策闭环 | 首个可演示闭环 |
| **M3** 进化闭环 · **M4** 打磨 | 进化与打磨 |

**状态不在这里**：完成情况与下一步的唯一权威是 `ROADMAP.md`（本文件只留顺序与内容，
避免两张状态表各自漂移——`AGENTS.md` §9.1）。

---

## 10. 已实测事实速查（本节只写「今天仍为真」的事实）

> **本节不是日记。** 2026-09-23 重写：原先 3780 行的逐轮实验叙事已按职责迁移（改了什么 →
> `CHANGELOG.md`；我为什么错 → `MEMORY.md`；未完成的计划 → `ROADMAP.md`；决策 ADR →
> `docs/*.md`）。这里只留**系统事实**，每条满足三个条件：(1) 今天仍为真；(2) §1–§5 /
> `AGENTS.md` / `README.md` / `docs/*` 里没有；(3) 是事实，不是「我们做了什么」。
> 依据一律写**代码 / 测试 / 上游源码**，不写 `/tmp/...`。**编号保持不变**，其它文档里的
> `§10.x` 指针继续有效。

### 索引（按主题；**编号不变**，其它文档的 `§10.x` 指针继续有效）

> 落位规则（AGENTS.md §9.1）：**一个阶段最多贡献一条**；实施流水进 `CHANGELOG.md`，
> 未完成的事进 `ROADMAP.md`，本节只收"今天仍为真"的事实。

| 主题 | 条目 | 数 |
|---|---|---|
| **A 通信与协议事实** | 10.2 观察信号 · 10.4 命令下发链路 · 10.13 OpenTTD Squirrel… · 10.24 第二条 admin 连接不能给 … · 10.25 GS 可对公司施工并扣公司钱 · 10.66 GS 通道的部分失效：`GSSt… · 10.99 数据的唯一来源边界：admin … · 10.106 事实通道补全与 admin 握手… | 8 |
| **B 执行器与施工** | 10.3 GS-only 施工候选 · 10.10 v0.2：GS 加载、标牌邮箱与双向通道 · 10.14 v0.2 实现: Executo… · 10.15 v0.2.1: 分段贪心铺路解除… · 10.23 执行器阶段的解码契约 · 10.26 决策循环的 freeze/tha… · 10.27 执行器"假死"的真正根因：路径搜… · 10.28 控制台 `pause` 是单向的… · 10.29 执行器跑通完整公交线 · 10.39 NEXT-4 最小切片：执行器队… · 10.40 FIFO 队列真机验证通过 · 10.45 Phase A2：GS 侧类型化… · 10.46 Phase A3：harness… · 10.90 决定性事实：Bridge GS … · 10.92 AB-4a：GS 自建 + 自运… · 10.103 执行器异常：完整文本进事件流 · 10.107 P1-1a：执行器搬进 GS · 10.109 P1-1b 尾巴 + P1-3 … · 10.110 P1-2：动作面扩——选货 / … | 21 |
| **C 决策循环与运行时** | 10.16 v0.2.1 实现: Pi Ag… · 10.18 v0.5.0 实现: 启动门禁 … · 10.19 v0.6.0 实现: 决策循环对… · 10.20 `add_vehicles` 的… · 10.21 两个 runner 的事件转发契… · 10.30 `seconds` 从未限制运行… · 10.35 心跳被当成「变化」—— 决策循环… · 10.36 新闻门：phase 按阶段门控，… · 10.37 新闻门之后的第一次校准跑 · 10.38 校准跑 #2：session h… · 10.47 Phase B-3：signal… · 10.48 Phase B-4a：决策循环纯… · 10.49 Phase B-4b：决策循环体… · 10.50 Phase C：结构化记忆 + … · 10.60 已验证的冻结：重新引入暂停，但这… · 10.61 冻结 vs 不冻结：机制成立，但… · 10.68 测量单元本身不可比：墙钟预算 →（含两臂同一条窗口规则）… · 10.69 G1 落地：局以模拟时间结束 · 10.74 与 pi-agent-core … · 10.75 R1 实施结果：执行顺序 / 工… · 10.83 单次请求峰值 5–7k tokens ⇒ 短跑无需压缩（长跑不成立）… · 10.93 `--serve` 的 Star… · 10.101 僵尸局取证：用户看到的那句告警，… · 10.102 世界时钟：一个事实、一个写者、一… · 10.115 决策运行时双后端（harness/裸 Agent，请求逐字相同） · 10.116 模型目录是快照，实时列表要另取 · 10.127 决策节拍：两次决策之间固定游戏日 + 模型思考时冻结… | 27 |
| **D 观测面与测量** | 10.128 运行面的读数形式：条形 + 图例读数，缺读数与真实零各有形态 · 10.1 动作面 · 10.53 NEXT-2 N2-1：线路经济… · 10.55 NEXT-2 N2-4：主指标换… · 10.59 工具必须能观测自己的效果：rco… · 10.65 流量指标的测量缺陷：`deliv… · 10.67 校准 #2：仪器缺陷不是方差来源… · 10.71 G2 落地：把"决定结局的那个过… · 10.72 S0 oracle 梯度：杠杆存… · 10.73 S1/G4 落地：预建场景 · 10.98 城镇与存档：两条"数据一直在、只… · 10.100 P1+P2 实测：产业/货种/公… · 10.105 车队数必须跨线路去重：同屏两个"… · 10.114 D1a：模型看得见自己这局的分 · 10.126 货运：计量（F2）、动作（F3）与归因的地基… | 14 |
| **E 记忆与进化** | 10.22 RL Harness 范围 · 10.31 M3 对照实验结果 · 10.34 M3 第二次 A/B：把决策权交… · 10.41 决策→结果账本接入反思 · 10.42 M3 A/B 第三次重跑：手眼账… · 10.43 为什么记忆无收益：全链路审计 · 10.76 R2 实施结果：经验 = 带实测… · 10.77 R2b 实施结果：反思改走 Ag… · 10.78 M1：反思产出率变成可诊断、可重… · 10.79 M2：把计分规则作为事实写进提示… · 10.80 M3 能力盘点：环境到底允许 a… · 10.82 第一性原理复检：能力面、空缺与协… · 10.84 M3-1b：车队杠杆真正的两处缺… · 10.85 第一性原理复审：离"自主 + 自… · 10.86 M3-2a：每线路登记表 + 退… · 10.87 M3-2b：披露粘滞——让事件相… · 10.88 M3-2c：车队请求对已登记的旧… · 10.89 M4a：`recall` 按需检… · 10.91 AB-1：`capabiliti…| 19 |
| **F 实验方法与统计** | 10.32 第一性原理：M3 测不出差异，是… · 10.33 把决策权交还 agent：城镇对… · 10.52 每局存档+ M3 第五/六次重跑 · 10.56 N2-5 首轮 A/B 判废：臂… · 10.57 N2-5 有效轮次与两个结论 · 10.58 N2-5 oracle 探测：任… · 10.62 NEXT-2 收尾：首个干净判据… · 10.63 校准轮：窗口是方差的主因，实验设… · 10.64 顺序检验 block #1：CI… · 10.70 G3 落地：车队请求的静默无效变… · 10.81 M3-1 真机结果：车队杠杆被阶… · 10.112 P2-3：统计预登记 · 10.113 P2-1/P2-2 代码侧：实验… | 13 |
| **G 产品面与前端** | 10.17 v0.3.0 实现: Dashb… · 10.94 Live 页面运行期的滚动失控与… · 10.95 图表渲染路径：三个真因与"图表健… · 10.96 长跑实测 · 10.97 uPlot 1.6.32 的交互… · 10.104 图表手势、区间读数与列表索引 · 10.117 一份运行配置真值 + 一个解析器 · 10.119 页面起一局：旋钮、预览与“预览即承诺”… · 10.120 因果时间线：一次决策一行，四段证据由 job 连接… · 10.121 Compare 视图是投影：四轴/判定/排除都不是页面算的… · 10.122 结局词表封闭，错误的 hint 只有一份… · 10.123 一局能自证：manifest 全字段 + 分组键来自账本… · 10.124 模型看不见的事实：投影是最后一道闸… | 13 |
| **H 里程碑与实施流水** | 10.6 M0 实测结果 | 1 |

### 10.1 动作面（回答"Admin Port 做不到的操作怎么办"）
**仍为真**：动作面（agent 能做什么）以 §4.3 的工具集为准；环境侧的施工原语见 §10.25。

### 10.2 观察信号（回答"Admin 能否拿到全部/有价值指标"）
**仍为真**：观察信号源见 §2.2；**工具必须能观测到自己的效果，否则必须显式拒绝**（`MEMORY.md` D39/D40）。

### 10.3 GS-only 施工候选（M0 spike 验证）
**仍为真**：GS 可以公司身份施工（`GSCompanyMode`）→ §10.25；因此 GS-only 在**简单地形**上可行（§10.90）。

### 10.4 命令下发链路（三方先例收敛）
**仍为真**：主链路 = Admin → Bridge GS `ScriptEventAdminPort` → 蓝图 → Executor 施工 → GS 回报；标牌邮箱细节见 §2.4。

### 10.6 M0 实测结果（v0.0.1 完成）
**过程** → `CHANGELOG.md`（v0.0.1）。**仍为真的事实**：RCON **不能**铺轨/建站/买车，真正的「玩」必须在游戏内有 AI/GS（§1.2）。
**M1 实测结果（v0.1.0）与 M1.5 崩溃调查**（原各占一条 ⇒ 二者正文自陈"无独立事实"，过程并入本条）→ `CHANGELOG.md`（v0.1.0）+ `MEMORY.md`（A 类）。

### 10.10 v0.2：GS 加载、标牌邮箱与双向通道（2026-09-08）
**过程** → `CHANGELOG.md`（v0.2 spike 与 v0.2 实现）。**仍为真的事实**：GS↔Admin 双向通道见 §2.3；标牌邮箱 = 每标牌一个可审计事实（§2.4）；标牌可见性限制见 §2.4；解码契约见 §10.23。

### 10.13 OpenTTD Squirrel 字符串语义（血泪教训, 2026-09-08）
**仍为真**（Squirrel 字符串语义，唯一权威）：① `s[i]` 取到的是**整数字节值**（不是单字符）；② `':'` 是整数 58（不是字符串）；③ `"7".tointeger() == 7`；④ 切分/查找用 `find()` + `slice()`；⑤ 遍历数组用单变量 `foreach (v in arr)`，双变量 `(k, v in arr)` 的第一个是**下标**。
依据：`src/game/squirrel/executor-ai/main.nut`。

### 10.14 v0.2 实现: Executor 全量施工（S2-S5, 2026-09-09, 真机）
**仍为真**（Executor 四条硬约束）：① 建站/铺路前必须 `AIRoad.SetCurrentRoadType(AIRoad.ROADTYPE_ROAD)`，否则试建恒 false（`ERR_PRECONDITION_FAILED`，寻路邻居集为空 → NOPATH）；② 巴士站出入口朝向由 `BuildRoadStation(t, front)` 的 `front` 决定，挪站址要保相对朝向；③ 车库必须 `ConnectStop` 保证门前有路，否则车**永远**卡在车库；④ 只有静停在车库内的车能卖（上游 `src/vehicle_cmd.cpp:261`）。
依据：`src/game/squirrel/executor-ai/main.nut`。

### 10.15 v0.2.1: 分段贪心铺路解除 AyStar 长路死锁（2026-09-09, 真机）
**仍为真**：长路铺设会**死锁**（见 §10.27）；解法是**分段贪心**。

### 10.16 v0.2.1 实现: Pi Agent「脑」接线 + Provider 配置（2026-09-09）
**过程** → `CHANGELOG.md`（v0.2.1）。**仍为真的事实**：Provider/LLM 配置的合并语义见 §10.93。

### 10.17 v0.3.0 实现: Dashboard 三页化 + 多 Provider 目录 + Agent 遥测（2026-09-10）
**过程** → `CHANGELOG.md`（v0.3.0）。**仍为真的事实**：仪表盘 API 见 `docs/DASHBOARD-API.md`。

### 10.18 v0.5.0 实现: 启动门禁 + Session 生命周期 + 图表语义（2026-09-11）
**过程** → `CHANGELOG.md`（v0.5.0）。**仍为真的事实**：启动门禁与 session 生命周期见 `docs/STARTUP-AND-LIFECYCLE.md`。

### 10.19 v0.6.0 实现: 决策循环对齐 SPEC §1.1/§4.2 + 运行控制 + 阶段画面（2026-09-11）
**过程** → `CHANGELOG.md`（v0.6.0）。**仍为真的事实**：决策循环契约见 `docs/AGENT-LOOP-AND-CONTROL.md`。

### 10.20 `add_vehicles` 的真实语义（2026-09-12 实测澄清）
**仍为真**：`V:<count>` 的语义 = 「本线路应当有 N 辆」（不是「再加 N 辆」）；工具已由 `add_vehicles` **更名为 `set_route_vehicles`**（双向：扩容 / 缩编 / 设为 N）。
依据：`src/agent/tools/index.ts`。

### 10.21 两个 runner 的事件转发契约（2026-09-12 修正）
**过程** → `MEMORY.md`（C 类）。**仍为真的事实**：两个 runner（`src/game/runner.ts` / `src/agent/runner.ts`）的事件转发契约由类型化事件保证（§10.45）。

### 10.22 RL Harness 范围（2026-09-12 重申并固化）
**已删除**：RL Harness 范围声明已被 §4/§5 完全覆盖；**且**曾经「harness 一局 = 一个 session 分支」的假设是错的（§10.82）。

### 10.23 执行器阶段的解码契约（2026-09-12）
**仍为真**（阶段解码契约）：公司名是**唯一的运行时状态通道**，压成电报体（`EX rd s4 r27 d24 p0 j101`），上限 **31 字符**；解码以 `src/game/executor-status.ts` 为准。覆盖 / 粘滞 / 可抢占三种写法见 §10.87。

### 10.24 第二条 admin 连接不能给 GS 发命令（2026-09-12 实测）
**仍为真**：**第二条 admin 连接发 `gameScript()` 不会被 GS 收到**——GS 只读**第一条**连接的 `ScriptEventAdminPort`。要发命令必须复用那条连接。
依据：`src/game/admin-client.ts`（单连接约束）。

### 10.25 GS 可对公司施工并扣公司钱（2026-09-12 真机证实）
**仍为真**：`GSCompanyMode` 下 GS 能以该公司身份 `BuildRoad` / `BuildRoadDepot` / `BuildRoadStation` / `BuildVehicle` / `AppendOrder` / `StartStopVehicle`，**并扣该公司的钱**（真机 `probe_cm`：100000 → 70416）。
另：`GSEngineList` **必须**带 `GSVehicle.VT_ROAD`，否则报 wrong number of parameters；周期性代码块必须先确认公司在（tick ~200 时 `GSCompany.ResolveCompanyID(0)` 仍是 `COMPANY_INVALID`），且**没有订阅者时 `GSAdmin.Send` 静默丢弃**。
依据：`src/game/squirrel/bridge-gs/main.nut`；`docs/EXECUTOR-ARCHITECTURE.md`。

### 10.26 决策循环的 freeze/thaw 必须有 finally（2026-09-12 实证）
**过程** → `CHANGELOG.md`。**仍为真的事实**：冻结/解冻必须在 `finally` 里做（否则异常路径会留下暂停的游戏）。

### 10.27 执行器"假死"的真正根因：路径搜索占满单个 tick（2026-09-12 实测）
**仍为真**：执行器「假死」的真因是**单 tick 内路径搜索占满**；`FindPath(1000)` 对 >~110 tile 的曼哈顿缺口可能 **90s+ 不返回** → 约束在 ≤~60 tile 并分段铺设。

### 10.28 控制台 `pause` 是**单向**的 —— 这就是"执行器假死"的最终根因（2026-09-12 实测）
**⚠️ 已推翻**：本节曾断言「控制台 `pause` 是单向的、这是执行器假死的最终根因」。§10.59 用 rcon 回执**实测推翻**：`pause` 双向可用，假死真因是 §10.27 的路径搜索占满。**不要照本节修。**

### 10.29 执行器跑通完整公交线（2026-09-12 真机验收）
**过程** → `CHANGELOG.md`。**仍为真的事实**：Executor 能跑通完整公交线（站/路/车库/车/订单）。

### 10.30 `seconds` 从未限制运行长度（2026-09-12 实测）
**过程** → `MEMORY.md`。**仍为真的事实**：`--seconds` 曾**不**限制运行长度（墙钟预算问题），现以**模拟时间**结束一局（§10.69）。

### 10.31 M3 对照实验结果（2026-09-12，首次真实数据）
**过程** → `CHANGELOG.md`（M3 首次真实数据）。

### 10.32 第一性原理：M3 测不出差异，是因为 **agent 没有决策可做**
**仍为真**：M3 早期测不出差异，是因为 **agent 没有决策可做**（动作面太窄）；修复方向是把决策权交还 agent（§10.33）。

### 10.33 把决策权交还 agent：城镇对由它自己选（2026-09-12 实施）
**过程** → `CHANGELOG.md`。**仍为真的事实**：城镇对由 agent 自己选（它必须先看事实再决策）。

### 10.34 M3 第二次 A/B：把决策权交还 agent 之后，结果反而更差（2026-09-12）
**过程** → `CHANGELOG.md`。**仍为真的事实**：把决策权交还 agent 后**方差变大**，单轮 A/B 不可判定（§10.63）。

### 10.35 心跳被当成「变化」—— 决策循环一直在被自己的存活信号唤醒（2026-09-12）
**过程** → `CHANGELOG.md` + `MEMORY.md`。**仍为真的事实**：心跳**不是**变化——决策循环不得被自己的存活信号唤醒（那是空转）。
**修复的实测结果与尚未解决的问题**（2026-09-12，原先单列一条 ⇒ 事实并入本条）。

### 10.36 新闻门：phase 按**阶段**门控，而不是按字符串（2026-09-12）
**过程** → `CHANGELOG.md`。**仍为真的事实**：相位要按**阶段**门控，不是按字符串匹配。

### 10.37 新闻门之后的第一次校准跑（2026-09-12，/tmp/cal1）
**过程** → `CHANGELOG.md`。**仍为真的事实**：session horizon（以模拟时间结束）生效后信号链闭合。

### 10.38 校准跑 #2：session horizon 生效，信号链闭合；剩余阻塞点收敛到执行器（2026-09-12，/tmp/cal2）
**过程** → `CHANGELOG.md`。**仍为真的事实**：剩余阻塞点收敛到执行器。

### 10.39 NEXT-4 最小切片：执行器队列化（顺序多线路）（2026-09-12）
**仍为真**：执行器 FIFO 队列化（顺序多线路），且**调度语义属于工具契约**——库的默认值不是契约（`MEMORY.md` D27）。
**修正（2026-09-12）**：FIFO + done 集合 + 契约 + err 通道（原先单列一条 ⇒ 事实并入本条）。

### 10.40 FIFO 队列真机验证通过（2026-09-12，cal6/cal7）
**仍为真**：即使有序队列生效，**下单率本身方差极大**（5 局里可能只有 2 局真的下单）——任何 A/B 必须先承认这一点（§10.63）。

### 10.41 决策→结果账本接入反思（2026-09-12，cal8）
**过程** → `CHANGELOG.md`。**仍为真的事实**：决策→结果账本进 `audit.jsonl`（耐久）；反射用的是**局前快照**。

### 10.42 M3 A/B 第三次重跑：手眼账俱全后的首次有效对照（2026-09-12，/tmp/m3c）
**过程** → `CHANGELOG.md`。**仍为真的事实**：手眼账俱全后才算「有效对照」。

### 10.43 为什么记忆无收益：全链路审计（2026-09-12，应项目所有者质询）
**过程** → `CHANGELOG.md`。**仍为真的事实**：记忆**当初没有量到收益**——不要假设「注入记忆就会更好」。
- 事实（2026-11-14，Issue #104 的后续）：**"没有收益"里有一条是机械原因——晋升闸测错了量**。闸问的是"这条策略赚不赚钱"，却用**净现金流**（含基建/购车/利息）回答 ⇒ **只要这一局还在建线买车，净现金流按构造为负** ⇒ 闸对**任何含建线的策略**永远打不开（真机 M3.1-Flash、seed 11、151 日：净现金流 **-1499.28/日** vs 运营利润 **+14.13/日**，差额 1513/日 全部是基建/购车；Issue #104 只修了分子的**时基**，没修**该用哪个分子**）⇒ 即便"学到了什么"，它也升不了级。⇒ 闸改读**运营利润**（收入 − 运行成本，公司级连续台账见 §10.107），**净现金流仍被报出**（"公司健康"），**两个口径并存**在卡上（`operatingProfitPerDayPerRun` **带自己的局列表** `operatingProfitSessionIds`——两个口径可能覆盖不同的局 ⇒ 按下标对齐会把读数挂到错的局上）；**"没测到"不折叠成 0**（缺运营利润读数的卡 ⇒ **不可判定**、不可晋升，理由写清缺哪个读数）；看板两个口径都显示（只显示一个，看板就会替读者做那个我们刚发现的错误换算）。真机（seed 11，150 日）：反思产出的卡同时带 `profitPerDayPerRun=[-665.01]` 与 `operatingProfitPerDayPerRun=[-2.09]`。

### 10.45 Phase A2：GS 侧类型化事件中继（2026-09-12，calA2）
**仍为真**：GS→Admin 的相位/健康事件是**类型化**的（`src/game/gs-events.ts`），公司名正则已退役；新增字段必须走这条类型化通道。

### 10.46 Phase A3：harness 消费类型化事件，公司名正则退役（2026-09-12，calA3）
**过程** → `CHANGELOG.md`。**仍为真的事实**：公司名正则**已退役**，不得再作为解析手段。

### 10.47 Phase B/C 的结构性事实（2026-09-12/15，calB3–C3；合并 10.47–10.50）
**过程** → `CHANGELOG.md`。**仍为真的事实**：① 信号中枢在 `src/agent/signal-hub.ts`，
`getGsErrors()` 是通道健康的事实来源（§10.66）；② 决策循环的**纯逻辑**与执行体分离，纯逻辑可单测；
③ 记忆是**结构化观察**（带实测读数），不是散文。

### 10.52 每局存档（可回看）+ M3 第五/六次重跑（2026-09-15/16）
**过程** → `CHANGELOG.md`。**仍为真的事实**：每局存档（可回看）是诊断的前提。

### 10.53 NEXT-2 N2-1：线路经济事件（route-stats）——探针全绿（2026-09-16）
**过程** → `CHANGELOG.md`。**仍为真的事实**：线路经济事实（route-stats）必须可从环境查到。

### 10.55 NEXT-2 N2-4：主指标换成收益流 + 标定结果（2026-09-16）
**过程** → `CHANGELOG.md`。**仍为真的事实**：主指标是**收益流**，不是成本。
- 事实（2026-11-11 复核 OpenTTD 15.3 源码）：admin 的 `income` = `-Σ company->yearly_expenses[0]`（`network_admin.cpp`）⇒ 它是
  **当前年迄今的净现金流**（收入科目记为负费用）⇒ **不是运营利润**；年边界 `rotate + fill(0)` ⇒ **跨年归零**。**年长是日历年**：我们的局跑在
  calendar 模式（真机实测 1950-01-15 → 1950-11-02 = 291 天 = 日历天）⇒ 经济年 = 日历年（365/366 天），YTD 读数在 **1 月 1 日**归零；
  `TimerGameEconomy::DAYS_IN_ECONOMY_YEAR = 360` 的注释自己写着 "**when in wallclock timekeeping mode**"（`timer_game_economy.h`）。
- 事实（2026-11-11 复核源码）：**`money − loan` = 任意窗口的净现金流，跨 1 月 1 日成立** —— 每笔费用都做 `money -= cost; yearly_expenses[0][type] += cost`（`company_cmd.cpp`），借款让 `money` 与 `current_loan` 同增同减、贷款利息**按月**计（`economy.cpp`）⇒ `Δ(money − loan) = 窗口净现金流`；且公司创建时 `money = current_loan`（`company_cmd.cpp`）⇒ **`money − loan` 自创建起为 0** ⇒ 最后一条读数的 `money − loan` 就是**本局自创建以来的净现金流**（无年初基线、跨年无关）。
- 事实（2026-11-11）：**admin 的年度/季度读数挂在年/季边界，且顺序对"分段积分"有利**：引擎在 1 月 1 日**先**发 admin 年度读数
  （`network_server.cpp` 的年度定时器优先级 `NONE`），**之后**才把公司费用与车辆利润归零（`company_cmd.cpp` 的 `Priority::COMPANY`、
  `vehicle.cpp` 的 `Priority::VEHICLE`）⇒ 那一刻的年度读数是**上一整年**的完整值；同理 `deliveredCargo` 是**当季**计数（季边界 = 1/4/7/10 月 1 日）。
- 事实（2026-11-11）：**车辆的 YTD 利润是运营利润**：引擎把运输收入记进 `profit_this_year`、把运行成本记成负值（`economy.cpp`）⇒
  `GSVehicle.GetProfitThisYear()` **不含**基建/购车/利息（admin 的 `income` 含）⇒ 门槛要的量引擎侧有，但它**同样在年边界归零**。

### 10.56 N2-5 首轮 A/B 判废：臂划分缺陷（2026-09-17）
**仍为真**：臂划分必须按**首次真实动作**判定；否则会把 control/treatment 判反，得到「方向反转」的假结论（`MEMORY.md` D20）。

### 10.57 N2-5 有效轮次（n=5/臂，500s，/tmp/n2ab2）与两个结论（2026-09-17）
**过程** → `CHANGELOG.md`。**仍为真的事实**：无。

### 10.58 N2-5 oracle 探测：任务梯度成立（2026-09-17）
**过程** → `CHANGELOG.md`。**仍为真的事实**：任务梯度成立（车队规模 ↑ → deliveredRun ↑），但会**饱和**（§10.72）。

### 10.59 工具必须能观测自己的效果：rcon 回执通道 + 两个实测事实（2026-09-17）
**仍为真**：工具必须能观测自己的效果 → 加了 **rcon 回执通道**；并实测两件事：`pause` **双向**可用（推翻 §10.28）、控制台回执可作事实来源。

### 10.60 已验证的冻结（`--freeze`）：重新引入暂停，但这次可观测（2026-09-17）
**过程** → `CHANGELOG.md`。**仍为真的事实**：`--freeze` 是可观测的冻结（重引入暂停，但这次有回执）。

### 10.61 冻结 vs 不冻结：机制成立，但在本任务里**冻结要付吞吐**（2026-09-17）
**仍为真**：冻结机制成立，但在本任务里**冻结要付吞吐**——测量窗口内暂停会减少模拟时间。

### 10.62 NEXT-2 收尾：首个干净判据的 memory A/B —— 方向有利，但 n=5 不足以判定（2026-09-17）
**过程** → `CHANGELOG.md`。**仍为真的事实**：n=5/臂**不足以判定**（首个干净判据的 A/B 方向有利但 CI 含 0）。

### 10.63 校准轮（900s）：**窗口是方差的主因**，实验设计随之改变（2026-09-18）
**仍为真**：**窗口本身是方差的主因**（900s 校准轮）；实验设计因此改为按**模拟时间**与**顺序检验**。

### 10.64 顺序检验 block #1（n=5/臂，900s）：CI 含 0 → 续跑；但诊断指向**设计**而非样本量
**过程** → `CHANGELOG.md`。**仍为真的事实**：顺序检验 block #1 的 CI 含 0 → 问题在**设计/样本量**，不在臂。

### 10.65 流量指标的**测量缺陷**：`deliveredCargo` 是当季计数器（2026-09-18）
**仍为真**（测量缺陷，最常咬人）：`ServerCompanyEconomy.deliveredCargo` 是**本季度已运出**的计数器，**每季度归零**（u16）⇒ `deliveredRun` 是**跨季积分**，`deliveredRunComplete=true` 表示整段无 gap；两臂必须同源，否则回落到 `raw` 并标 `ArmComparison.deliveredSource`。
**它同时含客运**（2026-10-31 核对 OpenTTD 15.3 源码）：admin 发的是 `cur_economy.delivered_cargo`（**按货种的数组**）的**求和**，而客运也记进同一数组（`src/economy.cpp`）⇒ `deliveredRun` **已经是"货物 + 客运"**，旧措辞 "cargo delivered" 是在说谎；分数轴与系统提示都改口（措辞由服务端 `DELIVERED_MEASURE` 给出）。
**⚠ 上一条"拆不开"是误判（2026-11-05 纠正，调研见 `docs/PER-LINE-DELIVERY-FEASIBILITY.md`；根因与教训见 `MEMORY.md` D89/D93/D94）**：
脚本 API **有** cargo monitor（`GSCargoMonitor.GetTownDeliveryAmount` / `GetIndustryDeliveryAmount`，
`script_cargomonitor.hpp` 写着 `@api game` ⇒ Squirrel 侧也导出；真机实测：类存在、调用成功、返回 0）。
当初"拆分永远是空的"是**我们自己的代码**（严格表写入抛异常 ⇒ 整个 `CollectFacts` 中断）。
**真正的限制是**：① monitor 粒度只有**城镇 / 产业**（整个脚本 API 没有 `GetCargoTotal` ⇒
**没有车站 / 线路**）；② monitor **只统计货运**（客运不在它的口径里）。
守卫里"该 API 不存在"那条**删除**，换成"累加器不许用动态键的表"。
依据：`src/game/delivery-meter.ts`、`src/evolution/metrics.ts`、`src/evolution/scorecard.ts`、`src/game/squirrel/bridge-gs/main.nut`；教训 `MEMORY.md` D14。

### 10.66 GS 通道的**部分失效**：`GSStation.IsStationTile` 不存在（2026-09-18）
**仍为真**（GS 通道会**部分**失效）：`GSStation.IsStationTile` **不存在** → 用 `GSStation.IsValidStation(id)`；判据是 `signalHub.getGsErrors()`（`GameMetric.gsErrors`）。通道健康**必须在收益声明之前**打印。
依据：`test/unit/squirrel-api-guard.test.ts`、`src/agent/signal-hub.ts`；教训 `MEMORY.md` D15。

### 10.67 校准 #2（修好仪器后）：**仪器缺陷不是方差来源**，且发现"工具暴走"局（2026-09-18）
**过程** → `CHANGELOG.md`。**仍为真的事实**：修好仪器**不**减少方差（仪器缺陷不是方差来源，`MEMORY.md` D16/D17）——方差来自 LLM 采样本身。

### 10.68 **测量单元本身不可比**：墙钟预算 → 可变模拟时间（2026-09-18）
**两臂比较必须用同一条观察窗口规则**（2026-12-11 审计，P0-b）：`compareArms` 的**两臂**都取自 `measured`（跑满声明视界的局），不能一臂取 `measured`、另一臂取 `real`（含短局）。**为什么**：窗口不等时，臂间差值里混了**两样东西** —— 干预的效应 + 窗口长度的差异；短局少跑一段 ⇒ 花费少 ⇒ 均值高 ⇒ 一个「干预让局变短」的效应会被读成「干预让成绩变好」（反之亦然）。**实测（本仓库真实数据）**：旧口径 treatment 6 局 / 均值 66010，control **5 局 / 96511** ⇒ 差值 **−30501**（读作「记忆更差」）；统一窗口后 control **4 局 / 50118** ⇒ 差值 **+15892**（读作「记忆更好」）⇒ **符号被翻转** ⇒ **旧的 arms 数字不能与新口径混用**。**披露**：被窗口规则排除的局**按臂**分别计数（`treatment N, control M`）⇒ 读者能看到两臂各丢了多少个世界。**不影响**：`paired-arms.ts` 不调用 `compareArms` ⇒ N1 的六对结论不变。**配对的另一条前提（2026-12-15）**：配对问的是「同一个问题，问两次」⇒ **两臂的 manifest 必须一致**（脚手架 `scaffoldHash`、第一个请求的形状、观测面形状、决策节拍、动作预算、provider 退避）⇒ 不一致 ⇒ **那一对作废并具名**（`regime_mismatch`）⇒ 差值里就不会混着口径的变化；**旧行没有 manifest ⇒ 不是口径不一致**（缺记录就还是缺记录）。
**仍为真**（测量单元不可比）：墙钟预算 → **可变模拟时间**；< **180 游戏日**的窗口量的是常数，不可比。`MIN_COMPARABLE_HORIZON_DAYS = 180` 与 `horizonIsComparable()` 使 `run-experiment.ts` 跑**之前**就拒跑。
依据：`src/evolution/metrics.ts`；教训 `MEMORY.md` D18。**墙钟上限在「一次决策进行中」是软的**（2026-12-02 真机：被限流的 provider 把请求挂住 ⇒ 上限不触发 ⇒ 局停不下来）⇒ ⇒ **实验 runner 用外部硬超时兜底**（`runTimeoutSeconds()` = 局自己的上限 + 10 分钟，或 `--run-timeout-seconds`）⇒ 批量实验不会卡死在一个槽位上。

### 10.69 G1 落地：局以**模拟时间**结束（2026-09-18）
**过程** → `CHANGELOG.md`。**仍为真的事实**：一局以**模拟时间**结束（G1）。

### 10.70 G3 落地：车队请求的**静默无效**变成可观测的拒绝（2026-09-18）
**过程** → `CHANGELOG.md`。**仍为真的事实**：车队请求的**静默无效**已变成**可观测的拒绝**（`fleet_unknown<job>` / `fleet_retired<job>`）。

### 10.71 G2 落地：把"决定结局的那个过程"变成 agent 能看见的事实（2026-09-18）
**过程** → `CHANGELOG.md`。**仍为真的事实**：「决定结局的那个过程」必须变成 agent 能看见的事实。

### 10.72 S0 oracle 梯度：**杠杆存在，但会饱和**（2026-09-18）
**仍为真**：车队杠杆**存在但会饱和**（oracle 梯度：9/15/21 辆 → deliveredRun 1088/1511/1598）。

### 10.73 S1/G4 落地：预建场景（施工移出测量窗）（2026-09-18）
**过程** → `CHANGELOG.md`。**仍为真的事实**：预建场景把施工移出测量窗（S1/G4）。

### 10.74 与 pi-agent-core 的协同设计（ADR，2026-09-18）
**ADR** → `docs/AGENT-LOOP-AND-CONTROL.md`（与 pi-agent-core 的协同设计；本节决策摘要已迁到那里）。

### 10.75 R1 实施结果：执行顺序 / 工具预算 / 缓存与**披露路径**（2026-09-18）
**仍为真**（披露路径必须有）：`metricStat` / `formatMetricStat` / `degradationStats`；所有 verdict 行**先**打印通道健康，**再**打印收益。执行顺序 `executionMode:"sequential"`。
- 事实（2026-11-15，E1 真机实验，**工具预算 12 → 24**）：预算 12 是**绑定约束**，且它砍掉的是模型的**动作**、不是它的探索。预登记实验（`ROADMAP.md`「E1 预登记」）：2 臂（每决策 12 vs 24 次工具调用）× 2 seed，同模型（minimax-cn/MiniMax-M3.1-Flash）、同 250 游戏日视界、`--scenario freeform`，**4/4 格跑满视界**。读数（拦截 / 交付每游戏日 / 货运 / 运营利润每游戏日 / 每交付 token）：12 臂 = 11·2.19·44·+4.57·1645 与 6·0.86·80·+5.06·4390；**24 臂 = 3·5.14·799·+48.27·737 与 1·1.75·40·+25.49·1831**。每个读数、每个格同向（2/2）；被拦的调用是 `build_freight_route` / `build_bus_route` / `set_route_vehicles` ⇒ **模型想动手时被砍**。总 token/局没涨（905k/1036k vs 1215k/824k），每单位交付的 token **降了一半**。⇒ 默认改为 `DEFAULT_MAX_TOOL_CALLS_PER_DECISION = 24`（仍是一个进 manifest 的旋钮，`--tool-budget N` / `LLM_TOOL_BUDGET` 可覆盖）。⇒ **附带**：运营利润阈值 16.67/日在 12 臂**两局都没过**、在 24 臂**两局都过了** ⇒ **阈值可达**——此前"闸永远打不开"的担心里有一部分其实是**被截断的 agent** 造成的。
- 事实（2026-11-15，**读数的坑**，同时纠正了 E1 预登记自己）：`delivered`（admin 的
  `deliveredCargo`）是**当季计数**（§10.55）⇒ **跨局结构上不可比**（实测一局 518、一局 0，
  而两局 `deliveredRun` 都为正）；整局累计是 **`deliveredRun`**（跨季度积分），**分数卡的能力轴
  一直用它** ⇒ 预登记的主读数写错了**字段**（不是判据变了）：按 `delivered` 判是 RULE 2、
  按 `deliveredRun` 判是 RULE 1。教训 `MEMORY.md` D126。
- 事实（2026-12-02，**预算拒绝不是工具失败**）：预算是**脚手架**的主动停止，工具**根本没执行** ⇒ 与「工具执行了但报错」在 telemetry 里必须**分开**（`budgetBlocks` 与 `toolFailures` 两个计数 + `StepRecord.budgetBlocked`；页面给「Budget refusals」单独的 KPI）。真机核对（同 seed 两臂，2026-12-02）：合计 27 次「失败」里**预算拒绝 0 次**、**真实工具错误 27 次** ⇒ 混在一起就分不清是谁的问题。老局没有这个字段 ⇒ 按旧口径解释，**「没记录」不许当成 0**。
依据：`src/evolution/metrics.ts`、`src/agent/decision-loop.ts`；教训 `MEMORY.md` D28。

### 10.76 R2 实施结果：经验 = 带实测读数的观察（2026-09-18）
**仍为真**：经验（`Lesson`）必须带**实测读数**：`outcome:{metric,before,after}`；撤回（retraction）在去重时优先。
依据：`src/evolution/lessons.ts`；教训 `MEMORY.md` D29。
- 事实（2026-11-10 真机）:**一局里模型可以记多条同模式采样**（真机 seed 11、502 日：5 条采样）⇒ 旧实现把**每条采样**都追加进 `profitPerDayPerRun`，而闸把数组长度当成"已验证局数"⇒ **单局三条高值采样就能过闸**，SPEC §5.3 的"已验证局≥2"**从未被强制**。现在卡片**一局一个读数**（`profitPerDayPerRun[i]` 与 `sourceSessionIds[i]` 一一对应），闸按**不同局**计数。
- 事实（2026-11-10 真机）:**词表与工具描述会漂移**（同一次真机）：货运 F3 把 `build_freight_route` 加进 `STRATEGY_ACTIONS`，但 `record_strategy` 的描述里没写它 ⇒ 模型把货运模式记成 `build_bus_route`（5 条采样里有 4 条）⇒ 同一个想法被拆成两张卡。描述现在由 `STRATEGY_ACTIONS` 生成，并有守卫要求词表里的每个动作都出现在描述里。
- 事实（2026-11-10 真机）:**当前门槛下晋升不可达**（真机两局 500 日）：利润闸是 `每游戏日 > 5000/300 ≈ 16.67`（即**年收入 > £6083**），而 MiniMax-M2.5 的最好一局是 **+£1662/年（4.55/日）**，另一局 **-£31112** ⇒ **没有一局达到门槛** ⇒ 策略库至今 0 晋升（候选池里有卡，但 `enabled=false` 且未过闸）。
- 事实（2026-11-11）：**旧读数口径本身是错的**：`profitPerDay = income / 365`（`reflection-run.ts`）里的 `income` 是**当年迄今净现金流**（§10.55）⇒ ① 除数 365 是**整年长度**，而分母必须是**这一局实际经过的游戏日**；② 局跨过年边界（1 月 1 日）时它**只覆盖最后一年** ⇒ 它**不是"这一局的每游戏日利润"**，却拿去和门槛比 ⇒ **口径修正前门槛不可判定**。修正**不需要改 GS**：GS 的 `gameDate` 与 admin 的 raw **同一纪元** ⇒ 观测面指纹不变，矩阵可比性不受影响。
- 事实（2026-11-11 P0b 修正落地）：**本局的收益读数 = 净现金流（`money − loan`，§10.55）÷ 这一局实际经过的游戏日**；`src/game/profit-meter.ts` 积分 admin 的经济读数：逐**日历年**分段，**年翻转靠引擎自己的计数器归零判定**（恒等式 `Δincome == Δ(money − loan)` 在归零处断开 ⇒ 不靠日期猜，GS 的时钟可能晚一天），边界读数携带**上一整年**的完整值 ⇒ 用它**对账**，对不上就报差值（缺口）而不是折零。分子分母**同源**：模型看到的 `deliveredPerGameDay` 也改用"这一局经过的天数"（旧实现传的是**绝对游戏日**）。**真机（seed 4242、381 日、跨过 1951-01-01）**：1950 段的 money 口径流量与引擎自报的整年值**差 0**，净现金流 −102,354、每游戏日 −268.6；`scripts/recompute-profit.ts` 从归档**离线重算**出同一个数（1,083 条读数）。
- 事实（2026-11-11）：**读数序列以前根本没落盘** —— 归档用原生 `JSON.stringify` 写 `events.jsonl`，而经济 payload 的 `money/loan/income` 是 **BigInt** ⇒ 抛 TypeError 被空 `catch` 吞掉 ⇒ **每一条 `company_economy` 都没进归档**（`src/util/json.ts` 早就写明禁止这么做）⇒ 加上 B2 两局的数据目录已删 ⇒ **旧读数按修正口径不可重算**。归档现在用 `stringifyJson`（BigInt → 十进制字符串）⇒ 新局的读数序列可离线重算。
- 事实（2026-11-11 门槛单位）：`MIN_STRATEGY_PROFIT_PER_DAY = 5000/300` 的单位明确为**"年收入目标 5000"**（净现金流口径，按这一局经过的游戏日折算）。旧两局**按修正口径不可达**：修正后的分子含建设年的净支出 ⇒ 速率 ≤ 旧读数（seed 11：1662/365 = 4.55/日；seed 22：−31112）⇒ 本就低于 16.67 ⇒ 门槛不可达；但**精确值不可重算** ⇒ 结论只到"不可达"这一层（要重跑才有新数）。
- 事实（2026-11-11 修正落地）：**harness 的时钟 = 引擎的日历**（`src/game/calendar.ts` 是**唯一出处**）：六处**虚构的 360 天年**投影
  （`payload-parsers`/`signal-hub`/`runner-helpers`/`v02-runner`/`world-state`）全换成引擎日历换算；季度边界改用引擎日历季度（1/4/7/10 月 1 日）；
  线路"每日收益"的分母改成**引擎日历的年内第几天**（分子是车辆 YTD 利润 ⇒ 分子分母同属一年）；守卫 `test/unit/calendar-guard.test.ts`。
- 事实（2026-11-13 Phase D）：**公司级运营利润是第三个量**（`src/game/operating-profit.ts`）：只有"运货收入 − 运行成本"，**不含**基建/购车/利息 ⇒ 与 admin `income`（§10.55 净现金流）**不可互换**。引擎的 `GSVehicle.GetProfitThisYear` 是**当年迄今**（1 月 1 日清零）⇒ 服务端把它接成**本局连续**值：首条读数只建基线（从存档起步的车不算本局）、跨年只挪参照点（**读数掉下去不是亏损**）、车消失 = 卖车（**冻结在账上，不清零**）；中途卖车或跨年没采到 ⇒ 累计值是**下界**（`complete=false`）。GS 按需 `company_fleet`（answer 通道，**周期载荷不变**）。

### 10.77 R2b 实施结果：反思改走 Agent + 记录工具（2026-09-18/19）
**仍为真**：反思复用**同一个 `Agent`** + 记录型工具（`src/evolution/reflect-tools.ts`），带 `validateLesson()`；入口 `runReflection({streamFn, model, dataDir, facts, now})`。
依据：`src/evolution/reflect-run.ts`；教训 `MEMORY.md` D31。

### 10.78 M1：反思产出率变成可诊断、可重试、可披露的事实（2026-09-19）
**仍为真**：反思产出率是可诊断事实——审计里 `type:"reflection"`，`MAX_REFLECTION_ATTEMPTS = 2`，统计在 `src/evolution/reflection-stats.ts`（`zeroCallRuns` / `failedRuns` / `firstError`）。**重试从未被观测到触发**（诚实缺口）。

### 10.79 M2：把计分规则作为事实写进提示词（2026-09-19）
**仍为真**：**计分规则要作为事实写进系统提示词**（`SYSTEM_PROMPT`），并用 `assertNoStrategy` 守住「提示词不得含策略」这条边界。

### 10.80 M3 能力盘点：环境到底允许 agent 做哪些动作（2026-09-19）
**仍为真**：环境允许 agent 做的动作 = §4.3 的 **17 个工具**；GS 侧 7 个命令；executor 支持 5 种标牌类型；**唯一「操作杠杆」是 `V:<count>`**。
依据：`src/agent/tools/index.ts`、`src/game/executor-status.ts`。

### 10.81 M3-1 真机结果：车队杠杆**被阶段门控**（探针证伪源码推断，2026-09-19）
**仍为真**：车队杠杆**被阶段门控**——只有 `_stage == "done"` 且已有车时才生效（源码推断曾被探针**证伪**：`--shrink-to 4` 当时无效）。**源码推断必须由探针确认**（`MEMORY.md` D34）。

### 10.82 第一性原理复检：能力面、空缺与协同结论（2026-09-19）
**已过时（当时为真）**：2026-09-19 时 `AgentHarness` 层完全未被使用（`grep -rn AgentHarness src/` = 0）⇒ 那时它是本项目的死代码。**今天不再如此**：该后端已实现（`src/agent/harness-runtime.ts`，`AGENT_HARNESS=1`），与裸 `Agent` **两条等价**（§10.115）⇒ **不要按「它是死代码」来设计**。
另（决策带宽事实，2026-09-19 测得）：中位 **6 次决策/局**，**76% 的工具调用是只读** → 当前 agent 是**监督者**，不是玩家。
依据：`scripts/loop-health.ts`；教训 `MEMORY.md` D35。

### 10.83 单次请求峰值 5–7k tokens ⇒ 短跑不需要上下文压缩（**长跑不成立**，2026-09-19 / 2026-11-29）
**仍为真**：单次请求峰值（60 游戏日）模型上下文余量 >10× ⇒ **短跑不需要上下文压缩**；指标 `usage.peakRequest`。**长跑不成立（2026-11-29，N1 的账单）**：剪枝按**条数**算（「最近 40 条消息」）**不是成本上限**——一条 observe 的载荷是几千 token 的 JSON ⇒ **每次请求 87–108k token** ⇒ 11–17 次决策 ⇒ **一局 65–83 万 token** ⇒ **成本随决策数近似线性地涨**。⇒ 现在：剪枝有 **token 上界**（`LLM_CONTEXT_BUDGET_TOKENS` / `--context-budget-tokens`，默认 0 = 关），切口不许留下孤立的 `toolResult`，**当前这次决策永远可见**，且预算**进 manifest**（它改变了模型看到的东西 ⇒ 两局不可比）。默认值先不翻：量过再翻（翻了旧数据就是改前基线）。
**成本的真凶是「世界被读了两遍」（2026-11-30，PR-1）**：模型每次决策看到**两份同样的世界** —— 上下文的规范投影（实测 9.3k 字符）与 transcript 里 observe() 的结果（实测 8.9k），而 transcript **永久保留**每一份 ⇒ 每次请求重发「十几个决策之前的世界」。实测（12 次决策的 transcript，含每次都付的系统提示 + 工具 schema）：峰值请求 **56,925 → 7,914 token**、整局 **388,740 → 87,972**（−77%）⇒ ⇒ **transcript 留「模型做了什么」，不留「世界当时是什么样」**：旧决策提示里的世界字段与旧 observe 结果被收掉（**行动与当前决策一个字不动**）；决策事实用**紧凑 JSON**（缩进版比紧凑版大 59%）。**剩下的每次请求固定 ~5.8k token**（实测：工具目录 3.2k、决策事实 2.0k、系统提示 0.45k）⇒ ⇒ 成本现在是**决策数 × 常数**（线性，不再二次增长）；剩下的最大单项是**工具目录**（56%）⇒ 削它要付模型质量的代价 ⇒ **要用真模型量**（MEMORY D144/D145）。**D153 实测（2026-12-02）**：目录 = 17 个工具的 schema + 描述 = **10,840 字符 ≈ 2,710 token**，而**每次请求都重发**它 ⇒ 每次请求的固定成本 ≈ 3.2k（系统提示 0.45k + 工具 2.71k）⇒ 工具占 **56%**。修法不是删工具（那是**能力面**），而是**同一句协议事实只写一遍**：「命令按顺序应用、每个施工任务做完再做下一个」曾在 **6 个工具描述里各抄一份**，而系统提示**已经**说了动作是异步的 ⇒ **上移**到系统提示一次 + 各工具描述压到只剩自己的契约 ⇒ **10,840 → 9,641 字符（≈2,410 token，−11%）**，**事实一条没丢**（删掉的每句都在别处已存在）；守卫 `test/unit/tool-catalogue-cost.test.ts` 钉住预算（否则每次「再加一句说明」都在偷偷涨价）。**诚实的账**：省下的 300 token/请求 ≈ 整局账单的 **2%** ⇒ 大头是**重发的对话历史**（PR-1 已处理），不是工具目录；再往下只剩**按请求裁剪工具集**（pi-agent-core 的 `activeToolNames` 支持）⇒ 那是**能力面**的取舍，要单独决定、单独量。**D154b/c 的成本实测（2026-12-02，同制度 3 局）**：整局计入 token **0.29M / 1.14M / 1.82M**（跨度 **6×** ⇒ **成本由模型转了多少轮决定**，不是由视界决定）；**Token Plan 配额是速率限制**：一个窗口约 **2M** ⇒ 429 后约 **20 分钟**恢复 ⇒ 批量实验要**按「一批 1–2 局」编排**，且**配额耗尽会挡掉 preflight**（那一局根本没开跑 ⇒ 那一格是缺样本，不是坏样本）⇒ ⇒ **限流与「坏配置」必须分开**：preflight 读 provider 的原话（`429` / `rate_limit_error`）⇒ 限流单列（提示讲**配额**而不是讲 key，CLI **退出码 3**）⇒ 实验 runner **等配额回来再跑**（`--rate-limit-wait-seconds` / `--rate-limit-retries`）⇒ 其它失败（401/400/网络）仍**立刻报错**。

### 10.84 M3-1b：车队杠杆真正的两处缺陷，与"缩编必须先进车库"（2026-09-19）
**仍为真**（三个必修事实）：① `foreach (k,v in array)` 的第一个是**下标**（§10.13）；② **只有静停在车库里的车能卖**（§10.14）；③ 缩编是**跨 tick 状态机**（`ProcessFleetSells`，先进车库再卖）。
依据：`src/game/squirrel/executor-ai/main.nut`；教训 `MEMORY.md` D36/D37。

### 10.85 第一性原理复审：离"自主 + 自进化地玩"还差什么（2026-09-19）
**仍为真（第一性原理复审的结论）**：① 判据必须可比 → §10.68 的 180 天；② 决策带宽 §10.82；③ 当时的缺口是**没有选择压力、没有按需检索、没有退役**（后两者已补：§10.86 / §10.89）。

### 10.86 M3-2a：每线路登记表 + **退役**（2026-09-19）
**仍为真**：executor 侧维护**每线路登记表** `_routes[job]`；`retire_route` 会卖掉整条线路。

### 10.87 M3-2b：披露粘滞——让事件相位真的被采样到（2026-09-19）
**仍为真**（披露粘滞）：公司名是**被采样**的单值通道，所以有 `SetPhase`（覆盖）/ `SetPhaseSticky(p, hold=15)`（持久）/ `WritePhase`（可被 `exc:` 抢占）三种写法——**「动作执行了但汇报丢失」是一类真缺陷**（`MEMORY.md` D39/D40）。

### 10.88 M3-2c：车队请求对**已登记的旧线路**生效（2026-09-19）
**过程** → `CHANGELOG.md`。**仍为真的事实**：车队请求对**已登记的旧线路**也生效（`FleetTarget(job)` / `SaveFleetTarget`），且三处登记点都带 `applied` 字段。

### 10.89 M4a：`recall` 按需检索——并第一次量到"记忆被用了"（2026-09-19）
**仍为真**：`recall` 用**词级匹配 + 重叠排序**（纯 substring 对自由文本命中率为 **0**）；排序按不同词数。检索是**增量**的，不替代开局注入（保持可比性）。
依据：`src/agent/tools/recall.ts`；教训 `MEMORY.md` D42。

### 10.90 决定性事实：**Bridge GS 单机可完成整个巴士闭环**（2026-09-19）
**仍为真（决定性）**：**Bridge GS 单机即可完成整个巴士闭环**（站/路/车库/引擎/买车/订单/启动；真机钱 100000→70416）。因此 action bus 是**单车道**（一个 VM、一张分发表）。
依据：`src/game/squirrel/bridge-gs/main.nut`（`probe_cm`）；`docs/ACTION-BUS-CODESIGN.md`；教训 `MEMORY.md` D43。

### 10.91 AB-1：`capabilities()` —— agent 第一次能**问**环境它有哪些动作（2026-09-19）
**仍为真**：`capabilities` 是**第 9 个工具**，目录**由活的工具数组派生**（防漂移断言）；`TOOL_GATES` 把「原因 + 谓词」绑在一起；`ACTION_EFFECTS` 区分只读 / 改状态。TS 侧发出的每个 `cmd` **必须**有 `Dispatch` 分支（否则 GS 回 `unknown cmd`）。
依据：`src/agent/tools/catalog.ts`；`test/unit/action-surface-panel.test.ts`。

### 10.92 AB-4a：GS 自建 + 自运营线路（NEXT-4 验收）—— 决定性事实（2026-09-19）
**仍为真**：**GS 每 tick 异步建设**——瓦片要下一两 tick 才生效，所以必须有 `settle` 阶段（观测到车动了才算 `run`）；**同城两站之间运 0 货物**（旅客要去别的城镇）；任意寻路是 A* 范畴 → **Executor 不退役**。
依据：`probe_route_cm`；`docs/EXECUTOR-ARCHITECTURE.md`；教训 `MEMORY.md` D44。

### 10.93 `--serve` 的 Start 必须用**当前**的 `llm.json`（2026-09-22 回归）
**仍为真**：`--serve` 的 Start **每次**都要重新读 `<dataDir>/llm.json`（不是 boot 时的快照）；`applyLlmSettingsFile(cfg)` 是幂等的唯一合并者，`cfg.llmAppliedFrom`（`env`|`file`|`none`，**粘性**）由它写入。
依据：`src/agent/llm-settings.ts`；教训 `MEMORY.md` D46。

### 10.94 Live 页面运行期的**滚动失控**与**版面失控**：机制与修法（2026-09-22）
**⚠️ 部分推翻**：本节曾把「Live 页面纵向伸缩」归因为 uPlot + `aspect-ratio` + `.snap-img { max-height }`；**`max-height` 那条是错的**（破坏快照的正方形 ⇒ 标记与地图错位，**已回退**）。滚动锚定、列表上限、`sameEventList` 等**仍是有效修复**（见 `docs/DASHBOARD-UI.md` §8 契约）；但用户报的「纵向爆炸」**另有真因** → §10.95。

- 事实：**事件列表整段重建的真因不是 Alpine 的 diff，而是「两条连接 + 重复的 key」**（2026-12-08 真机浏览器测量）：真实 Chrome + 真实 runtime 下 Live 页以 **8,205 次 DOM 变更/秒** churn（审计当年记的坏值是 12.5k/s ⇒ **当年的修复没生效**）。三个事实叠在一起：① **Alpine 会自动调用数据对象的 `init()`**（vendored 源码：`hasOwnProperty("init") && typeof t.init == "function" && W[e].init()`）而页面**又**写 `x-init="init()"` ⇒ init 跑**两次** ⇒ 开了**两条 WebSocket** ⇒ **每个事件帧到达两次**；② **事件的身份由各生产者各写各的**（admin 客户端自己的计数器、GS 合成的游戏时钟事件写死 `seq: 0`）⇒ 列表里出现**重复的 seq**；③ 页面的事件列表用 `:key="ev.seq"` ⇒ **key 重复** ⇒ Alpine 只能**整段拆掉重建**（实测 `ol.events` 10 秒内 added 14,366 / removed 14,411）。⇒ **两条修法**：**页面不写 `x-init="init()"`**（Alpine 已经调用了）⇒ 一条连接；**事件的身份由「写事件列表的那一个写者」拥有**（世界状态盖章 `seq`，并把**盖过号的那一份**发布给页面与归档）⇒ key 唯一。⇒ **实测**：DOM 变更 **8,205 → 445 次/秒**，事件列表从「整段重建」变成**增量**（10 秒内 added 49 / removed 46）。⇒ **守卫**：单测看不见「开了几条连接」⇒ `dashboard:smoke` 用 `Page.addScriptToEvaluateOnNewDocument` **数连接数**（至多 1 条），另有单测锁住页面里不许再出现 `x-init="init()"`。

### 10.95 图表渲染路径：三个真因与"图表健康"断言（2026-09-22）
**⚠️ 纠正后的真因**：
- uPlot 侧三个真缺陷（构造时宽度为 0 / `LEGEND_RESERVE_PX` 未声明导致每帧 `ReferenceError` / `.u-legend{flex-wrap}` 对 `<table>` 无效）**确实存在且已修**，但它们**不是**「Result 栏纵向爆炸」的原因。
- **真因**：KPI 迷你图 `Charts.fit()` **回读自己写进去的 `canvas.getAttribute("height")`**，而那是 `cssH × devicePixelRatio` → 每帧乘一次 dpr。**dpr=1（所有 headless 探针）增益为 1 → 看起来恒定；dpr=2（用户是 Retina）→ 26→52→104→208→… 几千像素**，元素重建时复位 → 「往复」。
- 修法：尺寸只从样式/布局取（`cssBoxHeight` / `cssBoxWidth`，**永不回读属性**）；`SPARK_H = 26` 为常数；图表高度改**固定值**（删掉视口耦合）。
- 验证：`pnpm run dashboard:smoke` 现在**复现 dpr=2** 并做**时间序列**断言（10s × 20 次，高度极差 ≤ 1px）。
依据：`src/web/public/assets/js/charts.js`；`test/unit/charts.test.ts`（重放 `[52,104,208,416,832,1664]`）；`scripts/dashboard-smoke.mjs`；教训 `MEMORY.md` D48/D51。

### 10.96 长跑实测（2026-09-23：5.7 小时 / 90 决策 / 3.26M tokens）

在**真实长程**（`20260923-081950-seed1360217681`，1950-01 → 1952-06，地图 256²，MiniMax-M3）
上量到的事实。短跑（60 游戏日）的结论**不可外推**到长跑。

| 事实 | 读数 | 含义 |
|------|------|------|
| **agent 能亲手结束自己的 episode** | 最后一次决策（turn 90）的动作就是 `set_pause` → 游戏冻结，**此后 5 小时循环再没跑过** | 这是真实的"死局"：暂停后没有游戏日期推进 → 没有 |
| **写工具只报"请求"会诱发空转** | 线路 100 被调车队 **32 次**；`retire_route` 对同一 job 重复 **5–7 次**（103/104/105/106），回执停在 `retire_unknown<` |
| **长跑上下文会增长 ~4×** | 单次请求峰值 **24,624 tokens**（turn 38；短跑实测 5,188–7,324） | §10.83 的"不需要上下文压缩"是**在 60 游戏日上量的**，**对长跑不成立** |
| **过度扩张 → 收缩是真实的策略学习** | 车辆 48 → 9；年收入 −267k → **+101k**；车队操作 50 次缩编 vs 14 次扩容 | 早期建 9 条线后现金跌到 £32,913，随后它自己发现并收缩到盈利。 |
| **首个财年结束后公司价值才真实** | 早期 `old_economy[0] = 1`（占位）；1952 年实测 `companyValue = £12,021`、`deliveredCargo = 493` | 验证 §10.6 |
| **车辆/站点类型分布早就在快照里** | `stats.breakdown {bus:9,…}`、`stationBreakdown {bus:8,…}` | 仪表盘"没有线路类型"不是数据缺失，是**没显示** |
| **本次长跑**没有**跨局记忆** | `lessonsInjected: 0`，`recall` 两次命中 0 | 0 命中是**正确**行为（库为空），不是匹配缺陷；跨局学习需要**多局**（M4b/M5 的前提） |
| 6 个文件、3 名参与者的运行时小样本 | — | — |
### 10.97 uPlot 1.6.32 的交互事实：`setScale` 不可依赖，视野必须直接写（2026-09-23 实测）

图表加缩放/平移/复位时，连续四轮"修好了"都是假的。逐条量下来，**uPlot 在这条路径上有
三个反直觉行为**，而它们合起来会让"点了没反应"看起来像玄学。事实以 vendored
`uPlot.iife.min.js`（1.6.32，与 npm 字节一致）与 `node_modules/uplot/dist/uPlot.esm.js`
源码为准，结论用**像素哈希**验证（同一张静态图，600 ms 后比对 canvas 数据）：

| 事实 | 依据（源码行） | 真机表现 |
|------|----------------|----------|
| **`setScale(key,{min,max})` 不保证生效** | 它只做 `pendScales[key]=opts; shouldSetScales=true; commit()`；微任务里 `setScales()` 应用后**清空 `pendScales`**，随后的重画又按数据回贴 | 点 `＋` **画面像素完全不变**（而状态曾短暂显示"已缩放"） |
| **`setData(data)` 默认重置 scales** | `uPlot.d.ts`：`setData(data, resetScales = true)`；实现里 `_resetScales !== false` 时 `_setScale(xScaleKey, …)` | 用户缩放后，**每一帧数据到达都会把视野擦掉** → 缩放等于不存在 |
| **`redraw(false)` 是 no-op** | `redraw(rebuildPaths)`: `rebuildPaths !== false` 才 `_setScale(x, scales.x.min, scales.x.max)`，否则只 `commit()`；没有 setScales 标志时 `commit()` 不重画 | 状态改了（`isZoomed` 为 true）但**画面没变** —— 比第一种更难发现 |

**有效配方**（像素级验证通过）：
```js
inst.scales.x.min = min;          // 直接写，绕开 pendScales 的生命周期
inst.scales.x.max = max;
inst.redraw();                    // 无参 → 用刚写入的极值重画（不能传 false）
inst.__zoomedByUser = true;       // 让数据帧走 setData(data, false)，视野才保得住
```
四条交互的实测结果（静态图 + 像素哈希）：`＋` 缩放后 **1.5 s 内每帧都稳定**、
`⟲` 还原到**与初始像素完全一致**、滚轮按指针位置为锚缩放、拖拽平移（需先缩进去——
全量视野本来就无处可平移，那是正确行为不是缺陷）。

**另一条必须记住的渲染事实**：uPlot 的**轴刻度与标签不在 DOM 里**。
`.uplot` 只有两个子元素（`.u-wrap`、`.u-legend`），`.u-axis` 容器**没有子节点**，
全库也没有 `.u-tick` 这个类名（`uPlot.min.css` / `uPlot.iife.min.js` 里都不存在）。
⇒ 任何"有没有刻度"的断言**不能靠 DOM 计数**，只能看截图或像素。

**公开 API 的一致性要求**：图表适配层的缩放 API 必须统一收**宿主元素**（`resetZoom(el)`、
`zoomBy(el, …)`、`isZoomed(el)`）。曾导出过收**实例**的 `isZoomed(inst)`，而调用方按元素
传入 → **恒返回 false**，探针与冒烟测试据此得到过"没有缩放"的假结论。

### 10.98 城镇与存档：两条"数据一直在、只是没送到页面"的通道（2026-09-25 实测）

| 事实 | 依据 | 含义 |
|------|------|------|
| **Bridge GS 的状态上报同时带"总数"与"取样"** | `bridge-gs/main.nut`：`GSAdmin.Send({cmd="state", towns = tlist.Count(), town_list = <人口前 10, 按人口降序>})` | 页面可以说"largest 10 of N towns"；**取样 ≠ 全图**，两者必须分开显示 |
| **`world-state.ts` 早就有 `TownInfo[]`，但快照从不带它** | `toWireSnapshot()` 只发 `{date, companies, totalEvents, recent, routes, routesAvailable}`；`snap.towns` 被丢掉 | 城镇面板此前**永远为空**，而 agent 自己能看到城镇（它从 `world` 读）——页面与 agent 看到的世界**不一致** |
| **真人验证（本轮）** | 自建 agent 运行（隔离端口/数据目录）：GS 报 `towns=24–25`，快照 `towns: 10 / townsTotal: 25 / townsAvailable: true`，面板渲染 10 行、0 控制台条目 | 通道端到端可用 |
| **存档路径约定：`<dataDir>/save/<sessionId>.sav`** | `runner.ts` 收尾执行 `rcon save ${savegameName(session.id)}`；真机日志 `Map successfully saved to '20260925-100825-seed1392029491.sav'`；磁盘上 `/tmp/openttd-agent-data/save/20260923-163902-seed1973692307.sav`（84,112 B）确实存在 | 页面据此显示"可载入审核"的路径；**存在性**单独报告（"还没写档"≠"路径未知"） |
| **本仓库协议层没有产业/城镇的 admin 包解析** | `admin-protocol.ts` 中没有 `INDUSTRY_*` / `CARGO_ACCEPTANCE` / `TOWN`；产业数据目前无处可取 | 想加 "物资/产业"面板必须**先开一条通道**（GS 侧或 admin 解析），见 `ROADMAP.md` §6d |

**样本量与总量必须分开渲染**（本节的通用规则）：GS 出于载荷只发前 10 个城镇；
把 `towns.length` 当作"地图城镇数"、或把样本人口求和当作"全图人口"，都是编造事实。

### 10.99 数据的唯一来源边界：admin 端口**没有**产业/城镇/车辆，只有 GS 有（2026-09-25 核对）

要回答"城镇/物资/车辆数据从哪来"之前，必须先钉死**每条通道的能力边界**。
以下三项事实来自：官方文档枚举页、OpenTTD `master` 源码枚举、本仓库枚举，
以及**对本机 OpenTTD 15.0 的实测**（连自己的 dedicated server 读 `SERVER_PROTOCOL` 广告）。

| 事实 | 证据 | 后果 |
|------|------|------|
| **admin 端口的更新类型只有 10 种**：`DATE, CLIENT_INFO, COMPANY_INFO, COMPANY_ECONOMY, COMPANY_STATS, CHAT, CONSOLE, CMD_NAMES, CMD_LOGGING, GAMESCRIPT`（+`END` 哨兵） | `docs.openttd.org` 的 `tcp_admin.h` 枚举页；GitHub `master` 同一枚举；本仓库 `admin-protocol.ts`（`Gamescript = 9` / `End = 10`，包类型到 `ServerEnableEncryption = 129`）；实测广告协议版本 **3**，最大 `update_type` 仍在 `GAMESCRIPT` 量级 | **产业、货物、城镇、车辆数据在 admin 端口不存在** —— 不是"我们没解析"，是**协议里没有**。公司级事实（economy/stats/breakdown/deliveredCargo）仍从 admin 拿 ✓ |
| **曾误判"我们的枚举过期、缺 INDUSTRY/CARGO"** | 同一批证据 | 我们的枚举**是当前的**。教训与 D53 同源：**先核对再断言** |
| **主线 console 没有按产业/城镇输出统计的命令** | 官方 console 命令表里与货相关的是枚举型 `dump_*`（如 `dump_cargo_types`，只列货种）；能按产业/城镇出统计的命令在官方 wiki 上位于 `/Community/Patches/`（**社区补丁**） | rcon/console 不是数据通道（次要项 `rcon cmds` 回包**未实测**） |
| **唯一能取到这些数据的是 Game Script（Squirrel）** | GS API：`GSIndustry.GetStockpiledCargo / GetLastMonthProduction / GetLastMonthTransported / GetLastMonthTransportedPercentage`、`GSTown.GetPopulation / GetCargoProduction / GetLastMonthProduction / GetLastMonthTransportedPercentage`、`GSVehicleList`/`GSVehicle` | GS 只在 **agent 模式**存在 ⇒ **watch 模式下这些数据一律不可得**（必须显示"不可得"，不能显示 0） |

**两个"利用率"不是一回事（呈现前必须分开）**：

| 口径 | 取值 | 语义（源码依据） |
|------|------|------------------|
| **产业口径** | `GSIndustry.GetLastMonthTransportedPercentage(industry, cargo)` | 读的是产业**上月产量的历史**（`script_industry.cpp` 取 `produced[LAST_MONTH].transported`） ⇒ **所有公司**合计运走的比例。**不是**本公司的成绩 |
| **公司口径** | `GSCargoMonitor.GetTownDeliveryAmount / GetIndustryDeliveryAmount / GetTownPickupAmount / GetIndustryPickupAmount(company, cargo, id, keep_monitoring)` | 返回**自上次查询以来**的量并**更新监视状态**（`cargomonitor.h`：get **and reset**） ⇒ **本公司**实际交付/取货量；**非幂等**，只能在 GS 内读一次并累计上报，页面不得直接查。**只统计货运**（不含客运），粒度只有**城镇 / 产业** |

**规则**：同一面板里"产业利用率"与"本公司运量"必须**分块并各自标注口径**；
所有这类字段都是**上月经济月**口径（`ScriptEconomyTime`），不是实时值，必须标注。
具体选型与呈现方案见 `docs/archive/DATA-CHANNELS-EVALUATION.md`；剩余的取数缺口见 `docs/SCAFFOLD-CONTRACT.md` §4 的 S7 与 Issue #13。

### 10.100 P1+P2 实测：产业/货种/公司交付量（2026-09-25 真机）

按 `docs/archive/DATA-CHANNELS-EVALUATION.md` 的选型落地的**线上形状**与真机读数
（自建 agent 运行，隔离端口 + 数据目录，offline demo）：

| 事实 | 证据 |
|------|------|
| **GS 上报原始计数，比率由前端派生** | `cmd=state` 的字段：`industries`(总数) · `industry_list`(按产量取样 top-12：`{id,cargo,name,produced,transported,stock}`) · `cargo_totals`(按货种聚合 `{label,produced,transported}`) · `own_delivered`(本公司 monitor 累计 `{label,amount}`) · `own_quarter`(游戏季度总量) · `own_monitored`(`{towns,industries}`)。真机：`industriesTotal=49..52`、`industry_list=12`、`cargo_totals=6`、`own_monitored={towns:20..23, industries:49..52}` |
| **重活节流**：事实每 1000 tick 重算一次（心跳仍 200 tick） | `bridge-gs/main.nut` 的 `_facts_tick + 1000 < now` 门；载荷形状恒定（不用条件建键 —— D44 的规避方式） |
| **monitor 必须 `keep_monitoring = true`**，且**累加器不许用动态键的表** | 语义是"读取即重置"（`cargomonitor.h`）：传 `false` 会静默丢掉这段增量。⚠ **2026-11-05 纠正**：当初的累加器写了 `table[label] = …`（Squirrel 的表**严格** ⇒ 抛 `the index '…' does not exist`）⇒ 事实表从未更新 ⇒ 被误读成"API 不存在"（§10.65 与 `docs/PER-LINE-DELIVERY-FEASIBILITY.md`） |
| **监视覆盖全部城镇与全部产业** | GS 侧把 `GSTownList()`/`GSIndustryList()` 物化成 id 数组后逐对轮询；真机 `own_monitored` 与地图上的数量一致 ⇒ 口径**不是**不明子集（**但累加器坏了 ⇒ 当时读到的一直是空**，见上） |
| **货种标签是定长 4 字符**（`OIL_`） · **产业名截断会留尾空格** | 真机面板最初显示 `OIL_`（前端归一化为 `Oil`，`GetName` 是本地化字符串）；真机 `"Chedingworth Falls Coal "` → GS 侧 `Trim(slice(0,24))` ⇒ `"Wundston Coal Mine"` |
| **库存 `—` 的含义** | `GetStockpiledCargo` 对该产业**不接受的货**返回负值 ⇒ 落成 `null` ⇒ 页面显示 `—`（不是"库存 0"） |
| **两种口径必须分块**，且 **0 与"—"不混用** | 面板把 `Cargo — last month`（map-wide）与 `Delivered by this company`（本公司）分开呈现，季度总量单列做**交叉核对**；"Our deliveries" 在有通道但尚无交付时显示 **0**（真实测量），没有通道才显示 `—` |

### 10.101 僵尸局取证（2026-09-25）：用户看到的那句告警，**不是真相的描述，而是真相的遮蔽**

用户报告页面提示：
`attention — No decision for 1 hour ago, and the run is not stopped. The process is alive but nothing is progressing…`

**先取证，再改代码**（session `20260925-145039-seed1000516367`）：

| 证据 | 读数 | 含义 |
|------|------|------|
| `audit.jsonl` 最后几条 | `turn 22: set_pause ok=true "rcon pause delivered…"`；`turn 23: 模型 input 12564 → observe: date=1950-12-01`（与上轮相同）；`turn 24: input=0 output=0` → `plan`；**此后 audit 无记录** | agent 在 turn 22 **自己按了暂停**（D52 第二次）；世界冻结后它又跑了两轮（turn 23 的 `observe` 看到日期不动），然后决策循环**再无动作** |
| `meta.json` | `status: "running"`、`endedAt: null`、`heartbeatAt` 一直在更新到 16:17 | 进程活着、心跳正常 —— 所以"进程活着"这句**是对的** |
| `events.jsonl` | 15:02→16:17 仍在收 `company_info` / `company_stats`（~4/s） | 通道活着、公司读数在收 —— 所以"数据在流"也是对的 |
| 世界日期 | 停在 `1950-12-01` | **世界不推进** ⇒ 决策触发器（游戏日推进 / 显著事件）永远不打开 |
| 公司名 | `EX exc:can't execute over an un…`、`vehicles: 0`、`stations: 2` | 第二个独立问题：执行器也卡住了（0 辆车） |

**根因（结构性）**：`set_pause` 的归因只写在了**快照**（`control.pausedByAgent`），没有写进
**supervisor**（`run.state`/`pausedBy`）—— 两个写者，页面只读后者。于是：
① 页面看不到"是 agent 自己停的"，只能给出通用告警；② 决策节奏（`scheduler`）**没有**跟着停，
它仍在按"日期推进"找触发，而日期永不推进 ⇒ 空转。

**修法**（本次已落地）：agent 的 `set_pause` 现在**走与页面按钮同一条路径**
（`scheduler.pause/resume` + rcon），并通过 `control.onAgentPause` 把归因交给 supervisor
（serve 模式下 supervisor 是 run 状态的**唯一写者**）；页面另外直接读快照的 `control` 事实
（即使 supervisor 尚未同步也能说清"谁让它停的"）。

**W1 落地（同一修复内）**：让"这局是在暂停中结束的"成为**可查事实**，而不只是页面提示：
`session.finalize` 的 outcome 新增 `blockedByPause`（只在为真时写 true）+ `pausedBy` + `pausedAt`；
`toGameMetric` 把两个字段带进进化账本；`compareArms`/`comparableMetrics` 在**比较入口**统一剔除
这类局（`m3-verdict.ts` 同时报出被剔除的局数，"悄悄少几局"不能被读成"结果更干净"）；
`/sessions` 审核页把它排在 Outcome 表**第一行**并写明"不要当学习结果"。
只写 true、不写 false：把"没发生"与"没记录"混成 false 就会在统计里变成另一种噪声。

**⚠️ 2026-12-08 修正（真机）**：这条「被人停掉」的判据**前提是「结果没跑完」**，而代码当时**没有**这个前提 ⇒ **跑完了视界的局**只要**收尾时世界是暂停的**就被排除（`stopped (paused)`）⇒ **整对作废** ⇒ 白花一局的配额。为什么会发生：**节拍制度要求「模型思考时冻结世界」**（§10.127）⇒ 最后一轮决策结束时世界**本来就**是冻结的 ⇒ agent 调 `set_pause` 只会得到一句 "Game is already paused."（**空操作**）⇒ 收尾时 `blockedByPause=true`。⇒ **修法**：`metricExclusion` 与 `classifyOutcome` 的暂停/冻住判定**都加上「没跑到视界」的前提**（`reachedHorizon !== true`）⇒ 跑完的局**不再**被作废（真机：N1 的 seed 55 对因此从「作废」变成**可用**，差值 +35.10/游戏日）。⇒ **被排除的格子只有「还没有可用配对」的才值得重跑**（`excludedRetryable` 过滤掉「该种子已经有配对」的）⇒ 「下一步」不再建议**已经重跑成功**的格子。

### 10.102 世界时钟：一个事实、一个写者、一条够细的通道（2026-09-25）

W2 的目标是让"这局是在**世界冻住**时结束的"成为 run 记录里的事实。落地时先撞上一个
**更底层**的缺陷，不修它 W2 的判据就没有可信的输入：

- admin port 的 DATE 包按 **`Monthly`** 订阅（`admin-client.ts` 的 `DEFAULT_SUBSCRIBE`）
  ⇒ 一局 90 s 的真实运行只收到 **1** 个 date 事件（隔离真机 `events.jsonl`：`date: 1`，
  同时 `company_info: 128`）。
- 页面 health 条的判据是"最近 90 s 内有没有新 date 事件"（`live-view.js` 的 `worldRate()`）
  ⇒ 它**结构性地**永远报 `world frozen`（真机截图：世界每 6 s 推进一次，页面却写
  `WORLD frozen — no new game date in the last 90s`）。
- 同一个字段还喂给 agent 的 `observe`（`tools/index.ts` 读 `snap.date`）⇒ **模型看到的世界
  时间也停在连接那一刻**。

**结论（系统事实）**：按游戏月刷新的通道不能当"当前时间"用；页面与模型都曾因此拿到**结构性
过时**的时间事实。可用的细粒度来源是 Bridge GS 的 `GSDate`（每 200 script tick ≈ 6 s 一次，
`signal-hub.ts` 的 `gsRawDate`）——它一直在报，只是从未变成 `date` 事件。

**修法（三件事一起，缺一件就还是旧的谎）**：
1. `WorldState` 成为 `date` 的**唯一写者**（`applyDate`）且**单调**——按月到达的 admin 包
   不得把日期往回滚（交付计量器按 `gameDay` 判季度，倒退会污染它）。
2. hub 在 GS 日期**变化**时才发 `date` 事件（`source:"gs"`，即 OpenTTD 时钟的**观测**而非
   admin 包），走与收包**完全相同**的三条路径（world / 页面 / 归档）。
3. 该段自带 `try/catch`：一次归档写盘失败不许连坐同一份 state 里的城镇/产业/运量事实
   （§10.66 的 `IsStationTile` 就是"一处坏、整条通道按局退化"）。

**W2 事实链**：`signal-hub` 记录"日期**变化**"的时刻 → runner 记录"**harness 自己**按住
世界"的时刻表（agent `set_pause` / 页面按钮与 `supervisor.pause` / freeze 三条路径，见
`runner.ts` 的 `markWorldHeld`）→ 收尾时两者合成 outcome：`worldFrozen: true` 仅当"超过
阈值且没有人按住"，另记证据 `worldFrozenMs`（只写 `true`、不写 `false`——把"没发生"与
"没记录"混成 false 就是另一种噪声）。

**阈值 45 s 的来历（实测，不是拍脑袋）**：健康期相邻推进间隔 **max 6.0 s**（41 个样本，
中位 5.9 s）⇒ 45 s ≈ 7.5×；外部 rcon 暂停后的冻结段实测 **64–66 s**（outcome 记 66 109 ms，
事件流独立算出 64 s，互相印证）；真机事故是 **1 小时**。**真机验收**（重放 2026-09-12
`pause_on_join` 事故的形状）：从 harness **之外**用 admin rcon 暂停世界（与页面按钮两条
独立路径）⇒ `meta.json` 记 `worldFrozen=true`、`worldFrozenMs=66109`，而 `blockedByPause`
为**空**（暂停不来自我们）——两类原因被分开；health 条从假的 `frozen` 变成真的 `30.2/min`。

### 10.103 执行器异常：完整文本进事件流（2026-09-25）

**仍为真的事实**：执行器抛出的异常**全文**必须进事件流（截断的错误文本比没有更坏）。
今天的通道是**类型化 exec 事件**（GS 直接带 `error` 字段，P1-1a），**不是**早期的"公司名分块"
协议（那套 31 字符上限 + `exc<seq><marker><chunk>` 的协议已随执行器搬进 GS 而**删除**，
过程见 `CHANGELOG.md`）。
**两个仍然生效的陷阱**：① **指纹**只比 stage/job/hb ⇒ 连续两条**同相位**的错误会算出同一个
指纹，第二条被抑制（修法：错误相位附整段文本，非心跳相位否则每轮变 → 事件风暴）；② **作业号
后缀**要从**后往前**找，且尾部必须全是数字，否则宁可整段不切（块文本里出现 `" j"` 会切错）。
**装配在 hub，且必须喂 `p.raw`**：`decodeExecutorPhase` 自己的后缀处理会吃掉块尾空格，
`cannot join` 会变成 `cannotjoin`。
### 10.104 图表手势、区间读数与列表索引（2026-09-25 用户实测复核）

用户在真实长局（自有实例，9.15M tokens / 691 决策 / 17 条线路）上指出"折线图、Token 用量等，
鼠标缩放逻辑不正确，也没有对应坐标轴范围显示缩放及区间范围"。逐条核对代码与 DOM 后确认三件事：

| 现象 | 实测根因 |
|------|----------|
| 提示写着 `drag to zoom`，实现却是**平移** | `cursorOpts()` 关掉了 uPlot 的框选（`setSelect: false`），指针层把裸左键拖拽接成 `panBy`；未缩放时平移是**静默 no-op** ⇒ 提示承诺的动作不存在 |
| 缩放后看不出在看哪一段 | 全页 `document.querySelectorAll` 找不到任何区间文本；uPlot 的 legend 是**光标跟随**读数，鼠标离开就显示 `—`（实测 `legend: "x--Company 0--"`） |
| 放大后 x 轴挤成一片竖线 | 107/400 点的视野里约 20 根竖直网格线、只剩 2 个标签（真机截图） |

**改法（第一性原理：用户要能"框一段放大"、并且随时知道"看的是哪一段"、并且能回来）**：
1. 裸拖拽 = **框选缩放**（`dragToRange` 纯函数：像素 → 样本区间，最小位移 8px、竖直为主则忽略）；
   **Shift+拖拽 = 平移**（只在放大之后才有意义，所以是修饰键动作）；滚轮仍是以指针为锚的缩放；
   双击 / `⟲` 复位。横跨全宽的拖拽 = 回到全量（而不是"没反应"）。
2. **区间读数**（`formatRangeCaption` 纯函数）：`1950-12-01 → 1951-01-01 · 107 of 400 points (27%)`，
   未缩放时是 `full range · 400 points`。由 `applyXRange` 统一写（它是视野的唯一写者），
   并广播 `uplot:range` 事件供页面与探针观测。**单位写 `points` 不写 `days`**：x 是采样序号，
   一天可以有多个点，把采样点说成"天"是编造单位。
3. x 轴竖直网格线关掉（键名是 `grid`，已对 vendored uPlot 1.6.32 核过：`splits` 是刻度概念，
   写在轴上会让 x 轴 `values` 回调收到非数组、图表直接抛异常——真机复现过）。

**Fleet Detail 的"不更新"其实不是响应式缺陷**：白盒注入 `vehicles 5 → 11` 后抽屉 DOM
（`x-for` + `:key`）确实跟着变（真机实测），快照流也在增长（25 s 内 history 35 → 107）。
真正的三个问题是：① 指标本身几乎不变（见 §10.105）② 两个车队数字互相矛盾 ③ 页面没有
"数据新鲜度"信号，用户无法判断"是没变还是没在更新"。
**/sessions 列表**（用户："统计信息过少，缺少关键信息，也缺少该 session 的存档文件位置"）：
服务器**早就**把 `savegame` 挂在每个列表项上（`serve.ts` 的 `list()`），但列表模板从不渲染它，
只有详情面板显示；且决定"这局能不能进比较"的三件事（交付量 / 窗口长度 / 是否有效样本）
都不在列表里——一条被暂停结束或世界冻住的局，在列表里长得和好局**一模一样**。
现在列表项多一行"索引事实"（`sessions-view.js` 的 `runFacts` 纯函数，可单测）：
`delivered 377 ✓` · `window 447d` · `verdict horizon not reached` / `stopped (paused) — exclude` ·
`save …/save/<id>.sav`（完整路径在 title，详情面板可复制）。

### 10.105 跨线路重复计数：车归注册表，人归站号（2026-09-25 起因 / 2026-11-15 修正）

**起因（真机现场）**：用户自有 5 年长局（17 线 / 9 站 / 25 辆车）同屏出现 `FLEET 25 veh`
（公司口径）与 `VEHICLES ON ROUTES 129`（线路求和）——两个都是"读数"，放一页上就是**互相矛盾的数字**。

**归属只有一个真值（2026-11-15 修正）**：
- **车辆**按**执行器注册表**（这条线自己的车队）算 ⇒ **不跨线路重复**，**在途的车也算**
  （旧读法"停在两端站上的车"两处都错，见 §10.105）。
- **等待人数**按**站号**算（`waitA/waitB` 逐站上报）⇒ 共享车站时仍会跨线路重复
  ⇒ **这层去重仍然必需**（`routesSummary()`：车辆按 id、等待按站号）。
- `endsA/endsB`（`StationNear` 真正找到的**站号**，不是标牌格——执行器站点偏移时二者不同） 与 `waitA/waitB` 必须全程透传：⚠️ `joinRoutesWithLedger` 曾经**逐字段重建**对象，
  这些字段在那里被静默丢掉——典型症状是"解析器有、wire 没有"，页面于是仍然重复计数。
- 旧 GS 没有 id 时退回求和，并在界面上**明说没去重**，不假装已经修好。

**数据新鲜度**：页头把**连接状态**与**数据状态**分开说（`data now` / `data 42s ago` /
`no data for 90s` / `no data frame yet`）——用户分不清"数字没变"与"数据没在流"。

### 10.106 事实通道补全与 admin 握手竞态（2026-10-07 真机实测）

**城镇名**：`GSTown.GetName(tid)` **存在且返回真名**（真机探针："New Badworth"，25 镇）。
名字现走完整链路 GS `town_list.name` → hub → `WorldState.setTowns` → `wire-snapshot` → 页面。
`WorldState.setTowns` 曾在"最后一公里"重建对象时丢掉 `name`（D55 同类**第三次**），
事件流里有名字而页面显示 `#id` —— 新字段的验收必须包含"它到页面并被渲染"。
线路端点同理解析名字；**样本外的镇回退 `#id`**（GS 只发人口前 10 的样本）。

**`-1` ≠ 0**：`GSIndustry.GetLastMonthTransported` 在**全交叉**（产业×货种）下实测
一采样期 **548 个负读数**（-1 = 该产业不涉此货 = 不适用）；在 `GSIndustryList_CargoProducing`
的产出对上是实数（本轮全 0：游戏早期且公司只做客运）。折叠 `-1→0` 的四层
（GS `trans<0→0`、hub `Number(x)||0`、world-state 重建、view `cargoSharePct`）已全部拆除：
缺失/负值 → `null` → 页面 `—`。注意 `Number(null) === 0`：**先问缺失，再转换**。

**未验证（D43/D59，不得引用）**：`GSVehicle.GetLastStation` —— 探针在公司 0 辆车时
循环体 0 次，`ok=0` 什么也没证明（"未测"≠"失败"）。要重测需保证循环真的执行。

**admin 握手竞态（本次事故根因）**：
1. OpenTTD 15.3 的 admin 端口在**游戏自举期间**（地图生成）就监听 ⇒ `waitForAdminPort`
   放行后立即连接会被 reset（`connect ECONNRESET` / `read ECONNRESET`）。
2. 该服务端是**"先收后说"**：裸 socket 连上后空等 3 s **零字节**；客户端不先发字节，
   `ServerProtocol` 永远不来。"等 PROTOCOL 再 JOIN"（照协议应然顺序写的实现）**死锁**。
   **协议文档的"应然"是假设，实测才是事实（D53 同族）。**
3. 修复：JOIN 立即发（`joinSent` 幂等，`ServerProtocol` 到达只作兜底）+
   `connectAuthed()` 有界重试直到收到 `ServerWelcome`（半开连接丢弃重试；
   socket close 即结束本轮等待，不空转）。
4. 症状指纹：`'' () has disconnected`（JOIN 从未被服务端解析）+ `write EPIPE`（对端已关）。
5. **2026-11-29 真机（同一坑的第二层）**：watch/v02 路径曾用裸 `connect()` ⇒ 自举窗口被 reset（EPIPE）⇒ 观察进程**直接死掉**（`fatal: cannot send 3 while status=closed`）；握手一旦真的完成，又暴露第二层：**client 的回调（`onWelcome`/`onEvent`）在 `connect` 期间就会触发** ⇒ 回调里碰到的对象必须**在 client 之前**建好（`const session` 晚建 ⇒ TDZ `Cannot access 'session' before initialization`）；且**回调抛错不得把连接判死**（状态置 `error` ⇒ 之后每个 poll 都抛 ⇒ 进程死）。⇒ 现在：watch/v02 走 `connectAuthed`，client `autoReconnect`，周期 poll 在 socket 不在时**跳过**且不掀翻进程。守卫：`test/unit/admin-connect-and-poll.test.ts`。

### 10.107 P1-1a：执行器搬进 GS（2026-10-08 真机实测）

**类型化反馈取代公司名通道**：施工状态机移植为 `ExecCore`（`bridge-gs/main.nut`），
逐 tick 在 `GSCompanyMode(company)` 作用域内施工。反馈是类型化 `exec` 事件：
`{kind:"exec", job, stage, note?, error?, fleet?}`——**错误全文**（`error` 字段），
31 字符分块协议（W3）与公司名中继已**删除**（分块装配器与其测试一并删除）。
`done` 事件带车队真值 `fleet:{owned, ids, applied}`。

**真机流水线实测**（offline demo，seed 11）：`queued → work j100 → stA_ok → stB_ok → road_start →
road seg1 d54 → … → road_stuck:ERR_AREA_NOT_CLEAR → done`——具名失败与全文错误（`the index
'ShortErr' does not exist` 被 Fail() 捕获并送达）都进了事件流；有界失败（同 job 连续异常 50 轮 →
`abandoned`，FIFO 不堵）。

**新事实（勿再试）**：
1. **`import("pathfinder.road")` 在 GS 上下文不可用**：真机报 `couldn't find library`
   （同一 import 在 AI 上下文可解析）。GS 侧寻路只能用贪心分段（`GreedyPath`，
   探针同款走法 + 可建性过滤 + 清障重试）。**贪心寻路的完成率低于 Pathfinder.Road**
   （seed 11 的 55 格线路在地形处收摊）——已知缺口，P1-1b。
2. **公司由 AI 创建**：没有"GS 创建公司"的 API ⇒ 执行器保留为**公司外壳**
   （建公司、命名、保活；施工一行不做）。删公司 ≠ 删脚本。
3. `ExecCore` 必须有构造器：`ExecCore(this, 0)` 在无构造器时**不报错但也不赋值**，
   `_gs` 为 null ⇒ 首次 Enqueue 抛穿 `Start()` ⇒ 整个 GS 静默死亡（一处失败连坐全通道）。
   现在 `Dispatch` 调用点有护栏：命令异常 → `dispatch_error` 全文事件，GS 继续跑。
4. Squirrel 类里 `this.Sleep` 来自 `AIController`/`GSController` 继承：
   `ExecCore` 不继承 ⇒ 需要自备代理（`GSController.Sleep` 存在）。

**P1-1b 补齐：GS 寻路库入库**（上面第 1 条的缺口已修；GS 库的解析事实，勿再试）：
- GS 的库扫描树是 **`<data>/game/library/`**（OpenTTD 自建；`content_download/ai/library/` 只对 **AI 上下文**可见——这就是旧 AI 能 import 而 GS 不能的原因）。
- **GS 虚拟机的库基类注册名是 `GSLibrary`**（四选一探针实测：`GameLibrary`/`Library`/
  `ScriptLibrary`/`AILibrary` 均报 `the index '...' does not exist`）。
- **GS 虚拟机不注册 AI* API 名**（`the index 'AIList' does not exist`）⇒ 库内代码须按双名映射改 GS 名
  （AI* → GS*：Tile/Map/Tunnel/Bridge/Road/Vehicle/TestMode/List/BridgeList_Length）。
- 依赖链：`pathfinder.road`(v4) → `graph.aystar`(v6) → `queue.binary_heap`(v1)。三件套已 vendored 进
  `src/game/squirrel/library/`（GPL v2 独立作品，保留许可全文；边界见该目录 README）。
  `squirrel-deploy` 部署到 `<data>/game/library/`。
- **完整线路建成**（P1-1a 验收补齐，seed 11 真机）：`queued → work j100 → stA_ok → stB_ok → road seg1..3
  → road_built → dpt_ok → dpt_conn → bus_live → done`，`done.fleet = {owned:1, ids:[4], applied:-1}`——
  车站×2 + 道路（真 Pathfinder.Road 分段寻路）+ 车库 + 巴士 + 发车，全部经 GS 执行核心，server.log 零 API 缺失。
- **遗留（收尾链缺陷，已登记 ROADMAP）**：offline demo 收尾时反射步骤失败（faux 队列耗尽）会让
  `runFinalizeAndReflect` 返回 1 且**不写指标行** —— 数据丢失，P2 的短局多跑必须先修。
### 10.109 P1-1b 尾巴 + P1-3 数据层：车队双向/退役实证（2026-10-08 真机）

**双向与退役在新核心上全部落地**（D58 探针，seed 11）：**增** 3→5（`fleetg5j100L5C5`，克隆 2 辆，
注册表 5/公司 5）、**减** 5→1（`fleetsend4j100C5 → fleetsold1…`，送库 4 辆、逐辆卖出）、**退役**
（`retire4C4` + 逐辆卖出，公司 5→4→3→2，卖车跨 tick 是引擎语义）。每个相位带计数（want/cur/list/company），
具名可核（D20）。

**两个真值字段（P1-3 数据层）**：`route-stats` 带 `fleetIds`（注册表 = **归属**，稳定唯一）与
`fleetApplied`（目标规模）。⇒ **事实（2026-11-18 真机）**：退役一条**还在施工**的线路 ⇒ GS 读登记表时抛 `the index '1014' does not exist`（Squirrel 的表是严格的：读不存在的键会抛，MEMORY D95）⇒ 退役**没有发生**，而模型读到的是一句看不懂的“引擎错误”。⇒ 写回登记表的出口一律先问“登记了没有”（`RouteRecord(job)`：没登记 ⇒ null ⇒ **具名失败**：退役施工中的线路 = `retire_building`、不认识 = `retire_unknown`；其余写回同理 `fleet_target_unregistered` / `cargo_unregistered` / `reeng_unregistered`）⇒ **引擎前置不满足 ⇒ 具名拒绝，不抛异常**（D20 的同款纪律）。

- **事实（2026-11-15/16，四个静默测量缺陷，都在真机上被证伪过）**： ① **逐线的车与利润必须按注册表算**（不是按站点扫）：`GSVehicleList_Station(s)` 返回的是**服务该站
  的车** ⇒ 同一批车在两个端点站各出现一次（**数两遍**）、站被共用时**别条线的车**也被算进来（E1：
  job 1 的 10 辆车报成 20 辆/14152；job 9 注册表 0 辆却报别人的 10 辆/7076）⇒ 这两个数**进模型上下文**
  ⇒ 模型按假事实决策。修后真机：逐线 `profit=-123` 与公司车队 `-41×3` **逐分对上**。守卫：
  `test/unit/route-stats-attribution.test.ts`。
  ② **决策余量必须封顶 30 日**：余量取「上一次决策吃掉的游戏日」，而**世界在模型思考时照跑** ⇒
  prebuilt 里第一次决策（28 次工具 ≈140 秒）吃掉 **90+ 游戏日** ⇒ 余量 ≥ 视界剩余 ⇒ 循环**再也不
  提问**，整局 =「1 次决策 + 空转」（E2：seed 11/33 各只有 **1** 次决策）⇒ **测的是脚手架**。
  ③ **线路登记表被重建 ⇒ 字段静默丢失**：`this._routes[job] <- {…}` 只写回自己关心的键 ⇒ 丢
  `lineCargo`（⇒ 货运线没 cargo 标签 ⇒ 逐 (货种, 收方产业) 的归因**永远归不出来** ⇒ F4 的逐线交付量
  **真机上从未出过一个数**）与 `endA/endB`。修法：**就地改字段**（守卫：GS 源码里该重建写法只许出现一次）。
  ④ **测量窗口没打开的局不可比**：prebuilt 的蓝图**按 seed 确定性失败**（铺路 `rd retry1` 后放弃）
  ⇒ 窗口从未打开（harness 自称 "NOT a valid measurement"）⇒ 修法：`metricExclusion` 排除并具名；
  且**等待上限 = min(20 分钟, 本局墙钟预算)**（坏蓝图不再烧满 20 分钟）。

**修复的两个真缺陷**（各带先红守卫）：① **克隆车不进注册表**（`bus` 阶段只登记头车 ⇒
「引擎 3 辆、注册表 1 辆」）——现在每辆克隆车都 `append` 进 `_fleetOwned` 并重登记线路；
② **队列空 = 躺平**（`Tick` 在施工队列空时提前 `return`，尾部的
`CheckAddVehicles/ProcessFleetSells/CheckRetireRequests` 永不执行 ⇒ done 后发出的车队/退役请求
永远排队：有回执、无效果——「通路 ≠ 效果」的又一实例）——现在空队列分支照常做维护。

**工具层的诚实拒绝也已实证**（observe-or-refuse）：公司统计未到/车为 0 时 `set_route_vehicles`
明确拒绝并具名理由，不吞请求不假装成功。

### 10.110 P1-2：动作面扩——选货 / 换车（2026-10-08 真机实证）

**两个新动作**（`set_route_cargo` / `set_route_engine`，类型化命令进 ExecCore）：

| 动作 | 做法 | 真机证据 |
|---|---|---|
| **选货** `set_route_cargo {job, cargo}` | 送库 → 到库 `RefitVehicle` → 重启（跨 tick 队列，最新意图顶替） | `refitq3c2 → refit3f0c2`（3 成 0 败）+ `cargoApplied: "MAIL"` |
| **换车** `set_route_engine {job, engine}` | **先买后卖**：新车（同订单同货物）进登记表，旧车送库卖掉 | `reeng3e153j100` + `fleetIds [4,5,6]→[7,8,9]` + `engineApplied: 153` |

**D43 实测的 API 事实**（探针一次性验证，存在性进 SPEC 的只有实测过的）：
`GSCargo.GetCargoLabel`/`GSEngine.GetName`/`GSVehicle.GetRefitCapacity`/
`GSVehicle.GetCapacity`/`GSCargo.CC_MAIL`/`GSOrder.GetOrderCount` **存在**；
`GSOrder.GetOrderDest`/`GSVehicle.GetVehicleEngine` **不存在**（勿引）。

**引擎前置（真机实测，三连坑）**：
1. `RefitVehicle` 要求**车停在库里**（不然逐辆失败）——所以选货是「送库→到库改→重启」的
   多 tick 流程，不是一次调用。已库内的车直接进队列（`SendVehicleToDepot` 对库内车是 false）。
2. **公司动作必须在公司作用域内**：`SendVehicleToDepot`/`BuildVehicle`/`RefitVehicle` 在
   Dispatch 上下文裸调 ⇒ `ERR_PRECONDITION_INVALID_COMPANY` / 静默 false。
3. 登记表只记**生效值**（引擎回执 ok>0 才写）；请求值 ≠ 事实（D61）。

**可选车型目录**：state 报告新增 `engines: [{id, name, speed}]`（GSEngineList(VT_ROAD) +
IsBuildable + GetName + GetMaxSpeed，四个 API 均实测存在）——agent 要看得见选项才可能学选择。
`route-stats` 带 `cargoApplied`（标签）/`engineApplied`（引擎 id），缺失 = 未改装（字段缺席）。
- **恒等式**（`src/agent/route-stats.ts` `fleetDecomposition`，纯函数 + 单测）： `owned + unattributed === companyTotal`（跨线路按 id 去重）；`owned = onRoad + inDepot`（在途/在库，GS 报 `fleetDepot`）。
  任何一项不可得 = `null`（显示 `—`），**不是 0**（D60）；差额**具名**（"Unattributed — named gap, not dropped"）。
  （"Unattributed — named gap, not dropped"），不再有两个各自为政的车队数字。
- **数据**：`route-stats` 增 `fleetDepot`（登记车辆中 `IsStoppedInDepot` 的 id）；分解在**服务端**算好下发（wire `fleet` 字段），页面只渲染（`fleetAttributionRows`，永不为 null 的数组，D45 模板守卫）。
- **真机页面实证**（demo seed 11，CDP 全级别控制台）：`Company total 3 · Owned by routes 3 · — on the road 3 · — in depot 0 · Unattributed 0`；恒等式 3+0=3 对上，0 控制台条目。**未做截图**（CDP captureScreenshot 在本机 headless 持续超时）——布局正确性由 DOM 文本断言 + smoke 的元素检查兜底，如实披露。
### 10.112 P2-3：统计预登记（2026-10-08，跑前拒绝）

**预登记条目**（P2 系列实验不得事后修改）：
- 公式：`n ≈ 16·(CV/效应量)²`（每臂局数；正态近似、80% 功效、α=0.05）
- 默认声明效应量 = **+20%**（0.2）；假定 CV = 100%（保守）
- **声明 +20% 而 n 不足 = 拒绝比较/拒绝开跑**，不给安慰剂 p 值

**实现**：`requiredSampleSize` / `powerVerdict`（`src/evolution/metrics.ts`，纯函数 + 单测）。
两个判据脚本接**跑前拒绝**（G7 同型）：
- `scripts/run-experiment.ts --effect X --cv Y`：开跑前不够 n → `!! UNDERPOWERED` + exit 1
- `scripts/m3-verdict.ts [dataDir] [effect]`：裁决前不够 n → 打印拒绝 + exit code 1

**双向自证（真跑脚本）**：`--n 3 --effect 0.2 --cv 1.0` →
`!! UNDERPOWERED: detecting +20% at CV 100% needs 400 run(s)/arm; this comparison has 3` + 拒绝；
`--n 64 --effect 0.5` → 放行开跑。缺 CV/效应量 → `detectable: null`（不可判 ≠ 放行）。**provider 失败与窗口形状（2026-12-01，D148/D149）**：① **失败不是动作** —— 动作预算数的是**答案**，失败单独计数（否则限流直接改变两臂的动作量）；② **失败要留下 provider 的原话**（step + audit + 页面）—— 429（限流）与 400（形状坏了）必须能分开；③ **窗口切点只能落在 user 消息上**（一次决策的开头）—— Anthropic 的形状要求第一条消息是 user，且 `tool_use`/`tool_result` 必须成对（切在中间 ⇒ provider 拒绝整个请求 ⇒ 那一轮白跑）；④ **上下文预算削的是"历史"，削不动"当前决策"** —— 当前决策的大小由**工具预算**决定。**分母也要预登记（2026-11-30，D137）**：`operatingProfitPerDay` 的分母是"环境走了多少天" ⇒ 它把「动作了多少」混进来 ⇒ 同一对 seed 在 `/日` 上 +19.12、在 `/决策` 上 **−3.22**（符号翻转）⇒ ⇒ 读数有**两个分母**（`/日` = 公司口径、`/决策` = 质量口径），**都要报**；且一局的**动作预算固定**（`--decision-budget N`，默认 12，进 manifest）⇒ 两臂的动作量可比 ⇒ 动作预算不同的两局**不可比**。

### 10.113 P2-1/P2-2 代码侧：实验 runner 默认 + 学习曲线分析核（2026-10-08）

- 事实（2026-11-11/12 真机）：**同一存档读两次 ⇒ 同一资金轨迹**（引擎侧可复现，反事实 fork
  的前提成立）；但**脚本自身的状态不随存档存取**（GS 与 ExecutorV1 都没有 `Save()`/`Load()`）
  ⇒ **读档那一轮不是原那一轮的续跑** ⇒ fork 的两臂必须**都从存档起步**；判据用**资金档位**
  而不是"逐日的钱"（采样相位会让同一天差出一个施工事件的金额 ⇒ 逐日比较会把相位误判成分叉），
  且判据要能说"**没测到**"与"**没有鉴别力**"。细节 → `docs/HARNESS-MIGRATION.md`。

**P2-1 预登记默认**（`scripts/run-experiment.ts`）：`--scenario` 默认 **prebuilt**（方差更小；
两臂同场景是可比性前提）；`--game-days` 默认 **300**（≥ G7 的 180 天可比线）；A/B 模式保留
P2-3 功效闸门（不够 n 拒绝开跑），**sequential 模式不受该闸**（它的预注册设计**接受**
「该设计下不可判定」为正当结论，N 上限 10）。

**M5 学习曲线 / M4b 经验成绩分布**（两个跨局分析核）→ `docs/EVOLUTION.md` §6。

**runner 新模式**：`--mode sequential --sessions N`（同 dataDir/seed/预建场景/固定
horizon，记忆随局累积；判决打印学习曲线）。m3-verdict 同步打印 M5 曲线 + M4b 分布
+ P2-3 功效行。空态自证：n=0 → "only 0 run(s) - a trend needs >= 3"。

**配对的形状（2026-12-03，D158）**——「一对」必须真的是一对：
- **每一对有自己的 data dir**（`scripts/lib/pair-plan.ts`）⇒ 记忆剂量**不跨对**：共用一个
  目录时第 i 对的 treatment 臂注入的是第 1..i-1 对攒下的教训（台账里 `lessonsInjected`
  逐对变大就是证据）⇒「记忆有用」与「剂量更大」**不可分**。
- **每一对自己的 seed**（`--seeds 11,22,33`）⇒ 配对键是**真的**（同一张地图的两局）； 同一个 seed 跑 n 对是**一张地图的 n 次重复**，方差里混着「这张地图难不难」。
- **臂序**：记忆 A/B 的 treatment 臂剂量来自**本对上一局** ⇒ 它**必须第二个跑** ⇒ 记忆轮
  的 `trt-first` 在**跑之前被具名拒绝**（那一对会静默地什么都没测，D136）；冻结轮允许
  交替（它的干预不依赖臂序）。
- **配对统计是产品代码**（`src/evolution/paired-arms.ts`）：逐对差、bootstrap 95% CI、
  **配对 CV**（逐对差的标准差 ÷ control 臂均值读数；基线非正 ⇒ CV 与所需 n 为 **null**）、
  检出预登记效应所需的**对数**；三条硬规则：干预没到达 ⇒ 那一对**具名作废**（不是差值 0）、
  没测到 ≠ 0、CI 含 0 ⇒ **不可判定 + 所需 n**。服务端对**每根已注册轴**各算一份（`pairedArmAxes` / `pairedByAxis`，含运营利润/日、运营利润/决策、交付量/局、交付量/决策），并标明产品默认主轴（`operatingProfitPerDay`，N1 预注册）；页面与实验 runner 共用同一份数。**N2（2026-12-15 预注册、2026-12-17 停收）**：该实验另行预登记交付量/局为主轴（声明 +20% 不变）、31 对目标/60 对封顶/16 与 31 对两处方差复估；累计 16 对时 CV 42%、需 73 对 > 封顶 ⇒ 按规则停收，CI [−340.75, +368.63] 既含 0 又未低于 +20% 门槛（360.4）⇒ 不可判定。产品默认主轴标记不随单次实验变（改它等于改写 N1 的预注册）。**fork（2026-12-17 探针 → 2026-12-18 收集）**：共享前缀（120 日）存档复制两臂、只差记忆 ⇒ 探针 3 对 CV 点估计 26%（从零配对同轴 42%）；正式收集累计 14 对停收（复估需 14），交付量轴均值 +2.29、CI [−111.29, +100.79]、control 均值 1118.2（+20% = 223.6）⇒ **≥+20% 收益被排除**（四轴皆然）。2003 一臂因墙钟少 3 日未达视界被具名排除；剂量源 lessons 文件收集途中遭仓库外删除（D196）⇒ 后段剂量只有 route-facts，分 cohort 单独亦排除。**特征层（#107 P2 第一步，2026-12-18）**：`route-features.ts` 纯函数在既有 route-facts 上按 kind+cargo 世界无关键聚合（整合 + bootstrap CI + maturity 门槛），不落第二条账本；distance band 因账本未存格数暂缺。
- **配对报告已接到 History 页的 Memory 面板**（2026-12-03；2026-12-15 扩到每根轴）：`/api/evolution` 返回 `paired`、`pairedPerDecision` 与 `pairedByAxis`（每根轴一份判决 + 主轴标记）⇒ 页面**每根轴一张卡**（逐对差、95% CI、配对 CV、所需 n）+ **服务端
  判决**（`detected` / `not determinable`，原样）+ **具名排除**。**措辞归服务端**（B5）：读数
  目录（`PAIRED_ARM_READINGS`）与排除原因各带 **id** ⇒ 前端**按 id 翻**（`terms.js` 的
  `pairedMetric.*` / `paired.exclusion.*`），服务端措辞回落 ⇒ 前端不抄第二份。页面**一个数都
  不重算**（与 §10.121 的 Compare 投影同规则）。
- **服务端给的 id 必须配一句措辞，且本地化值随语言重算**（2026-12-05）：排除原因与结局类都是「id + 服务端措辞」（`METRIC_EXCLUSION_IDS` 闭集 / 账本行的 `outcomeLabel`）⇒ 页面**按 id 翻**，服务端措辞只作回退 ⇒ **回落文案永远不是 id**（屏幕上是代码不是事实）；页面的本地化查表**读一个共享的语言计数器** ⇒ 任何显示本地化词汇的表达式在切换语言时重算（Alpine 只重算「读了响应式依赖」的表达式）。
- **墙钟只是「安全上限」⇒ 它不能把「声明的视界」截断在途中**（2026-12-03，D160）：`--demo-seconds`
  是**安全上限**，测量单位是**模拟游戏日**（§10.68/§10.69）⇒ 上限**跟着视界走**
  （`src/agent/wall-clock.ts`：每天 4 秒 + 余量 300 秒；真机 400 日视界 / 3 决策 /
  30 日节拍实测 1057–1466 秒），显式给了 `--demo-seconds` 则**听用户的**。旧默认
  （runner 900 秒、CLI 180 秒）**为短局定** ⇒ 真机一局 400 日视界在**第 77 个游戏日**
  被截断 ⇒ 该局 `reachedHorizon=false` ⇒ **不可比** ⇒ 整对作废 ⇒ 一整局配额白花。
  ⇒ **被截断是「不可比」（具名排除），不是「数据不好」**；且披露必须说**真的原因**
  （provider 故障结束的局**不是**「撞了墙钟」）。
- **「按请求裁剪工具目录」是净亏（2026-12-03 评估，结论：不做）**：工具目录 = 9,641 字符
  ≈ **2,410 token**，**每次模型调用都带**（真机一局 3 次决策 = **32 次调用** ⇒ 一局 ≈ 77k token
  的目录）。看着像大头，**其实不是**：provider 的**缓存前缀**（系统提示 + 工具 schema + 对话前缀）
  命中时，**输入的 68–83% 是 cacheRead**（真机三局：input 290k/189k/81k vs cacheRead
  1,438k/879k/175k）⇒ 目录的**有效**成本只有它标称的**约五分之一**。⇒ **按请求裁剪 = 让缓存前缀
  每次都变** ⇒ 前缀（含不断变长的对话）**整段不再命中** ⇒ 一次改动就可能多付**几万 token 的
  未缓存输入** ⇒ **远大于**裁剪省下的 ≤2.4k。⇒ **固定成本便宜，是因为它稳定且被缓存**；
  真正的大头仍是**重发的对话历史**（§10.83 / D140 的上下文预算），不是工具目录。
- **一局的成本在「模型自己的思考」上，不在工具上**（2026-12-03，seed 11 control 实测）： 输入侧 **778,838 token / 20 次模型调用**（峰值 81,130），输出侧 155,865（其中
  **reasoning 75,731 = 94%**）⇒ **thinking 块被反复重发**（pi-ai 把 thinking 连同签名传回
  provider，这是 Anthropic 形状的契约）⇒ 成本随**决策内的调用次数**平方增长。
  工具结果只占输入侧的 **23%**（`observe` 占其中一半多，且与决策提示里的世界事实重复）；
  固定前缀命中缓存时只占有效成本的约五分之一。⇒ **可动的三个杠杆（工具预算 / thinking 等级 /
  丢掉 thinking 块）全都改脚手架** ⇒ 没有一个是免费优化 ⇒ **成本只能如实记账**。
- **配对的离散度被脚手架固定压下来了**（2026-12-04 真机，前 2 对可用配对）： 旧 N1 数据（2026-11-16，节拍/预算/视界都未固定）的**配对 CV = 112%** ⇒ 检出 +20% 需
  **~500 对**；现在的制度（400 日视界 + 3 次决策 + 30 日节拍 + 每对独立 data dir）下，
  前两对给出 **CV = 14%** ⇒ 所需 **8 对**（`requiredSampleSize = ceil(16·(CV/效应)²)`）。
  ⇒ **可比性先修好，样本量才降得下来**：方差的大头是脚手架的漂移，不是地图难度。
  ⚠ 两对估出来的 CV 本身很噪 ⇒ 只能当**数量级**看，不是承诺。
- **一个 data dir 的台账 = 它自己 + 它下面每一对目录**（2026-12-03）：实验 runner 给
  **每一对**一个自己的 data dir（D137：剂量不跨对）⇒ 一个实验的度量行**散在那些子目录里**
  ⇒ 只读根目录会读到 **0 局、0 对** ⇒ Dashboard 指着实验根目录时「配对面板」永远是空的。
  ⇒ 目录命名规则（`pair-<序号>-seed<种子>`）只有**一份**
  （`src/evolution/pair-layout.ts`，runner 与服务端共用）。
- **同一份范围规则管两种读盘：台账与**会话索引**（2026-12-04 真机）**：实验的**局**也在
  `pair-*/sessions/` 里 ⇒ 只读根目录的会话索引会答「**0 局**」⇒ History 的局列表与回放面板
  全空，而同屏的台账读数说「6 局」⇒ **同一屏两个真相**（根因：两个数据源读不同的范围，
  不是漏了一个目录）⇒ 现在两者都走 `ledgerDirs`（同 id 只列一次；局可从任何持有它的目录读出、
  回放、诊断、找存档）⇒ **规则：新增读盘路径必须与别的读盘路径同范围**。
- **被配额打断的一格是「缺样本」，要等配额恢复后重跑**（2026-12-03）： ① **退出码说出「批次该怎么办」**：限流 ⇒ `EXIT_RATE_LIMITED`（3）⇒ 重跑这一格； 其它 provider 故障 ⇒ 1（重试没有意义 ⇒ 坏样本）；其余收场 ⇒ 0（止损不是失败）； ② **被排除的那次尝试不占用配对对象**（配对按「走位」，不按下标）⇒ 重跑成功的那次仍能配上；
  ③ **一次失败的尝试不留记忆**（重跑前把 `evolution/{lessons,strategies,route-facts}.jsonl`
  还原到这一格开始前）⇒ 重跑的**剂量 = 计划承诺的剂量**。
  故障类别由 provider 的**原话**判定（`isRateLimited`）；旧记录没有该字段 ⇒ 按坏样本处理。
- **图表图例是「轴的名字」**（2026-12-03）：i18n 的**模式词条**（`{0}` 占位）匹配**任何以它
  字面量开头的字符串** ⇒ 源文本已删的遗留模式会把图例 `"Delivered / line"` 误译成
  `"交付 / line"`（**误译比不译更糟**）⇒ **每个图例有自己的词条**；模式词条的源文本删了就删
  词条；守卫钉住**误译**（没有自己词条的轴名不许被任何模式吞掉）。

### 10.115 决策运行时双后端 + 运行溯源（2026-10-24）

**两条等价后端**：裸 `Agent`（默认）与 `AgentHarness`（`AGENT_HARNESS=1`，可回放会话）。
一次决策 = 一次 `lane.prompt()`。库的接线事实（缓存亲和键 / 消息回读 / 执行顺序 /
compaction 冲突）在 `docs/HARNESS-MIGRATION.md` §3（带坐标），此处只记**实测**。

| 实测（同一 seed，各 7 个请求） | 值 |
|---|---|
| system prompt | 1382 字符，**byte-identical** |
| 工具 | 11 个，同名同序 |
| 三个决策请求 | 数字归一化后同长同文（1654 / 1654 / 2685） |
| token 总量 | 9374（harness）vs 9352（裸 Agent）= +0.24%，工具调用同为 1 次 |
| 触发序列 | `start` → `event` |

**manifest 是唯一投影**（`src/agent/manifest.ts`，字段表与投影只此一份）：
`servedModel` / `backend` / `thinkingLevel` / `toolBudget` / `scaffoldHash` /
`payloadHash` / `payloadShapeHash` / `payloadCount` / `tokenLimit` / `costLimit`。

- `payloadHash`：**第一份**真实 payload（序列化后要发出的 body）前 16 位；
  `payloadCount` 按尝试计数。真机 `c4a214dc8d0dea46` / 5 次（3 决策 + 1 次重试）。
  裸 Agent 记 `null`——没有 hook，用源码算出来的数只是主张。
- `payloadShapeHash`：抹掉所有数值（**包括文本块里的数字串**，本仓库的数值走文本）
  再哈希 ⇒ **跨 seed 可比**。真机两个 seed：`hash` 不同
  （`97e9cb35…` / `37217019…`），`shape` 同为 `5bcce03557235e25`。
- `gameVersion`：`openttd --version` 首行，实测 `15.3`。同 seed 换 build 不是同一个世界。
- 传输层不再隐形：`retry_scheduled` → `totals.retries`，`fault` → `totals.faults`；
  注入 503 实测 `retries=1` + 具体消息。

**成本诚实**：自定义端点是**全零价目表**，`costTotal=0` 意味着"没测到"而不是"免费"。
`costKnown` 与数字**同层**（`usage.costKnown`；放别的层会被字段复制丢掉），
分数卡排除未定价的局，看板显示 `unknown`。

**花费闸（P4）**：`LLM_TOKEN_LIMIT` / `LLM_COST_LIMIT`（CLI 同名）。执行点是
**决策边界**，因此会超出——真机 `6000` 停在 `9354`（一次决策本身约 9k），这是记录的
偏差而非隐藏的偏差。无价目表却设费用上限 → **启动即报错**（否则配置在说谎）。
停机得具名成因 `token_cap` / `cost_cap`；优先级 **人为停止 > 世界冻结 > 上限 >
未达 horizon > 结果读数**，达到 horizon 的局不受上限影响。

### 10.116 模型目录是快照，实时列表要另取（2026-10-24）
- pi-ai 的 `getBuiltinModelDataGeneratedAt()` 实测为 **2026-09-04** 的打包快照；
  `Models.refresh()` 对**静态** provider **直接跳过**——不是缓存坏了，是根本没有刷新路径。
- 真机（`minimax-cn`，存有 18 字符 key）：`/v1/models` → **401**、
  `/anthropic/v1/models` → **401**、`/anthropic/models` → **404**。
  **401 说明路由存在、凭据被拒**；404 才是"没有这个端点"。两者不能混报成"刷新失败"。
- 修复路径用 pi-ai 自己的机制：`createProvider({fetchModels})` + `Models.refresh()` +
  `ModelsStore` 持久化。实测**有凭据时 `fetchModels` 被调用（`allowNetwork=true`）**；
  **无凭据时 `refresh()` 静默返回**（所以这一层必须自己把"跳过"说出口）。
- **覆盖层的写策略是「只有拿到更好的才写」**：pi-ai 把 `fetchModels` 的返回值当作**新的完整列表**持久化
  ⇒ 刷新失败时若返回空数组，**已知的模型会被抹掉**（真机：`minimax-cn` 刷新恒 401 ⇒ 每刷新一次就抹一次
  ⇒ 保存过的选择变成 `unknown_model`）⇒ 刷新失败必须返回**上一次已知的列表**；「刷新失败」与「没有模型」是两种结果。
- 新模型只知道 id：`api`/`baseUrl`/上下文/上限**借自同族模型**，价格记 0 且 `priceKnown=false` ⇒ 效率轴照旧 "not measured"，不会变成免费。
- **凭据与模型是两层事实**（2026-11-29 真机）：`minimax-cn` 的内置快照只有 `MiniMax-M2.7`/`MiniMax-M2.7-highspeed`/`MiniMax-M3` ⇒ `MiniMax-M3.1-Flash` 只能靠**联网刷新**看见；而未认证的刷新会被 provider 层跳过 ⇒ ⇒ **刷新前没有 key、存 key 前没有合法模型**（互锁）。⇒ 现在：**key 可单独存**（`POST /api/llm/credentials/:id`）、保存时**先落 key 再验模型**、页面「刷新」**先存输入框里的 key**。⇒ 凭据闸被越过时的指纹是 `endpoint_401`（请求真的发出去了），不再是 `no_credential`。**页面顺序 = 依赖顺序**（用户报告）：模型列表是**用 key 换来的** ⇒ 顺序为 **provider → API key（存）→ 模型（选）**；provider 缺 key 时**模型选择器禁用并说明原因**（不给一个看起来能点、点了没反应的下拉）；「Save key」只存凭据、不要求模型，存完立刻取模型列表，且**输入框随即清空**（页面不留明文）。

### 10.114 阶段 D：脚手架成熟化 + 评测面（2026-10-23/24）

> 契约（模型看到什么/能做什么/动作后得到什么、两种模式的分界）见
> `docs/SCAFFOLD-CONTRACT.md`——那是**契约**，本节是**实测事实**。

**D1 成绩可见与诚实的增量**
- 决策上下文带 `score` 块（`delivered`/`deliveredPerGameDay`/`elapsedGameDays`/`horizonDays`/
  `scoredFromGameDay`/`windowOpened`）；`delivered` 取世界状态的 `deliveredRun.total`，**与该局度量行同
  一个数**。增量不再折零：`null` 读数 → 该增量 `null` + `baselineEstablished=false`（真机第一次决策
  `money=unknown`，第二次 `money=199214`）。历局成绩作为事实注入（同 scenario/horizon、排除被停/冻结局）；
  `--no-memory` 对照臂同样关闭。

**D2 世界只投影一次**
- 唯一投影 `src/agent/world-facts.ts`：公司按 id、城镇按人口降序（缺失排最后、同人口按 id）；决策
  上下文与 `observe()` 同源同序；上下文补 `loan`。`game_observation` **从不进 LLM**。真机：`observe()`
  580→479 字符（-17.4%），prompt 2653→2673（+0.8%，即新增 `loan`）。

**D3 相位接回动作 + run manifest + 结果分类**
- 类型化 exec 事件只有 `note`+`job`（**没有 `raw`**，那是已退役协议），hub 曾用 `p.raw` 拼相位串 ⇒
  模型收到的每条相位是 `undefined`；`composePhaseText` 修复。相位事实带 `job`，并经 **GS ack**（job id
  由 GS 分配）接回订下它的 `action`；连接是 **run 级**（施工跨决策窗口）。真机 payload：
  `{"phase":"stB_ok",...,"job":100,"action":"build_bus_route"}`。
- 度量行 `manifest = {servedModel, thinkingLevel, toolBudget, scaffoldHash}`：`servedModel` 取 provider 实际作答（`responseModel ?? model`）；`scaffoldHash` = sha256(系统提示词 + 工具集[name/description/schema]，
  按顺序) 前 16 位。`classifyOutcome`（派生不存盘）：优先级 人为停止 > 环境事件 > 结果读数，缺失 →
  `unknown`；封闭词表（十类）见 §10.122。

**D4 旋钮可配且记录生效值**
- `resolveScaffoldKnobs`：`LLM_THINKING`（缺省 off）/`LLM_TOOL_BUDGET`（缺省 12），**非法值抛错**； CLI `--thinking`/`--tool-budget`/`--llm-provider`。顺带修：`applyLlmSettingsFile` 重建
  `LlmConfig` 时漏拷 `scaffold` ⇒ CLI 旋钮被静默丢弃（D63 同型）。真机：`thinking=low
  toolBudget=5` 进了 manifest。

**D5 评测面**
- `planMatrix`：模型 × seed × 重复，**每格独立 data dir**、世界逐字相同、样本不足**跑前拒绝**（实测 4 局/模型 vs 需要 400 ⇒ 拒绝）。`buildScorecard` + `renderReportMarkdown`：四轴；分母 0 的比率是 `null`； 被排除的局计数并报原因；分组用 `servedModel` ⇒ **网关替换可见**（看板侧投影见 §10.121）。
  `pairedComparison`：按 (seed, repeat) 配对 + 确定性 bootstrap CI；配对 < 3 → `not determinable`。

### 10.117 一份运行配置真值 + 一个解析器（B1/S2，2026-10-25）

- 事实：`llm.json` 是**唯一**的运行配置真值；合并优先级是 **env/CLI 显式提供 > 文件（每次重读） > 默认值**。旧实现 `cfg.llm.x || file.x` 让启动
  快照里的文件值赢过文件本身，于是保存后 `GET /api/llm` 永远回答旧值，只有重启才对
  （复现见 `docs/SELECTION-STATE-CODESIGN.md` §2）。
- 事实：区分"显式提供"与"默认值"是修法的核心：`LLM_CONTEXT_WINDOW` 没设时的 128000 是默认值，不是选择；`Config.llmProvided` 在造配置时记下**明确的键**，合并处原样携带。
- 事实：**只有一个推导路径**（`src/agent/selection.ts`）：view（`GET /api/llm`）、 save（`POST /api/llm`）、gate（`runPreflight`）、runner（`buildBrain`）都调它—— 四条路径各解一次就会各说各话。
- 真机事故（A5）：门禁的 `buildBrain` **没传 `modelsStore`**，只认打包快照，对只在持久化 覆盖层里的 live-only 模型报 "unknown model"；runner 传了覆盖层，**同一个模型能跑**。 症状：页面列出了这个模型，一按 Start 就被门禁拒绝。修法：两边共用同一份 `selectionStores(dataDir)`。
- 事实：`POST /api/llm` 的成功语义是"**下一局能用**"：catalog 选择必须在目录里 （内置快照 ∪ 持久化覆盖层）找到该模型，并写入**模型自己的** `api`/`contextWindow`/`maxTokens`；找不到 → 400 + `problems[]`，文件不动。
- 事实：覆盖层的恢复路径（`allowNetwork:false`）**不需要凭据**——用 auth 当闸门会让 "刷新过的 live-only 模型"在重启后变成"未知模型"，而列表里明明有它。视图报**解析后**的 事实而不是文件里存的值（同一局的 `selection.api` = `anthropic-messages`，而 `llm.json` 里存的是旧的 `openai-completions`，D77）；`valid`（选择自洽）与 `usable`（还能**开跑**： 自洽 ∧ 有凭据）分开——一个没有 key 的合法选择不能跑。
- 真机：不重启时 `custom → catalog` 后 `POST` 与 `GET` 同答；未知模型 400 且 `llm.json` 字节不变；只在覆盖层里的模型在无凭据下仍可保存，门禁对它判 ok。

### 10.119 页面起一局：旋钮、预览与"预览即承诺"（B2，2026-10-25）

- 事实：**旋钮只有一处规则**（`src/agent/run-knobs.ts`）：thinking 档位与工具预算走 `resolveScaffoldKnobs`，花费上限走 `resolveRunLimits`——与 CLI 同源。页面字符串**原样**进服务端（`"12abc"` 不被悄悄改成 12）；空字段 = 不改，沿用进程设置。
- 事实：**预览的字段名 = manifest 的字段名**（`PREVIEW_MANIFEST_FIELDS`，10 个）。为此 manifest 补了 `model`/`api`/`contextWindow`/`costKnown`（D79：缺的一方要补，不许把预览悄悄缩小）。**跑完才知道的事实不在预览里**：`servedModel`（provider 实际应答名）与 `payload*`。`scaffoldHash`（`74f2e64d1e930df3`）**不用开游戏就能算出**：指纹只覆盖工具的名称/描述/schema。
- 事实：**无法执行的花费上限在启动前被拒**（无价目表的模型 + 费用上限），**预览也拒**——同一条闸（`costCapProblem`），错误码 `unpriced_with_cost_cap` → HTTP **400**（坏请求，不是 409 冲突）。**harness 后端受进程门禁**：页面只能在进程允许时选它，否则 400 + `AGENT_HARNESS=1`。
- 真机（隔离 data dir，`minimax-cn` / `MiniMax-M3.1-Flash`）：页面填 seed 4242 / gameDays 40 / prebuilt / control / thinking high / toolBudget 5 / tokenLimit 9000 → 点 Start → 跑完的 `meta.json` 与**页面显示的预览 10 个字段逐字段相同**；token 上限**真的触发**（9051 ≥ 9000 停机）。 非法旋钮与 harness 后端均 400 + 可执行原因，且**没有游戏进程被启动**。

### 10.120 因果时间线：一次决策一行，四段证据由 `job` 连接（B3，2026-10-25）

- 事实：**一行 = 一次决策**（`src/agent/causal-timeline.ts`）：四段 = decision（触发/时刻/ 目标）→ tools → job/相位 → effect（本窗口增量）。归属**靠窗口**（上一次决策之后、下一次 决策之前）；**连接键是 `job`**（D3a）。
- 事实：**GS 相位必须归档**才可复盘：`signal-hub` 把每个非心跳 exec 事件写成 `gs_exec` 审计记录（此前只在实时流里，跑完的局就查不到了）。**effect = 与下一次决策快照的差**（钱/收入/车/站/交付/游戏日）；最后一个决策没有"下一个快照" ⇒ effect = `null`（**没测到**，D60）。**会话 hook 只有一处构造**（`sessionHooks(dataDir)`）：runner 的 `web.attach({sessions})` 会**替换**掉 server 的 hook ——两份构造曾让时间线在**run 一开始就从页面上消失**；`repo-hygiene` 有守卫。 真机：决策 2 下了 4 个 job，相位与工具、效果同在一行，由 `job` 连接。
### 10.121 Compare 视图是**投影**：四轴、判定与排除都不是页面算的（B4，2026-10-25）

- 事实：**全站只有一套图表实现**（2026-12-05）：「训练」图原是**手写 SVG**（无刻度、无标签、无 hover），且折线**跨过被排除的局** ⇒ 画出不存在的连续性 ⇒ 改用 uPlot：**null 即断点**（折线在排除局处断开），排除局是**只有点、不连线**的第二个序列。
- 事实：**图例的 x 格说得出「是哪一点」**（2026-12-05）：uPlot 写的是**采样下标**（"x: 0"）⇒ 读者不知道那个数属于哪一局；⇒ 悬停时该格写**标签**（局/对），静止时写**轴的身份**（"局" / "每一对"）。⚠ uPlot 的两个契约见 `MEMORY.md` D170。
- 事实：**「一对」的身份由服务端给**（2026-12-04）：`/api/sessions` 的每局带 `pair` = `{id, index, seed}`； `index` 是**这一批实验里的全局序号**（**不是目录名里的序号**：分批跑时每批 runner 都从 1 开始 ⇒ 照抄目录序号会让两对都叫「第 1 对」）⇒ 全局序号按**种子**排；页面的局表按它排序：同一对的两臂相邻、对照在前。
**读盘路径的范围只有一份**（2026-12-04）：`src/evolution/pair-layout.ts::ledgerDirs` = **data dir 自己 + 它下面的每一对目录**； **每个**枚举「这一批局」的读盘路径都必须走它（会话索引、台账、`readReflectionRecords`）⇒ 否则就是**同一个事实的两个真相**（真机：runner 的判决读根目录 ⇒ 整批实验的反思统计是 **0 局**；修后 **8 局 / 73 次记录调用 / 51 条 lesson**）。守卫两半：行为（同批局必须同清单）+ 形状（`src/` 里任何 `readdirSync` 必须在导入了 `ledgerDirs` 的文件里）。
- 事实：**度量行会丢 ⇒ 每对留一份副本**（2026-12-13）：实验根目录里 seed 55 那一对的 `evolution/metrics.jsonl` 与 session 产物**没了**（目录只剩截图），同批其它对完好 ⇒ 删除者在**仓库之外**（MEMORY D179 第三次）⇒ 后果：「六对、均值 +12.71」的结论**无法从盘上复现**（盘上五对、均值 +8.23）⇒ **runner 每跑完一对就把度量行复制到实验根目录的 `ledger-snapshots/<对名>/metrics.jsonl`**（`scripts/lib/ledger-snapshot.ts`）⇒ 丢了可恢复；快照是**副本**，不是第二个事实源（页面仍读活的账本；恢复按 `id` 合并、**不丢**活账本已有的行）。⇒ **结论里的数字必须能从盘上的账本重算出来**（MEMORY D187）。
- 事实：**度量行是会话 meta 的投影**（2026-12-13）：`src/evolution/metrics.ts::toGameMetric` = 从 `meta.json` 投影出那一行 ⇒ **meta 里存着读数**（`outcome.operatingProfitPerDay` / `deliveredRun` / `simulatedDays` …）⇒ 行丢了**读数还能重建**（`rebuildPairLedgerFromMetas`，按 `id` 合并、**不丢**活账本已有的行）⇒ runner 每跑完一对把**行与 meta 都**复制到 `ledger-snapshots/`（副本，不是第二个事实源）。⚠ 行里的**剂量**（`lessonsInjected` 等）**不在 meta 里** ⇒ 只剩 meta 备份的那一对**证明不了干预到达**（作废：`intervention_not_arrived`）⇒ **剂量靠行的快照备份**（今晚之后每一对都有）；runner 重跑一对时先把快照里的行**补回**活账本（`restorePairLedger`，按 `id` 合并、不丢已有行）。**2026-12-08 两条补充**：① **每一对的剂量 = 这一对自己的 control 产出的** ⇒ 重跑一对时**先把记忆台账归零**（`resetMemoryLedger`，**只清记忆**：`metrics.jsonl` 是**记录**，必须留下并被具名排除）⇒ 否则 treatment 臂会注入「上一对的记忆 + 这一对的 control 的记忆」⇒ **剂量每重跑一次就大一次** ⇒ 那一对的 treatment 与其它对不是同一个东西；② **同一个种子只算一对**（`seed_already_paired`）：重跑会在同一个 data dir 里留下第二个 control 与第二个 treatment ⇒ 若两对都进统计，**同一张地图就被算了两次** ⇒ 方差被低估 ⇒ **区间假窄** ⇒ 结论可能假「检出」（D158 的同一条纪律：配对键必须是**一张不同的地图**）。
- 事实：**判决只有一种形状**（2026-12-04）：服务端给判决的 **id**、读数的**四态**（`measured` / `not_measured` / `failed` / `excluded`）与数字（`src/evolution/verdict.ts`），页面**按 id 翻 + 照抄数字**（`U.verdictCard`）⇒ 配对、两臂、成长三种判决**同形**。四态**形态不同**（实心 / 虚线空心 / 实心红 / 斜纹）⇒ 「没测到」不再长得像「测到 0」（D60 的视觉版）。**没建立的比较不摆数字**：样本不够时只报**具名缺口**（「有记忆那一臂 2 局，需要 5 局」）。⚠ 服务端句子**带数字 ⇒ 不可翻译** ⇒ 「还差多少」必须是**带占位符的模板**（`verdict.need`），拼出来的句子永远漏英文（D166）。
- 事实：**配对在图上看得见**（2026-12-04）：逐对差画成**点图**（每个 seed 一个点 + 零线 + 均值线），**点不连线**——各对互相独立，连线会画出不存在的连续性。横轴是**索引**（图下的区间读数是按时间轴写的 ⇒ 真实 x 值会让它说「-9 of 2 points (-450%)」）⇒ 身份由**轴标签 + 图注**给出。
- 事实：**「不知道」必须说清是**哪件事**不知道**（2026-12-06）：模型没有价目表 ⇒ 花费永远不可测；只写「未知」⇒ 读者分不清**哪个读数**缺失，而 token 数就**紧挨着**它 ⇒ 读者把 token 当成钱 ⇒ 花费未知写**「未知（没有价目表）」**，且**花费与 token 各带自己的词**。
- 事实：**观测按「动作 vs 结果」分两类，分类归服务端**（2026-12-06）：分界线是**实测读数**——`construction` 量**引擎报告完成了哪些施工**（⇒ agent 做过什么），其余量（交付/钱/车辆/站点/收入）量**这一局的结果**（`src/evolution/lesson-kind.ts`，闭集 `action`/`result`，服务端给 id 与措辞，页面只按 id 分组）⇒ 页面**不自己判断**。⚠ **不得复活 `do`/`dont`**（R2：经验是观测，不是指令）⇒ 每条经验一行 + 证据折叠 ⇒ 19 条动作一屏看完（原来 2,158px 的字墙）。
- 事实：**页面外壳只有一份**（2026-12-06）：① **404 也是应用外壳里的一页** —— `public/pages/404.html`（同主题、同导航、同语言切换），**不是**一段裸英文 ⇒ 仪表盘最常见的坏状态不再读起来像「仪表盘坏了」；**页面列表由服务端给**（`GET /api/pages` = **这个进程**的路由表）⇒ 进程比磁盘旧时不会把读者送去一个同样 404 的地址。② **页内不再有第二套导航** —— 页眉四个锚点芯片 + 顶部主导航 ⇒ 一屏两套导航 ⇒ 芯片退役，改用**吸顶分节标题**；⚠ 粘性定位的约束范围是**包含块**（父元素的内容盒）⇒ 每个分节必须**自己包住**标题与内容（`.sec`），否则几节标题**叠在一起**。
- 事实：**中文徽章不许竖排**（2026-12-06）：flex 子项的**最小内容宽度 = 一个汉字** ⇒ 容器一窄，「已被取代」被拆成四行。**这是视觉缺陷，单测看不见，只在窄容器里出现** ⇒ 短标签不收缩不断行（CSS 守卫）+ 冒烟检查在**中文界面**逐页扫「每行只有一个字」的元素（两个条件缺一不可：宽度放不下两个汉字 **且** 高度超过两行——只看高度会把「一段中文换行」误判成竖排）。

- 事实：`GET /api/compare` 是**只读**的：四轴来自 `buildScorecard`，配对判定来自 `pairedComparison`，排除原因来自 `metricExclusion`——**页面一个数都不重算、也不下判断**；分组用**实际服务的模型**（`manifest.servedModel`）⇒ 网关替换**可见**；每局能下钻到 History（`/sessions?run=<id>`）。比较只发生在"同一个问题"之内（2026-11-02，用户决定 (b)）：按 **manifest 自己的三元组**（脚手架 + 观测面结构 + 观测策略）给度量行**分组**，一次只比**一组**，别的组**披露**（`runsOutsideGroup`）、不混进任何数字（默认组 = **局数最多**的那组 ⇒ 2026-10-31 那轮 6 格自成一组）。真机（隔离 data dir，`minimax-cn` / `MiniMax-M3.1-Flash` + 本地 stub，各 2 个 seed）：四轴 + 配对判定（2 对 ⇒ "not determinable"），无价目表一侧写 `not measured`。
- 事实：**观测面有自己的两枚指纹**（2026-11-02）：`scaffoldHash` 只覆盖提示词 + 工具，**不覆盖观测面**；`payloadShapeHash` 含**世界**（城镇名、产业清单）⇒ **每个 seed 都不同** ⇒ 拿它跨局比较会**误报**"不是同一个问题"（假警报比没警报更坏）。 于是新增 ① `observationShapeHash`：**投影的结构**（有哪些事实、什么类型；值全抹掉、数组长度不计），由**填满所有分支的 探针世界**算出 ⇒ 只依赖代码、**跑前就能算**、两种后端都记录（真机 `f06107cdb4c77a59`，**预览与 manifest 逐字段相同**）； ② `observationPolicy`：**GS 自报**它暴露了世界的哪一部分（`towns=all;industries=top12`）——"看到全部 26 座城"与 "只看到人口前 10"是**两个不同的问题**，哪怕字段结构一模一样 ⇒ 策略也进 manifest。
- 事实：**L2 查询工具接上了**（2026-11-02，Issue #13 的第二项）：观测面是**周期采样**——它说"世界此刻长什么样"，不说"**我那辆车**在干什么、载了多少、赚了多少"。新增两个**只读**工具：`inspect_vehicle`（车名/位置/车型/引擎/车龄/速度/载客/今年利润）与 `inspect_town`（名字/人口/房屋/位置/增长率）。通道 = admin 端口的 gameScript **带答案**（客户端注入 `id`，GS 回 `{kind:"answer", id, ok, data}`，按 id 相接）；**拿不到答案就说拿不到**（超时/通道不存在 ⇒ 报"没问到"，**绝不**报"没有这辆车"）。真机：`inspect_town 23` → `{name:"Plunbury", population:2519, houses:54, growth_rate:39}`；`inspect_town 999` → `no such town`。⚠ **工具表变了 ⇒ 脚手架指纹 `2f5b438b462d21a3` → `a72a663cdd126090`** ⇒ 2026-10-31 那轮 6 格基准与之后所有局**互不可比**。
- 事实：**决策→结果台账接上了**（2026-11-02，Issue #13 的第三项）：执行器说"我建好了"**不是**结果，"世界随后发生了什么"才是。 连接键是**车辆 id**：执行器的 route-stats 报这条线的 `vehiclesIds`，推送事件报车辆 ⇒ 二者相接，"决策 3 订的那条线在 1950-03-01 有首车到站"就成了**可入账的事实**（台账的 `observed`，并随路线事实跨局落库）。**不认识的车上的事件不归因** （不许猜）。此前记忆只能回忆"我建没建 / 赚没赚钱"，记不住"世界对我这条线做了什么"。
- 事实：**引擎的推送事件进了观测面**（2026-11-02，Issue #13 S7d）：引擎把事件推给 GameScript（`Game::NewEvent`），而我们的 GS **只处理 admin 端口事件，其余整个丢掉** ⇒ 模型看不到"我的车到站了 / 被报废了"。现在 GS 把引擎的事件类型映射到 **封闭词表**（`vehicle_lost` / `station_first_vehicle` / `vehicle_waiting_in_depot` / `vehicle_unprofitable` / `industry_open` / `industry_close` / `town_founded`）⇒ 世界状态按序记住（有界 50 条）⇒ 投影带 `events` ⇒ `observe()` 与决策上下文都带着它。真机（真实模型，seed 4242）：**首车到站**两次到达 harness ⇒ 模型第一次能看见"我的车到了"。⚠ 两个 Squirrel 陷阱（MEMORY D44 的第三/四个形态）：① **类成员必须先声明**（类的表也是严格的）⇒ 不声明就赋值会抛 `the index '_x' does not exist`，整个 GS 停摆；② **读不存在的键会抛** ⇒ 事件载荷必须**形状恒定**（缺的就是 null）且先 `rawin` 再读。投影多了 `events` ⇒ 观测面结构指纹 `f06107cdb4c77a59` → **`1808f8babae13cb0`**。
- 事实：**融资事实进了观测面**（2026-11-02，Issue #13）：GS 在**公司模式**里读 `GSCompany.GetMaxLoanAmount()` （`COMPANY_SELF` 在全局脚本里无效）⇒ 投影带 `financing{loanCeiling, loanInterval}`（真机：上限 300000、间隔 10000）。 **利息率引擎根本不暴露** ⇒ **"没测到"，不猜**。系统提示另补一句**融资机制**（执行器开工前先把贷款提到上限）⇒ 脚手架指纹 `74f2e64d1e930df3` → **`2f5b438b462d21a3`**；投影多了 `financing` ⇒ 观测面结构指纹 `ba1cc7959b170e8d` → `f06107cdb4c77a59` ⇒ 2026-10-31 那轮 6 格基准从此是**另一个问题**。
- 事实：**GS 现在报全图城镇**（2026-11-02，Issue #13）：以前只报人口前 10，样本外的城镇对模型只剩一个编号（`#14 → #2`）。 真机（seed 4242）：**26 座城全部带名字**进 `observe()`（城镇块 ~1.8 KB）。
- 事实：**比较计划是同一套预览的矩阵版**（Issue #48，`src/agent/compare-plan.ts`）：格子 = 模型 × seed；**只估"运行"** （几局、封顶、花费能不能测），**不估结果**；字段名与 manifest 同名同义。"花费能不能测"是**逐格**的事实：只有每格都有价目表才是 `costKnown=true`，否则"没测到"。一个进程只能跑一局 ⇒ 格子**顺序**跑（`PlanQueue`），一格失败被记下、后面继续；与已有运行冲突 ⇒ 409，**一局都不启动**。真机：费用上限 + 无价目表 ⇒ 400 `unpriced_with_cost_cap` 且没有游戏进程；未知模型 ⇒ `unknown_model`；页面点 "Launch this plan"（逐格确认）⇒ 跑完的 manifest 与计划**逐字段相同**。

### 10.122 结局词表是**封闭**的，错误的 hint 也只有**一份**（B5，2026-10-25）

- 事实：结局词表**封闭**（`OUTCOME_CLASSES`，十类不多不少），名字与含义由**服务端**给 （`describeOutcome`）：页面自己写一份词表 = 两份实现。一局的结局类**派生而非存储** （`classifyOutcome`）：读数缺失 ⇒ `unknown`（"没测到"，D60）；History 每局带这个类， Compare 每模型带**按类计数**。
- 事实：失败是 `{problems: [{code, message, hint}]}`，且**每个 code 只有一个规范 hint** （`problemHint`）：生产方只写"发生了什么"（哪个 provider、哪个 URL）；`endpoint_401`/ `endpoint_403`/`no_model_endpoint`/`no_credential`/`provider_unavailable` 都按 HTTP 状态判定 （**不对错误文案做正则**）；刷新端点的状态码说明**是谁的错**：400 = 请求没法照做、502 = 上游 失败；`repo-hygiene` 有守卫禁止前端再用正则猜 401。
- 真机（隔离 data dir，坏 key + 7 个不同结局的局）：刷新返回 502 + 三个带 code 的 problem；Compare 与 History 画出八种结局类（真实 Chrome 0 console）。

### 10.123 一局能自证：manifest 全字段 + 分组键来自账本 + 导航按四个问题（B6，2026-10-29）

- 事实：History 的单局详情显示**完整 manifest**：同一个世界（seed + gameVersion）、同一副脚手架（scaffoldHash / payloadShapeHash）、有没有被闸住（tokenLimit / costLimit）；**servedModel 与请求的模型不同就标出来**（网关替身），哈希显示 8 位、**复制的是完整值**。
- 事实：分组（model / seed / backend）的**键由服务端给**（`historyGroups` 读度量行自己的字段）："哪个模型"有两个来源（请求的 vs 实际服务的），页面自己按字符串猜就会和账本对不上。
- 事实：导航按**四个问题**（Run / Compare / History / Configure）；"Evolution" 改名 **Memory** 并搬进 History（它管的是**记忆**），`/evolution` → 302 `/sessions#memory`（一份，不留副本）。
- 事实：训练面板此前取的是**从未存在**的 `/api/metrics` ⇒ 一直是空态（还谎称"账本里没有"）；账本一直挂在 `/api/evolution` 的 `metrics` 里。
- 事实：**账本的键必须每局唯一**（2026-10-31，Issue #58）：session id 原是 `<秒级时间戳>-seed<n>` ⇒ **同一秒 + 同 seed 的两局撞号**（两个模型并行跑必撞）⇒ 账本"同 id 取最新" ⇒ **一行静默消失**（基准最坏的 bug：样本悄悄变少，没人提示）。现在 id 带一个 4 位随机 nonce，且账本**报告碰撞**（`readMetricsWithCollisions`）⇒ Compare 页把"被丢掉的行"写在数字上方。 真机（隔离 data dir，3 局，其中一局被网关替身）：详情列出全部字段、替身被标黄、复制拿到完整哈希；分组把列表从 3 局缩到 1 局；Memory 区在 History 里；真实 Chrome 0 console。

### 10.124 模型看不见的事实：投影是最后一道闸（真实模型局证伪，2026-10-30）

- 事实：GS 早就在报 `town_list.name` / `industry_list` / `cargo_totals` / `engines`，hub 早就在解析——**但模型可见的投影（`worldFacts()`）把它们全丢了**：模型只看得到 `date` + `companies` + `towns[{id,pop,x,y}]`。 事实：模型自己发现了（局 `20261030-214801-seed4242` 第 3 轮）："observe 输出没有 cargo 标签和车型表（看起来被截断了）"。分数是**货物吨数** ⇒ 它建了客运线、`delivered=0`（客运线确实在赚钱：线路 profit +76，但货物计数器不记乘客）。补上投影后，同一局开始引用事实：按镇名分组、挑车型（"只有 MPS Regal Bus(id 116) 能拉客"）、谈产业（"COAL/LVST/GRAI/WOOD 存在但运量 0"）。观测面变了 ⇒ **脚手架指纹变了**（`7956ab6d8c86fa60` → `74f2e64d1e930df3`，前后两局只能当"不同脚手架"看）；但产业**没有坐标**、GS 不报城镇的货种 ⇒ 模型知道"有煤"、不知道"煤在哪"，且 GS 的事实每 1000 tick 才重算 ⇒ **开局第一轮看不到货物**——**已修**：GS 现在第一次心跳就算（真机：第一轮 `observe()` 已带货物）；修完后模型自己推出「货物—车型」的对应（LVST→Talbott Livestock Van、GRAI→Hereford Grain Truck、COAL→Balogh Coal Truck…），并按**产业名里的镇名**（Rawood Oil Wells ⇒ Rawood）选货路线。另一条实测事实：`deliveredCargo` **只记货物不记乘客**（同局客运线在游戏自己的季度计数器上是 9，而 admin 侧读 0）⇒ 分数轴只能靠货物路线挣到，而建路到矿区就要 30–40 游戏日 ⇒ **60 日视界装不下一次货物经营**。
- 事实：**投影是闸，投递也是闸**（2026-11-03）：`buildDecisionContext` **接收**了 `financing`（还能借多少）与 `events`（引擎推来的事件），但输出类型里没有它们、返回对象里也没有 ⇒ 调用方（`loop.ts`）把事实递进来，事实**在半路消失** ⇒ 模型在决策时看不到融资余量、看不到"车到了/车没了"，只有主动调 `observe()` 才看得到。**丢的是投递，不是测量**：读数本就在投影里（观测面指纹已经把它算进去）⇒ 修它**不改变指纹**。规则：投影与上下文**都是闸**；上下文函数的每个输入都必须出现在它的输出里（用一条测试锁住"传了就必须在"），别让"接收"冒充"送达"。
- 事实：**「不适用」曾被说成「零」**（2026-11-08）：OpenTTD 15.3 用 **-1** 表示"这条读数不存在"（`GetLastMonthProduction` / `GetLastMonthTransported`：该产业**不产**这种货；`GetStockpiledCargo`：该产业**不接受**这种货 —— 矿场不接受自己产的煤），GS 把负读数编码成 **JSON null**（形状恒定、值是"不适用"），而 harness 的两个读取器（`signal-hub` 的 `rawCount`、`world-state` 的 `countOr`）都走 `Number(v)` —— `Number(null) === 0` ⇒ "不接受这种货"变成"库存 0 吨"，模型与页面都只差这一步（前端本来就会把 null 打成"—"）。**真机前后对照**（seed 4242，采样 12 个产业）：修前世界状态里 **12/12** 是 `stock: 0`，修后 **12/12** 是 `stock: null`（`transported: 0` 保持原样——那是**真的零**，不是"不适用"）。守卫只测了 -1 与**缺席**，没测 GS 真正发的**显式 null** ⇒ 这条从 2026-09-25 的 D60 修复里活了下来。修法：原始计数先问"缺失？"再问"非负？"，产量拿不到的产业行直接丢弃（`setIndustries` 原本的规则）。**观测面结构指纹没动**（`7390249eb5b1347c`）——改的是取值不是结构 ⇒ 基准分组不变；但此前各局记录的这些计数里"不适用"被记成了 0（主轴"货物 + 客运交付"不受影响：它读 admin 的 `deliveredCargo`）。
- 事实：**货运世界进了观测面**（2026-11-07，货运 F1）：模型此前看得见"哪里有煤"（产量数字），却**选不出线路** —— 缺的是**关系**（谁产、谁收）与**坐标**。GS 现在报三样：① **货种目录**（`GSCargo.IsFreight` + `GSIndustryList_CargoProducing` / `_CargoAccepting` ⇒ **引擎自己算的**"谁要煤"）；② **全部产业的名字与坐标**（`GSIndustry.GetLocation`）；③ **车型能拉的货**（`GSEngine.GetCargoType`）。真机（seed 4242）：COAL 是货运、6 个产业产、5 个产业收（含 id 53 "Lonningbury Power Statio"），"Balogh Coal Truck" ⇒ `COAL`；真实模型的计划里写着"linking a **producer industry to a consumer industry**"（此前它只谈城镇）。**车站收什么货由引擎按集货区算**（矿场旁的车站**不接受煤**）⇒ 这类事实不能靠模型猜。观测面变了 ⇒ 脚手架指纹 `a72a663cdd126090` → **`41d82339b2925645`**（observe 描述改了）、观测面结构指纹 `1808f8babae13cb0` → **`7390249eb5b1347c`** ⇒ 此前所有局与此后所有局**互不可比**。

### 10.126 货运：计量（F2）、动作（F3）与归因的地基（F4 前置调研）（2026-11-08）

- 事实：观测面变了（投影多了"本公司货运交付"）⇒ 观测面结构指纹 `7390249eb5b1347c` → **`9aab3d22e9e95961`**（此前此后**互不可比**）；脚手架指纹没动（`41d82339b2925645`：提示词与工具表未变）。`GSCargoMonitor` 是**读一次清零的增量**（`script_cargomonitor.hpp`：每次读返回"上次读之后的增量"并把累计清零）⇒ 累计**必须由 harness 做**；城镇轴与产业轴会把**同一笔交付**记两次 ⇒ 只取**产业交付**。
- 事实：**Bridge GS 是服务器脚本**（`[game_scripts]`），**它没有自己的公司** ⇒ `GSCompany.COMPANY_SELF` 解析成无效公司，`GetIndustryDeliveryAmount` **返回 -1（不是抛异常）** ⇒ 真机 38 个目的地全部 failed、读数一个都没有。修法：用 **executor 的公司 id**（命令里带来的，默认 0）——失败**不丢增量**，但读数缺一个 ⇒ 记进缺口。缺口只报**真丢了的**（`own_gaps = {dropped, error}`）：目的地消失前未结算的增量拿不回来了 ⇒ 累计值是**下界**。**公司还没建出来时那些 -1 不算缺口**（那时 monitor 里根本没有增量，什么都没丢）—— 算进去会让页面谎称「累计是下界」。真机（seed 4242，客运脚手架）：`own_monitored = {cargoes: 9, destinations: 38}`、9 个货种**全为 0**（诚实：只建客运线路 ⇒ 没有货运交付）、`gaps = {dropped: 0}`。
- 事实（**纠正 §10.124 的推论**）：**"车站收不收货"不等于"产业交不交货"**（2026-11-08）。产业把货交给车站看的是**车站的 rating**（`station_cmd.cpp` 的 `CanMoveGoodsToStation`：`rating == 0` 才拒收），新车站的 rating 是 **175**（`INITIAL_STATION_RATING`）⇒ **车站不收这个货，产业照样把货送到站上等着**。旧结论"矿场旁的站不收煤 ⇒ 煤运不走"**不成立**。但**卸货**侧相反：车在**不收货**的站是卸不下来的（`economy.cpp` 的 `LoadCargo`/`UnloadCargo`："The station does not accept our goods anymore" ⇒ 货被退回而不是交付）⇒ **装货侧只要罩住产方，卸货侧必须收货 >= 8**。真机（seed 4242）：煤矿 28 → 电站 53，货车站 → 路 → 车库 → 货车（`Balogh Coal Truck`），**交付 5 吨煤**（cargo monitor 的产业轴非零）。
- 事实：**集货半径是 3，不是 4**（2026-11-08）：15.3 默认**开着** modified_catchment ⇒ `GSStation.GetCoverageRadius(STATION_TRUCK_STOP)` = **3**（`CA_TRUCK`；`CA_UNMODIFIED` 才是 4）。⇒ "产方与收方必须在同一座车站的集货区里"这个约束**比想象的更紧**（真机实测：seed 4242 上最近的"产方→收方"是 15 格 ⇒ 没有任何一对产业能用一座车站同时罩住 ⇒ **产业→产业的货运线在小地图上不存在**；可行的是"产方 → 电站/工厂"这种**长距离**线路，货车把煤从矿场拉到电站）。
- 事实：货运动作面（货运 F3）：`build_freight_route(cargo, from_industry, to_industry)` —— **模型决定运什么货、运去哪**；脚手架负责**怎么落地**（按引擎规则选站址 ⇒ 铺路 ⇒ 车库 ⇒ 买车改装 ⇒ 挂路线，**复用**客运那套 `LayPath`）。GS 侧装货站/卸货站的规则**不同**（见上一条）；任何一条不满足 ⇒ **具名拒绝**并说清原因（不静默），且**拒绝会进模型的决策上下文**（此前 GS 的 `err` 只进计数器与日志 ⇒ 模型只会重复同一个建不成的命令）。脚手架指纹 `41d82339b2925645` → **`3b19310088baff6e`**（工具表变了）；观测面结构指纹 `9aab3d22e9e95961` → **`103aabed827a8def`**（投影多了"可装货的产方"）。

- 事实：**配对统计按轴给结论**（2026-11-08，Issue #87）：配对只对**逐局能取标量**的轴有意义 ⇒ 能力（`deliveredRun / game-day`）、效率（`deliveredRun / 1M tokens`）、稳定性（工具失败率）三条；**成长轴不进配对**（它的主指标是**跨局斜率**，由分数卡的成长曲线给出）。指标目录（`PAIRED_METRICS`）是**措辞的唯一出处**（标签、单位与**好坏方向**），配对判定由服务端给出（页面不重算）。⚠ 上一条（"配对统计只算主轴"）已不成立：旧 6 格的**度量行已不在磁盘上**（`/tmp/pB*` 只剩空目录，全盘无 `metrics.jsonl`）⇒ **聚合数推不出配对 CI**（配对需要**逐对的差值**）⇒ 旧格子只能估方差，次级轴的结论必须由**新矩阵**给出。
 - 事实：**货运轴有自己的配对指标**（2026-11-08）：`ability.cargoDeliveredPerGameDay` = GS cargo monitor 的**货物**那一半 / 游戏日（口径与主轴的 admin 口径**不可相加**）；monitor **只统计货物不统计客运** ⇒ 旅客半边**没有读数**，不能拿 0 冒充；这一局没有货物拆分读数 ⇒ **null**（"没测到"），不是 0。
 - 事实：**配对的重复序号必须按“局”数，不能按“有读数的行”数**：否则某轴上缺读数的一局被跳过 ⇒ 后面的局往前挪 ⇒ **A 的第 2 局与 B 的第 1 局**被配成一对 ⇒ 区间算的是两局不同的比较。修法：槽位在**可比较的行**上数（与指标无关）⇒ 缺读数只让该**整格**被丢掉（n 变小），别的配对不动。
 - 事实：**判定词说的是方向，不是胜负**：`a_higher` / `b_higher` 只说明"谁的数字更大"，而效率轴上更大通常更差（更多 token / 更多秒）⇒ 指标的**好坏方向**属于指标目录（`betterWhen`），服务端据此给出「谁更好」；**无好坏方向的指标**（站点数、车辆数）明说「no quality」。
 - 事实：**逐线路的交付量只能自己推导，而推导缺的是读数不是算法**（货运 F4 / A3+A4，2026-11-08）。引擎不记"哪辆车把哪批货送进了哪个站"（`docs/PER-LINE-DELIVERY-FEASIBILITY.md` §4.1）⇒ 逐线路数字是**推导值**（必须标明是推导的）。GS 本来就**逐对去读** monitor（`GetIndustryDeliveryAmount` 循环）⇒ 补报只是把已读到的数**多带一层**：现在报 `own_by_industry` = 逐 **(货种, 收方产业)** 的会话累计，并让**线路登记表**带上面向归因的两个端点（`fromIndustry`/`toIndustry`）⇒ 归因规则（§4.2）才可执行：某个 **(货种, 收方产业)** 只被**我们的一条**线服务 ⇒ 归它；被**多条**线服务 ⇒ **不可分摊**（`null` + 原因）；**我们没有线**服务它 ⇒ 归不了，且这批货要**单独报出来**（静默丢掉会让归因总和看起来像公司总量）。真机（seed 4242，模型订 COAL 28→53）：`own_by_industry = [{COAL, 53, 160}]`、线路 `job 1000 (COAL, 28→53)` ⇒ 归因 **160 吨归 job 1000**（`unattributed` 为空）。
 - 事实：**GS 的事实表与状态包是两份东西**（真机踩到）：事实表里加了 `own_by_industry`，但状态包是**逐字段拷贝**的 ⇒ 忘了拷这一行 ⇒ harness 收到的包里**没有**它 ⇒ 交付 160 吨煤而归因原料是空的，**无报错**（单测看不见：GS 只在游戏里跑）⇒ “新字段加在事实表里”**不等于**“它发出去了”；状态包那一处拷贝也要改（已有静态守卫）。
 - 事实：**台账的记录形状要能装下它要记的事实**（货运 F4 / A5，真机修好）：真机货运局留下的 `route-facts.jsonl` 里 5 条货运线是 `from:null,to:null` ⇒ 注入模型的句子成了 `route towns null->null was ordered at decision 2`（**垃圾进上下文**）。修法不是“把字段填上”，而是**两种线两种记录**（`kind: "passenger"` + 城镇对 / `kind: "freight"` + 产业对 + 货种）⇒ 幂等键里也带**种类与两端**（否则两条不同的线会互相覆盖）。真机（seed 4242，COAL 28→53）：事实行 = `{"kind":"freight","fromIndustry":28,"toIndustry":53,"cargo":"COAL","delivered":80,…}`，注入句 = “freight route COAL industry 28->53 was ordered at decision 1 and was built; **it delivered 80** (derived from the per-destination delivery readings)…” ⇒ **不再有 null 端点**。
 - 事实：**退出码只回答"harness 跑完了这一局吗"**（2026-11-08）：一局因 token/花费上限、视界、墙钟、agent 自己暂停而**收场**（或施工没做完）时数据是齐的 ⇒ 那是**一次正常的结果** ⇒ 退出码 **0**；真失败（GS 没起来、游戏崩了、runner 抛错）仍走别的路径 ⇒ **1**。此前"止损型 run 一律 exit 1"让每一次预算用尽的正常运行都在 CI 里报红 ⇒ 真失败被淹没。**这一局的结果在 manifest 的 outcome 里**（结局十类）⇒ CI 该读那个，不是读退出码。
 - 事实：**取样与全量必须来自同一次扫描**（"数据按需全量"，2026-11-08）：观测面只带**取样**（产业按产量前 12、货种只报**有产量**的那些 ⇒ 载荷不涨）；要全量时**按需问一次**（GS 的 `list_industries` / `list_cargo` ⇒ agent 的只读工具 `get_industries` / `get_cargo` ⇒ 页面的"展开全部"）。两边**共用 GS 的 `ScanCargo()`** ⇒ 全量与取样不会漂（真机：全量 48 行 / 42 个产业，取样的前 12 行**全部**在全量里；货种读数 11 个，其中 **5 个产量为 0** ⇒ 没有它们就分不清"没有产量"与"没测到"，D60）。**行身份不等于实体 id**：一个产业可以**按货种出现多次** ⇒ 表格的 key 必须是 **(id, cargo)** ⇒ 用 id 当 key 会让 Alpine 少画行（真机实测：展开后 48 行只画出 6 行）。**过滤参数必须真兑现**（2026-11-13）：`get_industries(cargo)` 的过滤曾经**只发过去、没人执行**（GS 的 `list_industries` 忽略它）⇒ 模型问"只要煤的产业"却拿到**全图** ⇒ 工具对世界说了假话；现在 GS 按**货种标签**过滤，并区分"**这个标签不存在**"与"**这个货种没有产业**"（前者回一份**可用标签**让模型自己改，后者是 0）—— 缺失 ≠ 0（D60）。
 - 事实：**F4 的数字现在**到了屏幕上**（货运 F4 / A6）：① Run 页的线路表多一列 **Delivered**（该线运了多少，**推导值**；归不出来写 “not attributable” + 原因；没读数写 “—”）且货运线的两端显示为**产业**（`industry 28 → 53`）；② Compare 页的能力轴画出**货物/客运拆分**（`Cargo delivered` / `Passengers delivered`，**服务端口径** `splitMeasure` 一并给出）—— 服务端早就算好了（`buildScorecard` 的 `ability.cargoDelivered` / `passengersDelivered`），缺的只是**接线**。真机（seed 4242）：线路表 = `#1000 | industry 28 → 53 | COAL | 120 | 4 | 95 | £8 | £2.57k`（与公司口径的 “OUR DELIVERIES 120” 一致），Compare 的 Result 列 = “Cargo delivered 140 / Passengers delivered 0”。
- 事实（2026-11-11 落地，Issue #105）：**收入侧事实已接进 `estimate_route`**：GS 的 `route_economics` 命令按需读 `GSCargo.GetCargoIncome` 与 `GSEngine.GetCapacity/GetPrice/GetRunningCost`（两个类都是 `@api ai game` ⇒ 游戏脚本可调，真机探针已实测）⇒ 模型在花钱前拿到**每单位运价**与**逐车型的载量/价格/运行成本**；**周期载荷不变**（经济学字段只在按需查询里给）。方向标签（引擎事实）：**距离不是下界**（引擎按**曼哈顿距离**付费且**封顶在起终点曼哈顿距离** ⇒ 直线距离就是最多能拿到的距离）；**运价 ∝ 距离 × 时间因子**，时间因子随在途变长而下降（上限 255）⇒ 用**最快在途**算的每单位运价是**上界**；**收入 = 载量 × 运价** ⇒ 满载假设下仍是**上界**；**运行成本按经济年给出**且随车龄上涨 ⇒ 每天成本是**下界**（利息/折旧/站/车库没算）⇒ **盈亏符号不由工具决定**（收入上界 + 成本下界），工具**不下结论**。速度→在途天数的换算（源码推导）：格/天 = 速度 × **0.43359375**（`GetAdvanceSpeed` = spd×3/4、一步 256 距离单位、74 tick/天、显示速度 = 内部速度/2）。**客运不给收入**（引擎的客运付费不是 `GetTransportedGoodsIncome` ⇒ 拿它当客运收入就是编数）。真机（seed 4242）：煤 50/100/200/400 格 ⇒ 每单位 £35/£71/£143/£287（**与距离成正比** ⇒ 更长的距离不会降低收入估计）；模型在真实决策里拿到「177 格、每单位 ≤£127、满载一趟 ≤£2540、每天 ≤£141、成本 ≥£1.15/天、建造 ≥£58,768」且**两个方向标签都在**。
- 事实（2026-11-12，Issue #113）：**"线建成了"不等于"线在跑"，而周期读数看不见这件事**。真机（seed 4242，COAL 46→53）实测：线**建成了**（相位全绿）、车**装对了货**（引擎按货物类别分类 ⇒ admin 口径 `truck:2`；`GetCapacity(v,COAL)` = 20）、车**带着两条车站订单**、车**到了装货站**（引擎的 `station_first_vehicle`）⇒ 但**装走 0 吨**，整局**交付 0**，装货站的煤从 0 涨到 290。**已排除的解释**：不是"货没有下一跳"（`GetCargoWaitingVia(装货站, -1, COAL)` = 290 ⇒ 货包在"无下一跳"那一桶 ⇒ 引擎的兜底允许任何车装它）⇒ 装不上的**引擎侧条件**在 2026-11-14 **定位并解决**：这条线**能交付**（真机 seed 4242、COAL 46→53：车在装货站**停进站、装满 20 吨**（装货站等待量同步下降），到卸货站**卸货**，cargo monitor 报出 `own_by_industry = [{COAL, 53, 10}]` ⇒ **交付真的发生了**）。之前"整局交付 0"的真因是**时机**：① 引擎按**订单表**跑（`[A,B]` 循环 ⇒ 第一次到装货站时站上**还没有煤** ⇒ 空车去卸货站、白跑一趟）；② 单程 177 格 ⇒ 一轮往返要上百个游戏日 ⇒ 400 日的局常常只够**装上**、来不及**送到**。诊断面因此补了四个**引擎事实**（仍走按需 `route_diag`，周期载荷不变）：**收货额度**（`GSTile.GetCargoAcceptance`，>= 8 才收 ⇒ 卸货端不收 ⇒ 引擎把货**留在车上**）、**车站评分**（装货端评分 0 ⇒ 产业不再交货）、**站牌格相邻的路数**、**引擎自己的入口格**（车从这边开过来才会停）⇒ 服务端具名原因新增 `unloading_end_does_not_accept_cargo` / `loading_end_rating_zero` / `stop_has_no_road_connection`（封闭词表 + 单测）。⇒ 新增**按需诊断**（GS `route_diag`：车在哪/速度/多久没动/订单/装不装得了/两端在等多少/货的下一跳分布；模型工具 `diagnose_route`；**具名原因由服务端算**，封闭词表 + 单测）⇒ 诊断的四个陷阱：**车站占两块地**（标牌格 + 路旁格）；**`AreRoadTilesConnected` 只答"相邻两格连不连"**（拿它问"两站通不通"永远 false ⇒ 假读数比没有更坏）；**执行器的完工记录会覆盖施工期记录** ⇒ 必须读同一个记录；**Squirrel 的 `t[k] = v` 对不存在的键会抛异常** ⇒ 动态键（车 id）只能用 `rawset`。⇒ **第五个陷阱（2026-11-18 真机）**：`GSVehicle.GetRefitCapacity` 的引擎前置是"车必须**停在库里**"；**答不出来时 OpenTTD 15.x 回 `UINT32_MAX`（4294967295）**——那是 `res.Succeeded() ? refit_capacity : -1` 的有符号/无符号转换（OpenTTD PR #15507）⇒ **失败哨兵不是载量**：路上的车全部读成它 ⇒ 诊断把一条**活着**的线判成"车没被改装"，并把 4294967295 当载量印在面板上。⇒ 哨兵在与引擎对话的那一层归一化成 **-1（没测到）**，下游只信常识范围内的载量；**读不出来时不得在两个可测量的原因里挑一个** ⇒ 新增具名原因 `vehicles_do_not_carry_this_cargo`（"这条线上没有一辆车装着这个货，而引擎能不能装**读不到**"）⇒ 且"没找到故障"的文案不得断言没测到的事（"车能装这个货"）。⇒ 同一批真机读数还暴露出：`GetCapacity(v,cargo)` 只累加**货种正好是这个**的部分 ⇒ **载量 0 = 这辆车此刻装的不是这个货**（不是"引擎不行"）；诊断还必须报**被问的那条线**（执行器当前 job 的槽位读数属于**另一条线**，拿它冒充就是编造）。

- 依据：`src/game/squirrel/bridge-gs/main.nut`（`own_delivered`）、`src/agent/route-ledger.ts`、`src/agent/route-facts.ts`、`src/evolution/scorecard.ts`、`src/evolution/bench-stats.ts`；教训 `MEMORY.md` D97/D98。
- 事实（2026-11-17，**晋升闸在真机上打开了**：同一 data dir 连跑 3 局（seed 11、freeform、 budget 24）⇒ 运营利润/日 **−1.26 / +16.36 / +48.92**（交付 44→463→1942）；**跨局合并正常** （同一张卡在 3 局上都有读数）⇒ **平均 +21.34/日 > 阈值 16.67** ⇒ **闸打开** ⇒ 「阈值可达吗」= **可达**（此前"不可达"的印象来自**单局**读数：一局 −1.26 就把平均拉下来）。 ⇒ 闸的"≥2 局 × 平均"要求比"单局过阈"难得多（跨局方差大），但**可达**。
- 事实（2026-11-15，**能力轴的归一化口径**）：能力轴量的是**总量**（`deliveredRun / 游戏日`）， 而总量 = 数量 × 单位产出 ⇒ 方差由"建没建线/建了几条"主导（**建造策略**的方差，不是模型能力 的方差）⇒ 矩阵的能力轴 `not determinable`。新增**归一化读数**（`src/evolution/normalized.ts`）： **每条线**与**每辆车**的交付量与运营利润。口径：分子用**公司级**读数（`deliveredRun` 整局累计、 `operatingProfit`），分母是**干净的计数**（GS 登记的线路数 `lines`、车辆数）；**缺读数 ⇒ null** （不可判定，不是 0）；**"一条线都没建" ⇒ 该局在这条轴上不可比**（不参与配对），不是"每线产出 0"。 度量行新增 `lines`（0 是真的读数；缺席 = 没测到 ⇒ 老局不可用）。新的可配对轴： `ability.deliveredPerLine` / `operatingProfitPerLine` / `deliveredPerVehicle` / `operatingProfitPerVehicle`。⇒ **事实（2026-11-18，N1 记忆 A/B，5 对）**：① **干预从哪来决定臂序**：treatment 臂的剂量来自**同一 data dir 的上一局** ⇒ 它**必须第二个跑** ⇒ 一旦按 seed 交替（trt-first）⇒ 注入计数 **0** ⇒ **干预没到达** ⇒ 那一对**什么都没测**（N1 的 5 对里有 2 对如此 ⇒ 有效只剩 2 对 ⇒ **不可判定**）；⇒ 顺序效应只能**披露**，要消它得**每对加一局底座**（成本 ×1.5）。② **“运营利润/日”把“动作了多少”与“动作得多好”混在一起**（D128 的同源问题）：N1 实测 seed 44 的 treatment 17 次决策 vs control 5 次 ⇒ 每日 **+19.12**（看着大幅受益）但**每决策 −3.22** ⇒ 跨局比较必须**决策次数可比**或**按决策归一** ⇒ 且“晋升闸读运营利润/日”是**公司口径**（赚多少），不是**策略质量口径**。③ **成本是实验规模的第一约束**：一局 250 游戏日 ≈ **65–83 万 token**（每次决策重发整份 transcript）⇒ 配对 CV≈1.12 ⇒ 检出 +20% 需 **~500 对 ≈ 12.5 亿 token** ⇒ **记忆这个问题在当前脚手架下买不起** ⇒ 下一步是**降每局成本**，不是加局数。**D155（2026-12-02，真机 D154 批次暴露）**：provider 的失败**不是动作**（D148）⇒ ① **每决策读数的分母是「模型的答案数」**，不是「发起过的决策数」（真机：一局 2 个答案 + 6 次 429 ⇒ 旧分母 8 把读数从 7,861 **稀释**成 1,965）；② **度量行必须带 `providerFailed` / `actionBudgetSpent`**（否则结局由**分数**推导而不是由**结束原因**推导 ⇒ 一局被 provider 截断的局在账本里读起来是「交付了 2,719 单位」的好局）；③ **provider 故障的局要具名排除**（`provider failed`），不许与「没到视界」压成同一个原因（D56）；④ 读数的**分母与读数同在一行**（`actionAnswers`）⇒ 事后说得清那个除数是 2 还是 8。**D154b 真机标定（制度：seed 11、视界 400 游戏日、动作预算 3、节拍 30 游戏日）**：**每决策阈值 = 2,222/决策**（= `5000/300 每游戏日` × 400 日 ÷ 3 动作 ⇒ 同一个业务目标「一年净赚 5000」换算到「每个动作」的单位）；闸的**默认阈值跟着口径走**（`MIN_STRATEGY_PROFIT_PER_DAY` 与 `MIN_STRATEGY_PROFIT_PER_DECISION` 各一个 ⇒ 拿日阈值比决策读数会让闸**对什么都打开**）。**可达性（D154b/c，同制度 3 局干净的真机局）**：每游戏日 **+20.66 / +36.90 / +36.91**、每决策 **+2,755 / +4,944 / +4,921**（交付 2,188 / 2,459 / 2,496；3 局全部到达视界、冻结 **3/3** 确认、**0** 看门狗）⇒ **两个阈值都可达**；**3 张策略卡各积累 3 个独立 verified game** ⇒ 每游戏日均值 **31.49**、每决策均值 **4,207** ⇒ **晋升闸在新脚手架上真实打开**（此前 E3 的证明来自旧脚手架）。⚠ 样本 **n=3** ⇒ 阈值仍是**换算**（不是分位数）⇒ **方差与所需 n 未测**（要判「+20% 效应」仍需数百局）。⚠ 阈值**绑在制度上**：换预算或视界就要重新标定。

### 10.127 决策节拍：两次决策之间固定游戏日 + 模型思考时冻结（2026-12-02）
**仍为真**：① **节拍** = 两次决策之间至少 N 个**游戏日**（`--decision-cadence-days` / `LLM_DECISION_CADENCE_DAYS`，默认 **0 = 关**，值进 manifest）；② 节拍只有在**模型思考时世界冻结**时才有意义（可验证冻结：`freeze.confirmed ≥ 决策数`）⇒ 开了节拍就**自动开冻结**（单次决策的冻结上限 15 分钟，够覆盖 4–7 分钟的正常决策）；③ manifest 声明了正节拍但**确认冻结次数 < 决策数**的局以 **"cadence not honoured"** 具名排除；④ 节拍是**脚手架变量** ⇒ 改它就改了模型看到的东西 ⇒ 旧数据只是**改前基线**。**真机**（seed 77，400 日视界，预算 4，节拍 30 日）：4 次决策落在第 **0/30/60/90** 日，冻结 **4 次确认 / 0 次未确认 / 0 次看门狗** ⇒ 两臂的决策**间隔**被钉住（此前同一 seed 的一对局跑出 **711 日 vs 400 日**）。⚠ **间隔是下限，不是定点**：节拍保证「两次决策之间**至少** N 个游戏日」，而**事件在哪天发生，决策就在哪天**（实测有一次落在第 33 日）⇒ 两臂的决策日期仍可能差**一次事件延迟**（读数的**分母**不受影响：视界与答案数是钉死的）⇒ ⇒ 这是一个小的方差源，不是窗口不可比。**D154 真机标定局（seed 11、400 日视界、预算 6、节拍 30 日）**：决策落在第 **0/30/60/90** 日，冻结 **8 次确认 / 0 次未确认 / 0 次看门狗** ⇒ 节拍兑现；读数：交付 **2,719**、运营利润 **+15,722**、**+47.21/日**（⇒ 旧的日阈值 16.67 在新制度下**仍然可达**）、每决策 **1,965**（旧分母，见 §10.126 的 D155）；账单 **≈1.18M token**（314k 输入 + 142k 输出 + 139k 推理）⇒ **Token Plan 配额一局就见底** ⇒ 标定批次必须按配额设计（预算 3 而不是 6）。⇒ **比较计划也必须带节拍**：`ComparePlan.cadenceDays` 是计划的一格（每格都用它），**没有节拍的比较计划（>1 格）被具名拒绝**（"the cells would decide on different game days"）⇒ Dashboard 的 Compare 页与实验 runner 走同一条规则（计划承诺什么就跑什么）；**实验 runner 也要节拍**：跑多个局之前没有节拍就**拒绝开跑**（`--decision-cadence-days`）⇒ 单局不需要（没有可比对象）。**N5 真机（2026-12-02）**：Compare 计划（预算 2、节拍 30）⇒ 两格**依次**跑（seed 11 → seed 12）⇒ 两个 manifest 都写着 **budget=2 / cadence=30**（同一个 scaffold 指纹）⇒ 计划承诺什么就真的跑什么。依据：`src/agent/scheduler.ts`、`src/agent/runner.ts`、`src/evolution/metrics.ts`；教训 `MEMORY.md` D152。

### 10.128 运行面的读数形式：**条形 + 图例读数**，缺读数与真实零各有形态（2026-12-09）
**仍为真**：① **裸数字不是图**（要读者自己在脑子里比大小 ⇒ 那不是图）⇒ Live 页的线路/货物/产业/本公司交付/城镇人口各列给一条**同一把尺子**的条；② **每列各自归一化**（不同量纲共用一把尺子就是撒谎），**同单位的列才共用尺子**（产量与运量都是吨 ⇒ 共用 ⇒ 读者能看出「运量比产量还多」）；③ **能跨零的量就跨零**（收入条正数向右、负数向左 ⇒ 亏钱的线一眼可见）；④ **缺读数没有条**（连轨道都没有），**真实零是空轨道**（条形的 `min-width` 会让 0 变出一个点 ⇒ 那是「有一点点」的谎）；⑤ **缺读数必须一路保持缺**（取数、排序、汇总三处）⇒ **汇总里有一个未知 ⇒ 总数就是未知**，不是一个小一点的数；⑥ **图例是读数面**（uPlot 的 live legend 在没有选中点时写占位符 ⇒ 页面自己写**各 series 的最新值**，并**走页面的格式化**；uPlot 的 series 数组第 0 项是 x 行 ⇒ 图例行 1 对应 series 1，**读错索引会丢掉格式化**）；⑦ **只有一个点的图必须画出那个点**（uPlot 画不出「线」⇒ 一张只有一局的图整个是空的，读者以为它坏了）；⑧ **条不取代表格**（长表仍在，条只让眼睛能比大小）；⑨ **每根条都要说清「满格代表什么」**：跨模型的轴（成绩、效率）满格 = **这一轴里最好的那个**；**有天然上限的量**（失败率 0–100%）满格 = **它自己的上限**（否则只有一个模型时任何非零值都是满格 ⇒ 14.3% 画成满格 ⇒ 读者读成 100%）；**判决**（成长：rising/falling/不可判定）**没有长度**，只有形态（徽章 / 虚线空槽）——把 falling 画成 2% 长的条等于说它「几乎为零」。依据：`src/web/public/assets/js/live-view.js`（`routeBars`/`cargoBars`/`industryBars`/`ownCargoBars`/`townBars`）、`src/web/public/assets/js/ucharts.js`（`writeLatestValues`）、`src/web/public/assets/js/compare-view.js`（`axisCharts` 的刻度语义、`runRows` 的条）、`src/web/public/assets/js/evolution-view.js`（`gameRows` 的条）、`src/web/public/assets/js/providers-view.js`（带数字的句子走占位符模板）、`src/web/public/assets/js/configure-view.js`（预览里的旋钮取值按 id 翻）、`src/web/public/assets/css/style.css`（所有表格共用一套骨架）；守卫 `test/unit/live-view.test.ts`、`test/unit/ucharts.test.ts`、`test/unit/compare-view.test.ts`、`test/unit/evolution-view.test.ts`、`test/unit/providers-view.test.ts`、`scripts/dashboard-smoke.mjs`（画布非空、图例有读数、条形非零宽）；教训 `MEMORY.md` D177/D178。
