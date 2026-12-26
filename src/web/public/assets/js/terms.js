/**
 * Server vocabulary, translated **by id**.
 *
 * 职责: 结局十类、问题码、度量口径、旋钮取值这些**服务端拥有的词**，在前端
 *   按 **id** 翻，而不是把服务端的文案抄进前端词表（B5：服务端只有一份规范文案）。
 *
 * 为什么按 id 而不是按文案：
 *   - 按文案 ⇒ 前端词表里会出现服务端的措辞 ⇒ 那是**第二份**规范文案 ⇒
 *     服务端改一个字，前端就悄悄回落到英文（而且没人知道）；
 *   - 按 id ⇒ 前端只认 **id**（`outcome.token_cap`、`problem.no_credential`），
 *     服务端的措辞仍然只有一份；id 没翻时**回落到服务端的原文**（不是空白）。
 *
 * 键的形状：
 *   `outcome.<code>` / `outcome.<code>.hint` —— 结局十类（B5：封闭词表）
 *   `problem.<code>` —— 问题码的规范 hint（只写动作，不写事实）
 *   `measure.<id>` —— 度量口径（服务端给的 measure / splitMeasure）
 *   `metric.<id>.label` / `metric.<id>.unit` —— 逐轴指标目录里的措辞
 *   `knob.<key>.<value>` —— 旋钮取值的显示名（**取值本身**仍是服务端的 id）
 *
 * 守卫（`test/unit/i18n.test.ts`）：服务端能产出的每个 id 都必须在这里有词条 ——
 * 词表由**服务端**的清单校验（`OUTCOME_CLASSES` / `PROBLEM_CODES` /
 * `PAIRED_METRICS`），所以新增一个 id 而忘了翻 ⇒ gate 直接红。
 */

window.I18nTerms = {
	/* ---- 结局十类（B5：服务端判定，前端按 id 翻） ---- */
	"outcome.delivered": "交付了",
	"outcome.delivered.hint": "这一局交付了货物与旅客 —— 是真结果",
	"outcome.delivered_nothing": "建了，但没交付",
	"outcome.delivered_nothing.hint": "施工完成了，但什么都没送出去 —— 看线路与车辆",
	"outcome.no_construction": "什么都没建",
	"outcome.no_construction.hint": "这一局在有任何施工完成前就结束了 —— agent 一次线都没铺起来",
	"outcome.refused": "所有工具调用都被拒绝",
	"outcome.refused.hint": "模型根本没机会动手：每次调用都被拒 —— 参数不对，或者预算用完了",
	"outcome.paused_by_agent": "被 agent 自己暂停",
	"outcome.paused_by_agent.hint": "这一局是从里面停掉的（set_pause）—— 不是学习结果",
	"outcome.world_frozen": "世界冻住了",
	"outcome.world_frozen.hint": "停的是环境，不是 agent —— 不是学习结果",
	"outcome.wall_clock_cap": "到了墙钟上限",
	"outcome.wall_clock_cap.hint": "这一局在到视界之前就用完了时间 —— 是短答案，不是差答案",
	"outcome.token_cap": "到了 token 上限",
	"outcome.token_cap.hint": "这一局在到视界之前就用完了 token —— 把上限调高才能跑完",
	"outcome.cost_cap": "到了花费上限",
	"outcome.cost_cap.hint": "这一局在到视界之前就用完了花费 —— 把上限调高才能跑完",
	"outcome.action_budget_spent": "决策预算用完了",
	"outcome.action_budget_spent.hint": "模型被问的次数已经到达决策预算的上限（默认 12，可在 Configure → 运行设置 里改）—— 这一局是按设计结束的，它的动作量就是预算，而不是模型的选择",
	"outcome.provider_failed": "provider 连续失败",
	"outcome.provider_failed.hint": "provider 连续拒绝调用，这一局的动作被截断了 —— 它说明不了模型的能力",
	"outcome.unknown": "未知",
	"outcome.unknown.hint": "读数不够，说不出是哪一类 —— 不等于「什么都没发生」",

	/* ---- 条形的说明（页面自己的文案；tooltip 里带数字 ⇒ 必须在拼句前翻） ---- */
	"chart.bar.delivered": "交付量（按这一列里最好的那条线缩放）",
	"chart.bar.waiting": "等待量（按这一列里最堵的那条线缩放）",
	"chart.bar.income": "每日收入（中间那条是 0；往左是亏损）",
	"chart.bar.produced": "上月产量（与运量同一把尺子）",
	"chart.bar.transported": "上月运量（与产量同一把尺子）",
	"chart.bar.ownDelivered": "本公司这一局交付的量（这几行之间比）",
	"chart.bar.townPopulation": "这个城镇的人口（按显示出来的样本缩放）",
	"chart.bar.deliveredPerDay": "每游戏日交付量（按这一列缩放）",
	"chart.bar.operatingPerDay": "每游戏日运营利润（中间那条是 0；往左是亏损）",
	"chart.bar.lines": "这一局建了几条线（按这一列缩放）",
	"chart.bar.tokens": "这一局用了多少 token（按这一列缩放）",

	/* ---- provider 页的说明句（**带数字 ⇒ 必须用占位符模板**） ---- */
	"provider.models.loading": "载入中…",
	"provider.key.pasteToSave": "把 API 密钥贴进来才能保存。",
	"provider.key.save": "保存密钥",
	"provider.key.saving": "保存中…",
	"provider.models.freshness.live": "{0} {1} · 其中 {2} 个比这个构建的快照新",
	"provider.models.freshness.snapshot": "{0} {1}（来自这个构建的快照，pi-ai）",
	/* 数量词本身也要翻（2026-12-13 真机）：模板翻了、名词没翻 ⇒ 中文界面里
	   出现「10 models · 其中 7 个…」（中英混排）⇒ 名词走自己的词条。 */
	"provider.models.count.one": "个模型",
	"provider.models.count.many": "个模型",
	/* ---- 配置页的反馈（toast / 提示语）也要翻 ---- */
	"provider.envOverrides": "环境变量 LLM_* 覆盖了保存的文件。",
	"provider.models.note.custom": "自定义端点没有 provider id —— 模型列表从下面的端点读。",
	"provider.models.note.pickFirst": "先选一个 provider。",
	"provider.models.note.noList": "provider 没有返回模型列表。",
	"provider.models.note.failed": "刷新失败：{0}",
	"provider.toast.refreshFailed": "刷新模型列表失败",
	"provider.toast.refreshed": "模型列表已刷新",
	"provider.toast.loadFailed": "无法为 {0} 载入模型：{1}",
	"provider.toast.keySaveFailed": "保存密钥失败",
	"provider.toast.keySaved": "密钥已保存",
	"provider.toast.keySaveFailedDetail": "保存密钥失败：{0}",
	"provider.toast.saveFailed": "保存失败",
	"provider.toast.saved": "配置已保存。下一局 agent 运行时生效。",
	"provider.toast.saveFailedDetail": "保存失败：{0}",
	"provider.toast.keyCleared": "已存的密钥已清除。",
	/* ---- 其它页的反馈（toast / 提示语）也要翻 ---- */
	"run.toast.startFailed": "无法开始这一局",
	"run.toast.started": "这一局已开始",
	"run.toast.startFailedDetail": "开始失败：{0}",
	"run.msg.started": "这一局已按这些设置开始。",
	"live.note.noIndustries": "游戏回答里没有工业列表",
	"live.toast.requestFailed": "请求失败：{0}",
	"sessions.toast.archivedOne": "目前只归档了一局。",
	"sessions.toast.pickToCompare": "选一局来比较。",
	"sessions.toast.copyFailedValue": "复制失败 —— 选中那个值再手动复制。",
	"sessions.toast.copyFailedPath": "复制失败 —— 选中那个路径再手动复制。",
	/* ---- 丢行提示（英文散文 ⇒ 也要翻） ---- */
	"compare.collision.count.one": "局",
	"compare.collision.count.many": "局",
	"compare.collision.shared": "共用了同一个 session id",
	"compare.collision.dropped.one": "被从账本里丢掉了 —— 它不计入下面的任何数字。",
	"compare.collision.dropped.many": "被从账本里丢掉了 —— 它们不计入下面的任何数字。",
	"sessions.collision.note.one": "{0} 行度量行因为 session id 重复被丢掉（{1}）—— 它不计入上面的任何数字。",
	"sessions.collision.note.many": "{0} 行度量行因为 session id 重复被丢掉（{1}）—— 它们不计入上面的任何数字。",
	/* 上下文窗口：「入 / 出」也是中文（2026-12-13 真机：中文界面里是 "in / out"） */
	"provider.context.window": "{0} 入 / {1} 出",
	/* 阶段性总结（服务端的句子带数字 ⇒ 页面按模板拼） */
	"checkpoint.summary": "{0}：{1} 次决策、{2} 次工具调用（失败 {3}、被拒 {4}）、{5} 个事件、{6} token",
	"checkpoint.turn": "{0} · 第 {1} 轮",

	/* ---- 问题码（只写动作，不写事实；事实属于 message） ---- */
	"problem.invalid_knob": "在配置页改掉标出来的那个旋钮，然后重开",
	"problem.unknown_provider": "在 provider 页从目录里选一个 provider",
	"problem.unknown_model": "在 provider 页按「从 provider 刷新」，然后从列表里选一个模型",
	"problem.no_credential": "在 provider 页填入 API 密钥并保存",
	"problem.unpriced_with_cost_cap": "去掉花费上限，或者换一个带价目表的模型",
	"problem.invalid_base_url": "在 provider 页填端点地址（例如 http://127.0.0.1:11434/v1）",
	"problem.provider_unavailable": "检查端点地址与网络，然后重试",
	"problem.endpoint_401": "provider 拒收了已存的密钥：在下面重新填一遍，然后刷新",
	"problem.endpoint_403": "这个密钥可能没有列模型的权限：内置快照仍然是权威来源",
	"problem.no_model_endpoint": "这个 provider 没有模型列表端点：内置快照是唯一来源",

	/* ---- 度量口径（服务端的 measure / splitMeasure） ---- */
	"measure.delivered": "货物 + 旅客交付量",
	"measure.splitByCargoType": "交付到被监视的城镇/产业（按货种）",

	/* ---- 逐轴指标目录（PAIRED_METRICS 的措辞） ---- */
	"metric.ability.deliveredPerGameDay.label": "货物 + 旅客交付量",
	"metric.ability.deliveredPerGameDay.unit": "每游戏日",
	"metric.ability.cargoDeliveredPerGameDay.label": "货物交付量",
	"metric.ability.cargoDeliveredPerGameDay.unit": "每游戏日",
	"metric.ability.operatingProfitPerGameDay.label": "运营利润（运货收入 − 运行成本）",
	"metric.ability.operatingProfitPerGameDay.unit": "每游戏日",
	/* 线路诊断的原因（Issue #113）：**服务端的封闭词表**（`ROUTE_DIAGNOSIS_REASONS`）。
	   页面按 id 翻 ⇒ 措辞只有一份（服务端那份），前端不会自己发明说法。 */
	"diagnosis.no_route_record": "这条线没有记录（没建成，或建失败了）",
	"diagnosis.no_vehicles": "线建好了，但没有车（还没买车，或车被卖了）",
	"diagnosis.no_orders": "车有订单数，但订单是 0 —— 它没有路线，永远不会到站",
	"diagnosis.orders_not_station": "订单不是「去某个站」，所以它不会停站，也就装不了货",
	"diagnosis.road_not_connected": "两端之间路不连通，车到不了装货站",
	"diagnosis.engine_cannot_carry_cargo": "车**装不了**这条线的货（引擎就不行）",
	"diagnosis.vehicle_not_refitted_to_cargo": "车此刻运的不是这条线的货（改装没生效）",
	"diagnosis.vehicles_do_not_carry_this_cargo": "这条线上没有一辆车装着这个货（引擎到底能不能装，引擎不答）",
	"diagnosis.cargo_not_planned_via_this_line": "装货站的货不是计划经由这条线运走的",
	"diagnosis.at_loading_end_but_not_loaded": "车到了装货站、货在等、它也装得了，却不装",
	"diagnosis.vehicle_not_moving": "车很久没动了（被卡住，不是「在装货」）",
	"diagnosis.no_cargo_waiting": "装货端没有货在等（没东西可运，不是故障）",
	"diagnosis.unloading_end_does_not_accept_cargo": "卸货端**不收**这个货（额度 < 8）",
	"diagnosis.loading_end_rating_zero": "装货端对这门货的**车站评分是 0**（产业不再交货）",
	"diagnosis.stop_has_no_road_connection": "车站门前没有路（车根本开不上去）",
	"diagnosis.no_fault_found": "没找到故障：车在动、货在装、路是通的",
	"diagnosis.unknown": "原因不明",

	/* 归一化读数的动态标签（均值下面那行）：中位数。 */
	"metric.median.label": "中位数",
	/* 配对读数（`PAIRED_ARM_READINGS` 的措辞）—— 同一 seed 的一对用的那个读数。
	   服务端拥有措辞（一份），前端按 **id** 翻（见 i18n.test.ts 的守卫）。
	   命名空间与 `metric.<id>` 分开：这是**另一份**服务端目录（配对臂读数）。 */
	/* 哪根轴是**预注册的主轴**（服务端说了算）：换了轴不等于换了结论。 */
	/* 这局为何结束（supervisor 按 exitCode 派生 endReason id；2026-12-22）。 */
	"runEnd.rate_limited": "这一局因配额限流结束 —— 等配额恢复后重新开一局",
	"runEnd.provider_failed": "这一局因模型连接失败结束（重试多次仍连不上）—— 连接恢复后重新开一局",
	"runEnd.completed": "这一局已正常结束",
	/* provider 退避重试中（telemetry.providerRetry；数字单独渲染，这里只有词）。 */
	"providerRetry.title": "模型连接失败，框架正在退避重试",
	"providerRetry.nextAt": "下一次尝试",
	/* 路线特征组的成熟度（服务端判：测到利润的事实够不够数）。 */
	"routeFeatures.mature": "样本充足",
	"routeFeatures.immature": "测到的还太少",
	"pairedAxis.primary": "预注册主轴",
	"pairedAxis.companion": "伴随轴",
	"pairedMetric.operatingProfitPerDay.label": "运营利润",
	"pairedMetric.operatingProfitPerDay.unit": "每游戏日",
	"pairedMetric.operatingProfitPerDecision.label": "运营利润",
	"pairedMetric.operatingProfitPerDecision.unit": "每决策",
	"pairedMetric.deliveredRun.label": "货物 + 旅客交付量",
	"pairedMetric.deliveredRun.unit": "整局",
	"pairedMetric.deliveredPerDecision.label": "货物 + 旅客交付量",
	"pairedMetric.deliveredPerDecision.unit": "每决策",
	/* 配对排除原因（`PairedArmExclusionId`）—— 服务端只有一份措辞，前端按 id 翻。 */
	"paired.exclusion.no_treatment_run": "这个 seed 没有 treatment 局",
	"paired.exclusion.no_control_run": "这个 seed 没有 control 局",
	"paired.exclusion.control_run_excluded": "control 局被排除",
	"paired.exclusion.treatment_run_excluded": "treatment 局被排除",
	"paired.exclusion.pair_void_control": "这一对作废：control 局被排除",
	"paired.exclusion.pair_void_treatment": "这一对作废：treatment 局被排除",
	"paired.exclusion.intervention_not_arrived": "干预没到达（treatment 臂没有收到任何记忆）",
	"paired.exclusion.reading_not_measured": "读数没测到",
	"paired.exclusion.seed_already_paired": "这个 seed 已经有一对了（同一张地图不是两个样本）",
	"paired.exclusion.regime_mismatch": "两臂的设置不一样（脚手架 / 观测面 / 节拍 / 预算）",
	"metric.ability.deliveredPerLine.label": "货物 + 旅客交付量",
	"metric.ability.deliveredPerLine.unit": "每条线路",
	"metric.ability.operatingProfitPerLine.label": "运营利润（运货收入 − 运行成本）",
	"metric.ability.operatingProfitPerLine.unit": "每条线路",
	"metric.ability.deliveredPerVehicle.label": "货物 + 旅客交付量",
	"metric.ability.deliveredPerVehicle.unit": "每辆车",
	"metric.ability.operatingProfitPerVehicle.label": "运营利润（运货收入 − 运行成本）",
	"metric.ability.operatingProfitPerVehicle.unit": "每辆车",
	"metric.ability.stations.label": "车站数",
	"metric.ability.stations.unit": "局末",
	"metric.ability.vehicles.label": "车辆数",
	"metric.ability.vehicles.unit": "局末",
	"metric.efficiency.deliveredPerMillionTokens.label": "货物 + 旅客交付量",
	"metric.efficiency.deliveredPerMillionTokens.unit": "每百万 token",
	"metric.efficiency.tokensPerDecision.label": "token",
	"metric.efficiency.tokensPerDecision.unit": "每次决策",
	"metric.efficiency.secondsPerRun.label": "墙钟",
	"metric.efficiency.secondsPerRun.unit": "每局秒数",
	"metric.efficiency.costPerRun.label": "花费",
	"metric.efficiency.costPerRun.unit": "每局",
	"metric.stability.toolFailureRate.label": "失败的工具调用",
	"metric.stability.toolFailureRate.unit": "占全部调用的比例",
	"metric.stability.gsErrorsPerRun.label": "GS 错误",
	"metric.stability.gsErrorsPerRun.unit": "每局",

	/* ---- 判决（服务端给 id，页面按 id 翻：D104/D166）----
	 * 判决的 id 是**闭集**（src/evolution/verdict.ts）⇒ 新增一个 id 而忘了翻
	 * ⇒ 中文界面那一处会**默默回落成服务端英文** ⇒ 覆盖度由单测守。 */
	"verdict.paired.detected": "已检出",
	"verdict.paired.not_determinable": "不可判定",
	"verdict.paired.no_pairs": "没有可比的对",
	"verdict.arms.conclusive": "可判定",
	"verdict.arms.not_enough_runs": "不可判定",
	"verdict.arms.confounded": "两臂不可比",
	"verdict.arms.no_data": "还没有数据",
	"verdict.growth.rising": "在上升",
	"verdict.growth.falling": "在下降",
	"verdict.growth.not_determinable": "不可判定",

	/* ---- 读数的四态（没测到 / 失败 / 被排除 / 真实零：四种不同的形态）---- */
	"verdictState.measured": "已测到",
	"verdictState.not_measured": "没测到",
	"verdictState.failed": "失败",
	"verdictState.excluded": "被排除",

	/* ---- 具名排除原因（闭集：服务端给 id，页面按 id 翻）---- */
	/* ---- 局表里的「判决」事实（页面自己的词：按 id 翻）---- */
	"verdict.stopped_paused": "被人停掉了 —— 不可比",
	"verdict.world_frozen": "世界被冻住了 —— 不可比",
	"verdict.gs_errors": "{0} 个 GS 错误",
	"verdict.token_cap": "token 上限到了",
	"verdict.cost_cap": "花费上限到了",
	"verdict.horizon_not_reached": "没到视界",
	"exclusion.not_measured": "读数没测到",
	"exclusion.stopped_paused": "被人停掉了",
	"exclusion.world_frozen": "世界被冻住了",
	"exclusion.demo_faux": "演示局（不是真模型）",
	"exclusion.interrupted": "被中断",
	"exclusion.provider_quota_exhausted": "provider 配额用完（会恢复）",
	"exclusion.provider_failed": "provider 故障结束",
	"exclusion.token_cap": "token 上限到了",
	"exclusion.cost_cap": "花费上限到了",
	"exclusion.horizon_not_reached": "没到视界",
	"exclusion.measurement_window_never_opened": "测量窗口从未打开",
	"exclusion.cadence_not_honoured": "决策节拍没兑现",

	/* ---- 配对差的点图（图的图例与横轴）---- */
	"pairedChart.pair": "种子 {0}",
	"pairedChart.mean": "平均差",
	"pairedChart.difference": "逐对差",
	/* 配对实验的「臂」（C1：在配对实验里，臂是一等公民） */
	"arm.control": "对照臂",
	"arm.treatment": "干预臂",
	"pair.header": "第 {0} 对 · 种子 {1}",
	/* 横轴的身份（图例的 x 格在静止时写它，悬停时写这一点是谁） */
	"chart.x.runs": "局",
	"result.perGameDay": "{0} / 游戏日",
	"routeSummary.running": "条线路 · {0} 条在运行",
	"routeSummary.vehicles": "线路端点 {0} 辆车 ▸",
	"routeSummary.waiting": "{0} 等待中",
	"chart.x.pairs": "每一对",
	"chart.x.gameDay": "游戏日",
	"chart.x.turn": "轮次",
	"chart.capability.caption": "横轴：局（按开始时间） · 纵轴：{0}（{1}）",
	"chart.metric.delivered": "交付量",
	"chart.metric.operating": "运营利润",
	"chart.denom.line": "每条线",
	"chart.denom.vehicle": "每辆车",
	"chart.denom.decision": "每决策",
	"chart.series.deliveredRun": "每局交付量",
	"chart.series.cashAtEnd": "局末现金",
	"chart.series.excluded": "被排除的局",
	"pairedChart.caption": "每一个点是一对（同一张地图）：点在零线之上 = 有记忆那一臂更好（{0} {1}）",

	/* ---- 判决的「还差多少」：整句是一个**带占位符的模板**（拼出来的句子永远
	   匹配不上词条 ⇒ 永远翻不了，D166）---- */
	"verdict.need": "一共需要 {0} {1} 才能检出 +{2}% 的效应",

	/* ---- 判决的「还差多少」的单位（服务端说的：几**对**还是几**局**）---- */
	"verdictUnit.pairs": "对",
	"verdictUnit.runs": "局",

	/* ---- 下一步（P3-3）：判决为「不可判定」时，读者要知道**该做什么**。
	   每个句子都是**带占位符的模板**（拼出来的句子永远匹配不上词条 ⇒ 永远翻不了，
	   D166）；数字由服务端给，页面照抄。 ---- */
	"nextStep.collect_pairs": "再收 {0} {1}。",
	"nextStep.collect_arm_runs": "再在{0}跑 {1} {2}。",
	"nextStep.collect_runs": "再跑 {0} {1}。",
	"nextStep.retry_excluded": "重跑被配额打断的 {0} {1}（{2}）—— 它们是缺样本，不是坏样本。",
	"nextStep.resolve_confound": "两臂不可比 —— 先解决这个，再多的局也不解决问题。",
	"nextStep.design_cannot_decide": "这个轴的预登记上限就决定了它判不了 —— 再多的局也不会改变结论。",
	"nextStep.thenPairs": "重跑完还差 {0} {1}。",

	/* ---- 比较队列的格子状态（服务端闭集，页面按 id 查表；绝不显示 raw id）----
	   「配额用完」是一个**独立的格子状态**：那一格**根本没跑成** ⇒
	   它是**缺样本**，不是失败（`EXIT_RATE_LIMITED` ⇒ 2026-12-11 审计 P0-a）。 */
	"planCell.status.pending": "排队中",
	"planCell.status.running": "运行中",
	"planCell.status.done": "已完成",
	"planCell.status.failed": "失败",
	"planCell.status.skipped": "已跳过",
	"planCell.status.rate_limited": "配额用完，未跑成",
	"compare.queue.rateLimited": "{0} 格因配额用完没有跑成 —— 缺样本，不是坏样本。",
	"compare.queue.noSample": "没有样本（配额用完）",
	"nextStep.seeds": "种子 {0}",
	"nextStep.seedsJoin": "、",

	/* ---- 判决背后的具名理由 ---- */
	/* ---- lesson 分类（P2-4：动作 vs 结果；分类由服务端给，页面按 id 翻）---- */
	"lesson.kind.action.label": "动作",
	"lesson.kind.action.hint": "agent 做了什么，以及引擎随后报告了什么",
	"lesson.kind.result.label": "结果",
	"lesson.kind.result.hint": "这一局结束时的读数",
	"lesson.superseded": "已被取代",
	"lesson.evidence": "证据",
	/* 分组标题带条数 ⇒ 必须是**带占位符的模板**（D166：拼出来的整句匹配不上词条） */
	"lesson.group.action": "动作 —— agent 做了什么（{0} 条）",
	"lesson.group.result": "结果 —— 这一局结束了什么样（{0} 条）",

	/* ---- 局表摘要：token 与花费**各带自己的词**（P2-6：读者别把 token 当钱）---- */
	"run.tokens": "token",
	"run.spend": "花费",
	/* 花费未知的措辞（**按 id 翻**，不是按整串）：这句话会被**嵌进更长的句子**
	   （局表摘要：「… token · 花费 unknown (no price table)」）⇒ 整串匹配的
	   翻不到 ⇒ 真机实测中文界面漏了 English（D166 的第三种形态）。 */
	"cost.unknown": "未知（没有价目表）",
	/* 「价目表不完整」是**另一个事实**（P3-4）：操作者写了价，但没同时写 input 和
	   output ⇒ 服务端**整张表不生效**（半张表会把 output 当成免费，花费被悄悄少算）
	   ⇒ 读者必须知道缺的是哪一半，否则会去修错的东西。 */
	"cost.unknown.incomplete": "未知（价目表没有同时写 input 和 output）",
	"cost.unknown.incomplete.hint": "没有价目表：花费上限无法执行",
	"verdictReason.arms.short_arm": "有记忆那一臂的局数不够",
	"verdictReason.arms.short_control_arm": "对照那一臂的局数不够",
	/* ---- 两臂判决的**句子**（页面自己拼的框架 ⇒ 必须是模板）----
	 *
	 * 为什么在 terms.js 而不是 locales.js：locales.js 是**整串**匹配（键 = 源文），
	 * 而这些句子**带数字**（"… by £12 on average"）⇒ 整串匹配不上（D169）⇒
	 * 做成**带占位符的模板**由页面回填。
	 */
	"verdict.arms.sentence.conclusive": "{0}：有记忆的臂平均{1}{2}。",
	"verdict.arms.noData": "还没有数据。",
	"verdict.arms.withReasons": "{0}（{1}）。",
	"verdict.arms.reasonJoin": "；",
	"verdict.direction.better": "更好",
	"verdict.direction.worse": "更差",
	"verdict.direction.identical": "持平",
	"verdict.direction.none": "没有可比的差异",

	/* ---- 旋钮取值（取值本身仍是服务端的 id；这里只是显示名） ---- */
	"knob.scenario.freeform": "自由开局",
	"knob.scenario.prebuilt": "预建场景",
	"knob.memoryArm.treatment": "有记忆",
	"knob.memoryArm.control": "无记忆",
	"knob.thinkingLevel.off": "关闭",
	"knob.thinkingLevel.minimal": "最低",
	"knob.thinkingLevel.low": "低",
	"knob.thinkingLevel.medium": "中",
	"knob.thinkingLevel.high": "高",
	"knob.thinkingLevel.xhigh": "很高",
	"knob.thinkingLevel.max": "最高",
	"knob.backend.agent": "agent 后端（回退）",
	"knob.backend.harness": "harness（默认）",
};
