/* Compare page — the view logic (pure).
 *
 * 职责: 把服务端给的比较结果**画出来**：每个模型一行四轴、排除按原因计数、
 *   两个模型的配对判定、每局的下钻链接。
 * 铁律（AGENTS §5.2 / docs/DASHBOARD-CODESIGN.md §4.2）:
 *   - **页面不下判断**：四轴的数字、配对判定、排除原因全部来自服务端
 *     （scorecard.ts / bench-stats.ts / metrics.ts）。页面只决定怎么写出来。
 *   - **缺失 = "not measured"**：服务端给 null 时写 "not measured"，绝不写 0
 *     （"没测到"与"测到是 0"是两回事，D60）。
 *   - 页面**不重算**任何一个数（页面抄一份规则就会和服务端漂移）。
 * 事实来源: docs/DASHBOARD-CODESIGN.md §4.2；docs/DASHBOARD-API.md §3.9。
 */
"use strict";
(function () {
  /** The text for a reading the server did not have. */
  const NOT_MEASURED = "not measured";

  /** Format a number for humans; null/undefined → "not measured". */
  function num(value, digits) {
    if (typeof value !== "number" || !Number.isFinite(value)) return NOT_MEASURED;
    const d = typeof digits === "number" ? digits : 2;
    return value.toLocaleString("en-US", { maximumFractionDigits: d });
  }

  /** A reading with its label; `known` says whether the server had it. */
  function reading(label, value, digits) {
    const known = typeof value === "number" && Number.isFinite(value);
    return { label, text: known ? num(value, digits) : NOT_MEASURED, known };
  }

  /** A share (0..1) as a percentage. */
  function pct(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return { label: "", text: NOT_MEASURED, known: false };
    return { label: "", text: `${(value * 100).toFixed(1)}%`, known: true };
  }

  /**
   * One row per model: the four axes the scorecard computed.
   *
   * The four axes are the scorecard's (ability / efficiency / stability /
   * growth); "comparability" is how many runs actually counted.
   */
  function modelRows(payload) {
    const models = payload && Array.isArray(payload.models) ? payload.models : [];
    return models.map((m) => {
      // What "delivered" counts is the **server's** wording (it sums cargo *and*
      // passengers - OpenTTD keeps both in one per-cargo-type array). The page
      // copies it instead of writing a second label that would drift.
      const abilityMeasure = m.ability && m.ability.measure ? String(m.ability.measure) : "Delivered";
      const efficiencyMeasure = m.efficiency && m.efficiency.measure ? String(m.efficiency.measure) : abilityMeasure;
      // 口径的**措辞**归服务端；前端按 id 翻（没有译文就回落到服务端的原文）。
      const abilityMeasureText = term(`measure.${m.ability?.measureId ?? ""}`, abilityMeasure);
      const efficiencyMeasureText = term(`measure.${m.efficiency?.measureId ?? ""}`, efficiencyMeasure);
      return {
        model: String(m.model ?? "unknown"),
        requested: Array.isArray(m.requestedModels) ? m.requestedModels.join(", ") : "",
        runs: typeof m.runs === "number" ? m.runs : 0,
        excluded: typeof m.excluded === "number" ? m.excluded : 0,
        ability: [
          reading(`${abilityMeasureText} / ${unitOf("ability.deliveredPerGameDay", "game day")}`, m.ability && m.ability.mean),
          reading("Median", m.ability && m.ability.median),
          // 货运 F4（A6）：**货物与客运的拆分**（服务端口径，页面不重算）。
          // 拆分没测到时是 null ⇒ “not measured”，不是 0。
          reading("Cargo delivered", m.ability && m.ability.cargoDelivered, 1),
          reading("Passengers delivered", m.ability && m.ability.passengersDelivered, 1),
          reading("Stations", m.ability && m.ability.stations, 1),
          reading("Vehicles", m.ability && m.ability.vehicles, 1),
        ],
        efficiency: [
          reading(`${efficiencyMeasureText} / ${unitOf("efficiency.deliveredPerMillionTokens", "M tokens")}`, m.efficiency && m.efficiency.deliveredPerMillionTokens, 1),
          reading("Tokens / decision", m.efficiency && m.efficiency.tokensPerDecision, 0),
          reading("Seconds / run", m.efficiency && m.efficiency.secondsPerRun, 0),
          reading("Cost / run", m.efficiency && m.efficiency.costPerRun, 4),
        ],
        stability: [
          reading("Tool failure rate", pct(m.stability && m.stability.toolFailureRate).text, 0),
          reading("GS errors / run", m.stability && m.stability.gsErrorsPerRun, 1),
        ],
        growth: {
          label: "Growth",
          text: m.growth && m.growth.verdict ? String(m.growth.verdict) : NOT_MEASURED,
          known: Boolean(m.growth && m.growth.verdict),
        },
        // 货运 F4（A6）：拆分口径由服务端给（页面不写第二份措辞）。
        splitMeasure: term(
          `measure.${m.ability?.splitMeasureId ?? ""}`,
          m.ability && m.ability.splitMeasure ? String(m.ability.splitMeasure) : "",
        ),
        splitKnown:
          typeof (m.ability && m.ability.cargoDelivered) === "number" ||
          typeof (m.ability && m.ability.passengersDelivered) === "number",
        // 判决卡（the one card, D165–D167）：判决的词 + 四态 + 所需局数。
        // `growthMessage` 原来直接显示服务端那段**带数字的英文散文** ⇒ 中文界面漏
        // 英文（D166）⇒ 现在由卡片按 id 翻。
        growthCard:
          m.growth && m.growth.verdictCard
            ? window.UI.verdictCard(m.growth.verdictCard)
            : null,
        growthNeed:
          m.growth && m.growth.verdictCard
            ? window.UI.verdictNeedText(window.UI.verdictCard(m.growth.verdictCard))
            : "",
        // 下一步（P3-3）：服务端算好的（还差几局）⇒ 页面只翻 + 照抄数字。
        // 无下一步时**不碰** window.UI（没有要显示的东西 ⇒ 没有依赖）。
        growthNextStep:
          m.growth && m.growth.nextStep ? window.UI.nextStepText(m.growth.nextStep) : "",
        growthMessage: "",
        outcomes: outcomeRows(m),
      };
    });
  }

  /**
   * The outcome classes, with the **server's** names (B5).
   *
   * 页面不重写词表：十类成因的名字与含义由服务端给（`describeOutcome`），这里只照抄。
   * 旧记录里没有这一项（`outcomeDistribution`）时退回空数组——不是自己编一份。
   */
  /**
   * The server-owned wording, localised by id (B5); the server's text is the fallback.
   *
   * 为什么这里要**读语言计数器**（与 `common.js` 的全局 `term()` 一致）：
   * 查表层本身必须是语言的**响应式依赖** ⇒ 否则切语言后，已经算好的文案
   * 不会重算 ⇒ 页面上会留下半中半英的句子（2026-12-11 真机验收发现）。
   */
  function term(id, fallback) {
    // Read the counter ⇒ the caller re-runs when the language changes.
    const tick = window.UI && typeof window.UI.localeTick === "function" ? window.UI.localeTick() : null;
    void tick;
    return window.UI && typeof window.UI.term === "function" ? window.UI.term(id, fallback) : fallback;
  }

  /**
   * The comparison queue's cell statuses, in English.
   *
   * 为什么需要这张表（2026-12-11 审计）：`term()` 在**英文界面**下直接返回
   * fallback ⇒ fallback 必须是**可读的话** ⇒ raw id（`rate_limited`）不是
   * 读者能行动的事实，只是实现细节。
   *
   * 形状与 `terms.js` 里的中文词条一一对应（同一个 id，两种语言）。
   */
  const PLAN_CELL_STATUS_WORDS = {
    pending: "waiting",
    running: "running",
    done: "finished",
    failed: "failed",
    skipped: "skipped",
    rate_limited: "no sample (the quota ran out)",
  };

  /**
   * One cell's status, in the reader's language.
   *
   * 为什么是**渲染时**查表而不是提前算好：提前算好的文案在切语言后不会重算
   * ⇒ 页面会留下半中半英的句子。查表放在渲染路径里，语言一变就重算。
   */
  function planCellStatusText(status) {
    const id = String(status ?? "pending");
    return term(`planCell.status.${id}`, PLAN_CELL_STATUS_WORDS[id] ?? "unknown");
  }

  /**
   * A named exclusion, localized by id (2026-12-05).
   *
   * The server sends `{id, text}`; the page owns no vocabulary of its own.
   */
  function exclusionText(excluded) {
    // `null` stays `null` (not excluded); a reason is always a string.
    if (excluded === null || excluded === undefined) return null;
    if (typeof excluded === "string") return excluded;
    if (window.UI && typeof window.UI.exclusionText === "function") {
      return window.UI.exclusionText(excluded);
    }
    const id = String(excluded.id || "");
    return term(`exclusion.${id}`, String(excluded.text || id));
  }

  /** The unit of a paired metric, by its id (the server's registry owns the wording). */
  function unitOf(metricId, fallback) {
    return term(`metric.${metricId}.unit`, fallback);
  }

  function outcomeRows(m) {
    const list = m && m.stability && Array.isArray(m.stability.outcomeDistribution) ? m.stability.outcomeDistribution : [];
    return list.map((o) => {
      const code = String(o && o.code ? o.code : "");
      const label = String(o && o.label ? o.label : "");
      const hint = String(o && o.hint ? o.hint : "");
      return {
        code,
        // The server owns the wording (B5); the front end localises it **by id**
        // and falls back to the server's text when it has no translation.
        label: term(`outcome.${code}`, label),
        hint: term(`outcome.${code}.hint`, hint),
        count: typeof (o && o.count) === "number" ? o.count : 0,
      };
    });
  }

  /**
   * The **delivery split** of one model: cargo vs passengers.
   *
   * The server owns the numbers *and* the wording of what they count
   * (`splitMeasure`); the page only lays them out. A missing split is "not
   * measured", never zero.
   */
  function deliverySplit(m) {
    const ability = (m && m.ability) || {};
    return {
      measure: term(`measure.${ability.splitMeasureId ?? ""}`, ability.splitMeasure ? String(ability.splitMeasure) : ""),
      cargo: typeof ability.cargoDelivered === "number" ? ability.cargoDelivered : null,
      passengers:
        typeof ability.passengersDelivered === "number" ? ability.passengersDelivered : null,
      known:
        typeof ability.cargoDelivered === "number" ||
        typeof ability.passengersDelivered === "number",
    };
  }

  /**
   * The **normalised** readings: per line and per vehicle.
   *
   * Why they are their own table and not another column of the four axes:
   * their unit is "per line" / "per vehicle", not "per game day" — one shared
   * scale across different units is a lie (the same rule the axis charts
   * follow). The server computed the means and medians; the page only lays
   * them out.
   *
   * A run that built no line is **not comparable** on these axes (it answers a
   * different question), so it is left out there rather than counted as zero.
   * A missing reading reads "—", never 0.
   */
  function normalizedRows(payload) {
    const models = payload && Array.isArray(payload.models) ? payload.models : [];
    return models.map((m) => {
      // The normalised readings live on the **ability** axis (`m.ability.normalized`):
      // they are the ability axis' per-line / per-vehicle form, not a fifth axis.
      const n = (m && m.ability && m.ability.normalized) || {};
      /** One reading: mean + median, or "not measured". */
      const oneReading = (r) => {
        const mean = r && typeof r.mean === "number" && Number.isFinite(r.mean) ? r.mean : null;
        const median = r && typeof r.median === "number" && Number.isFinite(r.median) ? r.median : null;
        return {
          mean,
          median,
          known: mean !== null,
          text: mean === null ? "—" : mean.toFixed(1),
          // The median line is **dynamic** text, so it cannot be translated by
          // the DOM pass - the wording comes from the term table.
          medianText:
            median === null
              ? ""
              : `${term("metric.median.label", "median")} ${median.toFixed(1)}`,
        };
      };
      const lines = typeof n.lines === "number" && Number.isFinite(n.lines) ? n.lines : null;
      return {
        model: String((m && m.model) || "unknown"),
        runs: typeof (m && m.runs) === "number" ? m.runs : 0,
        // The mean of a count is fractional (7.67 lines per run) - round it:
        // "7.666666666666667" on a dashboard is noise, not information.
        lines: { known: lines !== null, text: lines === null ? "—" : lines.toFixed(1) },
        deliveredPerLine: oneReading(n.deliveredPerLine),
        operatingProfitPerLine: oneReading(n.operatingProfitPerLine),
        deliveredPerVehicle: oneReading(n.deliveredPerVehicle),
        operatingProfitPerVehicle: oneReading(n.operatingProfitPerVehicle),
        // 每决策（质量口径，D137）：分母是"模型被问了几次" ⇒ 它回答的是
        // "模型做的每一个动作值多少"⇒ 与 /日、/线、/车 是三个不同的分母。
        deliveredPerDecision: oneReading(n.deliveredPerDecision),
        operatingProfitPerDecision: oneReading(n.operatingProfitPerDecision),
      };
    });
  }

  /**
   * The **per-run** normalised readings: the same table, one row per run.
   *
   * Why the same table: a mean says "on average one line carried N"; what a
   * reader wants to check is *each* run behind it. Two modes, one table (table
   * width is a scarce resource).
   *
   * The readings come from the server's per-run rows; the page does not
   * recompute them. A run with no line (or a legacy run with no denominator)
   * reads "—" - not 0.
   */
  function normalizedRunRows(payload) {
    const runs = payload && Array.isArray(payload.runs) ? payload.runs : [];
    const oneReading = (r) => {
      const v = typeof r === "number" && Number.isFinite(r) ? r : null;
      return { mean: v, median: null, known: v !== null, text: v === null ? "—" : v.toFixed(1) };
    };
    return runs.map((run) => {
      const lines = run && typeof run.lines === "number" && Number.isFinite(run.lines) ? run.lines : null;
      return {
        id: String((run && run.id) || ""),
        model: String((run && run.model) || "unknown"),
        seed: Number((run && run.seed) || 0),
        excluded: (run && run.excluded ? exclusionText(run.excluded) : "") || null,
        lines: { known: lines !== null, text: lines === null ? "—" : String(lines) },
        deliveredPerLine: oneReading(run && run.deliveredPerLine),
        operatingProfitPerLine: oneReading(run && run.operatingProfitPerLine),
        deliveredPerVehicle: oneReading(run && run.deliveredPerVehicle),
        operatingProfitPerVehicle: oneReading(run && run.operatingProfitPerVehicle),
        deliveredPerDecision: oneReading(run && run.deliveredPerDecision),
        operatingProfitPerDecision: oneReading(run && run.operatingProfitPerDecision),
      };
    });
  }

  /**
   * The **denominator** the normalised table is shown with.
   *
   * Three denominators, three different questions (D137):
   *   - `line`     - what one line the agent built carried and earned
   *   - `vehicle`  - what one vehicle carried and earned
   *   - `decision` - what ONE ASK of the model was worth (the quality measure:
   *                  the per-day reading mixes "how much did it do" in)
   *
   * The page only picks which one to show; every number still comes from the
   * server (the page never recomputes a reading).
   */
  const DENOMINATORS = ["line", "vehicle", "decision"];

  /** The field name for a reading under a denominator ("delivered" → "deliveredPerLine"). */
  function denomField(base, denom) {
    if (denom === "vehicle") return base + "PerVehicle";
    if (denom === "decision") return base + "PerDecision";
    return base + "PerLine";
  }

  /** The heading for a denominator. */
  function denomLabel(denom) {
    if (denom === "vehicle") return "vehicle";
    if (denom === "decision") return "decision";
    return "line";
  }

  /** The runs left out, counted by reason (the server's own reasons). */
  function exclusionRows(payload) {
    const list = payload && Array.isArray(payload.exclusions) ? payload.exclusions : [];
    // The server sends `{id, reason, count}`: the page localizes by id and
    // falls back to the server's wording (the reason is a closed set).
    return list.map((e) => ({
      id: String(e.id ?? ""),
      reason: exclusionText({ id: String(e.id ?? ""), text: String(e.reason ?? "") }),
      count: Number(e.count ?? 0),
    }));
  }

  /**
   * The paired comparison of two models — **the server's verdict, verbatim**.
   *
   * The page must not turn "not determinable" into "no difference": that is a
   * different claim, and the sample size is what decides it.
   */
  function comparison(payload) {
    const c = payload && payload.comparison ? payload.comparison : null;
    if (!c) return null;
    return {
      verdict: String(c.verdict ?? "not determinable"),
      message: String(c.message ?? ""),
      pairs: Array.isArray(c.pairs) ? c.pairs.length : 0,
      known: c.verdict === "a_higher" || c.verdict === "b_higher",
      modelA: String(c.modelA ?? ""),
      modelB: String(c.modelB ?? ""),
      meanDiff: typeof c.meanDiff === "number" ? c.meanDiff : null,
      ci: Array.isArray(c.diffCi95) ? c.diffCi95 : null,
    };
  }

  /**
   * The paired verdict **per axis** (Issue #87).
   *
   * Every verdict is the server's, verbatim. The page must not turn "not
   * determinable" into "no difference", and it must not recompute an
   * interval - it only lays the rows out.
   */
  function comparisonRows(payload) {
    const list = payload && Array.isArray(payload.comparisons) ? payload.comparisons : [];
    return list.map((c) => {
      /**
       * Which model came out better - **the server's answer**, never guessed
       * here. The verdict word is a direction ("a_higher" = A's number is the
       * bigger one) and on the efficiency axis the bigger number is the worse
       * one, so the page must not read the direction as a quality judgement.
       */
      const betterModel = typeof c.betterModel === "string" ? c.betterModel : null;
      const betterWhen = c.betterWhen === "higher" || c.betterWhen === "lower" ? c.betterWhen : null;
      // The metric's wording belongs to the server's registry (PAIRED_METRICS);
      // the front end localises it **by the metric's id** and falls back to the
      // server's text.
      const metricId = String(c.metricId ?? "");
      const label = term(`metric.${metricId}.label`, String(c.label ?? ""));
      const unit = term(`metric.${metricId}.unit`, String(c.unit ?? ""));
      return {
        axis: String(c.axisLabel ?? ""),
        what: unit ? `${label} (${unit})` : label,
        verdict: String(c.verdict ?? "not determinable"),
        message: String(c.message ?? ""),
        pairs: Array.isArray(c.pairs) ? c.pairs.length : 0,
        known: c.verdict === "a_higher" || c.verdict === "b_higher",
        meanDiff: typeof c.meanDiff === "number" ? c.meanDiff : null,
        ci: Array.isArray(c.diffCi95) ? c.diffCi95 : null,
        betterModel: betterModel,
        betterWhen: betterWhen,
        /**
         * The wording of the "Better" cell, decided here (one place) from the
         * server's fields: a named model, or "no quality" for a metric that
         * carries no better/worse, or the server's own "not determinable".
         */
        better: betterText({ betterModel: betterModel, betterWhen: betterWhen }),
      };
    });
  }

  /**
   * The "Better" cell of one axis row.
   *
   * Three cases, all decided by the server's fields:
   *   - the server named a model ⇒ "<model> (<higher|lower> is better)";
   *   - the metric carries no quality ⇒ "no quality";
   *   - the metric has a quality direction but the verdict did not decide ⇒
   *     "not determinable" (the server's own word).
   *
   * The page renders this string as it is - it does not decide anything.
   */
  function betterText(row) {
    const r = row || {};
    if (typeof r.betterModel === "string" && r.betterModel) {
      return `${r.betterModel} (${r.betterWhen} is better)`;
    }
    if (r.betterWhen === "higher" || r.betterWhen === "lower") return "not determinable";
    return "no quality";
  }

  /**
   * The four axes as four small charts - one per axis, because the axes have
   * different units and a single shared scale would be a lie.
   *
   * 铁律：
   *   - **每个数字都来自服务端**（scorecard 的四轴）⇒ 这里只做**布局**（条长），
   *     不重算任何统计量；
   *   - **“没测到”不是 0**：没有读数的模型在图上是一个**空槽**（虚线轮廓），
   *     不是一条长度为 0 的实心条 —— 那样画等于把“没测到”说成“测到是 0”（D60）。
   */
  function axisCharts(payload) {
    const models = payload && Array.isArray(payload.models) ? payload.models : [];
    /**
     * One axis: the readings the server gave, plus the bar geometry.
     *
     * **刻度语义**（`scale`）—— 决定「满格代表什么」：
     *   - `relative`：**这一轴里最好的那个**（跨模型比较；成绩、效率）。
     *   - `absolute`：**这个量自己的上限**（失败率是 0–100% 的比率 ⇒ 满格 = 100%）。
     *     用轴内最大值画比率 ⇒ **只有一个模型时任何非零值都是满格** ⇒ 真机截图里
     *     「工具失败率 14.3%」画成满格 ⇒ 读者会读成 100%（2026-12-09）。
     *   - `none`：**没有条**（成长是判决，不是量；`falling` 画成 2% 长的条等于
     *     把「在下降」说成「几乎为零」）。
     */
    function axis(key, title, pick, scale) {
      const bars = models.map((m) => {
        const r = pick(m) || {};
        const value = typeof r.value === "number" && Number.isFinite(r.value) ? r.value : null;
        return {
          model: String(m.model ?? "unknown"),
          label: String(r.label ?? ""),
          text: r.text ?? NOT_MEASURED,
          value,
          known: value !== null,
          // **判决不是量**：成长轴的读数是 rising/falling ⇒ 它没有长度，
          // 只有一个**形态**（徽章）。画成条 ⇒ 「在下降」会变成 2% 长的一小条
          // ⇒ 读起来像「几乎为零」（2026-12-09 真实数据截图）。
          kind: "bar",
          verdictId: null,
        };
      });
      // 相对刻度：这一轴里最大的已知值（0 ⇒ 全部为空槽）。
      const max = bars.reduce((acc, b) => (b.known && b.value > acc ? b.value : acc), 0);
      for (const b of bars) {
        if (b.verdictId) {
          // A verdict row shows a **badge**, not a bar.
          b.kind = "verdict";
          b.width = 0;
          continue;
        }
        if (!b.known || scale === "none") {
          b.width = 0;
          continue;
        }
        if (scale === "absolute") {
          // 比率的刻度就是它自己（0–1 ⇒ 0–100%）。
          b.width = Math.max(0, Math.min(100, Math.round(b.value * 1000) / 10));
          continue;
        }
        // 条长是**相对这一轴最大值**的百分比（布局，不是判断）。
        b.width = max > 0 ? Math.max(2, Math.round((b.value / max) * 100)) : 0;
      }
      return { key, title, bars, max, scale: scale || "relative" };
    }
    const m0 = models[0] || {};
    const abilityMeasure = m0.ability && m0.ability.measure ? String(m0.ability.measure) : "Delivered";
    return [
      axis("ability", "Result", (m) => ({
        label: `${term(`measure.${m.ability?.measureId ?? ""}`, (m.ability && m.ability.measure) || abilityMeasure)} / ${unitOf("ability.deliveredPerGameDay", "game day")}`,
        value: m.ability && m.ability.mean,
        text: num(m.ability && m.ability.mean, 2),
      })),
      axis("efficiency", "Efficiency", (m) => ({
        label: `${term(`measure.${m.efficiency?.measureId ?? ""}`, (m.efficiency && m.efficiency.measure) || abilityMeasure)} / ${unitOf("efficiency.deliveredPerMillionTokens", "M tokens")}`,
        value: m.efficiency && m.efficiency.deliveredPerMillionTokens,
        text: num(m.efficiency && m.efficiency.deliveredPerMillionTokens, 0),
      })),
      axis(
        "stability",
        "Reliability",
        (m) => ({
          label: "Tool failure rate",
          value: m.stability && m.stability.toolFailureRate,
          text: pct(m.stability && m.stability.toolFailureRate).text,
        }),
        // A rate has its own scale (0–100%): shorter is better, and the bar
        // says how much of the possible failure it is.
        "absolute",
      ),
      axis(
        "growth",
        "Growth",
        (m) => {
          const verdict = m.growth && m.growth.verdict ? String(m.growth.verdict) : null;
          return {
            label: "Growth",
            // The verdict has no magnitude: only "rising" or "falling" are
            // quantities here, and they are not comparable numbers.
            value: verdict === "rising" || verdict === "falling" ? 1 : null,
            text: verdict ?? NOT_MEASURED,
            verdictId: verdict,
          };
        },
        // A **verdict**, not a quantity ⇒ no bar (a falling verdict drawn as a
        // 2%-long bar would say "almost nothing").
        "none",
      ),
    ];
  }

  /**
   * The ledger collisions the server reported (Issue #58).
   *
   * 同一秒 + 同 seed 的两局曾经拿到同一个 session id ⇒ 账本只留一行 ⇒ 另一行
   * **静默消失**。现在服务端把这次丢失报出来，页面**必须说出来** ——
   * 样本悄悄变少是基准最容易骗人的方式之一。
   */
  function collisionRows(payload) {
    const list = payload && Array.isArray(payload.collisions) ? payload.collisions : [];
    return list.map((c) => ({
      id: String(c.id ?? ""),
      dropped: typeof c.dropped === "number" ? c.dropped : 0,
    }));
  }

  /**
   * Did the compared runs answer the same question?
   *
   * Returns null when they did (or when there is nothing to compare), and
   * `{scaffold, payloadShape}` (the distinct hashes) when they did not.
   * The page discloses; it does not exclude or judge - that is the server's
   * and the reviewer's call (2026-11-01 assessment of the fingerprint scope).
   */
  function surfaceDiff(payload) {
    const s = payload && payload.surface;
    if (!s || s.differs !== true) return null;
    const scaffold = Array.isArray(s.scaffoldHashes) ? s.scaffoldHashes : [];
    const observation = Array.isArray(s.observationShapeHashes) ? s.observationShapeHashes : [];
    const policies = Array.isArray(s.observationPolicies) ? s.observationPolicies : [];
    const payloadShape = Array.isArray(s.payloadShapeHashes) ? s.payloadShapeHashes : [];
    const parts = [];
    if (scaffold.length) parts.push(`scaffold: ${scaffold.join(", ")}`);
    // The observation surface's **shape** is the cross-seed stable fingerprint:
    // it says whether the runs saw the same set of world facts.
    parts.push(
      observation.length
        ? `observation surface: ${observation.join(", ")}`
        : "the observation surface was not recorded for these runs",
    );
    // Which slice of the world was exposed (all towns, or only the biggest?).
    if (policies.length) parts.push(`observation policy: ${policies.join(", ")}`);
    // The advice must name **what** differs: a different scaffold, a different
    // observation surface and a different slice of the world are different
    // problems.
    const what =
      scaffold.length > 1 && observation.length > 1
        ? "Treat the comparison as across two scaffolds and two observation surfaces."
        : scaffold.length > 1
          ? "Treat the comparison as across two scaffolds."
          : "Treat the comparison as across two observation surfaces.";
    return {
      scaffold,
      observation,
      policies,
      payloadShape,
      text:
        "These runs did not all answer the same question (" +
        parts.join("; ") +
        "). " +
        what,
    };
  }

  /** The runs (the drill-down list). */
  function runRows(payload) {
    const runs = payload && Array.isArray(payload.runs) ? payload.runs : [];
    // **每日交付列的条形**：这一列是**同一批局**的 `deliveredPerGameDay`
    // ⇒ 列内可比 ⇒ 一条条（否则读者要自己比十几个数字，2026-12-09 用户审计）。
    let max = 0;
    for (const r of runs) {
      const n = Number(r && r.deliveredPerGameDay);
      if (typeof r?.deliveredPerGameDay === "number" && Number.isFinite(n) && n > max) max = n;
    }
    return runs.map((r) => {
      const perDay = typeof r.deliveredPerGameDay === "number" ? r.deliveredPerGameDay : null;
        // A non-zero single run or excluded run must not stretch a misleading 100% bar;
        // real zeros still return nonZero: false so empty-track contracts stay intact.
        const eligible = !r.excluded && runs.filter((x) => !x.excluded).length >= 2;
        const showBar = perDay !== null && (perDay === 0 || eligible);
        return {
        id: String(r.id ?? ""),
        model: String(r.model ?? ""),
        seed: Number(r.seed ?? 0),
        backend: r.backend ? String(r.backend) : "",
        excluded: r.excluded ? exclusionText(r.excluded) || "" : "",
        perDay,
        perDayBar:
          !showBar
            ? null
            : { value: perDay, ratio: max > 0 ? perDay / max : 0, nonZero: perDay !== 0 },
        perDayBarPct: !showBar || max <= 0 ? 0 : (perDay / max) * 100,
        perDayBarFillClass: perDay === null || perDay === 0 ? "bar-fill is-zero" : "bar-fill",
        perDayBarTitle:
          perDay === null
            ? ""
            : `${perDay.toFixed(2)} — ${term("chart.bar.deliveredPerDay", "delivered per game day (scaled within this column)")}`,
        costKnown: r.costKnown === true,
        link: `/sessions?run=${encodeURIComponent(String(r.id ?? ""))}`,
      };
    });
  }

  /** The models the page may pick from (the server's list, never invented). */
  /**
   * The groups of runs that answered the same question.
   *
   * The page only draws what the server sent: the group's id, the fingerprints
   * that define it and how many runs it holds. "not recorded" stays visible —
   * a run from before the fingerprints existed must not look like a run with an
   * empty fingerprint.
   */
  function questionGroups(payload) {
    const groups = payload && Array.isArray(payload.groups) ? payload.groups : [];
    const selectedId = payload && payload.selectedGroupId ? String(payload.selectedGroupId) : "";
    return groups.map((g) => ({
      id: String(g.id ?? ""),
      selected: String(g.id ?? "") === selectedId,
      runs: Number(g.runs ?? 0),
      models: Array.isArray(g.models) ? g.models.map((m) => String(m)) : [],
      scaffoldHash: g.scaffoldHash ? String(g.scaffoldHash) : "",
      observationShapeHash: g.observationShapeHash ? String(g.observationShapeHash) : "",
      observationPolicy: g.observationPolicy ? String(g.observationPolicy) : "",
    }));
  }

  /**
   * The runs that are in another group and therefore in none of the numbers.
   *
   * A silently shrinking sample is how a benchmark starts to lie, so the count
   * is disclosed instead of dropped.
   */
  function outsideGroupCount(payload) {
    const n = payload && typeof payload.runsOutsideGroup === "number" ? payload.runsOutsideGroup : 0;
    return n > 0 ? n : 0;
  }

  function modelNames(payload) {
    const models = payload && Array.isArray(payload.models) ? payload.models : [];
    return models.map((m) => String(m.model ?? "")).filter((m) => m !== "");
  }

  /* ------------------------------------------------------------------
   * The comparison plan (Issue #48)
   * ------------------------------------------------------------------
   * The page draws the plan the **server** computed: how many runs, which
   * models and seeds, the caps, and whether the spend is measurable. It never
   * estimates a run itself (a page-side estimate would drift from the one the
   * server would make) and it never predicts a score (that is History's job).
   */

  /** The plan's summary rows (run count, caps, cost). */
  function planSummary(plan) {
    if (!plan) return [];
    const rows = [];
    rows.push({ label: "Runs", text: num(plan.runCount, 0), known: true });
    rows.push({
      label: "Game days",
      text: plan.gameDays === null || plan.gameDays === undefined ? "no horizon" : num(plan.gameDays, 0),
      known: plan.gameDays !== null && plan.gameDays !== undefined,
    });
    rows.push({
      label: "Token cap",
      text: plan.tokenLimit === null || plan.tokenLimit === undefined ? "no cap" : num(plan.tokenLimit, 0),
      known: plan.tokenLimit !== null && plan.tokenLimit !== undefined,
    });
    rows.push({
      label: "Cost cap",
      text: plan.costLimit === null || plan.costLimit === undefined ? "no cap" : num(plan.costLimit, 2),
      known: plan.costLimit !== null && plan.costLimit !== undefined,
    });
    // "Partly known" is not a number: the server says whether the **whole**
    // plan's spend is measurable.
    rows.push({
      label: "Cost",
      text: plan.costKnown === true ? "measurable" : NOT_MEASURED,
      known: plan.costKnown === true,
    });
    rows.push({ label: "Backend", text: plan.backend ? String(plan.backend) : "—", known: !!plan.backend });
    rows.push({ label: "Thinking level", text: plan.thinkingLevel ? String(plan.thinkingLevel) : "—", known: !!plan.thinkingLevel });
    rows.push({ label: "Tool budget", text: num(plan.toolBudget, 0), known: typeof plan.toolBudget === "number" });
    // The decision budget and the cadence are part of the promise: the cells
    // must decide the same number of times and on the same game days, otherwise
    // they are not the experiment the plan described (D152/D137).
    rows.push({
      label: "Decision budget",
      text: num(plan.decisionBudget, 0),
      known: typeof plan.decisionBudget === "number",
    });
    rows.push({
      label: "Decision cadence (game days)",
      text: typeof plan.cadenceDays === "number" ? num(plan.cadenceDays, 0) : "—",
      known: typeof plan.cadenceDays === "number",
    });
    rows.push({ label: "Memory arm", text: plan.memoryArm ? String(plan.memoryArm) : "—", known: !!plan.memoryArm });
    return rows;
  }

  /** The cells of the plan (one row per run the plan starts). */
  function planCells(plan) {
    const cells = plan && Array.isArray(plan.cells) ? plan.cells : [];
    return cells.map((c) => ({
      model: String(c.model ?? ""),
      seed: Number(c.seed ?? 0),
      costKnown: !!(c.facts && c.facts.costKnown === true),
    }));
  }

  /** The plan's problems (the server's own wording: code + message + hint). */
  function planProblems(payload) {
    const problems = payload && Array.isArray(payload.problems) ? payload.problems : [];
    return problems.map((p) => ({
      code: String(p.code ?? ""),
      message: String(p.message ?? ""),
      hint: String(p.hint ?? ""),
    }));
  }

  /** The queue's state (which cell runs, what failed). */
  function planQueueState(state) {
    if (!state) return { status: "idle", text: "", cells: [] };
    const cells = Array.isArray(state.cells) ? state.cells : [];
    return {
      status: String(state.status ?? "idle"),
      text: `${state.completed ?? 0}/${state.total ?? 0} cells`,
      failed: Number(state.failed ?? 0),
      // Cells that never ran because the provider's quota ran out. They are
      // **missing samples**, not failures: the page has to say so, or the plan
      // looks finished while a cell was never measured.
      rateLimited: Number(state.rateLimited ?? 0),
      current: state.current ? `${state.current.model} (seed ${state.current.seed})` : "",
      cells: cells.map((c) => ({
        model: String(c.model ?? ""),
        seed: Number(c.seed ?? 0),
        status: String(c.status ?? "pending"),
        // The status is a **closed set from the server** ⇒ the page looks it up
        // by id. It must never show the raw id: "rate_limited" is a fact about
        // the run, not something a reader can act on.
        error: String(c.error ?? ""),
      })),
    };
  }

  /**
   * The component's model: the same pure functions, bound to `this.payload`.
   *
   * 为什么要有它（2026-11-17）：其它三个页面（evolution/live/providers）都用
   * "组件展开 view model" 的写法 ⇒ **模板里用到的方法一定在组件作用域里**。
   * Compare 页原来是**手写转发** ⇒ 模板加了新方法而组件忘了加 ⇒
   * 真实浏览器里表达式求值失败，而 view module 的单测**全绿**
   * （单测直接调 `window.CompareView.xxx`，绕过了组件这一层）。
   *
   * ⇒ 统一成展开写法：模板要什么方法，先在这里有。
   */
  function create() {
    return {
      /** The server's answer (the whole payload). */
      payload: null,

      /* --------------------------- the payload --------------------------- */
      questionGroups() {
        return questionGroups(this.payload);
      },
      outsideGroupCount() {
        return outsideGroupCount(this.payload);
      },
      // 读一次 localeTick：切语言时 Alpine 会重新算这些属性 ⇒
      // **服务端词汇（结局类、度量口径）按 id 翻的那一层也跟着重算**。
      modelRows() {
        void this.localeTick;
        return modelRows(this.payload);
      },
      normalizedRows() {
        void this.localeTick;
        return normalizedRows(this.payload);
      },
      normalizedRunRows() {
        void this.localeTick;
        return normalizedRunRows(this.payload);
      },
      /** The denominators the normalised table can be shown with. */
      normalizedDenominators() {
        return DENOMINATORS;
      },
      /** The field name for a reading under the chosen denominator. */
      denomField(base) {
        return denomField(base, this.normalizedDenom);
      },
      /** The heading for the chosen denominator. */
      denomLabel() {
        return denomLabel(this.normalizedDenom);
      },
      exclusionRows() {
        return exclusionRows(this.payload);
      },
      comparison() {
        void this.localeTick;
        return comparison(this.payload);
      },
      comparisonRows() {
        void this.localeTick;
        return comparisonRows(this.payload);
      },
      runRows() {
        return runRows(this.payload);
      },
      /** Elevate Plan a comparison when fewer than 2 comparable models exist (#130). */
      planIsPrimary() {
        const rows = this.modelRows();
        const comparableModels = rows.filter((m) => m.runs > 0).length;
        return comparableModels < 2;
      },
      modelNames() {
        return modelNames(this.payload);
      },
      axisCharts() {
        return axisCharts(this.payload);
      },
      surfaceDiff() {
        return surfaceDiff(this.payload);
      },
      collisionRows() {
        return collisionRows(this.payload);
      },
    };
  }

  window.CompareView = {
    create,
    planSummary,
    planCells,
    planProblems,
    planQueueState,
    planCellStatusText,
    modelRows,
    normalizedRows,
    normalizedRunRows,
    DENOMINATORS,
    denomField,
    denomLabel,
    deliverySplit,
    exclusionRows,
    comparison,
    comparisonRows,
    betterText,
    runRows,
    modelNames,
    questionGroups,
    outsideGroupCount,
    axisCharts,
    collisionRows,
    surfaceDiff,
    reading,
    num,
    NOT_MEASURED,
  };
})();
