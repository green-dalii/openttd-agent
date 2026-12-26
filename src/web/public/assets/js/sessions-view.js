/* Sessions page — Alpine view model.
 *
 * 职责: 把"历史局浏览/回放/对比"的**状态推导**集中为纯函数
 *   （`window.SessionsView.create(seed)`），返回给 Alpine 模板直接消费。
 *   模板只做展示，所有判断（哪些运行可见、成功率怎么算、Δ 的方向、
 *   哪些 token 分片要画）都在这里，因而可以在 node:vm 里完整单测。
 *
 * 为什么这样切分（docs/FRONTEND.md §3.4 阶段 4）:
 *   迁移到 Alpine 的风险不是"指令写错"，而是**把已有业务规则弄丢**。
 *   把规则留在可测的纯函数里，页面模板退化为声明式渲染，规则就不会悄悄消失。
 *
 * 事实来源: docs/DASHBOARD-UI.md §5.3、docs/DASHBOARD-API.md §2.5/§3.3、
 *   docs/STARTUP-AND-LIFECYCLE.md §5（interrupted 的语义）。
 * 禁止: 在此写 DOM 操作或 Alpine 指令（模板在 HTML 里）；不发请求。
 */
"use strict";
(function () {
  const U = window.UI;

  /** Cost cell: "unknown" when the model had no price table. */
  function costText(meta, usage) {
    // The flag lives next to the number (meta.totals.usage.costKnown); older
    // sessions only had it in the full telemetry snapshot.
    const known =
      usage && usage.costKnown !== undefined
        ? usage.costKnown
        : meta && meta.telemetry && meta.telemetry.brain
          ? meta.telemetry.brain.costKnown
          : undefined;
    // Which gap it is (P3-4): "no price" and "a price that does not cover
    // both charged kinds" are two different things to fix.
    const reason =
      (usage && usage.costUnknownReason) ||
      (meta && meta.telemetry && meta.telemetry.brain && meta.telemetry.brain.costUnknownReason) ||
      null;
    return U.fmtCostKnown(usage && usage.costTotal, known, reason);
  }

  /** A Δ is only meaningful when both sides measured a price. */
  function costDelta(ma, mb, ua, ub) {
    if (ua && ua.costKnown === false) return null;
    if (ub && ub.costKnown === false) return null;
    if (ma?.telemetry?.brain?.costKnown === false) return null;
    if (mb?.telemetry?.brain?.costKnown === false) return null;
    const a = ua && ua.costTotal;
    const b = ub && ub.costTotal;
    return Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
  }

  /** One manifest field, or undefined when the run did not record one. */
  function manifestField(meta, key) {
    const m = meta && meta.manifest;
    return m ? m[key] : undefined;
  }

  /** Hashes are 16 hex chars; show the first 8 and keep "not measured" distinct. */
  function shortHash(v) {
    if (v === null || v === undefined || v === "") return "not measured";
    return String(v).slice(0, 8);
  }


  /** Token donut: fixed order + colour so two runs are visually comparable. */
  const TOKEN_SLICES = [
    { label: "Input", key: "input", color: "#5aa9ff" },
    { label: "Output", key: "output", color: "#3fb950" },
    { label: "Reasoning", key: "reasoning", color: "#a371f7" },
    { label: "Cache read", key: "cacheRead", color: "#39c5cf" },
    { label: "Cache write", key: "cacheWrite", color: "#d8a13b" },
  ];

  /** Status badge metadata; see docs/STARTUP-AND-LIFECYCLE.md §5. */
  const STATUS_INFO = {
    running: { cls: "live", title: "Currently running" },
    completed: { cls: "ok", title: "Finished normally" },
    aborted: { cls: "warn", title: "Stopped by the user" },
    error: { cls: "bad", title: "Ended with an error" },
    interrupted: {
      cls: "bad",
      title:
        "The process stopped without shutting down cleanly (crash, kill -9, or power loss), " +
        "so the run has no final result. Anything recorded before that point is still intact.",
    },
  };

  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  /**
   * The arm's order inside a pair: the **control** first, then the treatment.
   *
   * Why: the pair is a comparison; the reader should meet the baseline before
   * the thing it is compared against (and the runner runs the control first
   * anyway — the treatment arm gets its dose from the previous run).
   */
  const armRank = (meta) => {
    const arm = (meta || {}).arm;
    if (arm === "control") return 0;
    if (arm === "treatment") return 1;
    return 2;
  };
  const usageOf = (meta) => ((meta || {}).totals || {}).usage || {};
  const outcomeOf = (meta) => (meta || {}).outcome || {};

  /**
   * 一行局在**列表里**就该回答的问题（2026-09-25 用户："/sessions 页面显示统计信息过少，
   * 缺少关键信息，也缺少该 session 的存档文件位置显示"）。
   *
   * 第一性原理：左侧列表是**索引**，它的职责是让你**不用逐个点开**就能判断"哪一局值得看"。
   * 原先只有钱/车/站/决策/token，而决定一局**能不能进比较**的三件事都不在列表里：
   *   ① 交付量（本项目的主结果）；② 窗口长度（不同窗口的局不可比，G7）；
   *   ③ 这局**是不是有效样本**（被暂停结束 / 世界冻住 —— W1/W2 的事实）。
   * ③ 最关键：一条"不该参与平均"的局，在列表里长得和好局一模一样。
   *
   * 纯函数（无 IO、可单测）：返回 `{k, v, tone}` 列表，tone ∈ ok|warn|bad|dim。
   */
  /**
   * 训练面板（P0-3）：一屏回答「变强了吗 / 为什么这局不算」。
   *
   * 输入是 `/api/metrics` 的行（服务端已用 `metricExclusion` 标好排除原因——
   * 规则的单一写者在 `src/evolution/metrics.ts`，本函数只做编排与计数）。
   * 口径（D61）：`deliveredRun` 缺失是 null，不是 0；可比局 < 2 时结论是
   * 「样本不足，不可判定」，**不画趋势**。
   */
  function trainingSeries(metrics) {
    const rows = (Array.isArray(metrics) ? metrics : [])
      .filter((m) => m && typeof m === "object")
      .slice()
      .sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0));
    const runs = rows.map((m, i) => {
      const d = m.deliveredRun;
      const deliveredRun = typeof d === "number" && Number.isFinite(d) ? d : null;
      const excluded = m.excluded === undefined ? "not marked" : U.exclusionText(m.excluded);
      return {
        key: String(m.id ?? i),
        // The seed is what the chart's x axis names the run by (see
        // `common.js::runLabels`) - the id's tail says nothing to a reader.
        seed: typeof m.seed === "number" && Number.isFinite(m.seed) ? m.seed : null,
        order: i + 1,
        scenario: typeof m.scenario === "string" && m.scenario ? m.scenario : "freeform",
        deliveredRun,
        comparable: excluded === null,
        reason: excluded,
      };
    });
    const counts = {};
    for (const r of runs) if (r.reason !== null) counts[r.reason] = (counts[r.reason] || 0) + 1;
    const comparable = runs.filter((r) => r.comparable);
    const measured = comparable.filter((r) => r.deliveredRun !== null);
    const verdict = measured.length < 2
      ? `not determinable - ${measured.length} comparable run${measured.length === 1 ? "" : "s"} with a measured outcome (need >= 2)`
      : `shown across ${measured.length} comparable runs`;
    return {
      runs,
      summary: {
        total: runs.length,
        comparable: comparable.length,
        excludedCounts: counts,
      },
      verdict,
    };
  }

  /**
   * 训练图的数据（**不是 SVG 字符串**）。
   *
   * 为什么不再是手写 SVG（2026-12-05，DASHBOARD-VISUALIZATION-PLAN B3/B4）：
   *   ① 全站两套图表实现 ⇒ 两套样式、两套交互、**两套读数**；
   *   ② 手写的那套**没有刻度、没有标签、没有 hover 读数**；
   *   ③ 更糟：它的折线**跨过被排除的局连线** ⇒ 视觉上暗示了不存在的连续性
   *      （被排除的那局在图上是个洞，折线却从它上面穿过去）。
   *   ⇒ 现在交给 uPlot：**null 就是断点** ⇒ 折线在排除局处**断开**（事实如此），
   *     排除局画成**只有点、不连线**的第二个序列。
   *
   * 名字**不在这里**：纯函数不翻词（本地化是页面的事）⇒ 返回**键**，由组件配名字。
   */
  function trainingChartData(series) {
    const runs = series && Array.isArray(series.runs) ? series.runs : [];
    const labels = U.runLabels(runs);
    const comparable = [];
    const excluded = [];
    for (const r of runs) {
      const value = r && r.deliveredRun !== null && r.deliveredRun !== undefined ? Number(r.deliveredRun) : null;
      const has = value !== null && Number.isFinite(value);
      comparable.push(r && r.comparable ? (has ? value : null) : null);
      excluded.push(r && r.comparable ? null : has ? value : null);
    }
    return { labels: labels, comparable: comparable, excluded: excluded };
  }

  /**
   * Did a declared spend cap end this run? (P4)
   *
   * Mirrors run-budget.ts's predicate for the browser: a cap only names the
   * reason when the reading reached it, and a cost cap needs a price table.
   */
  function capVerdict(session) {
    const lim = (session && session.manifest) || {};
    const u = (session && session.totals && session.totals.usage) || {};
    if (typeof lim.tokenLimit === "number" && typeof u.totalTokens === "number" && u.totalTokens >= lim.tokenLimit) {
      return { id: "verdict.token_cap", text: "token cap reached" };
    }
    if (
      typeof lim.costLimit === "number" &&
      u.costKnown !== false &&
      typeof u.costTotal === "number" &&
      u.costTotal >= lim.costLimit
    ) {
      return { id: "verdict.cost_cap", text: "cost cap reached" };
    }
    return null;
  }

  function runFacts(session) {
    const row = session || {};
    const o = row.outcome || {};
    const out = [];
    const int = (v) => (v === null || v === undefined || v === "" ? "—" : U.fmtInt(v));

    // ⓪ B5：**具名**结果类（服务端判定，页面照拄）。列表里的第一颗珠子就是
    //    “这局是哪一类”——十类里最可行动的一类（refused）以前根本看不见。
    if (o.class) {
      const cls = String(o.class);
      const tone =
        cls === "delivered"
          ? "ok"
          : cls === "paused_by_agent" || cls === "world_frozen"
            ? "bad"
            : cls === "unknown"
              ? "dim"
              : "warn";
      // The outcome class is the **server's** wording (B5); the front end
      // localises it by the class id and falls back to the server's text.
      const label = window.UI && typeof window.UI.term === "function"
        ? window.UI.term(`outcome.${cls}`, String(o.label || cls))
        : String(o.label || cls);
      const hint = window.UI && typeof window.UI.term === "function"
        ? window.UI.term(`outcome.${cls}.hint`, String(o.hint || ""))
        : String(o.hint || "");
      out.push({ k: "outcome", v: label, tone, title: hint });
    }

    // ① 交付量（本项目的主结果；跨季度积分的 deliveredRun 才是可比的量）
    if (o.deliveredRun !== undefined && o.deliveredRun !== null) {
      out.push({
        k: "delivered",
        v: int(o.deliveredRun) + (o.deliveredRunComplete === true ? " ✓" : o.deliveredRunComplete === false ? " (not settled)" : ""),
        tone: o.deliveredRun > 0 ? "ok" : "dim",
      });
    } else {
      out.push({ k: "delivered", v: "—", tone: "dim" });
    }

    // ② 窗口：不可比的局必须在这里就看得出来
    if (o.simulatedDays !== undefined && o.simulatedDays !== null) {
      out.push({
        k: "window",
        v: int(o.simulatedDays) + "d" + (o.horizonDays ? "/" + int(o.horizonDays) : ""),
        tone: o.reachedHorizon === false ? "warn" : "dim",
      });
    }

    // ③ 有效性标记：不该进平均的局，在列表里就要看得见（W1/W2 的事实）
    if (o.blockedByPause === true) {
      out.push({ k: "verdict", v: U.term("verdict.stopped_paused", "stopped (paused) — exclude"), tone: "bad" });
    } else if (o.worldFrozen === true) {
      out.push({ k: "verdict", v: U.term("verdict.world_frozen", "world frozen — exclude"), tone: "bad" });
    } else if (o.gsErrors !== undefined && o.gsErrors !== null && o.gsErrors > 0) {
      out.push({ k: "verdict", v: U.term("verdict.gs_errors", "{0} GS errors").replace("{0}", int(o.gsErrors)), tone: "warn" });
    } else if (o.reachedHorizon === false) {
      const cap = capVerdict(session);
      out.push({
        k: "verdict",
        v: cap ? U.term(cap.id, cap.text) : U.term("verdict.horizon_not_reached", "horizon not reached"),
        tone: "warn",
      });
    }

    // ④ 存档位置：服务器已经把 savegame 挂在每个列表项上（serve.ts），
    //    原先只有详情面板显示它 —— 于是"这局能不能接着玩"要点开才知道。
    const sg = row.savegame;
    if (sg && typeof sg === "object") {
      out.push({
        k: "save",
        v: sg.exists ? shortPath(sg.path) : "not written yet",
        tone: "dim",
        title: sg.exists ? String(sg.path || "") : "the run saves when it ends (or from the live page's controls)",
      });
    }
    return out;
  }

  /**
   * Build the Sessions view model.
   *
   * `seed` carries the already-loaded data so the model stays a pure projection:
   *   { sessions, data, compareData, onlyDone }
   * Fetching lives in the page script (Alpine component's `init`).
   */
  function create(seed) {
    const s = seed || {};
    return {
      /* ------------------------------ state ------------------------------ */
      sessions: s.sessions || [],
      metrics: s.metrics || [],
      /** 账本丢行报告（Issue #58）：`[{id, dropped}]`，由 `/api/evolution` 给出。 */
      collisions: s.collisions || [],
      data: s.data || null,
      compareData: s.compareData || null,
      compareWith: s.compareWith || null,
      /** Sub-view tab on History (#130): default to single-run Replay. */
      historyTab: "runs",
      /** Optional search text inside Agent steps (#130). */
      stepSearch: "",
      onlyDone: Boolean(s.onlyDone),
      stepFilter: "all",
      stepRaw: false,
      /** The groups the server sent (B6): [{ key, count, sessions }]. */
      groups: s.groups || [],
      /** The selected group key ("" = all groups). */
      groupKey: s.groupKey || "",

      /* ---------------------------- derivation ---------------------------- */
      visible() {
        const base = this.onlyDone
          ? this.sessions.filter((x) => x.status === "completed")
          : this.sessions;
        const key = this.groupKey;
        if (!key) return base;
        // The group's membership comes from the server (the ledger's own fields);
        // the page only filters by the ids it was given.
        const group = (this.groups || []).find((g) => g && g.key === key);
        if (!group) return [];
        const ids = new Set(Array.isArray(group.sessions) ? group.sessions : []);
        return base.filter((x) => ids.has(x.id));
      },

      /**
       * The runs, grouped by **pair** (the experiment's structure).
       *
       * 为什么（2026-12-04 真机，DASHBOARD-VISUALIZATION-PLAN C1/C3）：局表原来按
       * **时间倒序**排 ⇒ 一对的两个臂（对照 / 有记忆）**散在列表各处** ⇒ 读者分不清
       * 哪一行是哪一臂 ⇒ 「配对实验」在页面上根本看不见。⇒ 现在：**同一对的两个臂
       * 相邻**，对照在前；不属于任何一对的局排在最后（它们各自的时间顺序不变）。
       *
       * 「一对」的身份由**服务端**给（`s.pair` = 那一对目录；**不是种子** ——
       * 同一张地图可以被重跑成另一对）。
       */
      sessionGroups() {
        void this.localeTick;
        const groups = new Map();
        for (const run of this.visible()) {
          const pair = run.pair || null;
          const key = pair ? String(pair.id) : "";
          if (!groups.has(key)) groups.set(key, { key: key || "__unpaired__", pair: pair, runs: [] });
          groups.get(key).runs.push(run);
        }
        const out = [...groups.values()];
        out.sort((a, b) => {
          if (a.pair && b.pair) return a.pair.index - b.pair.index;
          if (a.pair) return -1;
          if (b.pair) return 1;
          return 0;
        });
        for (const g of out) {
          if (!g.pair) continue; // the unpaired runs keep their time order
          g.runs.sort((a, b) => armRank(a) - armRank(b) || (num(b.startedAt) - num(a.startedAt)));
        }
        return out;
      },

      /**
       * The runs in **pair order** (the two arms of a pair next to each other),
       * each one flagged when it starts a pair.
       *
       * 为什么是**扁平**的一条列表：页面的静态守卫要求每个 `x-for` 模板**恰好一个
       * 根元素**（alpine-templates.test.ts）⇒ 「一组的标题 + 组的若干行」不能是
       * 一个模板的两个根 ⇒ 标题行改成**该组第一行里的一个元素**（`pairHead`）。
       */
      orderedRuns() {
        void this.localeTick;
        const out = [];
        for (const g of this.sessionGroups()) {
          g.runs.forEach((run, i) => {
            out.push({ ...run, pairHead: Boolean(g.pair) && i === 0 });
          });
        }
        return out;
      },

      /**
       * The run's **arm**, as a badge (the arm is a first-class citizen in a
       * paired experiment: without it the reader cannot tell the control run
       * from the treated one).
       */
      armOf(run) {
        void this.localeTick;
        const arm = run && run.arm ? String(run.arm) : "";
        if (arm !== "control" && arm !== "treatment") return null;
        const label = U.term(`arm.${arm}`, arm === "control" ? "control" : "treatment");
        return { label: label, cls: arm === "control" ? "" : "ok", arm: arm };
      },

      /** The pair's header (which pair this block of runs is). */
      pairHeader(pair) {
        void this.localeTick;
        if (!pair) return "";
        return U.term("pair.header", "pair {0} (seed {1})")
          .replace("{0}", String(pair.index))
          .replace("{1}", String(pair.seed));
      },

      /**
       * Header totals. `successRate` is `null` (not 0) when nothing completed —
       * "nothing finished" and "everything failed" are different facts.
       */
      totals() {
        const all = this.sessions;
        const done = all.filter((x) => x.status === "completed");
        const built = done.filter((x) => outcomeOf(x).constructionDone === true);
        return {
          count: all.length,
          done: done.length,
          successRate: done.length ? built.length / done.length : null,
          tokens: all.reduce((a, x) => a + num(usageOf(x).totalTokens), 0),
          // Sum only runs that actually had a price table; if any run is
          // unpriced the total is not a measurement, so the header says so
          // instead of printing a partial sum as "$0" (P4's cost-honesty rule).
          cost: all
            .filter((x) => usageOf(x).costKnown !== false)
            .reduce((a, x) => a + num(usageOf(x).costTotal), 0),
          costKnown: all.length > 0 && all.every((x) => usageOf(x).costKnown !== false),
        };
      },

      statusInfo(status) {
        return STATUS_INFO[status] || { cls: "warn", title: "" };
      },

      isBuilt(session) {
        return outcomeOf(session).constructionDone === true;
      },

      isIncomplete(session) {
        // Unknown (field absent) is NOT a failure.
        return outcomeOf(session).constructionDone === false;
      },

      /** Token composition for the donut; empty slices are dropped. */
      tokenSlices() {
        const u = usageOf(this.data && this.data.meta);
        return TOKEN_SLICES
          .map((t) => ({ label: t.label, value: num(u[t.key]), color: t.color }))
          .filter((t) => t.value > 0);
      },

      /** Normalized segments for the compact horizontal token stacked bar (#128). */
      tokenBarSegments() {
        const slices = this.tokenSlices();
        const total = slices.reduce((sum, slice) => sum + slice.value, 0);
        if (total <= 0) return [];
        return slices.map((slice) => ({
          label: slice.label,
          value: slice.value,
          color: slice.color,
          pct: Math.max(1, (slice.value / total) * 100),
          pctText: `${Math.round((slice.value / total) * 100)}%`,
          text: U.fmtTok(slice.value),
        }));
      },

      /**
       * Comparison table rows. `delta` is right-hand run minus left-hand run, so
       * a positive Δ on Cash is an improvement while a positive Δ on cost or
       * failures is a regression. Non-numeric rows have `delta: null`.
       */
      compareRows() {
        const ma = (this.data && this.data.meta) || {};
        const mb = (this.compareData && this.compareData.meta) || {};
        const ta = ma.totals || {}, tb = mb.totals || {};
        const ua = ta.usage || {}, ub = tb.usage || {};
        const oa = outcomeOf(ma), ob = outcomeOf(mb);
        const dur = (m) => (m && m.endedAt ? m.endedAt - m.startedAt : undefined);
        const delta = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? b - a : null);

        const rows = [
          ["Result", oa.constructionDone === true ? "built" : oa.constructionDone === false ? "incomplete" : "—",
            ob.constructionDone === true ? "built" : ob.constructionDone === false ? "incomplete" : "—", null],
          ["Cash", U.fmtMoney(oa.money), U.fmtMoney(ob.money), delta(num(oa.money), num(ob.money))],
          ["Vehicles", U.fmtInt(oa.vehicles), U.fmtInt(ob.vehicles), delta(num(oa.vehicles), num(ob.vehicles))],
          ["Stations", U.fmtInt(oa.stations), U.fmtInt(ob.stations), delta(num(oa.stations), num(ob.stations))],
          ["Decisions", U.fmtInt(ta.decisions), U.fmtInt(tb.decisions), delta(num(ta.decisions), num(tb.decisions))],
          ["Tool calls", U.fmtInt(ta.toolCalls), U.fmtInt(tb.toolCalls), delta(num(ta.toolCalls), num(tb.toolCalls))],
          ["Tool failures", U.fmtInt(ta.toolFailures), U.fmtInt(tb.toolFailures),
            delta(num(ta.toolFailures), num(tb.toolFailures))],
          ["Tokens", U.fmtTok(ua.totalTokens), U.fmtTok(ub.totalTokens), delta(num(ua.totalTokens), num(ub.totalTokens))],
          ["Cost", costText(ma, ua), costText(mb, ub), costDelta(ma, mb, ua, ub)],
          ["Duration",
            Number.isFinite(dur(ma)) ? U.fmtDuration(dur(ma)) : "—",
            Number.isFinite(dur(mb)) ? U.fmtDuration(dur(mb)) : "—",
            delta(dur(ma), dur(mb))],
          ["Mode", ma.mode, mb.mode, null],
          ["Model", (ma.llm && ma.llm.model) || "—", (mb.llm && mb.llm.model) || "—", null],
          // D6c: comparability. Two runs are only comparable if the runtime, the
          // scaffold and (when measured) the payload agree - putting these rows
          // next to "Model" is what lets a human check it instead of trusting it.
          ["Backend", manifestField(ma, "backend") ?? "—", manifestField(mb, "backend") ?? "—", null],
          ["Scaffold", shortHash(manifestField(ma, "scaffoldHash")), shortHash(manifestField(mb, "scaffoldHash")), null],
          ["Payload", shortHash(manifestField(ma, "payloadHash")), shortHash(manifestField(mb, "payloadHash")), null],
          [
            "Observation",
            shortHash(manifestField(ma, "observationShapeHash")),
            shortHash(manifestField(mb, "observationShapeHash")),
            null,
          ],
        ];
        return rows.map(([key, a, b, d]) => ({ key, a, b, delta: d }));
      },

      /** Filtered agent steps (LLM / tools / failures / search). */
      steps() {
        const all = ((this.data && this.data.telemetry) || {}).steps || [];
        const f = this.stepFilter;
        let out = all;
        if (f === "message") out = all.filter((x) => x.kind === "message");
        else if (f === "tool") out = all.filter((x) => x.kind === "tool");
        else if (f === "failed") out = all.filter((x) => x.kind === "tool" && x.ok === false);
        const q = String(this.stepSearch || "").trim().toLowerCase();
        if (!q) return out;
        return out.filter((x) => {
          const hay = `${x.turn ?? ""} ${x.tool || ""} ${x.model || ""} ${x.summary || ""} ${x.text || ""}`.toLowerCase();
          return hay.includes(q);
        });
      },

      /** Group filtered steps by turn (newest turn first) so long runs stay scannable (#128). */
      stepGroups() {
        const map = new Map();
        for (const step of this.steps()) {
          const turn = Number.isFinite(Number(step.turn)) ? Number(step.turn) : 0;
          let g = map.get(turn);
          if (!g) {
            g = { turn, count: 0, failures: 0, tokens: 0, durationMs: 0, steps: [] };
            map.set(turn, g);
          }
          g.count += 1;
          if (step.kind === "tool" && step.ok === false) g.failures += 1;
          if (step.usage && Number.isFinite(Number(step.usage.totalTokens))) g.tokens += Number(step.usage.totalTokens);
          if (Number.isFinite(Number(step.durationMs))) g.durationMs += Number(step.durationMs);
          g.steps.push(step);
        }
        return [...map.values()]
          .sort((a, b) => b.turn - a.turn)
          .map((g, i) => ({ ...g, isLatest: i === 0 }));
      },

      /* ------------------------------ actions ------------------------------ */
      toggleOnlyDone(value) {
        this.onlyDone = Boolean(value);
        U.setPref("sessions.onlyDone", this.onlyDone);
      },

      /**
       * 顶部结论 KPI（审计 A9/A10）：先给结论，再给证据。
       *
       * 为什么只统计**可比**的局：账本里的 `excluded` 是服务端给的排除原因
       * （暂停、世界冻结、没到视界、没测到）。把被排除的局算进中位数，等于
       * 让"被中断的局"参与"这一版好不好"的判断。
       *
       * 三条口径纪律：
       *   ① 一个读数都没有 ⇒ `not measured`，不是 0；
       *   ② 中位数用**比值**（交付/游戏日、token/决策）而不是总和，样本长度不同；
       *   ③ 花费只要有任一局没有价目表 ⇒ `unknown`（部分和不是测量）。
       */
      conclusionKpis() {
        const rows = (Array.isArray(this.metrics) ? this.metrics : []).filter((m) => m && typeof m === "object");
        const comparable = rows.filter((m) => m.excluded === null);
        const median = (xs) => {
          if (!xs.length) return null;
          const sorted = xs.slice().sort((a, b) => a - b);
          const mid = sorted.length >> 1;
          return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
        };
        const perDay = comparable
          .filter((m) => Number.isFinite(m.deliveredRun) && Number(m.simulatedDays) > 0)
          .map((m) => Number(m.deliveredRun) / Number(m.simulatedDays));
        const tokensPerDecision = comparable
          .filter((m) => Number(m.decisions) > 0 && Number.isFinite(Number(m.totalTokens)))
          .map((m) => Number(m.totalTokens) / Number(m.decisions));
        const spendKnown = comparable.length ? comparable.every((m) => m.costKnown !== false) : null;
        const spend = comparable
          .filter((m) => m.costKnown !== false)
          .reduce((a, m) => a + (Number(m.costTotal) || 0), 0);
        const pd = median(perDay);
        const tpd = median(tokensPerDecision);
        return [
          {
            k: "Comparable runs",
            v: U.fmtInt(comparable.length),
            hint: `${rows.length} archived · ${rows.length - comparable.length} excluded`,
          },
          {
            k: "Delivered / game day",
            v: pd === null ? "not measured" : pd.toFixed(2),
            hint: `${perDay.length} comparable run(s) with both readings`,
          },
          {
            k: "Tokens / decision",
            v: tpd === null ? "not measured" : U.fmtInt(Math.round(tpd)),
            hint: `${tokensPerDecision.length} comparable run(s) with both readings`,
          },
          {
            k: "Spend",
            v: spendKnown === null ? "not measured" : U.fmtCostKnown(spend, spendKnown),
            hint:
              spendKnown === false
                ? "at least one run had no price table"
                : `${comparable.length} comparable run(s)`,
          },
        ];
      },

      /**
       * 账本里因 session id 撞号被丢掉的行（Issue #58）。
       *
       * 为什么 History 要显示：顶部 KPI 的"可比局数"就是**去重之后**的样本，
       * 页面如果说"3 局"而账本里有 6 行，读者会以为另外 3 行被静默丢了——
       * 它们确实被丢了，只是必须说出来（沉默缩小样本是基准最会骗人的方式）。
       */
      ledgerCollisions() {
        const list = Array.isArray(this.collisions) ? this.collisions : [];
        return list
          .filter((c) => c && Number(c.dropped) > 0)
          .map((c) => ({ id: String(c.id || ""), dropped: Number(c.dropped) }));
      },

      /**
       * 一条阶段性总结（2026-12-13）。
       *
       * 服务端给的那句话**带数字** ⇒ 中文界面翻不了（每分钟都不一样）⇒
       * 服务端同时给了**分开的计数**（`summary`）⇒ 页面按模板拼自己的句子
       * （数字还是服务端的）。旧记录没有 `summary` ⇒ 回落服务端那句（缺记录
       * 就还是缺记录，不是 0）。
       */
      checkpointText(c) {
        const sum = c && c.summary;
        if (!sum) return (c && c.note) || "";
        return U.term(
          "checkpoint.summary",
          "{0}: {1} decisions, {2} tool calls ({3} failed, {4} refused), {5} events, {6} tokens",
        )
          .replace("{0}", String(c.gameDate ?? ""))
          .replace("{1}", U.fmtInt(sum.decisions))
          .replace("{2}", U.fmtInt(sum.toolCalls))
          .replace("{3}", U.fmtInt(sum.toolFailures))
          .replace("{4}", U.fmtInt(sum.budgetBlocks))
          .replace("{5}", U.fmtInt(sum.events))
          .replace("{6}", U.fmtTok(sum.tokens));
      },

      /** 一句话说明被丢掉的行（空串 = 没有丢行）。 */
      collisionNote() {
        const list = this.ledgerCollisions();
        if (!list.length) return "";
        const dropped = list.reduce((a, c) => a + c.dropped, 0);
        // **带数字的句子也要翻**（2026-12-13 真机：中文界面里这句话是英文）。
        const ids = list.map((c) => c.id).join(", ");
        return U.term(
          dropped === 1 ? "sessions.collision.note.one" : "sessions.collision.note.many",
          dropped === 1
            ? "{0} ledger row dropped as duplicate session ids ({1}) — it is not part of any number above."
            : "{0} ledger rows dropped as duplicate session ids ({1}) — they are not part of any number above.",
        )
          .replace("{0}", String(dropped))
          .replace("{1}", ids);
      },

      /**
       * 训练图是否**贴底全 0**（审计 A11）。
       *
       * 一张 900×300 的空图 + 一条 0 线传达 0 字节信息，还会让人以为"图坏了"。
       * 全 0 时页面应给一句陈述句（几局、都没交付），而不是画图。
       * 注意：**"没测到"不是全 0**（`deliveredRun === null`），所以只有确实测到 0 才算。
       */
      /**
       * Too few comparable runs to talk about a trend.
       *
       * 背景（2026-12-12 Dashboard 审计）：图上**画出**了一个点（单点时也画），
       * 但一个点**不是趋势** ⇒ 读者会以为「这一局之后变好了/变差了」⇒
       * 而口径（D61）说：可比局 < 2 时**不可判定** ⇒ 页面必须**说出来**。
       *
       * 与 `trainingFlat` 的区别：那是「全都测到 0」（一个发现），
       * 这里是「**样本太少**」（一个限制）—— 两句都要说，且不能互相替代。
       */
      trainingTooFewToTrend() {
        const series = this.trainingSeries(this.metrics);
        const comparable = series.runs.filter((r) => r.comparable).length;
        // 一个点不是趋势（规则只有一份：`common.js::tooFewToTrend`）。
        return series.runs.length > 0 && U.tooFewToTrend(comparable);
      },

      trainingFlat() {
        const series = this.trainingSeries(this.metrics);
        const vals = series.runs.map((r) => r.deliveredRun).filter((v) => v !== null);
        return series.runs.length > 0 && vals.length > 0 && vals.every((v) => v === 0);
      },

      /**
       * 选中局的**结论头**（审计 A10：先结论，再证据）。
       *
       * 用户点开一局，第一眼要回答"这局怎么样"，而不是先读 25 行 manifest。
       * 结论头只放**读数**，不重算服务端的判断：
       *   - 交付与游戏日来自账本（与 History 顶部 KPI 同源）；
       *   - 结局类来自账本的 `outcomeClass`（B5 闭集）；
       *   - 现金/车队/token/失败来自这一局的 meta。
       * 账本没有这一局（例如演示局或旧局）时，交付与游戏日写 `not measured`。
       */
      conclusionHead() {
        const meta = (this.data && this.data.meta) || null;
        if (!meta) return null;
        const id = meta.id || this.selected || null;
        const row = id
          ? (Array.isArray(this.metrics) ? this.metrics : []).find((m) => m && m.id === id) || null
          : null;
        // 账本行属于**同一局**才算数。2026-10-31 之前的账本会因 session id 撞号
        // "同 id 取最新"，于是同一个 id 可能指向另一个模型/另一个 seed 的局
        // （真机实测：列表里 £60.39k，结论头却显示 £160.33k）。宁可写 not measured，
        // 也不能把别人那局的交付量说成这一局的。
        const rowSeed = row && Number(row.seed);
        const metaSeed = Number(meta.seed);
        const mismatched =
          Boolean(row) &&
          Number.isFinite(rowSeed) &&
          Number.isFinite(metaSeed) &&
          rowSeed > 0 &&
          metaSeed > 0 &&
          rowSeed !== metaSeed;
        const ledgerRow = mismatched ? null : row;
        const delivered = ledgerRow && Number.isFinite(ledgerRow.deliveredRun) ? Number(ledgerRow.deliveredRun) : null;
        const opPerDay = ledgerRow && Number.isFinite(ledgerRow.operatingProfitPerDay) ? Number(ledgerRow.operatingProfitPerDay) : null;
        const days = ledgerRow && Number.isFinite(ledgerRow.simulatedDays) ? Number(ledgerRow.simulatedDays) : null;
        const rate = delivered !== null && days !== null && days > 0 ? delivered / days : null;
        const totals = meta.totals || {};
        const usage = totals.usage || {};
        const outcome = meta.outcome || {};
        // **这一局没有账本行**（它没跑完一个可比的窗口：被停了、被 provider 切断了、
        // 或者它是一局演示）⇒ 面板上的读数全是「未测到」⇒ 必须**说清楚为什么**，
        // 否则读者会以为 Dashboard 坏了（六块「—」看着像故障，不像事实）。
        const noLedgerRow = !mismatched && !ledgerRow;
        return {
          badge: mismatched ? null : id ? this.outcomeBadge({ id }) : null,
          note: mismatched
            ? "This run's ledger row has a colliding session id and belongs to another run, so its delivered reading is not shown as this run's."
            : noLedgerRow
              ? "This run has no ledger row: it never finished a comparable window, so there is nothing to replay — the readings below are 'not measured', not zero."
              : "",
          tiles: [
            {
              k: "Operating / day",
              v: opPerDay === null ? "not measured" : `${U.fmtMoney(opPerDay)}/d`,
              hint: "primary economic axis",
            },
            {
              k: "Delivered",
              v: delivered === null ? "not measured" : U.fmtInt(delivered),
              hint: rate === null ? "cargo + passengers in window" : `${rate.toFixed(2)} / game day`,
            },
            {
              k: "Game days",
              v: days === null ? "not measured" : U.fmtInt(days),
              hint: "",
            },
            { k: "Cash", v: U.fmtMoney(outcome.money), hint: "" },
            {
              k: "Fleet",
              v: U.fmtInt(outcome.vehicles),
              // 没有读数时不说「— 个车站」（破折号套破折号）⇒ 只说单位。
              hint:
                outcome.vehicles === null || outcome.vehicles === undefined
                  ? "no fleet reading"
                  : `${U.fmtInt(outcome.stations)} stations`,
            },
            {
              k: "Tokens",
              v: U.fmtTok(usage.totalTokens),
              hint: U.fmtCostKnown(usage.costTotal, usage.costKnown),
            },
            {
              k: "Tool failures",
              v: U.fmtInt(totals.toolFailures),
              hint: `${U.fmtInt(totals.toolCalls)} calls`,
            },
          ],
        };
      },

      /** 结论头的瓦片（**永远返回数组**：`x-for` 会独立求值，D45）。 */
      conclusionTiles() {
        const head = this.conclusionHead();
        return head && Array.isArray(head.tiles) ? head.tiles : [];
      },

      /** 结论头的诚实提示（账本行撞号、属于别的局时说明原因；空串 = 无需说明）。 */
      conclusionNote() {
        const head = this.conclusionHead();
        return head && typeof head.note === "string" ? head.note : "";
      },

      /** 结论头的结局徽标；账本没有这一局时返回 null（模板用 `x-if` 判断）。 */
      conclusionBadge() {
        const head = this.conclusionHead();
        return head ? head.badge : null;
      },

      /**
       * 列表里的结果徽标：结局词表来自**账本的 `outcomeClass`**（B5 的闭集），
       * 页面只决定颜色，不解释、不改写（服务端才是唯一文案来源）。
       */
      outcomeBadge(session) {
        // 读一次 localeTick：切语言时重算（否则徽标停在旧语言）。
        void this.localeTick;
        const id = session && session.id;
        if (!id) return null;
        const row = (Array.isArray(this.metrics) ? this.metrics : []).find((m) => m && m.id === id);
        const cls = row && typeof row.outcomeClass === "string" ? row.outcomeClass : "";
        if (!cls) return null;
        // The label is the server's vocabulary, localized **by id** (B5): the
        // Chinese interface must not show a raw class id.
        // The fallback is the **server's** wording (the ledger row carries the
        // class's own sentence), not the raw id: the English interface must not
        // show a code (`provider_failed`).
        const own = session && session.outcome ? session.outcome : null;
        const fallback = String((row && row.outcomeLabel) || (own && own.label) || cls);
        const label = U.term(`outcome.${cls}`, fallback);
        // The tone says what the class means for the run:
        //   - broken (the provider cut the run short) ⇒ bad;
        //   - a legitimate end by design (the action budget) ⇒ dim;
        //   - the run produced something ⇒ ok; unknown ⇒ dim.
        const bad = cls === "refused" || cls === "world_frozen" || cls === "provider_failed";
        const ok = cls === "delivered";
        const dim = cls === "unknown" || cls === "action_budget_spent";
        return { label, tone: bad ? "bad" : ok ? "ok" : dim ? "dim" : "warn" };
      },

      /** Clean 3-line summary metrics for the compact left-hand run card (#130). */
      cardMetrics(session) {
        const item = session || {};
        const o = item.outcome || {};
        const row = (Array.isArray(this.metrics) ? this.metrics : []).find((m) => m && m.id === item.id) || null;
        const deliv = o.deliveredRun !== undefined && o.deliveredRun !== null
          ? U.fmtInt(o.deliveredRun)
          : row && Number.isFinite(row.deliveredRun)
            ? U.fmtInt(row.deliveredRun)
            : "—";
        const op = row && Number.isFinite(row.operatingProfitPerDay)
          ? `${U.fmtMoney(row.operatingProfitPerDay)}/d`
          : "—";
        const cash = o.money !== undefined && o.money !== null ? U.fmtMoney(o.money) : "—";
        return { delivered: deliv, operating: op, cash };
      },

      /** 训练面板（委托给模块级纯函数）。 */
      trainingSeries(metrics) {
        return trainingSeries(metrics);
      },
      /**
       * The training chart as **chart data** (the page draws it with uPlot).
       *
       * The names are localized here (the pure function only knows the keys).
       */
      trainingChart() {
        void this.localeTick;
        const d = trainingChartData(this.trainingSeries(this.metrics));
        // 可比局不到 2 个时连可比序列也只画点：一条线在图上就是趋势的暗示，
        // 而 verdict 已经说了不可判定（2026-12-22 审计截图：两点连成下行线）。
        const measuredComparable = d.comparable.filter((v) => v !== null && v !== undefined).length;
        return {
          labels: d.labels,
          series: [
            {
              name: U.term("chart.series.deliveredRun", "delivered per run"),
              data: d.comparable,
              color: "#f2a93b",
              ...(measuredComparable < 2 ? { dots: true } : {}),
            },
            // The excluded runs: **dots only, grey** (no line, never the green
            // "good" colour) ⇒ they cannot be read as part of the trend.
            { name: U.term("chart.series.excluded", "excluded runs"), data: d.excluded, dots: true, muted: true, color: "#7b8b98" },
          ],
        };
      },
      /** 列表项的索引事实（委托给模块级纯函数，见上方 runFacts）。 */
      runFacts(session) {
        return runFacts(session);
      },

      /** Human-readable Δ cell; `null` means "not comparable". */
      deltaText(d) {
        if (d === null || !Number.isFinite(d)) return "—";
        const rounded = Math.abs(d) >= 1000 ? U.fmtInt(Math.round(d)) : String(Math.round(d * 1000) / 1000);
        return (d > 0 ? "+" : "") + rounded;
      },

      deltaClass(d) {
        if (d === null || !Number.isFinite(d) || d === 0) return "dim";
        return d > 0 ? "pos" : "neg";
      },
    };
  }

  /** 存档路径太长，列表里只给尾巴（完整路径在 title 里，且详情面板有 copy）。 */
  function shortPath(p) {
    const s = String(p || "");
    const parts = s.split("/");
    return parts.length <= 2 ? s : "…/" + parts.slice(-2).join("/");
  }

  /** The text for a reading the server did not have (never 0). */
  const NOT_MEASURED = "not measured";

  /** A number that may be missing: missing → "not measured", never 0. */
  function maybeNum(v) {
    return typeof v === "number" && Number.isFinite(v) ? U.fmtInt(v) : NOT_MEASURED;
  }

  /**
   * A hash, shown short (8 characters) and copyable in full.
   *
   * 为什么只显示 8 位：16 位的哈希在表格里会换行；完整值在 title 里，复制的是**完整值**
   * （短哈希无法用来判定两次运行是不是同一件事）。
   */
  function hashText(value) {
    const s = value === null || value === undefined ? "" : String(value);
    if (!s) return { text: NOT_MEASURED, copy: "", short: false };
    return { text: s.length > 8 ? s.slice(0, 8) + "…" : s, copy: s, short: s.length > 8 };
  }

  /**
   * The run's manifest — "what this run actually was" (B6).
   *
   * 这三组回答了"两局能不能比"：**同一个世界**（seed + gameVersion）、
   * **同一副脚手架**（scaffoldHash / payloadShapeHash）、**有没有被闸住**
   * （tokenLimit / costLimit）。
   *
   * 铁律: 缺读数写 `not measured`（不是 0）；`servedModel` 与请求的模型不同就**标出来**
   * （网关替身会让两者不同，而那一行的"模型"到底是谁，是比较的前提）。
   */
  function manifestRows(session) {
    const row = session || {};
    const m = row.manifest || {};
    const requested = m.model || (row.llm && row.llm.model) || "";
    const served = m.servedModel || "";
    const substituted = Boolean(served && requested && served !== requested);
    const out = [];
    const push = (k, v, extra) => out.push(Object.assign({ k, v }, extra || {}));

    push("Seed", row.seed === null || row.seed === undefined ? NOT_MEASURED : String(row.seed));
    push("Game version", row.gameVersion ? String(row.gameVersion) : NOT_MEASURED, {
      title: "the same seed on another OpenTTD build is another world",
    });
    push("Model (requested)", requested || NOT_MEASURED);
    push("Model (served)", served || NOT_MEASURED, {
      tone: substituted ? "warn" : "",
      title: substituted ? `the provider answered with "${served}" instead of "${requested}"` : "",
    });
    push("API", m.api || NOT_MEASURED);
    push("Context window", maybeNum(m.contextWindow));
    push("Price table", m.costKnown === false ? "none (cost not measured)" : m.costKnown === true ? "known" : NOT_MEASURED);
    push("Backend", m.backend || NOT_MEASURED);
    push("Thinking level", m.thinkingLevel || NOT_MEASURED);
    push("Tool budget", maybeNum(m.toolBudget));
    const scaffold = hashText(m.scaffoldHash);
    push("Scaffold hash", scaffold.text, { copy: scaffold.copy, title: scaffold.copy ? `full: ${scaffold.copy}` : "" });
    const payload = hashText(m.payloadHash);
    push("Payload hash", payload.text, { copy: payload.copy, title: payload.copy ? `full: ${payload.copy}` : "" });
    const shape = hashText(m.payloadShapeHash);
    push("Payload shape", shape.text, {
      copy: shape.copy,
      title: shape.copy ? `the real request, numbers normalised (it contains the world, so it differs per seed) — full: ${shape.copy}` : "",
    });
    // The observation surface's **shape**: cross-seed stable, so it is the
    // fingerprint that can say "these two runs saw the same world facts".
    const obs = hashText(m.observationShapeHash);
    push("Observation surface", obs.text, {
      copy: obs.copy,
      title: obs.copy ? `the structure of the world facts the model saw — full: ${obs.copy}` : "",
    });
    // Which slice of the world the GS exposed (all towns, or only the biggest?).
    push("Observation policy", m.observationPolicy || NOT_MEASURED);
    push("Payload requests", maybeNum(m.payloadCount));
    push("Token cap", m.tokenLimit === null || m.tokenLimit === undefined ? "none" : maybeNum(m.tokenLimit));
    push("Cost cap", m.costLimit === null || m.costLimit === undefined ? "none" : maybeNum(m.costLimit));
    return out;
  }

  /**
   * The manifest's identity, as list chips (B6).
   *
   * 列表是**索引**：一局“是哪一局”得在那里就看得见。模型名是最重要的一个
   * （网关替身时标出来），其余（seed/backend）已经在列表行里。
   */
  function manifestChips(session) {
    const row = session || {};
    const m = row.manifest || {};
    const out = [];
    const requested = m.model || (row.llm && row.llm.model) || "";
    const served = m.servedModel || "";
    if (served) {
      const substituted = Boolean(requested && served !== requested);
      out.push({
        k: "model",
        v: substituted ? `${served} (not ${requested})` : served,
        tone: substituted ? "warn" : "dim",
        title: substituted ? `the provider answered with "${served}" instead of "${requested}"` : "",
      });
    }
    if (m.backend) out.push({ k: "backend", v: String(m.backend), tone: "dim" });
    const shape = hashText(m.scaffoldHash);
    if (shape.copy) out.push({ k: "scaffold", v: shape.text, tone: "dim", title: `full: ${shape.copy}` });
    return out;
  }

  window.SessionsView = {
    create: create,
    TOKEN_SLICES: TOKEN_SLICES,
    STATUS_INFO: STATUS_INFO,
    shortPath: shortPath,
    runFacts: runFacts,
    manifestRows: manifestRows,
    manifestChips: manifestChips,
    trainingSeries: trainingSeries,
    trainingChartData: trainingChartData,
  };
})();
