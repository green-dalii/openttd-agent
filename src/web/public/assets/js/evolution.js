/**
 * Evolution page component — IO + imperative widgets for the memory view.
 *
 * 职责: 拉取 `/api/evolution`、驱动开关、挂载图表。所有推导在
 *   `evolution-view.js`（纯，可单测）；所有**规则判定**在服务端
 *   (`src/evolution/web-view.ts`)。
 * 事实来源: docs/DASHBOARD-API.md §3.5、docs/EVOLUTION.md、SPEC §6.1 #4。
 * 禁止: 在此实现 promotion 门槛或"样本是否足够"的判定（服务端唯一）。
 */

(function () {
  const U = window.UI;
  const C = window.Charts;

  document.addEventListener("alpine:init", function () {
    window.Alpine.data("evolution", function () {
      const model = window.EvolutionView.create();

      return {
        ...model,

        /** Which axis the capability chart draws (one at a time). */
        capabilityMetric: "delivered",
        capabilityDenom: "line",

        init() {
          // 切语言时重画（服务端词汇按 id 翻的那一层）。
          U.bindLocale(this);
          U.renderChrome();
          this.load();
        },

        /** Fetch the whole view. The server returns everything annotated. */
        async load() {
          this.loading = true;
          this.error = null;
          try {
            const r = await fetch("/api/evolution", { headers: { accept: "application/json" } });
            if (!r.ok) throw new Error(r.status === 404 ? "evolution API is disabled" : `HTTP ${r.status}`);
            this.data = await r.json();
          } catch (e) {
            this.error = `Could not load the memory view: ${e instanceof Error ? e.message : String(e)}`;
          } finally {
            this.loading = false;
          }
        },

        /**
         * Toggle a card's human confirmation flag.
         *
         * SPEC §5.3: this is the only write in the whole memory system, and it is
         * performed by a person. On success we reload rather than mutating the
         * local copy, so the page can never claim a state the server did not
         * actually persist.
         */
        async toggle(id, enabled) {
          this.busy = id;
          try {
            const r = await fetch(`/api/evolution/strategies/${encodeURIComponent(id)}/enabled`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ enabled }),
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            await this.load();
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (U.toast) U.toast(`Could not update the strategy: ${msg}`, "error");
          } finally {
            this.busy = null;
          }
        },

        /** Cash per finished game. Reads synchronously so the effect can track it. */
        /**
         * 运营利润/日 的折线（独立的一张图）。
         *
         * 为什么不用现金那张图：单位不同（£/天 vs £）⇒ 共用一把尺子会让
         * "哪条更高"变成单位换算的假象。缺读数是 null（图上是断点），不是 0。
         */
        drawOperating() {
          // 语言切换要重画：x 轴标题（run / 局）是 U.term 在绘制时查的。
          void this.localeTick;
          const series = this.operatingSeries();
          const labels = this.operatingLabels();
          const el = this.$refs.evoOpChart;
          if (!el) return;
          this.$nextTick(() => {
            if (!this.$refs.evoOpChart) return;
            C.line(el, {
              series,
              labels,
              format: U.fmtMoney,
              // The x axis's name (the legend's x cell shows it at rest and
              // the hovered run's id on hover).
              xTitle: U.term("chart.x.runs", "run"),
              area: false,
              height: 180,
              // 无障碍：图的名字是它自己的标题，描述指向**载着同一组数的表**。
              labelledBy: "op-chart-title",
              describedBy: "across-games-table",
            });
          });
        },

        /**
         * The capability chart: what one line (or one vehicle) delivered and
         * earned.
         *
         * The state (`capabilityMetric` / `capabilityDenom`) lives here so the
         * template's buttons can change it; `x-effect` re-runs the draw when
         * they change. One axis at a time - the units differ.
         */
        drawCapability() {
          // 语言切换要重画：x 轴标题（run / 局）是 U.term 在绘制时查的。
          void this.localeTick;
          const series = this.capabilitySeries(this.capabilityMetric, this.capabilityDenom);
          const labels = this.capabilityLabels();
          const el = this.$refs.evoCapChart;
          if (!el) return;
          this.$nextTick(() => {
            if (!this.$refs.evoCapChart) return;
            C.line(el, {
              series,
              labels,
              // A count and a money rate are different units ⇒ different format.
              format: this.capabilityMetric === "operating" ? U.fmtMoney : U.fmtInt,
              // **这张图画的是什么**：指标 + 分母。切换它们时 key 变 ⇒ 图重建 ⇒
              // 图例与坐标轴格式跟着换（否则：per-decision 的数字配着
              // "Delivered / line" 的图例 —— 数字对、标签撒谎）。
              key: `${this.capabilityMetric}:${this.capabilityDenom}`,
              // The x axis's name (the legend's x cell shows it at rest and
              // the hovered run's id on hover).
              xTitle: U.term("chart.x.runs", "run"),
              area: false,
              height: 180,
              // 无障碍：标题说清"这张图画的是什么"，说明段说清口径。
              labelledBy: "cap-chart-title",
              describedBy: "cap-chart-note",
            });
          });
        },

        /**
         * The **paired difference** as a dot plot (one dot per pair).
         *
         * Why this chart exists: the pairing is the whole point of the memory
         * experiment, and it was **invisible** - the run list had no arm column
         * and every trend chart flattened the two arms into one line (D165–D167).
         * A dot per pair, against the zero line, says in one glance which arm
         * was ahead in each map.
         */
        drawPairedDiff() {
          // 语言切换要重画：x 轴标题（run / 局）是 U.term 在绘制时查的。
          void this.localeTick;
          const chart = this.pairedDiffChart();
          const el = this.$refs.pairedDiff;
          if (!el) return;
          this.$nextTick(() => {
            if (!this.$refs.pairedDiff) return;
            if (!chart.labels.length) {
              C.destroy(this.$refs.pairedDiff);
              return;
            }
            C.line(el, {
              series: chart.series,
              labels: chart.labels,
              format: U.fmtMoney,
              key: "paired-diff",
              // The x axis is **the pairs**, not the runs.
              xTitle: U.term("chart.x.pairs", "pair"),
              area: false,
              height: 200,
              // 无障碍：名字是 Memory 这一节，描述是图下的那句口径说明。
              labelledBy: "memory-heading",
              describedBy: "paired-diff-note",
            });
          });
        },

        drawCurve() {
          // 语言切换要重画：x 轴标题（run / 局）是 U.term 在绘制时查的。
          void this.localeTick;
          // Read the reactive data BEFORE the async boundary, or Alpine cannot see
          // the dependency and the effect never re-runs (MEMORY.md B3).
          const series = this.moneySeries();
          const labels = this.moneyLabels();
          const el = this.$refs.evoChart;
          if (!el) return;
          this.$nextTick(() => {
            if (!this.$refs.evoChart) return;
            C.line(el, {
              series,
              labels,
              format: U.fmtMoney,
              // The x axis's name (the legend's x cell shows it at rest and
              // the hovered run's id on hover).
              xTitle: U.term("chart.x.runs", "run"),
              // 独立局之间不连线也不填充（点图）：连线/填充都会把
              // 相互独立的几局画成一条"趋势"（2026-12-22 第二轮审计）。
              area: false,
              height: 200,
              // 无障碍：名字是这一节的标题，描述指向**载着同一组数的表**。
              labelledBy: "across-games-heading",
              describedBy: "across-games-table",
            });
          });
        },
      };
    });
  });
})();
