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

      /**
       * The **paired** comparison (same seed, one pair per map).
       *
       * Every number here is the server's: the per-pair differences, the
       * interval, the paired CV and the required n are the **rules**
       * (src/evolution/paired-arms.ts). The page only writes them out - a
       * second implementation on the page would drift (the same reason the
       * arm verdict is not computed here).
       */
      paired() {
        const v = this.data && this.data.paired;
        return v && typeof v === "object" ? v : null;
      },

      /** The per-decision report (the same statistic on the other denominator). */
      pairedPerDecision() {
        const v = this.data && this.data.pairedPerDecision;
        return v && typeof v === "object" ? v : null;
      },

      /**
       * One card per reading (the server computes both denominators).
       *
       * The reading's **wording belongs to the server's registry**
       * (`PAIRED_ARM_READINGS`); the page localizes it **by the reading's id**
       * and falls back to the server's text - the same contract the Compare
       * page uses for `PAIRED_METRICS`.
       */
      pairedCards() {
        // 读一次 localeTick：切语言时 Alpine 会重新算这个属性 ⇒
        // **服务端词汇（读数的措辞、排除原因）按 id 翻的那一层**也跟着重算。
        void this.localeTick;
        const out = [];
        for (const p of [this.paired(), this.pairedPerDecision()]) {
          if (!p) continue;
          const reading = p.metric || {};
          const known = Array.isArray(p.pairs) && p.pairs.length > 0;
          const mean = typeof p.meanDiff === "number" && isFinite(p.meanDiff) ? p.meanDiff : null;
          const ci = Array.isArray(p.diffCi95) ? p.diffCi95 : null;
          const readingId = typeof reading.id === "string" ? reading.id : "";
          const label = U.term(`pairedMetric.${readingId}.label`, String(reading.label ?? ""));
          const unit = U.term(`pairedMetric.${readingId}.unit`, String(reading.unit ?? ""));
          out.push({
            // The reading's id is the key: two readings, two nodes (Alpine
            // reuses a node when the key repeats).
            key: readingId || `reading-${out.length}`,
            metric: unit ? `${label} (${unit})` : label,
            pairs: U.fmtInt(Array.isArray(p.pairs) ? p.pairs.length : 0),
            meanDiff: mean === null ? "—" : `${mean >= 0 ? "+" : ""}${mean.toFixed(2)}`,
            ci: ci ? `[${Number(ci[0]).toFixed(2)}, ${Number(ci[1]).toFixed(2)}]` : "—",
            cv: typeof p.pairedCv === "number" && isFinite(p.pairedCv) ? U.fmtPct(p.pairedCv, 0) : "—",
            requiredN:
              typeof p.requiredN === "number" && isFinite(p.requiredN)
                ? `${U.fmtInt(p.requiredN)} pair(s) for +${Math.round((p.declaredEffect || 0.2) * 100)}%`
                : "—",
            // The unit ("per game day" / "per decision") is the server's wording;
            // the page translates it by id, it does not rename the reading.
            unit,
            verdict: p.verdict === "detected" ? "detected" : "not determinable",
            known,
          });
        }
        return out;
      },

      /**
       * The headline: the server's **verdict**, as a word.
       *
       * Why the page builds the wording and not the server: the server owns
       * the *rule* (an interval that includes 0 means "not determinable") and
       * the numbers; the page owns the *wording*. A long English sentence from
       * the server cannot be translated (the numbers inside it vary), so the
       * page shows the verdict word and the numbers as separate pieces.
       */
      pairedVerdictText() {
        void this.localeTick;
        const p = this.paired();
        if (!p) return "No paired comparison yet (a pair is one seed, one control run, one treatment run).";
        const pairs = Array.isArray(p.pairs) ? p.pairs.length : 0;
        if (pairs === 0) return "No paired comparison yet.";
        return p.verdict === "detected" ? "detected" : "not determinable";
      },

      /** How many pairs the server says it needs for the declared effect. */
      pairedNeedText() {
        void this.localeTick;
        const p = this.paired();
        if (!p) return "";
        if (typeof p.requiredN !== "number" || !isFinite(p.requiredN)) return "";
        return `${U.fmtInt(p.requiredN)} pair(s) needed for +${Math.round((p.declaredEffect || 0.2) * 100)}%`;
      },

      /**
       * The pairs that were voided, each with the server's reason.
       *
       * The reason is **server-owned wording**: the page localizes it **by the
       * reason's id** and falls back to the server's own sentence. The detail
       * (the run-level exclusion that voided the pair) is the server's
       * exclusion vocabulary, which the page shows as the server wrote it.
       */
      pairedExclusions() {
        void this.localeTick;
        // The per-day and per-decision reports exclude the **same runs**, so
        // the exclusions are deduplicated before they are counted - otherwise
        // every reason is counted twice ("2 pairs excluded" for one pair), and
        // the reader would think two pairs were lost.
        const seen = new Set();
        const counts = new Map();
        for (const p of [this.paired(), this.pairedPerDecision()]) {
          if (!p || !Array.isArray(p.exclusions)) continue;
          for (const e of p.exclusions) {
            if (!e) continue;
            const id = typeof e.reasonId === "string" ? e.reasonId : "";
            const seed = e.seed === null || e.seed === undefined ? "" : String(e.seed);
            const runId = e.runId === null || e.runId === undefined ? "" : String(e.runId);
            const dedupe = `${seed}|${runId}|${id}`;
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            const reason = id
              ? U.term(`paired.exclusion.${id}`, String(e.reason ?? ""))
              : String(e.reason ?? "unknown");
            const detail = e.detail ? String(e.detail) : "";
            const key = `${id}|${detail}`;
            const cur = counts.get(key);
            // The count is **pairs**, so the same seed counts once per reason
            // even when it carries two named reasons.
            if (cur) {
              if (!cur.seeds.has(seed)) {
                cur.seeds.add(seed);
                cur.pairs += 1;
              }
            } else {
              counts.set(key, { reason, detail, key, pairs: 1, seeds: new Set([seed]) });
            }
          }
        }
        return [...counts.values()].map((r) => ({ reason: r.reason, detail: r.detail, key: r.key, pairs: U.fmtInt(r.pairs) }));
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
