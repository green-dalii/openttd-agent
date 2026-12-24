# Dashboard UI — 设计契约（v0.4.0）

本文件是 dashboard **前端**的单一事实源：设计 token、组件契约、图表 API、页面信息架构。
协议/接口契约见 `docs/DASHBOARD-API.md`（本文件不重复，只引用）。

> 改前端前先读本文件；改本文件必须同步改代码与测试（`test/unit/web-assets.test.ts` 会校验结构）。

---

## 0. 第一性原理：这个 dashboard 是给谁用的

**用户是一个「不在电脑前的 operator」**：他启动了一次长跑（几十分钟到几小时），
偶尔回来看一眼。所以页面必须回答**按紧迫性排序**的四个问题：

| # | 问题 | 页面位置 | 呈现形式 |
|---|---|---|---|
| 1 | **它活着吗？在跑吗？** | 顶部常驻条 | 连接 pill + 运行状态（+ 控制按钮） |
| 2 | **它在赚钱吗？** | 现金图（首屏）+ 结果数据带 | 主图 + 一行 6 项数据带（标签 + 大数字 + 变化；不再画重复的火花图） |
| 3 | **agent 表现正常吗？** | Now 面板 / Diagnostics | 当前目标与上一动作；token、工具延迟、步骤与思考流在折叠里 |
| 4 | **刚刚发生了什么？** | Just happened | 一行一决策；原始事件流在 Diagnostics 折叠里（可过滤/暂停/搜索） |

**反面清单（本版要消灭的）**：
- ❌ 两个并排的滚动列表让用户"在列表里找列表"（Provider/Model 旧实现）
- ❌ 平铺一堆同级 panel，没有层级 → 用户不知道先看哪里
- ❌ 画布图无交互（无 tooltip/legend/坐标轴），且未按 DPR 渲染（视网膜屏发虚）
- ❌ 常驻面板永远是空的（dead UI：Live 页「阶段性总结」曾因字段不存在而永不填充）
- ❌ 反馈只在表单底部一行小字（保存成功/失败容易被忽略）

---

## 1. 设计 token（`assets/css/style.css` `:root`）

暗色为唯一主题。数值只允许在 `:root` 定义，组件里一律引用变量。

```
--bg(#0a0d12) --bg-sunken(#070a0e) --panel(#11171e) --panel-2(#161f28) --panel-3(#1b2531)
--line(#1c2833) --line-strong(#2c3c49)
--ink(#e7eef4) --ink-dim(#b3c1cc) --muted(#7b8b98) --faint(#566573)
--accent(#f2a93b) --info(#5aa9ff) --pos(#3fb950) --neg(#f85149) --warn(#d8a13b)
--c1..--c8 = #f2a93b #5aa9ff #3fb950 #a371f7 #f85149 #d8a13b #39c5cf #e879a6
--r-sm(6) --r-md(10) --r-lg(14) --sp-1..--sp-5   # 圆角与间距刻度
```

JS 里仍有少量硬编码色值（uPlot 读不到 CSS 变量的回退、token 堆叠的固定系列顺序）——
它们必须与上表**同值**（`PALETTE`、`TOKEN_SERIES`、`ucharts` 的 fallback palette）。

图表色板必须与表格/图例中的颜色**一一对应**（同一个 tool 在表和图里同色）。

## 2. 组件契约

| 组件 | 类名 | 说明 |
|---|---|---|
| 组合框 | `.cbx` | **可搜索下拉框**（见 §3），替换滚动列表 |
| KPI tile | `.kpi` | 值 + 标签 + 可选 delta + 可选 sparkline |
| 面板 | `.panel` | 标题 + 可选 `actions` 插槽 + 内容 |
| 分组标题 | `.group` | 大分组（Economy / Agent / Activity） |
| 徽章 | `.badge.ok/.bad/.live` | 状态 |
| 类别标签 | `.tag-<category>` | 事件分类配色（`DASHBOARD-API.md` §5） |
| Toast | `#toasts` | 右下角自动消失提示（保存成功/失败） |
| 重连 pill | `#g-link` | `live` / `reconnecting…(n)` |

## 3. 组合框（`.cbx`）契约 —— 本版核心 UX 修复

**为什么**：39 个 provider × ~1900 个 model 不是"列表内容"，而是"单选控件"。
用户已经知道自己要用哪个（"我有 deepseek key"），所以第一交互是**搜索**，不是滚动。

`common.js` 导出 `UI.combobox(root, opts)`，`opts`：

```ts
{
  options: () => Option[],      // 每次打开时求值（支持异步筛选前的最新数据）
  value:    () => string,       // 当前选中 id
  onChange: (id) => void,
  placeholder: string,
  groups:   (o: Option) => string,   // 分组标题（如 "Ready now" / "Needs a key"）
  render:   (o: Option) => string,   // 选项行 HTML（名称 + 徽章 + 副行）
  search:   (o: Option, q: string) => boolean,
  empty:    string,
}
```

行为要求（产品级）：
1. 闭合态是一个**按钮**，显示当前值 + caret；点击/Enter/空格展开。
2. 展开后焦点进入搜索框，输入即过滤（**无 debounce**，本地数组）。
3. **键盘**：`↑`/`↓` 移动、`Home`/`End`、`Enter` 选中、`Esc` 关闭且不改变选择。
4. 分组标题不可选；高亮项自动滚入视野。
5. 点击外部 / `Esc` / 选中项 → 关闭。
6. ARIA：`role="combobox"` + `aria-expanded` + `aria-activedescendant` + `role="listbox"/"option"`。
7. 无匹配时显示 `empty` 文案，**不得**显示空白弹层。

## 4. 图表模块契约（`assets/js/charts.js` → `window.Charts`）

**为什么自建而不引库**：本项目要求**离线可用 + 无构建链**；所需图形只有
折线/柱/环/迷你线四种。自建 ~300 行可精确控制 tooltip、DPR、配色，且无第三方
体积与版本漂移。若未来需要复杂图形再评估 vendored 库（需记录 ADR）。

**加载期约束（可测性关键）**：文件在**加载时不得触碰 `document`/`window` 的 DOM**，
只能在函数体内访问 → 因此可在 `node:vm` 沙箱（`{window:{}}`）中加载并单测纯函数。

```ts
window.Charts = {
  line(canvas, { series: {name,color,data:number[],dashed?}[], labels?: string[],
                 format?: (v)=>string, area?: boolean, yZero?: boolean, height?: number }),
  bars(canvas, { items: {label,value,color?,sub?}[], format?: (v)=>string, horizontal?: boolean }),
  donut(canvas, { slices: {label,value,color}[], center?: {value:string,label:string} }),
  sparkline(canvas, number[], { color?: string, area?: boolean }),
  destroy(canvas),
  util: { niceTicks, niceDomain, donutSlices, fmtCompact, scaleLinear },
};
```

实现要求：
- **DPR**：按 `devicePixelRatio` 设置 `canvas.width/height`，`ctx.scale` 后按 CSS 像素绘制。
- **ResizeObserver** 重绘（不支持时静默跳过）。
- 重复调用同一 canvas = 重绘（状态存 `WeakMap`），不叠加监听器；`destroy` 释放。
- **折线**：网格 + y 轴刻度文字 + x 轴首尾标签 + hover 竖线 + tooltip（最近点）。
- **柱**：`horizontal` 时按值排序展示 top N，柱尾带数值。
- **环图**：`donutSlices` 计算弧段；中心可放文案。
- tooltip 用**惰性创建**的共享 DOM 节点 `#chart-tip`（`position:fixed`）。
- `prefers-reduced-motion` 时不做任何动画。

## 5. 页面信息架构

### 5.1 Live（`/`）

**顶栏只回答两个问题**：通道活着吗、这一局在跑吗。其余读数（数据新鲜度 / 会话 /
运行时长）在页内一行 `.run-meta` 里——顶栏不是数据表（审计 A2/A3）。

```
[页头]    brand（只有 openttd-agent；激活页签已标明当前页）+ nav | Connection · Run(+start/pause/stop)
[冷启动]  三步引导：① 选模型 → ② 设上限 → ③ 开跑（无读数时**只有这一块**）
[页内元数据] Data · Session · Elapsed
[health]  4 瓦片（World · Agent · Game date · Decisions；4 列铺满）+ 1–2 条独立告警
          （决策预算用完 / 执行器异常——各自一行，整句可翻）
          Decisions 瓦片 = 答案数 / 决策预算（如 12 / 12），**不是** LLM 轮次
[hero]    两栏（约 2:1）：Cash history（主角；y=钱/贷款/收入，轴按金额紧凑格式化；
          决策点为竖虚线；320px 高） | Now（Brain/Last decision/Turns/Tool calls/Phase
          + Current goal / Last action）
[result]  单行数据带 6 项：现金/年收入/估值/贷款/车队/交付（标签 + 大数字 + 变化；
          **没有火花图**——那曾把主图同一曲线画两遍）
[Routes]  整宽面板：摘要行（线路数/端点车辆/等待）+ 线路明细表（每列各自归一化的条；
          行尾 why? 诊断）
[Cargo & industry] 整宽：4 项统计带 + 并排两表（Cargo — last month 所有公司口径 |
          Freight delivered by this company）+ 折叠的 Industry detail
[Just happened] 一行一决策：turn/trigger/date + effect 读数小 chips；展开是 tools/jobs/effect
[Diagnostics] 折叠：车队与绩效 · 公司卡 · 城镇 · 进展/快照 · 成本/token · 动作面/记忆/
          steps/推理 · 原始事件流
```

**折叠里剩下什么**（2026-12-09 起）：城镇、进展、成本、agent 活动、详情。
**线路与货物不在折叠里** —— 它们是这一局的主要事实，不是诊断信息。
**第二轮后的规则（2026-12-23）**：同一数字只以**一种形态**出现（Live 结果 = 数据带，
不再有卡片 + 火花图两套）；独立样本**永远点图**（`dots:true`，不连线、不填面积）；
一页首屏只有一个主结论。

**条形的规则**（`docs/DASHBOARD-VISUALIZATION-PLAN.md` §4b.2）：
① 每列各自归一化（同单位的列才共用尺子）；② 缺读数**没有条**，真实零是**空轨道**；
③ 能跨零的量跨零（收入、运营利润：正右负左）；④ 条**不取代表格**（长表仍在）；
⑤ **每根条都要说清「满格代表什么」**（跨模型比较 / 这个量自己的上限 / 判决没有长度）。

**其它页面**（2026-12-09 同一轮）：Compare 的四轴（成绩、效率 = 跨模型比较；
可靠性 = 失败率自己的刻度；成长 = 判决徽章）、Compare 的局表、History 的跨局表
（运营利润/日、线路数、token）都带条；Configure 的预览显示**旋钮的显示名**
（id 仍原样发回服务端），模型列表的来源句用**占位符模板**（带数字 ⇒ 整串翻不了）。

**空态的规则（审计 A1/A3）**：没有局、没有读数时，数据区整块不出现（不是画一屏 `—`），
页面只显示引导；"world frozen" 这类颜色只在**有局却没在推进**时出现，且已知原因
（暂停）用警告色而非告警色。

**接线的铁律（2026-11-18 事故）**：每个页面的 Alpine 组件**统一展开**自己的 view model
（`const model = XxxView.create(); return { ...model, ... }`），**不手写转发**——手写的那份
会漏掉新加的方法，而 view module 的单测**覆盖不到组件层**（它直接调模块）⇒ 漏接线的
页面"测试全绿、浏览器报错"。⇒ 静态守卫（`test/unit/alpine-wiring.test.ts`）检查模板用到的
每个方法/状态字段在组件里、或它展开的 view module 里存在。

### 5.2 Configure（`/configure`；`/llm` 为兼容别名，`/providers` 302 重定向）

页面第一屏回答**"下一局会用什么"**（审计 A13），配置表单与预览在它下面，1:2 版式
（表单窄、预览宽）。

```
[摘要带]  Model · Caps · Price · Backend —— 四个值全部来自 /api/run/preview
          空选择：not configured / not measured / "—"，**不是红色错误**
[两栏工作区]（左 1fr / 右 420px，右栏 sticky）
  左 · Model selection：模式 segmented（内置/自定义端点）→ Provider → 凭据（key 在前，
       存 key 的按钮与原因；API key 框是只写的）→ Model（key 先于 model）→ Save / Clear
  左 · Run settings（2 列旋钮 + Preview / Start + 不可启动原因；旋钮含 Tool budget
       与 Decision budget——后者就是 Run 页 `12 / 12` 的分母，留空 = 服务端默认）
  右 · Next run（服务端解析的 manifest 同名同义字段，含 Tool budget 与 Decision
       budget；随左栏实时刷新）
  右 · Credentials（Where this is stored 折叠 + Ready providers）
```

**空选择的规则**：服务端返回 `{preview: null, problems: [], needs: {reason:"no_model", …}}` ——
"还没配"是一个状态，不是一次失败。页面照抄 `needs`、把 Start 禁用并在旁边写出原因；
配错（非法旋钮、无价目表却设花费上限）仍然走 `problems[]` 的错误样式。
保留「自定义 OpenAI 兼容端点」作为逃生舱（local llama.cpp / vLLM / gateway）。

### 5.3 Sessions（`/sessions`）

三段式：**先结论 → 再索引 → 最后证据**（审计 A9/A10）。整页可以用 `⌘F` 之外的
页内目录（Conclusion / Training / Runs / Memory）定位。

```
[顶栏]      Runs · Completed · Success
[页首]      History 分节标题 + 4 项结论带（可比局数 · 交付/游戏日 · token/决策 · 花费）
[① Memory 判定] 判决卡（词 + 四态 + 理由 + 下一步）+ 三列两臂表
               （Runs / Mean cash / Mean tokens / Built）；有配对时再显示逐轴卡
               （Pairs / Mean difference / 95% CI / Paired CV）+ 配对差一点图（点不连线）
[② Training] 训练图（可比局 < 2 只画点；排除局灰点）+ 事实行 + 逐原因计数
[③ Across games] 现金与运营利润/日 两图并排（各 200/180px）+ 能力图（metric × denom 切换）
               + 跨局表
[④ Route features] 世界无关特征表（成熟度由服务端判断）
[⑤ Lessons / Strategy candidates] 折叠面板（默认收起；展开是逐条证据与 inject 开关）
[⑥ Runs / Replay] 局列表（pair 分组 + 状态/结果徽标 + facts）| 选中局 replay
               （结论头 + Run/Outcome/Manifest/Token/阶段/事件折叠）+ Agent steps
```

**诚实规则**：结论头的交付读数只在账本行**确实属于这一局**（seed 一致）时才显示；
撞号留下的旧行属于另一局，宁可写 `not measured` 并说明原因。

### 5.4 Compare（`/compare`）：四轴 + 计划区

```
[① 选择器]    两个模型 + 同一问题组（页首）：≥2 个模型时是复选框 + Compare；
              只有 1 个时明确说缺第二个模型、指向计划区（不再显示灰死的复选框）
[② 计划区]    模型 × 世界 + 封顶 → 服务端预览 → "Preview the plan" → 摘要 KPI + 格子表
              → "Launch this plan" → 队列状态（跑到第几格 / 几格失败）
[③ 四轴]      每轴一张小卡（单位不同，各按自身最大值缩放）：Result/Efficiency/
              Reliability/Growth；下面紧跟模型汇总行（Runs/Excluded/Outcomes/Growth）
[③b 归一化表] 每条线 / 每辆车 / 每决策：`model means` 或 `per run`；单位与四轴不同 ⇒
              **单独一张表**；缺读数是 "—"，不是 0
[④ 结局说明]  折叠（每类的含义；计数已在汇总行的芯片里）
[⑤ 配对比较]  **只在有比较时出现**（picked 两个且服务端给了 comparison）
[⑥ 排除原因]  小表（原因 × 局数）  [⑦ 局列表]
```

**计划区的铁律**：页面**不估**任何运行（几局、封顶、花费口径都来自服务端）；
`not measured` 与 0 视觉不同；没有模型时说的是**下一步**（"至少选一个模型"），
不是红色报错。逐格确认用统一的确认弹窗（`U.confirmDialog`），逐行列出格子。

## 6. 交互与可达性基线
- 顶栏 `sticky`；连接状态变化用 `aria-live="polite"`。
- **图表必须可读屏理解、可键盘到达**（规则见 §8.4）：有名字、能聚焦、指向等价表格。
- 视图偏好（隐藏的类别、自动滚动、选中 session）存 `localStorage`，刷新不丢。
- `:focus-visible` 明显焦点环；`prefers-reduced-motion` 关闭过渡。
- 空态必须**教会**用户下一步（给出可复制命令），不能只写 "no data"。
- 事件流支持**暂停**（阅读时不被新事件冲走）+ 搜索 + 类别计数。

## 6b. 浏览器实测发现并修复的问题（v0.4.0 真机）

> 这些修复已进入 `CHANGELOG.md`；本表保留作**回归清单**（避免回退），不是现状描述。

前端**没有构建链也没有 DOM 单测**，所以这一层的问题只能靠真机 + CDP 发现。
记录在此，避免回退：

| 症状 | 根因 | 修复 |
|---|---|---|
| 空状态图表高 449px，一有数据就"跳" | 空数据分支跳过 `fit()`，画布停留在默认 300×200 backing store；`canvas{width:100%}` 无 CSS 高度 → 3:2 box | 空状态也走 `fit()`（`sizedClear`），并加回归测试 |
| 迷你趋势线两条画的是同一份数据 | `paintSparks(root,data,colors)` 只接受一个序列，却按 canvas 个数循环 | 改为按 tile 对齐的 `paintSparks(root, perTile[])` |
| 大数字后面粘着 `−£1` 之类 | delta chip 被拼进 `.kpi-v` 内部 | chip 移到独立 `.kpi-hint` 行；`.kpi` 顺序改为 label→value→hint→spark |
| 组合框分组标题重复 14 次 | 选项未按分组排序，同组不连续 ⇒ 分组无意义 | 组合框新增 `sort`，调用方按组优先级排序（Ready→Needs key→OAuth） |
| 组合框闭合态显示长搜索提示 | 未选择时回退到 `opts.placeholder` | 新增 `emptyLabel`（短提示），placeholder 只用于搜索框 |
| 行业收入显示 `£18446744073.71B` | **协议层**把有符号 `int64` 当 `uint64` 读（见下） | `ByteReader.int64()`；`parseCompanyEconomy` 金额字段改用它 |
| 刷新后现金曲线只剩一个点 | 历史只存在页面内存里，违反"服务端是真源" | 历史上移到 `WorldState`（有界 600 点），`snapshot` 携带，前端做 seed |

**`income` 有符号性（与 `SPEC.md` §10.6 一致）**：OpenTTD 的 `Money` 是 `int64`，
`Send_uint64` 只序列化 8 字节，读出必须还原符号；否则亏损公司永远显示约 1.8e19。
新增 `ByteReader.int64()` 并把 `money/loan/income/companyValue` 全部改为有符号读取。

## 6c. 数据可视化：选对图形（v0.5.0 实测修正）

图表类型由**数据语义**决定，不是审美：

| 场景 | 用 | 不用 | 原因 |
|---|---|---|---|
| 时间序列（现金/贷款） | 折线 | — | 连续量，斜率有意义 |
| **构成**（每轮 token 的 in/out/reasoning） | **堆叠柱** | ~~折线~~ | 输入约是输出的 20 倍，折线会全部压在**同一像素带**（实测 3px 内），大片空白且读不出占比。堆叠柱同时给出"总量"（柱高）与"构成"（分段） |
| 类别比较（工具调用/延迟） | 横向条 / 柱 | — | 长度可比，标签可读 |
| 单个占比 | 环图 | — | 中心可放汇总数字 |
| KPI 趋势 | 迷你线 | — | 只表达方向，不给刻度 |

**柱状图必须零基**：`niceDomain()` 会在最小值下方留约 4% 内边距；对非负序列（token、
调用数）会把 y 轴拉到 0 以下，柱子悬空、下方一条死区（实测悬空 30px）。柱图统一走
`zeroBasedDomain()` → `[0, niceMax]`。折线图保留内边距（序列可能不从 0 起）。

**空状态也要定尺寸**：无数据分支此前跳过 `fit()`，画布停在默认 300×200 backing store；
配合 `canvas{width:100%}` 且无 CSS 高度 → 3:2 方框（实测高 449px），一有数据就"跳"。
现在空状态同样走 `fit()`（`sizedClear`）。

**超量要说明**：堆叠柱最多 24 根，超出时在图上标注 "…earlier turns hidden"，不静默截断。

## 7. WS 帧补充（**已上移至 `DASHBOARD-API.md` §4**）

本节原有内容（`checkpoint` 帧、`snapshot.checkpoints` 全量 backlog、
`snapshot.companies[id].history`）是**前后端契约**，权威在
`docs/DASHBOARD-API.md` §4（WS 协议）与 §2.6（快照形状）。本文件不再复述，
避免同一契约两份表述。

UI 侧只保留与**呈现**有关的结论：checkpoint 是"阶段性总结"卡片的数据源；
`history` 让现金曲线在刷新后不空。

---

### 5.3b 策略卡：闸的**证据**也要看得见（阶段 D）

闸判的是"这条策略在 ≥2 局上平均运营利润过阈"。只给平均值 = 只给结论不给证据 ⇒
每张卡同时给出**逐局读数**（`readings 3 games: -1.3, 16.4, 48.9 (mean 21.3)`），
外加"平均 21.3/日"与**净现金流/日**（公司健康）⇒ 两个口径都在，读者能自己核对。

## 5.4 记忆的呈现：为什么是「一块面板 + 一个独立页面」（v0.6.x）

用户问过：记忆系统该加面板还是加独立页面。**按时间跨度切开，两者都要。**

| 页面 | 主语 | 时间跨度 |
|------|------|----------|
| Live | 这一局 | 现在 |
| Sessions | 某一局 | 单局历史 |
| **Evolution（新）** | 跨局累积 | 全部历史 |

### Live：`Memory in effect` 面板（本局）

放在 **Now** 区，因为"它被交代了什么"是解释**当前行为**的一部分。

- 显示**注入内容本身**，不只是计数。metrics 里只有 `lessonsInjected: 1`，
  而**计数不可核对**——看不出注入的是不是该注入的那条，甚至看不出到底有没有注入。
  这个仓库恰好为"以为接上了其实没接上"付过一次最贵的学费（AGENTS §5.1）。
- **零注入时也显示**（"nothing — this game ran on the base prompt"）：
  那是对照实验的**控制臂**，是一句该被读到的话，不是空白。
- 没有快照时（未开局）隐藏。

### Evolution：独立页面（跨局）

- **两臂对照**（SPEC §5.2 #3）——"记忆有没有用"。
- **跨局列表 + 现金曲线**。
- **lesson 库**：置信度、证据、来源局、是否已被覆盖。
- **策略候选池**：每张卡显示**为什么**可注入/不可注入（两道闸分开显示）。

**为什么不塞进 Live 或 Sessions**：
1. Live 每个面板的主语都是"现在"，而 lesson 库是 N 局宽的对象；
2. **策略确认是写操作**。Live 是你跑局时盯着的页面，把可变控件放那儿，
   会让你以为只在看当前局，实际改掉了**下一局**会注入什么；
3. Sessions = "发生了什么"（记录），Evolution = "学到了什么、有没有用"（对记录的推断）；
   把批准策略塞进复盘页会污染两个心智模型；
4. SPEC §6.1 本就把「进化」列为**独立视图 #4**（与「审计」并列）。

### 规则在服务端（重要）

`promotion` 门槛与"样本是否足够"的判定**只在服务端**（`src/evolution/web-view.ts`）。
浏览器**不得**重算——否则同一规则会有两份实现并悄悄漂移
（先例：`toWireSnapshot` 有两份，主模式现金曲线空了一整个版本，MEMORY C1）。
页面只负责把服务端给出的结论排版出来，包括如实显示"样本不足"。

### 5.5 动作面面板（`Action surface`，AB-1 dashboard mirror）

**位置**：Live 页 **Now** 区之后、`Result` 区之前。放在这一位置
不是因为它在回答“它在做什么”，而是因为**它与现在**接不上——运营者一进来
就能看到 agent 当前能使用的动词集，不等决策反馈就知道“我的 agent
能不能买车、能不能卖车、能不能 recall”。

**为什么需要这块面板（为什么不能看日志）**：
v0.6.x 前 agent 的“能做什么”**只散落在 6 处**（工具 schema / 命令类型 /
GS `Dispatch` / 标牌语法 / Executor 解析 / 相位解码）。运营者要回答
“在这个环境里我能不能用 X”只能看代码。现在三件动作可亲眼看到：

1. **读 / 写 徽标**：每个动作一行 + 一枚 badge。
   读 = “不会改世界”；写 = “会改变游戏状态”（颜色与 stroke 与 Now 区的
   brain 状态一致，避免面板间颜色冲突）。
2. **门控与原因**：若是 `gate` 存在（例如 `recall` 受 `--no-memory`
   拒绝、`inspect_route` 需要 GS 通道），在行末多一段 “gate key · 原因”。
   **原因文案与工具拒绝时返回的是同一句**（`wiringRefusal`）——
   面板不会替 harness 说谎。
3. **总计一行**：`N actions · M change game state · K conditional`。
   任何读变更动词的人都会看到“2 个可写”是动作面的硬上限。

**为什么不依据“模型知道什么”**：模型知道多少取决于上下文窗口、取决于
本局被注入了什么——这是 **agent 视角**。面板要的是 **operator 视角**：
这个 harness 现在、环境现在、这条 session 里能用来做什么。两者
**必须是同一份事实**。

**为什么 `404 == 隐藏`**：面板存在于 **live dashboard** 上，不在
“无 logger 的部署”。`--watch` 与不带 `--serve` 的老模式不会装配
`capabilities` hook——返回 404 时面板隐藏，而不是装作“环境中没有动作”。
空列表同样隐藏：`[empty array]` 不能区分“有 0 个动作”与“endpoint 未返回”，
面板依据**元数据语义**隐藏。

**规则上在服务端**（与 §5.4 同样原则）：
列表/门控/原因/详情的服务端钩子在 `src/agent/serve.ts: runServe()` 里调
`actionCatalog()`（`src/agent/tools/catalog.ts`）。
页面**不**重算列表与计数、**不**在模板里调用 `actionCatalog()`——只读
视图模型 `LiveView.actionSurface()` 的输出。模板 ↔ 视图模型的交叉守卫在
`test/unit/action-surface-panel.test.ts` 里锁住（AGENTS §5.2）。

---

## 8. 图表与页面的**更新契约**（2026-09-22 三次事故后固化）

这一节只写"以后改图表/页面必须遵守什么"，每条都对应一次真机事故（见 `SPEC.md` §10.94/§10.95）。

### 8.1 图表（`assets/js/ucharts.js`）

| 规则 | 为什么（事故） |
|------|----------------|
| **构造时必须给宽度**（`opts.width`），不能让 uPlot 以 0 宽初始化 | `.uplot { width: min-content }`：0 宽时图例被挤成高列，宿主从 120px 暴涨到 622px，`setSize` 之后才收回 = "闪烁 → 很长" |
| **形状签名只含结构性字段**（高度 / 系列数 / 堆叠 / 调用方 `key` / 轴宽），**不含显示名** | series 的 name 是**公司名**，执行器把相位写进公司名 → 名字每帧变 → 每帧重建（40 秒 58 个实例、30 万次 DOM 变更） |
| 调用方用 `key` 表达"这张图画的是什么" | 切指标时 `typeof format === "function"` 恒相同，靠它区分会把 cost 画成 money |
| **轴宽由实际标签文本测量**（`axisSizeFor`），不写死像素 | 写死 52px 时 `£300.00k` 被裁成 `00000`：数值读不出、比例看着错乱 |
| 宿主高度由调用方给的 `height` 决定，并**预留一行图例**（`LEGEND_RESERVE_PX`） | 图例是宿主内的 `<table>`，换行会改宿主高度 → 文档高度变 → 滚动条 → 宽度变 → 再换行（闭环） |
| 空数据 → **说明文字**，且数据回来时**必须清掉**（`clearEmpty`） | 曾经：空盒子看起来像坏了；加了占位又忘了退场 → 幽灵文字永远压在图上 |

### 8.2 页面布局

| 规则 | 为什么 |
|------|--------|
| **宽内容只在自己的盒子里滚，不许把页面撑宽**（`.tbl-wrap` / `.chart-box` 自己 `overflow-x: auto`；grid/flex 子项 `min-width: 0`） | 2026-12-12 真机窄屏（430px）实测：`/sessions` 与 `/compare` 的整页宽于视口（`MAIN` 736px > 430px）⇒ 读者得左右拖页面。根因有四个：包裹层 `.tbl-wrap` **根本没有样式**、grid 子项默认 `min-width: auto`（不收缩）、页头品牌与导航不换行、排除原因的芯片行不换行。**宽表在自己那一行里滚是对的，页面整体横移是缺陷** |
| 高度**不得由宽度决定**（除非另有兜底）；存在这种元素时**必须** `scrollbar-gutter: stable` | 滚动条出现/消失 → 宽度变 → 高度变 → 文档高度变 → 滚动条再变 = 闭环"页面自己在动" |
| 小地图快照**必须保持正方形**（`aspect-ratio: 1/1`，**不得**加 height/max-height） | 覆盖层 `viewBox="0 0 100 100" preserveAspectRatio="none"` 拉伸填盒、底图按宽度缩放；盒子一旦变长，标记与地图**错位**。要限制尺寸请限制**列宽** |
| 无限增长的列表（快照 / 时间线 / 步骤）→ 默认最新 N + "展开其余" | 实测 24 张快照占整页 57%（4317px） |
| `x-for` 只能迭代**保证是数组**的访问器 | `x-for` 会**独立求值**、且不理会 `x-show`：`fn().field` 在数据到达前抛 Alpine 表达式错误 |
| 文档级 `overflow-anchor: none` | 实时页面每帧都在长内容，浏览器的"保持你看到的那一行"必然变成**跟用户抢滚动**（实测漂移 131px） |
| **标识条形的文字不许被裁掉**（`.cmp-bar-model` 换行，不许 `ellipsis`） | 那一列是"这条是**哪个**模型"⇒ 裁成「MiniMax-M3.1-…」后，两个模型可能显示成**同一个**标签 ⇒ 图上那句话等于没说（2026-12-13 真机） |
| **一句长话不许被挤成一行一个词**（表格里给判决卡一个 `min-width`，宽了就让表格在自己的盒子里横着滚） | 表格被强制成容器宽 ⇒ 最后一列只剩"最长的那个词"那么宽 ⇒ 读者看到的是一列单字（2026-12-13 真机：`the / interval / includes / 0 => …`） |

### 8.3 验证方式（缺一不可）

1. `pnpm run gate`（lint 覆盖前端脚本：`no-undef`/`no-shadow`/`no-unused-vars`）；
2. `pnpm run dashboard:smoke`（真实浏览器：控制台全级别 + 用户可见元素 + 图表健康）；
3. **自己看一眼截图**——"空白图表/标签被裁/幽灵文字"只有像素会告诉你。

**窄屏（430px）也是必查项**（2026-12-12 加进冒烟检查）：每个页面都必须在 430px 下
**整页不横向溢出**、**内容不从自己的盒子里溢出来**。这条检查需要**有数据的页面**
⇒ 冒烟检查给自己的临时 data dir 写一份**合成账本**（`evolution/metrics.jsonl`）：
没有行就没有宽表，而没有宽表这条检查就永远通过（空态通过 = 没验证）。

### 8.4 图表的无障碍身份（`assets/js/ucharts.js`）

uPlot 的图是 `<div>` 里的 `<canvas>` ⇒ 对读屏来说**什么都没有**：没有名字、没有读数、键盘也进不去。
视觉上"有图"、无障碍上"没有图" ⇒ 这是**内容缺失**，不是风格问题。

| 规则 | 为什么 |
|------|--------|
| 图表宿主必须有 `role="img"` + `tabindex="0"` | 不加 `role="img"`，读屏把 canvas 当成无意义的东西；不加 `tabindex`，键盘用户走不到它 |
| 名字由**页面自己的标题**给（`aria-labelledby`）| 图不知道语言，也不知道这个指标叫什么；标题已经写好并被 i18n 翻过 ⇒ 指向它就只有**一份**措辞 |
| 描述指向**载着同一组数的表/说明**（`aria-describedby`）| 图是"看"，表是"查" ⇒ 读者能从图走到数 |
| 没有标题可指时，名字由**系列名 + 最新读数**拼成（`chartSummaryText`）| 兜底也要有名字；缺读数写 "—" ⇒ "没测到"永远不会被读成 0 |
| `aria-label` 里的系列名要走一遍 **i18n 运行时**（`I18n.t`），切语言时重算 | 图例是 DOM 文本节点（i18n 会就地翻它），`aria-label` 是**属性**（没人替我们翻）⇒ 不翻就在中文界面的 DOM 里留英文 |
| 空状态也要有名字（空的原因）| 空白图对读屏是"什么都没有"；读者需要知道**为什么**空 |

页面侧只给 **id**（`labelledBy` / `describedBy`），不给句子 ⇒ 图的措辞与页面的标题/表格永远一致。
守卫见 `test/unit/chart-accessibility.test.ts`（名字的拼法、缺读数不写成 0、页面指向的 id 必须存在）。

## 界面语言（i18n，2026-10-31）

- 页头有一个 **EN / 中文** 切换器（在 `common.js` 的 `renderLangSwitch()` 里**一处生成**，
  四页不各写一份）；选择存在浏览器里（走 `common.js` 的 `getPref/setPref`——前端只有
  一个地方碰存储）。
- **源文本作键**（gettext 模型）：英文仍写在标记/脚本里，译文在
  `assets/js/locales.js`；运行时（`assets/js/i18n.js`）把整棵 DOM 的文本节点换成译文，
  缺译文**回落源文本**，带插值的句子用 `{0}` 占位。
- **服务端来的文案按 id 翻**（B5，2026-12-09 起）：结局十类、问题码、判决 id、度量口径、
  旋钮取值都有 `id` ⇒ 前端按 id 查（`src/web/public/assets/js/terms.js`）⇒ 服务端只有
  一份规范文案，前端不再抄第二份。
- **不翻的东西**：`<code>` / `<pre>` 里的**原始证据**（JSON、代码）；**标识符本身**
  （模型名、provider id、session id、URL）。
- **守卫**：`test/unit/i18n.test.ts` 核对每条 msgid 还在源文本里（源改了、表没改 ⇒ 页面
  悄悄回落英文，守卫必须报错），并核对译文非空、不等于原文、占位数量一致。

### 三条让中文界面仍然漏英文的规则（2026-12-13 真机审计补上）

| 规则 | 为什么（都是真机上看见的） |
|------|--------------------------|
| **标签与读数必须是两个元素**，不能拼在一个文本节点里 | i18n 运行时只认**整段文本** ⇒ 「Cache read 966.3k」「model MiniMax-M3.1-Flash」这种**标签+数字**的整串翻不了 ⇒ 中文行里留着英文标签 |
| **模板里的名词也要是词条** | 带数字的句子用 `{0}` 模板（数字每分钟都变 ⇒ 整串匹配翻不了）⇒ 模板翻了、**名词**没翻 ⇒ 「10 models · 其中 7 个…」（中英混排）。名词自己一个 id（单复数各一条） |
| **toast / 提示语这类动态文案要单独守** | 静态文案的守卫只扫 `x-text="…"` ⇒ 脚本里直接写的英文句子（一保存、一刷新就冒出来）**不在射程内** ⇒ 守卫要扫 `U.toast("…")` 与 `xxxNote = "…"` 的字面量 |

另外：**按 id 查到的词条，其值必须是中文**（`terms.js`）——查到了词条 ≠ 翻过了：
值写成英文时，查表命中，页面还是英文。

服务端的**带数字散文**（如阶段性总结那句）也走这条路：服务端把**计数**一起给（`summary`），
页面按模板拼句子（数字仍是服务端的）；旧记录没有这个字段 ⇒ 回落旧句子（缺记录就还是缺记录）。
