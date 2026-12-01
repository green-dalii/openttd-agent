/**
 * Evolution page view model — pure derivations for the cross-game memory view.
 *
 * 职责: 把 `/api/evolution` 的响应变成可直接渲染的行/卡片。**只做展示**。
 * 事实来源: SPEC §6.1 #4、§5.2 #3、§5.3；docs/DASHBOARD-API.md §3.5。
 * 禁止:
 *   - 在此重新实现**规则**（promotion 门槛、"样本是否足够"）。那些判定由服务端
 *     (`src/evolution/web-view.ts`) 给出；浏览器重算会出现两份实现并漂移
 *     （MEMORY.md C1：`toWireSnapshot` 有两份，主模式现金曲线空了一整版）。
 *   - 在此发 HTTP 请求（见 evolution.js）。
 *   - 对"记忆有没有用"下**超出证据**的结论：样本不足时只能明说不足（SPEC §5.3）。
 */

window.EvolutionView = (function () {
  const U = window.UI;

  /** Metrics are the only place the two-arm experiment is legible. */
  function create() {
    return {
      /** Raw API payload: { metrics, lessons, strategies, arms }. */
      data: null,
      loading: true,
      error: null,
      busy: null,

      /* ------------------------------ helpers ------------------------------ */
      // All three guard for a non-array field: this data crosses the wire, and a
      // malformed payload must degrade to an empty list, never a thrown render.
      metrics() {
        const v = this.data && this.data.metrics;
        return Array.isArray(v) ? v : [];
      },
      lessons() {
        const v = this.data && this.data.lessons;
        return Array.isArray(v) ? v : [];
      },
      strategies() {
        const v = this.data && this.data.strategies;
        return Array.isArray(v) ? v : [];
      },
      arms() {
        const v = this.data && this.data.arms;
        return v && typeof v === "object" ? v : null;
      },

      /* --------------------- ① is the memory working? ---------------------- */
      /**
       * The two arms of the SPEC §5.2 #3 experiment.
       *
       * `conclusive` comes from the server (it owns the MIN_LESSON_SAMPLE rule).
       * This only formats — and when it is not conclusive it says what is missing
       * rather than showing a difference nobody should believe yet.
       */
      armCards() {
        const a = this.arms();
        if (!a) return [];
        const card = (label, arm, hint) => ({
          label,
          runs: U.fmtInt(arm && arm.count),
          money: arm && arm.meanMoney !== null ? U.fmtMoney(arm.meanMoney) : "—",
          tokens: arm && arm.meanTokens !== null ? U.fmtTok(arm.meanTokens) : "—",
          built: arm && arm.builtRate !== null ? U.fmtPct(arm.builtRate, 0) : "—",
          hint,
        });
        return [
          card("With lessons", a.withLessons, "memory injected this game"),
          card("Without lessons", a.withoutLessons, "the control arm"),
        ];
      },

      /** The honest headline: a verdict only when the sample supports one. */
      verdictText() {
        const a = this.arms();
        if (!a) return "No data yet.";
        if (!a.conclusive) return a.note || "Not enough runs to compare yet.";
        const d = a.moneyDelta;
        const dir = d === null ? "no measurable" : d > 0 ? "better" : d < 0 ? "worse" : "identical";
        const amount = d === null ? "" : ` by ${U.fmtMoney(Math.abs(d))}`;
        return `Conclusive: runs with lessons ended ${dir}${amount} on average.`;
      },
      verdictOk() {
        const a = this.arms();
        return Boolean(a && a.conclusive);
      },

      /* --------------------------- ② across games -------------------------- */
      /** Newest first: the most recent game is what you came to read. */
      gameRows() {
        return this.metrics()
          .slice()
          .sort((x, y) => (y.startedAt || 0) - (x.startedAt || 0))
          .map((m) => {
            const mem = m.memory || {};
            return {
              id: m.id,
              seed: String(m.seed),
              status: m.status,
              llm: m.llmKind === "real" ? "real" : m.llmKind || "—",
              money: U.fmtMoney(m.money),
              // 运营利润/日 = **晋升闸的度量**（策略质量）；缺读数是 "—"，不是 £0
              // （"没测到" ≠ "测到 0"，D60）。
              operating:
                typeof m.operatingProfitPerDay === "number" && Number.isFinite(m.operatingProfitPerDay)
                  ? U.fmtMoney(m.operatingProfitPerDay)
                  : "—",
              // 线路数 = 归一化读数的**分母**（每条线能运多少）。
              lines:
                typeof m.lines === "number" && Number.isFinite(m.lines) ? U.fmtInt(m.lines) : "—",
              decisions: U.fmtInt(m.decisions),
              tokens: U.fmtTok(m.totalTokens),
              cost: U.fmtCostKnown(m.costTotal, m.costKnown),
              memory: mem.lessonsInjected
                ? `${U.fmtInt(mem.lessonsInjected)} lesson(s)`
                : "none",
              hasMemory: Boolean(mem.lessonsInjected),
            };
          });
      },

      /**
       * 运营利润/日 的时间序列（最旧 → 最新）。
       *
       * **缺读数是 null（图上是断点），不是 0**：把"没测到"画成 0 会把一条
       * 没有读数的局说成"这局没赚钱"（D60）。uPlot 用 null 画断点。
       */
      operatingSeries() {
        const rows = this.metrics().slice().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
        return [
          {
            name: "Operating profit / game day",
            data: rows.map((m) =>
              typeof m.operatingProfitPerDay === "number" && Number.isFinite(m.operatingProfitPerDay)
                ? m.operatingProfitPerDay
                : null,
            ),
          },
        ];
      },
      operatingLabels() {
        return this.metrics()
          .slice()
          .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
          .map((m) => String(m.id || "").slice(-8));
      },

      /**
       * The **capability** series: what one line (or one vehicle) delivered and
       * earned.
       *
       * Why one axis at a time: the two metrics have different units (a count
       * and a money rate) and the two denominators differ too - one shared
       * scale across different units is a lie (the same rule the Compare page's
       * axis charts follow).
       *
       * The numbers come from the **server** (`normalizedSeries`) - the page
       * only picks the axis, so there is no second definition of "per line"
       * drifting next to the server's one (MEMORY D132).
       *
       * null = **not comparable** (no line built, or the denominator was never
       * measured) ⇒ a gap in the chart, not a zero.
       */
      capabilitySeries(metric, denom) {
        const list = Array.isArray(this.data && this.data.normalizedSeries) ? this.data.normalizedSeries : [];
        // Three denominators, three different questions (D137):
        //   line    - what one line the agent built carried and earned
        //   vehicle - what one vehicle carried and earned
        //   decision- what ONE ASK of the model was worth (the quality measure:
        //            the per-day reading mixes "how much did it do" in)
        const key =
          metric === "operating"
            ? denom === "vehicle"
              ? "operatingProfitPerVehicle"
              : denom === "decision"
                ? "operatingProfitPerDecision"
                : "operatingProfitPerLine"
            : denom === "vehicle"
              ? "deliveredPerVehicle"
              : denom === "decision"
                ? "deliveredPerDecision"
                : "deliveredPerLine";
        const name =
          metric === "operating"
            ? denom === "vehicle"
              ? "Operating profit / vehicle"
              : denom === "decision"
                ? "Operating profit / decision"
                : "Operating profit / line"
            : denom === "vehicle"
              ? "Delivered / vehicle"
              : denom === "decision"
                ? "Delivered / decision"
                : "Delivered / line";
        return [
          {
            name,
            data: list.map((p) => {
              const v = p ? p[key] : null;
              return typeof v === "number" && Number.isFinite(v) ? v : null;
            }),
          },
        ];
      },
      capabilityLabels() {
        const list = Array.isArray(this.data && this.data.normalizedSeries) ? this.data.normalizedSeries : [];
        return list.map((p) => String((p && p.id) || "").slice(-8));
      },

      /** Money per finished game, oldest first — the trend line. */
      moneySeries() {
        const rows = this.metrics().slice().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
        return [{ name: "Cash at end", data: rows.map((m) => Number(m.money) || 0) }];
      },
      moneyLabels() {
        return this.metrics()
          .slice()
          .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
          .map((m) => String(m.id || "").slice(-8));
      },

      /* --------------------------- ③ lesson library ------------------------ */
      lessonRows() {
        return this.lessons()
          .slice()
          .sort((a, b) => (b.confidence || 0) - (a.confidence || 0))
          .map((l) => ({
            text: l.text,
            kind: l.kind === "dont" ? "dont" : "do",
            kindLabel: l.kind === "dont" ? "avoid" : "do",
            confidence: U.fmtPct(l.confidence || 0, 0),
            evidence: (Array.isArray(l.evidence) ? l.evidence : []).join(" · "),
            source: l.sourceSessionId || "—",
            seed: String(l.sourceSeed),
            superseded: Boolean(l.supersededBy),
          }));
      },

      /* ------------------------- ④ strategy candidates --------------------- */
      /**
       * The candidate pool with the server's verdict.
       *
       * Every card shows WHY it is or is not injectable, because "not promoted"
       * with no reason is indistinguishable from a bug.
       */
      strategyRows() {
        return this.strategies()
          .slice()
          .sort((a, b) => ((b.promotion && b.promotion.value) || 0) - ((a.promotion && a.promotion.value) || 0))
          .map((c) => {
            // The fallback must NOT carry `value: 0`: a missing promotion block
            // means "not measured", and 0 would render as a real measurement.
            const p = c.promotion || { promoted: false, runs: 0, reason: "" };
            const params = Object.entries(c.params || {})
              .map(([k, v]) => `${k}=${v}`)
              .join(", ");
            // Two measures, both shown (2026-11-14, 方案 C):
            //   - **operating profit/day** is what the gate reads (strategy quality);
            //   - **net cash flow/day** is company health (it contains building,
            //     vehicles and interest, so it is negative while a run builds).
            // Showing only one would make the page do the very substitution that
            // made the gate unopenable. A missing reading shows "—", never 0.
            // A **missing** reading must read "—", not "£0": "no measurement" and
            // "measured zero" are different facts (D60).
            const hasOperating = typeof p.value === "number" && Number.isFinite(p.value);
            const operating = hasOperating ? U.fmtMoney(p.value) : "—";
            // 闸的**证据**：逐局的运营利润读数（"平均 +21.3" 来自哪三局？）。
            // 没有读数的旧卡是 "—"，不是 "0 局"（"没测到" ≠ "测到 0"）。
            const readings = Array.isArray(c.operatingProfitPerDayPerRun)
              ? c.operatingProfitPerDayPerRun.filter((v) => typeof v === "number" && Number.isFinite(v))
              : [];
            const cash = p.netCashFlowPerDay;
            const netCashFlowValue =
              cash === null || cash === undefined || !Number.isFinite(Number(cash)) ? "—" : U.fmtMoney(cash);
            return {
              id: c.id,
              label: params ? `${c.action} (${params})` : String(c.action),
              runs: U.fmtInt(p.runs),
              value: U.fmtMoney(p.value),
              operatingValue: operating,
              netCashFlowValue,
              readings: readings.length
                ? `${readings.length} games: ${readings.map((v) => v.toFixed(1)).join(", ")} (mean ${(
                    readings.reduce((a, b) => a + b, 0) / readings.length
                  ).toFixed(1)})`
                : "—",
              // Two independent gates; the page must not collapse them into one
              // "enabled" bit, or a reviewer cannot tell which is missing.
              promoted: Boolean(p.promoted),
              enabled: c.enabled === true,
              injectable: Boolean(p.promoted) && c.enabled === true,
              reason: p.reason || "",
            };
          });
      },
      injectableCount() {
        return this.strategyRows().filter((s) => s.injectable).length;
      },

      /** Nothing at all recorded yet — the page must say so, not render blanks. */
      empty() {
        return !this.loading && !this.error && this.metrics().length === 0 && this.lessons().length === 0;
      },
    };
  }

  return { create: create };
})();
