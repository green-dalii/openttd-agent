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

      /**
       * The honest headline: a verdict only when the sample supports one.
       *
       * Why it is built from the **card** and not from the server's prose
       * (D166): `note` is a sentence with numbers inside ⇒ it cannot be
       * translated ⇒ it leaked English into the Chinese interface. The card
       * carries the verdict's id (the page's word), the state and the named
       * reasons (how many runs are missing, which arm is short) ⇒ the page can
       * say it in the reader's language.
       */
      verdictText() {
        // 读一次 localeTick：切语言时重算（否则判决停在旧语言）。
        void this.localeTick;
        const a = this.arms();
        if (!a) return U.term("verdict.arms.noData", "No data yet.");
        const card = U.verdictCard(a.verdictCard);
        if (!card) return U.term("verdict.arms.noData", "No data yet.");
        if (card.id === "arms.conclusive") {
          // The sentence is a **template with placeholders** (D169): a sentence
          // with a number in it can never be matched by whole-string lookup ⇒
          // the frame and the direction word are both translated here.
          const d = card.value;
          const dirId =
            d === null ? "none" : d > 0 ? "better" : d < 0 ? "worse" : "identical";
          const dir = U.term(`verdict.direction.${dirId}`, dirId);
          const amount = d === null ? "" : ` ${U.fmtMoney(Math.abs(d))}`;
          return U.term("verdict.arms.sentence.conclusive", "{0}: runs with lessons ended {1}{2} on average.")
            .replace("{0}", card.word)
            .replace("{1}", dir)
            .replace("{2}", amount);
        }
        // Not conclusive: the word, then **why** (the named reasons).
        const join = U.term("verdict.arms.reasonJoin", "; ");
        const why = card.reasons.map((r) => r.text).join(join);
        return why
          ? U.term("verdict.arms.withReasons", "{0} ({1}).").replace("{0}", card.word).replace("{1}", why)
          : `${card.word}.`;
      },

      /** The arms' verdict as a card (the state badge: measured / not measured…). */
      armsVerdictCard() {
        const a = this.arms();
        return a ? U.verdictCard(a.verdictCard) : null;
      },

      /**
       * The **next step** of the two-arm comparison (P3-3).
       *
       * The server computed it (which arm is short is an **assignment**, the
       * count is a **floor**) ⇒ the page only turns the id and the numbers
       * into a sentence.
       */
      armsNextStepText() {
        const a = this.arms();
        return a ? U.nextStepText(a.nextStep) : "";
      },

      /**
       * The card's **named reasons**, always an array.
       *
       * Why not `armsVerdictCard().reasons` in the template: `x-for` evaluates
       * on its own, and the card is null before the data loads ⇒
       * `null.reasons` ⇒ an Alpine expression error (the static guard
       * `alpine-templates.test.ts` catches exactly this shape).
       */
      armsReasons() {
        const card = this.armsVerdictCard();
        return card && Array.isArray(card.reasons) ? card.reasons : [];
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

      /**
       * The **paired difference** as a dot plot (one dot per pair).
       *
       * Why a dot plot and not a line: the pairs are **independent** ⇒ connecting
       * them would draw a continuity that does not exist (the same mistake the
       * training chart makes across excluded runs).
       *
       * Why the **zero line**: the sign of the difference *is* the question ⇒ the
       * reader must see which side of zero each dot sits on. Without it, a chart
       * of "-31 and -18" and a chart of "+31 and +18" look the same.
       *
       * Why the **mean line**: the mean is what the verdict talks about.
       *
       * The numbers are the server's (the per-pair diffs and the mean); the page
       * only draws them.
       */
      pairedDiffChart() {
        void this.localeTick;
        const p = this.paired();
        const pairs = p && Array.isArray(p.pairs) ? p.pairs : [];
        if (!pairs.length) return { labels: [], series: [], x: [], xLabels: {} };
        const pairLabel = U.term("pairedChart.pair", "seed {0}");
        const labels = pairs.map((x) => pairLabel.replace("{0}", String(x && x.seed)));
        const diffs = pairs.map((x) =>
          x && typeof x.diff === "number" && isFinite(x.diff) ? x.diff : null,
        );
        const mean = p && typeof p.meanDiff === "number" && isFinite(p.meanDiff) ? p.meanDiff : null;
        const series = [];
        // The zero line first, the mean line next, the dots last ⇒ the dots are
        // drawn **on top** of the reference lines.
        series.push({ name: "0", data: pairs.map(() => 0), muted: true });
        if (mean !== null) {
          series.push({
            name: U.term("pairedChart.mean", "mean difference"),
            data: pairs.map(() => mean),
            muted: true,
          });
        }
        series.push({
          name: U.term("pairedChart.difference", "per-pair difference"),
          data: diffs,
          dots: true,
        });
        return { labels, series };
      },

      /**
       * What the dot plot's axes mean.
       *
       * Why a caption: the dots are **per pair** and the sign is the question ⇒
       * the reader must know that up = the treatment arm was ahead, and which
       * seed each dot is. The x values are indices (the interval readout below
       * the chart is written for a time-like axis), so the identity comes from
       * the axis labels + this line - not from the numbers.
       */
      pairedDiffCaption() {
        void this.localeTick;
        const p = this.paired();
        const reading = p && p.metric ? p.metric : null;
        const unit = reading ? U.term(`pairedMetric.${reading.id}.unit`, String(reading.unit ?? "")) : "";
        const label = reading ? U.term(`pairedMetric.${reading.id}.label`, String(reading.label ?? "")) : "";
        return U.term("pairedChart.caption", "one dot per pair (same map): up = the treatment arm was ahead")
          .replace("{0}", label)
          .replace("{1}", unit);
      },

      /** The per-decision report (the same statistic on the other denominator). */
      pairedPerDecision() {
        const v = this.data && this.data.pairedPerDecision;
        return v && typeof v === "object" ? v : null;
      },

      /**
       * The paired comparison on **every registered reading** - one verdict per
       * axis, each with its own interval, paired CV and required n.
       *
       * Why (2026-12-15): the memory question is priced by its **axis** - on
       * the same six pairs the main reading needs 290 pairs and the delivered
       * reading needs 31. The page must show all of them, or the reader can
       * only see the most expensive one.
       *
       * Everything here is the server's (the numbers, the verdicts, which
       * axis is the pre-registered one). The page writes them out.
       */
      pairedByAxis() {
        const v = this.data && this.data.pairedByAxis;
        return Array.isArray(v) && v.length ? v : null;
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
        // 新服务端给**每一根轴**的判决 ⇒ 一根轴一张卡；老服务端只给两个字段
        // ⇒ 退回原来的两张（页面不许自己补轴）。
        const axes = this.pairedByAxis();
        const sources = axes
          ? axes
          : [this.paired(), this.pairedPerDecision()].filter((p) => Boolean(p));
        for (const p of sources) {
          if (!p) continue;
          const reading = p.metric || {};
          const known = Array.isArray(p.pairs) && p.pairs.length > 0;
          const mean = typeof p.meanDiff === "number" && isFinite(p.meanDiff) ? p.meanDiff : null;
          const readingId = typeof reading.id === "string" ? reading.id : "";
          const label = U.term(`pairedMetric.${readingId}.label`, String(reading.label ?? ""));
          const unit = U.term(`pairedMetric.${readingId}.unit`, String(reading.unit ?? ""));
          // The card **is** the row (D165–D167): one shape for every verdict ⇒
          // 判决的词、读数的四态、差值、区间、所需对数都从**同一个对象**读。
          const card = U.verdictCard(p.verdictCard);
          out.push({
            // The reading's id is the key: two readings, two nodes (Alpine
            // reuses a node when the key repeats).
            ...card,
            key: readingId || `reading-${out.length}`,
            metric: unit ? `${label} (${unit})` : label,
            pairs: U.fmtInt(Array.isArray(p.pairs) ? p.pairs.length : 0),
            meanDiff: mean === null ? "—" : `${mean >= 0 ? "+" : ""}${mean.toFixed(2)}`,
            ciText: U.verdictCiText(card),
            cv: typeof p.pairedCv === "number" && isFinite(p.pairedCv) ? U.fmtPct(p.pairedCv, 0) : "—",
            needText: U.verdictNeedText(card),
            // The **next step** (P3-3): what the reader should do now. The
            // server computed it (power arithmetic + assignment) ⇒ the page
            // only turns the id and the numbers into a sentence.
            nextStepText: U.nextStepText(p.nextStep),
            // A card that never arrived (an old server) must not crash the page.
            state: card ? card.state : "not_measured",
            stateWord: card ? card.stateWord : "",
            tone: card ? card.tone : "dim",
            word: card ? card.word : "",
            reasons: card ? card.reasons : [],
            // The unit ("per game day" / "per decision") is the server's wording;
            // the page translates it by id, it does not rename the reading.
            unit,
            verdict: p.verdict === "detected" ? "detected" : "not determinable",
            known,
            // 哪根轴是**预注册的主轴**（服务端说了算）——换了轴不等于换了结论，
            // 所以这张卡必须自己说清自己是主轴还是伴随轴。
            primary: Boolean(p.primary),
            primaryWord: axes
              ? p.primary
                ? U.term("pairedAxis.primary", "pre-registered main axis")
                : U.term("pairedAxis.companion", "companion axis")
              : "",
          });
        }
        // 没有任何一对时整组卡隐藏：空卡片只会把同一个"样本不足"重复三遍
        // （2026-12-22 审计截图）。结论句在上面的 IS IT WORKING 区已经给了。
        return out.some((c) => Number(String(c.pairs).replace(/[^0-9]/g, "")) > 0) ? out : [];
      },

      /**
       * Route feature groups (Issue #107 P2): the server groups route facts
       * by world-independent key (kind + cargo) and judges maturity; the
       * page only formats the numbers. Missing readings stay missing ("—"),
       * unattributed deliveries are counted apart, never folded to zero.
       */
      routeFeatureRows() {
        void this.localeTick;
        const groups = this.data && this.data.routeFeatures;
        if (!Array.isArray(groups)) return [];
        const fmt = (n) => (typeof n === "number" && isFinite(n) ? U.fmtInt(Math.round(n)) : "—");
        return groups.map((g) => ({
          key: String(g.key),
          facts: U.fmtInt(Number(g.facts) || 0),
          measured: U.fmtInt(Number(g.measured) || 0),
          matureWord: g.mature
            ? U.term("routeFeatures.mature", "mature")
            : U.term("routeFeatures.immature", "too few measured facts"),
          mature: Boolean(g.mature),
          meanProfit: fmt(g.meanProfit),
          ciText:
            Array.isArray(g.meanProfitCi95) && g.meanProfitCi95.length === 2
              ? `[${fmt(g.meanProfitCi95[0])}, ${fmt(g.meanProfitCi95[1])}]`
              : "—",
          completedPct:
            typeof g.completedRate === "number" && isFinite(g.completedRate)
              ? `${Math.round(g.completedRate * 100)}%`
              : "—",
          deliveredText: `${fmt(g.deliveredMeasured)} / ${fmt(g.deliveredUnattributed)}`,
        }));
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

      /**
       * How many pairs the server says it needs for the declared effect.
       *
       * Which axis: the **main** one - the headline must not be read as the
       * price of the cheapest axis (or of the dearest one) ⇒ it names the axis
       * it talks about. The per-axis cards carry the other axes' prices.
       */
      pairedNeedText() {
        void this.localeTick;
        const p = this.paired();
        if (!p) return "";
        // 复用卡片的同一句模板（verdict.need 按 id 翻）：手工拼英文句子会让
        // 中文界面的标题行混进英文（2026-12-15 真机探针发现）。
        const card = p.verdictCard && typeof U.verdictCard === "function" ? U.verdictCard(p.verdictCard) : p.verdictCard;
        let need = card && typeof U.verdictNeedText === "function" ? U.verdictNeedText(card) : "";
        if (!need) {
          if (typeof p.requiredN !== "number" || !isFinite(p.requiredN)) return "";
          const unit = U.term("verdictUnit.pairs", "pair(s)");
          const tpl = U.term("verdict.need", "{0} {1} needed for +{2}%");
          need = tpl
            .replace("{0}", U.fmtInt(p.requiredN))
            .replace("{1}", unit)
            .replace("{2}", String(Math.round((p.declaredEffect || 0.2) * 100)));
        }
        if (!need) return "";
        const reading = p.metric || {};
        const readingId = typeof reading.id === "string" ? reading.id : "";
        const label = readingId ? U.term(`pairedMetric.${readingId}.label`, String(reading.label ?? "")) : "";
        return label ? `${label}: ${need}` : need;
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
            // The detail is the **run-level** exclusion (the server's own
            // wording). It is localized **by id** (the server sends the id in
            // `detailId`) ⇒ the page never has to match an English sentence
            // (2026-12-09: "measurement window never opened" was showing up in
            // the Chinese interface because no whole-string entry existed).
            const detail = e.detailId
              ? U.term(`exclusion.${e.detailId}`, String(e.detail ?? ""))
              : e.detail
                ? String(e.detail)
                : "";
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
      /**
       * The across-games charts need at least two runs before they show a
       * direction.
       *
       * 为什么：这三张图（现金 / 运营利润 / 能力）都是**随局数变化**的读数 ⇒
       * 只有一个点时，读者会把那个点读成「在涨 / 在跌」⇒ 那是编造的趋势
       * （同一个规则见 `common.js::tooFewToTrend`）。
       */
      /**
       * Keep discrete run charts readable: fewer than 3 points renders compact
       * benchmark rows instead of a huge empty line plot (#131).
       */
      isLowSample(count) {
        const n = Number(count);
        return !Number.isFinite(n) || n < 3;
      },

      acrossGamesTooFewToTrend() {
        return U.tooFewToTrend(this.metrics().length);
      },

      gameRows() {
        const rows = this.metrics()
          .slice()
          .sort((x, y) => (y.startedAt || 0) - (x.startedAt || 0));
        // **条形的刻度**（2026-12-09 用户审计：跨局表的读数不能只有裸数字）：
        // 每列**各自**归一化（运营利润与线路数不是同一个量纲）⇒ 共用一把
        // 尺子就是撒谎。运营利润/日**跨零**（有的局赚钱、有的亏）。
        const scale = (pick) => {
          let max = 0;
          for (const m of rows) {
            const n = Number(pick(m));
            if (pick(m) === null || pick(m) === undefined || !Number.isFinite(n)) continue;
            const a = Math.abs(n);
            if (a > max) max = a;
          }
          return max;
        };
        const opMax = scale((m) => m.operatingProfitPerDay);
        const linesMax = scale((m) => m.lines);
        const tokenMax = scale((m) => m.totalTokens);
        // The geometry is the dashboard's one implementation (common.js):
        // a missing reading has no bar, a real zero has an empty track.
        const bar = (value, max) => U.barDescriptor(value, max);
        const num = (v) =>
          v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
        return rows.map((m) => {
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
              // The bars (the table shows them; the geometry lives here).
              operatingBar: bar(num(m.operatingProfitPerDay), opMax),
              linesBar: bar(num(m.lines), linesMax),
              tokenBar: bar(num(m.totalTokens), tokenMax),
              // The template's accessors (the geometry lives in one place).
              // The signed operating-profit bar: a loss grows left of the zero
              // line, a gain grows right (the geometry is common.js's one).
              operatingBarNegPct: U.barSignedWidth(bar(num(m.operatingProfitPerDay), opMax), -1),
              operatingBarPosPct: U.barSignedWidth(bar(num(m.operatingProfitPerDay), opMax), 1),
              operatingBarFillClass: U.barFillClass(bar(num(m.operatingProfitPerDay), opMax)),
              linesBarPct: U.barWidth(bar(num(m.lines), linesMax)),
              linesBarFillClass: U.barFillClass(bar(num(m.lines), linesMax)),
              tokenBarPct: U.barWidth(bar(num(m.totalTokens), tokenMax)),
              tokenBarFillClass: U.barFillClass(bar(num(m.totalTokens), tokenMax)),
              operatingBarTitle:
                num(m.operatingProfitPerDay) === null
                  ? ""
                  : `${U.fmtMoney(m.operatingProfitPerDay)} — ${U.term("chart.bar.operatingPerDay", "operating profit per game day (the middle is zero; left means a loss)")}`,
              linesBarTitle:
                num(m.lines) === null
                  ? ""
                  : `${U.fmtInt(m.lines)} — ${U.term("chart.bar.lines", "lines built in this run (scaled within this column)")}`,
              tokenBarTitle:
                num(m.totalTokens) === null
                  ? ""
                  : `${U.fmtTok(m.totalTokens)} — ${U.term("chart.bar.tokens", "tokens this run (scaled within this column)")}`,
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
            // 独立样本不连线（2026-12-22 第二轮）：每局是一张独立地图，
            // 连线会画出不存在的"趋势"（与训练图同一类错误）。
            dots: true,
            data: rows.map((m) =>
              typeof m.operatingProfitPerDay === "number" && Number.isFinite(m.operatingProfitPerDay)
                ? m.operatingProfitPerDay
                : null,
            ),
          },
        ];
      },
      operatingLabels() {
        return U.runLabels(
          this.metrics()
            .slice()
            .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)),
        );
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
            dots: true,
            data: list.map((p) => {
              const v = p ? p[key] : null;
              return typeof v === "number" && Number.isFinite(v) ? v : null;
            }),
          },
        ];
      },
      /**
       * The capability chart's **axis caption**: what is on each axis.
       *
       * Why (DASHBOARD-VISUALIZATION-PLAN B2): the reader could not tell
       * whether the y axis was "per game day" or "per line" — the numbers were
       * right and the unit was missing. The unit changes with the selected
       * metric and denominator ⇒ the caption is derived, not hard-coded.
       */
      capabilityCaption() {
        void this.localeTick;
        const metric = this.capabilityMetric === "operating" ? "operating" : "delivered";
        const denom = ["line", "vehicle", "decision"].includes(this.capabilityDenom)
          ? this.capabilityDenom
          : "line";
        const metricLabel = U.term(`chart.metric.${metric}`, metric === "operating" ? "operating profit" : "delivered");
        const denomLabel = U.term(`chart.denom.${denom}`, denom === "vehicle" ? "per vehicle" : denom === "decision" ? "per decision" : "per line");
        return U.term("chart.capability.caption", "x: run (by start time) · y: {0} ({1})")
          .replace("{0}", metricLabel)
          .replace("{1}", denomLabel);
      },

      capabilityLabels() {
        const list = Array.isArray(this.data && this.data.normalizedSeries) ? this.data.normalizedSeries : [];
        return U.runLabels(list);
      },

      /** Money per finished game, oldest first — the trend line. */
      moneySeries() {
        const rows = this.metrics().slice().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
        // 被排除的局在可比序列里是 null（断点）⇒ 线不在它身上穿过去；
        // 它只以灰点出现（2026-12-22 审计：两局连线画出不存在的趋势）。
        const comparable = [];
        const excludedDots = [];
        for (const m of rows) {
          const v = typeof m.money === "number" && Number.isFinite(m.money) ? m.money : null;
          const isExcluded = m.excluded !== null && m.excluded !== undefined;
          comparable.push(isExcluded ? null : v);
          excludedDots.push(isExcluded ? v : null);
        }
        return [
          { name: U.term("chart.series.cashAtEnd", "Cash at end"), data: comparable, dots: true, color: "#f2a93b" },
          { name: U.term("chart.series.excluded", "excluded runs"), data: excludedDots, dots: true, muted: true, color: "#7b8b98" },
        ];
      },
      moneyLabels() {
        return U.runLabels(
          this.metrics()
            .slice()
            .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)),
        );
      },

      /* --------------------------- ③ lesson library ------------------------ */
      /**
       * The lesson rows, projected for display.
       *
       * The **kind is the server's** (`lessonKindId`): the page groups by the id
       * it was handed and never decides it here (P2-4 / D104). The old
       * `do`/`dont` badge is gone — that vocabulary was retired in R2 because
       * experience is an observation, not an instruction, and a badge that
       * said "do" turned it back into one.
       */
      lessonRows() {
        return this.lessons()
          .slice()
          .sort((a, b) => (b.confidence || 0) - (a.confidence || 0))
          .map((l) => {
            // The kind is the **server's** call, but the page still normalizes it
            // to the closed set: an unknown id must not reach the screen as
            // itself (a raw id is a code, not a fact - D104).
            const kind = l.kind === "action" ? "action" : "result";
            // The fallback is the **server's wording** when the kind is one it
            // sent; otherwise a plain English phrase. Never the raw id.
            const fallback = kind === "action" ? "what was done" : "how it ended";
            return {
            text: l.text,
            kind,
            kindLabel: U.term(`lesson.kind.${kind}.label`, l.kindLabel || fallback),
            confidence: U.fmtPct(l.confidence || 0, 0),
            evidence: (Array.isArray(l.evidence) ? l.evidence : []).join(" · "),
            source: l.sourceSessionId || "—",
            seed: String(l.sourceSeed),
            superseded: Boolean(l.supersededBy),
            };
          });
      },

      /** The lessons that are about what the agent DID. */
      actionLessons() {
        return this.lessonRows().filter((l) => l.kind === "action");
      },

      /** The lessons that are readings of how the game ENDED. */
      resultLessons() {
        return this.lessonRows().filter((l) => l.kind !== "action");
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
