# Changelog

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

> **文档边界**（范围以 `AGENTS.md` §9 为唯一权威）：本文件是每个版本**改了什么**的
> 权威记录（面向使用者与回滚）。
> **不收录**：未来计划（→ `ROADMAP.md`）、开发准则（→ `AGENTS.md`）、
> 踩过的坑的复盘（→ `MEMORY.md`；此处只写"改了什么"，不写"我为什么犯错"）。

## [Unreleased]

## [0.7.1] - 2026-12-26

### Fixed & Changed
- **Dashboard 深度审查与系统性重构（`#129`、`#130`、`#131`）**：修复 WebSocket 首包背压丢弃 `telemetry`（`MAX_WS_BUFFERED_BYTES` 提至 8 MB、去重发送并在 `onSnapshot` 直接消费嵌入 `telemetry`/`sessionId`）；`Run` 页补齐三态生命周期（`cold_start` / `active` / `finished_review`，消除结束局重叠新手引导与假冻结警报）、多年负权益 `companyValue=1` 提示、`formatPhaseLabel` 安全截断、`costCacheStrip` 读取 `u.costTotal`；`Replay` 单步成本继承局级 `costKnown` 并新增 `Operating / day`；`growthVerdictCard` 在无 CI 时不再误报“区间含 0”；修复中文 `Reason` 误译与 `not recorded` 被吞、`knob.backend.harness` 错译；`History` 新增顶部双子视图切换（默认 `Runs & Replay`、一键 `Evolution & Memory`）与 3 行精简局卡片；`Configure` 移除重复顶部条与冗余预览按钮、内联展示服务端默认值；`Compare` 统一顶栏右锚点并在低样本时置顶 `Plan a comparison`；缩放控件移出绘图区避免遮挡点，Hero 主图新增零基线与 `Operating`/`Delivered` 切换及决策点悬停提示；升级 3 级暗色表面层级与中文字体栈。

### Fixed

- **Dashboard polish Round 1 & Round 2 (#127, #128):** fix the `Route detail` 4-column shift (restore `r.vehicles`, add explicit `action` column, add `TABLE_MISMATCH` guard to `dashboard:smoke`); strip raw Markdown from `Now` goal text and stop rendering dates under `PHASE`; de-emphasize disabled primary buttons during active runs; remove duplicate `showing money` text; add a live `Cost & Cache` strip (`Cache hit %`) and relocate chart zoom controls to top-right; switch `Cargo — last month` to stacked bullet bars and collapse zero-delivery rows in `Freight delivered by this company`; calm the `KEY STORED` hint in `Configure`; group `History` agent steps by turn (`isLatest` expanded by default), add a per-run token stacked bar, single-line truncate `Savegame` paths, standardize `compare.html` title, add the 4-axis empty-state guide and align `Plan a comparison` controls, soften panel borders, and update `locales.js`.

## [0.7.0] - 2026-12-26

### Fixed

- **Live E2E audit parity (`AgentHarness`):** forward `retry`, exhausted `retry_end`, and `fault` events into `audit.jsonl`, `session.appendAudit`, and `telemetry.noteProviderFailure()` so harness-managed 429 retries remain visible in session audits and on the dashboard retry banner; clarify the `AGENT_HARNESS=0` refusal hint.
- **Phase 3 (#126): architecture modularity, layering cleanup, build/CI hardening, and native ESM bootstrap.** Extract `ExecCore` into `src/game/squirrel/bridge-gs/exec-core.nut` via `require("exec-core.nut")` and add `BridgeV1.SafeSend` guarding `GSAdmin.Send` oversize drops; eliminate `config -> agent` (`src/util/scaffold-knobs.ts`, `src/util/run-budget.ts`) and `game -> agent` (`WatchDeps` via `src/agent/watch-deps.ts`) layering inversions; split `src/agent/tools/queries.ts` from `index.ts` and `src/evolution/stats.ts` from `metrics.ts`; remove retired `blueprint.ts`, `gs-events.ts`, `v02-runner.ts`, and `--v02` CLI flags; add `tsconfig.build.json` emitting `dist/`, isolate `test/unit/preflight.test.ts` on ephemeral ports, fix `scripts/fork-probe.ts` (`excl.text`) and `scripts/run-experiment.ts` dead exit ternary, add `pnpm run build` + `dashboard:smoke` to `.github/workflows/ci.yml`, add README H2 parity and layering guards to `repo-hygiene.test.ts`, widen `squirrel-api-guard.test.ts` D43 to `gameScriptAwait` + `src/agent/tools/`, and ship native ES module `assets/js/esm/bootstrap.js` loaded on all four dashboard pages.
- **Phase 2b (#125): append-only KV-cache prefix preservation and default convergence on `AgentHarness`.** Keep prior transcript messages byte-identical across decisions while within budget (running `pruneStaleWorldDumps` + boundary trim only on overflow) and freeze opening score history + lessons into a single prefix message computed once at episode start (eliminating per-turn synchronous `readMetrics()` I/O); forward `context.abortSignal` in `toHarnessTools`, translate `retry_end` into `Telemetry`, forward `cacheRetention` (default `"short"`) and `thinkingBudgets` in `createHarnessRuntime`, abort `canceller` on `close()`, exclude `payloadShapeHash` from cross-arm memory A/B `regimeDifference`, and make `AgentHarness` the default backend (`AGENT_HARNESS=0` opt-out).
- **Phase 2a (#124): RL Environment Co-Design — decouple GS implicit heuristics, close online credit assignment, and align economic objective.** Remove forced max-loan from `ExecCore.Tick` and add explicit `set_loan` and `cancel_job` tools (19 tools total, staying within the 10k-char catalogue budget); expose optional `engine`, `initial_vehicles`, and `order_mode` (`normal` / `full_load_any`) on `build_bus_route` and `build_freight_route`; inject per-route `freightAttribution` and freight endpoints into `decision-context` and `inspect_route`; fix `loop.ts` dropping the `cargo` block when `cargoTotals`/`industries` are empty; wire `gs_answer` gate for all `gameScriptAwait`-dependent L2 tools in `TOOL_WIRING`; expose `operatingProfit`/`operatingProfitPerGameDay` and prebuilt `deliveredAtReady` offset in `projectScore`; update `SYSTEM_PROMPT` to remove stale company-name phase and forced-loan claims while aligning scoring facts to `operatingProfitPerGameDay` (primary) + `deliveredPerGameDay` (companion).
- **Phase 1 (#123, #107): GS `Save()/Load()` for counterfactual forks, world-independent feature memory, and full-corpus `recall()`.** Implement `BridgeV1.Save()/Load()` and `ExecCore.ExportState()/ImportState()` so loaded savegames preserve route registries, job counters, build/fleet/retire queues, and cargo monitor totals without job-ID collisions; wire `WorldState({ fromSavegame })` profit baselining; capture Manhattan `distanceTiles`/`distanceBand` and endpoint tiers into `RouteLedger` → `RouteFact` → `routeFeatureKey`; switch cross-game opening injection from raw map-ID `route-facts` to world-independent `routeFeatureProviderFor`; keep full non-superseded `allLessons` + `routeFeatures` in `LoadedMemory` for on-demand `recallMemory()` and fix the overflow prompt hint and freight waiting unit; allow `operatingProfitPerDay`-only `StrategySample`s and opt-in `autoPromoted` selection; add atomic writes and SHA-256 immutable dose snapshot/verify helpers in `scripts/lib/memory-snapshot.ts`.
- **Phase 0b (#122): fix MDP feedback loop, reflection toolResult drop, GS execution bugs, and metering/stats accuracy.** Preserve `sinceLastDecision.actions` across decisions with aligned post-decision baselines, clear stale `waitCondition`/`waitUntil`, bound `extractPlanFromMessages` at the current decision's `user` prompt, use per-route fleet counts in `set_route_vehicles`, retain `toolResult` in reflection `convertToLlm`, render operating profit & net cash flow in reflection prompts and enforce `isSpeculative()`, fix GS `TryBuildStation` giveup deadlock / true FIFO queue / `Trim()` ASCII check / `RetireRoute` & `ProcessFleetRefits` state bugs, reset `FrameStreamParser` and waiter timers in `AdminClient`, parse `old_economy[0].delivered_cargo` and eliminate quarter-rollover double-counting, preserve Jan 1+ profit & recycled `VehicleID`s in `operating-profit.ts`, add `fromSavegame` baseline to `profit-meter.ts`, fix the 2x paired power formula error (`requiredPairedSampleSize`), add tie correction to `mannWhitneyTwoSided`, align `normalized`/`scorecard`/`bench-stats` to `actionAnswers`, and use unique temp paths in `store.ts`.
- **Phase 0a (#121): security hardening, lifecycle cleanup, and frontend fixes.** Redact `llm.apiKey`/`llmProvided.apiKey` in `--dry-run`, randomize default `OPENTTD_ADMIN_PASSWORD`, enforce loopback `Host`/`Origin`/`Sec-Fetch-Site`/CSRF/CSWSH checks + WS backpressure/heartbeat/`maxPayload` + `POST /api/llm/catalog/:id/refresh` + `PUBLIC_DIR + path.sep` traversal guard + `413`/`400` error codes in `WebServer`, globally serialize `FileCredentialStore` writes with unique temp files, clean up signal listeners/timers/`planQueue` in `runner.ts` and `serve.ts`, fix `live.html` `brainIsReal()` call, and scope `i18n.js` MutationObserver to mutated subtrees without re-entrancy.

- **Dashboard v3 (2026-12-23): a real design system and page-first layouts.** New tokens/type scale, text-tab header without the repeated page name, restyled uPlot legend (no longer uppercased by generic table CSS; latest value no longer reverts to "—" on data refresh), money axis formatting with range-aware precision. The Run page is chart + Now, then full-width strip/routes/cargo; History leads with the verdict, then training, then evidence (lessons/strategies fold); Compare explains a missing second model and only shows paired results when they exist; Configure is a two-column workspace with a sticky Next-run preview. Chinese dynamic strings (action-budget notice, executor error, route counts) use templates; operating/capability charts redraw on locale change. Configure now exposes the Decision budget knob (the "12 / 12" that stops a run had no field on any page) and the Next-run table lists it; the Run page's Decisions tile shows answers/budget instead of LLM turns.
- **Dashboard round 2 (2026-12-22): cards → strips, lines → dots.** Live's result cards duplicated the cash chart (same curves as sparklines) and History's across-games charts connected independent games into fake trends; both are now one headline strip and dot plots (`dots:true`, never an area across independent runs). History leads with the memory verdict, Compare merges its two picker panels and folds outcome explanations into a collapsed block, Configure's summary is a strip and its knobs are two columns.
- **Configure page: one fact, one place.** The "How the agent will run" panel restated the resolved model/API/context rows that the Next-run preview already shows; it is now a Credentials panel (storage, precedence, ready providers). KPI values wrap at natural break points instead of mid-token, and the two-column panels no longer stretch to match heights. The cash chart header now carries the current value as a large endpoint label.
- **Pause/resume now confirm delivery; the page can no longer claim "paused" over a running world.** Three defects stacked (2026-12-22 live incident: Pause did nothing, Resume did nothing, the page sat frozen on a dead run): the runner's pause hook was fire-and-forget, so the supervisor set `paused` on assumption; during the startup window the hook was not wired yet and "no hook" counted as delivered, so an early click showed paused with zero rcon lines in the log (reproduced live); and a provider-failure stop left only an exit code with the error cleared, so the frozen last session plus the watchdog text read as "stuck" instead of "ended". Fixes: hooks return whether the rcon command was delivered and the supervisor only transitions on success (no hook yet = explicit 409 "not available yet"; re-pressing Pause re-delivers instead of early-returning); telemetry publishes the provider-retry state (attempt n of max, next attempt time, last error) and the Live page shows it while backing off; the supervisor derives an `endReason` (rate_limited / provider_failed) from the exit code and the page names it with the next step. The dead `setSessionId` is finally wired: the runner reports its session id through `onReady`.
- **The Sessions page shows the route feature groups.** A read-only ROUTE FEATURES panel lists each world-independent group (kind+cargo) with fact and measured counts, mean year-to-date profit with its bootstrap interval, completion share, and delivered attributed/unattributed counts. The server aggregates from the union of the ledger dirs' route facts, deduped by the ledger's own fact key (a dose fact restored into many arms counts once); immature groups are labelled as such and carry no interval. Verified in a real browser against a real run's facts, and by `dashboard:smoke`.
- **Feature layer step 1 (Issue #107 P2): world-independent route features over the existing ledger.** `src/evolution/route-features.ts` groups route facts by kind+cargo only (town/industry ids never enter a key), integrates each group deterministically (counts, completion rate, mean profit with a bootstrap CI, delivered three-state counts), and judges maturity in code: groups with too few measured facts are named immature rather than ranked, and missing readings are counted, never folded to zero. No second ledger - the input is the existing `route-facts.jsonl`. Distance band is not yet derivable (the ledger does not persist the executor's tile count); the module header records the plumbing it needs.
- **The fork collection finished: a +20% benefit is ruled out.** Fourteen
  usable fork pairs (seeds 2001-2015, only 2003 voided by name) met the
  re-estimated requirement and stopped. On the pre-registered axis the mean
  difference is +2.29 with 95% CI [-111.29, +100.79] against a +20% threshold
  of +223.6 - the interval includes 0 and its upper bound is less than half
  the threshold, on all four axes. One deviation is disclosed: the dose
  source's lessons file was deleted outside the repository mid-collection
  (the D179 pattern), so later pairs received route facts only (dose 30, not
  38). Each cohort alone also rules out +20%, so the verdict does not depend
  on the drift.
- **The fork probe now passes an explicit wall-clock safety cap with margin.**
  Its runs relied on the CLI default, and one arm was trimmed three game days
  short of its horizon (277 of 280), voiding the pair. Each segment now gets
  `--demo-seconds` sized from the horizon plus margin. The full fork
  collection is pre-registered in `ROADMAP.md` (owner-confirmed 2026-12-17):
  seeds 2005+ in order, fixed dose snapshot, re-estimation at 12 and 20
  cumulative pairs, hard cap 44.
- **The fork probe measured its variance: paired CV 26% on three usable pairs,
  against 42% for pairs started from scratch.** A shared 120-day prefix is
  saved, copied byte-for-byte into both arms, and continued with memory as the
  only difference (fixed dose snapshot, dose 38). Diffs: +290, +196, -425. The
  fourth pair was voided by name (its treatment arm reached day 277 of 280 -
  the wall-clock safety cap trimmed it). n=3 makes the CV a point estimate
  only; whether a full fork collection is worth its ~28 pairs is the owner's
  call, with re-estimation checkpoints if approved.
- **The N2 memory experiment stopped at its first pre-registered checkpoint,
  and the answer is "not determinable".** Collection ran seeds 1001-1017 (10
  usable pairs, 7 voided by name: a frozen world, a network outage, a quota
  exhaustion). At 16 cumulative pairs the delivered-per-run axis read mean
  +58.13, 95% CI [-340.75, +368.63], paired CV 42%, requiring 73 pairs - above
  the pre-registered 60-pair cap, so collection stopped exactly as designed.
  The interval includes 0 and its upper bound sits 8 units above the +20%
  threshold, so neither "detected" nor "ruled out" may be claimed. One pair
  (seed 1009, difference -2381) is a genuine extreme, verified row by row.


- **The memory question is now priced on every registered axis, not only the
  dearest one.** The paired verdict used to be computed only on operating
  profit per game day (paired CV 85% ⇒ 290 pairs) and per decision (120% ⇒
  575 pairs). On the same six pairs, delivered cargo per run has a paired CV
  of 28% ⇒ 31 pairs. The server now returns one verdict per registered axis
  (`pairedByAxis`, each marked as the pre-registered main axis or a companion),
  the page draws one card per axis, and the batch log prints one line per axis
  for the whole experiment. A companion axis does not become the question by
  being cheaper - the main axis stays marked - but the reader can finally see
  what the question actually costs.


- **One ledger row from before the memory field existed no longer breaks the whole
  page.** The arm comparison read `row.memory.lessonsInjected` directly, so a row
  without that field (the field only appeared in September; the type says it is
  optional) threw a TypeError and took the Compare page and the arm statistics down
  with it. A missing record now means "nothing was injected" - which is what it says.

- **The four axes name the model again.** The label next to each bar was clipped to
  "MiniMax-M3.1-...", so on a page whose job is comparing two models two bars could
  carry the same visible label. The label wraps now, and the smoke check looks for a
  clipped model name (it fails when the old style is put back).

- **A long sentence is no longer squeezed into one word per line.** The growth
  verdict's explanation sat in the last column of a table that is forced to the
  container's width, so the column collapsed to the width of its longest word. The
  card has a readable minimum width now, and the table scrolls inside its own box -
  the rule the narrow-screen pass established for wide content.

### Fixed

- **The Chinese interface no longer mixes English into a sentence.** The model list's
  freshness line is a template with the count in it, and the template was translated -
  but the noun inside it was not, so the Chinese interface said "10 models - of which
  7 are newer than this build's snapshot". The noun is a term of its own now.
- **Every toast and every note on the dashboard is translated.** The Configure page's
  feedback ("could not save the key", "model list refreshed", "save failed") and the
  History page's ("only one run archived so far") were written as English sentences in
  the script, so a Chinese user saw English the moment they saved something or
  refreshed a list. They are terms now, and a check fails the build when a toast or a
  note is written as a literal English sentence again.

### Fixed

- **The staged summaries and the run list are Chinese too.** The session's staged
  summary is a sentence with numbers in it ("3 decisions, 48 tool calls (3 failed, 1
  refused), 7362 events"), so the Chinese interface could not translate it - it showed
  English. The server now sends the counts next to the sentence, and the page builds
  its own sentence from them (the numbers stay the server's). Old sessions keep the
  old sentence: a missing record stays missing.
- **The labels that sit next to a number are translated.** "Cache read 966.3k" and
  "model MiniMax-M3.1-Flash" were one text node each, and the language layer only
  translates whole sentences - so the label stayed English inside a Chinese line. The
  label and the reading are separate elements now.

### Fixed

- **The relative time follows the interface's language, and it says "ago" once.**
  "3 minutes ago" was formatted with a fixed English locale, so the Chinese
  interface showed an English phrase - and three places appended a second
  "ago" to it ("3 minutes ago ago"). The relative time now uses the
  interface's language (the numbers stay in their fixed locale on purpose),
  and the duplicated word is gone.

### Fixed

- **The charts that plot runs name the run by its map.** The training chart and the
  across-games charts labelled every point with the tail of the session id
  ("d99-94f7"), which a reader cannot match to anything in the run list - the points
  were not addressable. They are labelled with the seed now ("111"), and a map that
  appears twice gets an ordinal ("111.2") so no two points share a label. One
  implementation for every chart that plots runs.

### Fixed

- **The two numbers about "how many pairs" now say which is which.** The memory panel
  showed "1,130 pairs needed" next to "collect 1,126 more" - both true, but the
  wording made them look like a contradiction. The first says "in total", the second
  is the action.

### Fixed

- **A batch repairs the experiment's ledger before it starts.** The metric rows of a
  pair keep disappearing outside the repository - tonight seed 33's two rows were
  gone, which took the ledger from six pairs to four and changed the verdict (mean,
  interval, pairs needed) without saying so on the screen. The runner now restores
  the missing rows from the snapshots at the start of a batch and says what it
  repaired. Restoring never appends a second row with an id the ledger already has:
  two rows with one id make the reader's tie-break decide which run the pairing sees.
- **A row rebuilt from a session meta is the same row.** The dose (how much memory
  the run received) lived only in the metric row, so a row rebuilt from the meta said
  "no memory" - which turns the treatment arm into a control arm and quietly voids
  the pair. The session meta now carries the dose, and the projection reads it from
  there.

### Fixed

- **A pair whose two arms ran under different settings is now void, by name.** The
  pairing asks "the same question, twice", but nothing checked that the two arms
  really had the same scaffold (prompt and tools), the same shape of the first
  request, the same observation, the same decision cadence and the same action
  budget. If they differ, the difference in the readings mixes the intervention
  with the change of the setting - the pair answers two questions at once. Such a
  pair is now excluded and named ("the two arms ran under different settings"). A
  run from before the manifest existed is not a mismatch: a missing record stays
  missing.

### Fixed

- **The smoke check now compares two models.** The Compare page's job is comparing
  two models, but the synthetic ledger the smoke check writes had only one - so the
  four axes never drew two bars and the plan panel could only say "pick one more".
  The fixture has two models now (with unique ids, so the reader does not drop one
  model's rows as duplicates), and the check fails when the page draws fewer than
  two.

### Changed

- **The road map now says what the remaining sample costs, and what to do about
  it.** "290 pairs needed" left out the price: at the measured 22 minutes and
  1.28M tokens per run, the rest of the experiment is 580 runs, about 212 machine
  hours and 740M tokens - and at a paired CV of 85% that buys another "not
  determinable", not an answer. The recommendation is to write down a more
  sensitive design (N2) before collecting anything else, so the choice of what
  to measure is made before the data, not after it.

### Changed

- **The batch log now says which scope it reports, and reports both scopes.** After a
  batch, the log's verdict counted only the pairs of that batch, while the dashboard
  read every pair in the experiment root - so the reader had two different numbers for
  the same question (a batch of two said "CV 182%, 1319 pairs needed"; the dashboard
  said "CV 85%, 290 pairs needed"). Both numbers were recomputable from disk, but they
  were two different ranges and nothing said which was which. The log now prints the
  batch scope and the whole-experiment scope, each labelled, and the whole-experiment
  line is the same one the dashboard shows.

- **A test that checked the whole command line for a flag now checks the flag list.**
  The check "the command line does not contain -g" matched anywhere in the line, and the
  temporary directory's name is a random suffix behind a prefix that ends in a dash - so
  a suffix that happens to start with "g" put "-g" into the *path*, and the check failed
  about one run in sixty (the CI caught it; five local runs were green). The check now
  looks at the argument tokens, which is what it was about.

### Added

- **Every run now says what kind of run it was.** The backend could already name ten outcomes, but the pages showed a fraction of them - and the most actionable one ("every tool call was refused" - the signal that a model is flailing) was invisible. The vocabulary is now **closed** (twelve classes, no more, no less) and its names and meanings come from the server, so History shows each run's class and Compare shows how many runs of each class a model has. A run whose readings are missing reads "unknown" - not "nothing happened".
- **Every pair keeps a copy of its ledger, because metric rows disappear.** Measured
  tonight in the experiment root: the seed 55 pair's metric ledger and session products
  were gone - only the screenshots were left - while every other pair of the same batch
  was intact. While the next batch was running, two more pairs' rows vanished, and so
  did the provider files in the experiment root (which is why two pairs could not even
  start: the preflight said "no provider/model configured" - the files were simply
  gone). The runner now copies each pair's metric ledger **and** its session metas into
  `ledger-snapshots/` under the experiment root as soon as the pair finishes. A metric row
  is a projection of the session meta, so the meta holds the facts: when a row is lost,
  it can be rebuilt from the meta, and the rebuild merges by id so it never drops a row
  the live ledger has.

- **One point is not a direction, on every chart that counts runs.** The training chart
  already said "too few comparable runs to show a trend"; the across-games charts (cash,
  operating profit, capability) did not, so with one run in the ledger a reader would
  take that point for a direction - an invented trend. The rule now lives in one place,
  because two charts each writing "fewer than two points" would drift apart, the same
  reason the bar geometry has a single implementation.

- **A replay panel with no readings says why.** The panel opens the newest run, and the
  newest run is often the one that never finished (stopped, cut off by the provider, a
  demo run). Its panel then showed six readings of "not measured" and zeros, which reads
  like a broken dashboard rather than a fact. It now says why: this run has no ledger
  row, it never finished a comparable window, so the readings below are "not measured",
  not zero.

- **The dashboard no longer scrolls sideways on a narrow screen.** On a 430px-wide
  window the History and Compare pages were wider than the viewport, so a reader had to
  drag the page sideways to finish reading it. Four causes, all fixed: the wrapper around
  wide tables had no styling at all, grid children refused to shrink, the header's brand
  and navigation did not wrap, and the row of exclusion chips did not wrap. Wide content
  now scrolls inside its own box, which is where it belongs; the page itself no longer
  moves sideways.
- **The smoke check now guards that.** Every page is loaded at 430px and must not overflow
  the viewport, and no content may spill out of its own box. The check needs pages with
  content, so the smoke check now writes a small synthetic ledger into its own temporary
  data directory: without rows there are no wide tables, and without wide tables the
  check would always pass. Breaking the wrapper rule on purpose makes the smoke check
  fail, which is how we know it is not idling.

- **Every chart now has a name, a keyboard stop, and a pointer to the numbers.**
  A uPlot chart is a canvas inside a div, so a screen reader found **nothing** there: no
  title, no values, no way in. The chart host now carries `role="img"` and `tabindex="0"`,
  is named by the heading it sits under (`aria-labelledby`) and points at the table that
  carries the same numbers (`aria-describedby`). Where a page has no heading to point at,
  the name is built from the series' names and their latest values - a missing reading reads
  as a dash, never as zero. The name goes through the page's i18n runtime and is recomputed
  when the language changes, because an attribute is not a text node and nothing translates
  it for us.

- **The Live page now answers "what did it build" with bars instead of a table of numbers.** The
  routes and the map's cargo sat inside the Diagnostics fold as bare numbers, so the reader had to
  open a fold and then compare the numbers in their head. Both moved into the main view, and every
  measurable column now carries a bar: delivered, waiting and income per game day for each line;
  produced and transported for each cargo; produced and transported for each industry; delivered
  freight for this company; and population for each town in the sample.

  The bars obey three rules. Each is scaled to **its own column**, so a large delivered count
  cannot stretch the waiting bar - with one exception, and the exception has a reason: produced and
  transported are the same unit (tons), so they share one scale and the reader can see that
  transport exceeded production. The income bar is **signed**: it grows left for a loss, so a line
  that loses money is visible at a glance. And a **missing reading gets no bar at all**, while a
  real zero gets an empty track: "not measured" is not zero, and zero is not "a little bit
  happened".

- **The across-games list reads as a comparison.** Eleven runs, a column of
  numbers each, and the reader had to compare them by eye. The operating
  profit per day, the number of lines and the token count now carry bars,
  each column scaled to itself, and the profit bar is signed so a run that
  lost money grows to the left of the zero line. The Compare page's runs
  list got the same treatment for its "delivered per day" column.
- **The Configure page shows the knobs' names.** The next-run preview
  printed the server's knob ids - "freeform", "treatment", "off" - in the
  Chinese interface. Those ids travel back in the request, so the page now
  shows their display name and keeps the id underneath.
- **The chart legend is a readout.** uPlot's live legend writes a dash when no point is selected,
  so a reader glancing at a chart saw three dashes and no numbers at all. Each series now shows its
  latest value whenever no point is selected, formatted the same way the hovered value is. The
  stacked charts also carry an axis name now, so their legend says "turn" instead of the bare
  letter "x".



- **The contract types moved to a layer of their own.** The shape of a run manifest, a session,
  a metric row and a route's statistics were declared in the modules that happened to implement
  them, so the offline statistics layer had to import from the online decision layer to read a
  type. The runtime graph was acyclic, but the type graph had three cycles - which meant a change
  to a type in one layer reached into the other, and every such change had to be checked in both
  directions. The shared shapes now live in `src/types.ts`, the two pure functions both layers
  need live in `src/util/`, and a guard fails the build if the type graph grows a cycle again or
  if the statistics layer imports from the decision layer.


- **The verdict now says what to do next.**
  A verdict card answered "is it decided" and "why", but never "what now" - so a reader who saw
  "not determinable" had to guess between *collect more pairs*, *collect more runs on one arm* and
  *retry the cells the provider's quota cut off*. The server now sends a structured next step
  (`id`, `count`, `unit`, `arm`, `thenPairs`, `seeds`) and the page turns it into one localized line
  under the card. On real data the two quota-killed pairs (seed 22, 44) are reported as **worth
  retrying** (missing samples, not bad ones), and after the retry the reader learns 4 more pairs
  are needed.

- **The operator can now say what a model costs.** `minimax-cn`'s models carry a price of 0 in
  pi-ai's catalog, so the spend was permanently "not measured" and a cost cap could never be
  enforced - the server refused it by name. The operator can now write a `prices.json` next to
  `llm.json` in the data dir (0600, per provider and model, USD per 1M tokens): with it the spend
  becomes a measurement and the cost cap really stops the run; without it everything is as before
  (still "not measured", still refused by name). The catalog's own price is only a fallback - the
  operator knows what they pay, and a missing file is never read as "free".
- **A half-written price table is refused, and the reader is told which half is missing.** A table
  that priced only the input tokens would leave the output tokens - the bigger half of a reasoning
  model's bill - at zero: the spend would look measured while quietly missing half of it. A table
  must therefore price both `input` and `output`, or it does not apply at all. The server now says
  **which** gap it is ("no price table" vs "the price does not cover input and output"), the reason
  travels with the run (manifest, telemetry, history), and a custom endpoint reads the same file
  under the same rules.
- **The Live page stopped rebuilding its event list on every frame.** A real browser against a
  real run measured **8,205 DOM mutations per second** - the audit's bad number was 12.5k/s, so
  the old fix had never worked. Two causes: the page opened **two** WebSockets (Alpine calls
  `init()` automatically and the page also wrote `x-init="init()"`, so every event arrived
  twice), and the events' identities were **not unique** (the game-clock event was stamped
  `seq: 0`), so the list's keys repeated and Alpine had to tear the whole list down and rebuild
  it. Now the page opens one socket and the world state - the one writer of the event list -
  stamps every event with a unique number, so the list updates incrementally. Measured:
  **8,205 -> 445 mutations per second**. The dashboard smoke check now counts the sockets.
- **A run that finished its horizon is no longer voided by a pause at the end.** The cadence
  regime freezes the world while the model thinks, so the world is *still frozen* when the last
  decision ends; a run that played its full horizon was therefore excluded as "stopped (paused)"
  and the whole pair was thrown away. Excluding a run is about "the result never finished", which
  a completed run cannot be. One real pair (seed 55) became usable because of this.
- **The next step no longer proposes retrying a cell that already has a pair.** A cell the
  provider's quota cut off is worth retrying - until it has been retried successfully.

- **Re-running a pair now measures the same thing as the first attempt.** A pair's dose is what
  *that* pair's control arm produced, so the memory ledgers are cleared before each pair (the
  metric rows stay - they are the record). Without this, a retry injected the previous pair's
  lessons as well, so the dose grew with every retry and that pair's treatment was not the same
  treatment as the other pairs'.
- **The same map is not two samples.** If a seed ends up with two usable pairs - which is what a
  re-run leaves behind - the second is now excluded by name instead of being counted. Counting it
  would understate the spread and make the interval come out too narrow.

- **A running batch no longer blocks the dashboard's start button.** Starting a run from the
  dashboard failed with "ports already in use: 3977, 3979", naming an experiment's own game as
  the holder: the batch runner never set the port variables, so it used the same defaults as the
  interactive dashboard. The batch now uses its own range (4977/4979), an explicitly configured
  port still wins, and a guard keeps the two defaults from drifting back together. Verified with
  both alive at once.

- **An exclusion reason is now localized by its id.** The Chinese interface was showing
  "measurement window never opened": the server's reason is English prose, so the page could only
  translate it by matching the whole sentence, and one reason had no entry. The server now sends
  the id of the run-level exclusion that voided a pair, the page looks the reason up by id, the six
  server-owned sentences that had been copied into the locale table are gone, and a guard says every
  exclusion id must have a Chinese entry.

- **A next step never promises what the design cannot deliver.**
  The growth axis analyses at most the first 10 runs (a pre-registered cap), so its required n can
  exceed what more runs could ever reach - the dashboard used to say "run 44 more" for a number
  that would never be read. It now says the axis cannot be decided under its cap.
- **The outcome class reaches the page with the server's own wording.**
  A run's outcome class (`provider_failed`, `action_budget_spent`, ...) is an **id**, and the page
  localizes ids by lookup - but the ledger row carried only the id, so the dashboard showed a
  **code** where a fact should be. The row now carries the server's sentence as well
  (`outcomeLabel`), and the page falls back to that.

- **Localized values now follow the language, everywhere.**
  Alpine re-runs an expression only when a reactive dependency it read changes, and the language
  used to be a dependency only where a getter happened to read `this.localeTick` - so a getter that
  forgot it froze in the language of the first paint (measured on hardware: the Chinese interface
  showed `provider_failed` and English reason prose after switching to Chinese). The **lookup itself**
  now depends on the language (a shared counter `term()` reads), so any expression showing a
  localized word re-runs on a switch, with no per-getter bookkeeping to forget.

- **A guard for the pages' own words.** Every id the pages look up must have a Chinese entry, and a
  fallback must never be a raw id (`not_measured` is a code, "not measured" is a fact).- **The History page has one navigation, not two.** The header had four anchor chips
  (conclusion / training / runs / memory) *and* a main navigation, so a reader could not
  tell which one to use. The chips are gone; the section titles now stick below the header
  instead, so scrolling says where you are without a second control to click.

- **The "page not found" answer is now a page of the dashboard.** It used to be a bare English
  string with no theme, navigation or language switch, which read as "the dashboard is broken"
  and leaked a whole page of English into the Chinese interface. It now has the same shell as
  every other page, says which address was asked for, and lists the pages **this process**
  serves (the route table lives in the running process, so an older dashboard serves fewer).

- **A Chinese badge can no longer collapse into a vertical strip.** A flex row narrower than
  its label squeezed "已被取代" into four one-character lines - a defect no unit test can see
  and one that only appears when the container is narrow. Short labels now keep their width
  and never break, and the smoke check walks every page in the Chinese interface and fails
  if any element renders two or more Chinese characters one per line.

- **The Memory panel now separates what the agent did from how the game ended.**
  The lesson library was one wall of text in which a reader could not find "what did the
  agent do last time". Lessons are now two collapsible groups - **actions** (the executor
  reported which builds) and **results** (a reading of how the game ended) - and the split
  is the server's call (`src/evolution/lesson-kind.ts`), not the page's. Each lesson is one
  line with its evidence folded away, so the actions fit on one screen. The retired `do` /
  `avoid` badge is gone: experience is an observation, not an instruction.

- **An unknown cost now says why it is unknown, in every language.** A model with no price table
  reports no spend, and the bare word "unknown" did not say **which** reading was missing - the
  token count sits right next to it, so the reader took the token number for the price. The cost
  now reads "unknown (no price table)", and the run list labels tokens and spend with their own
  words. That phrase was then glued into a longer line, so the message table's whole-text rule
  never matched it and the Chinese interface showed "花费 unknown (no price table)" (measured on
  the real experiment); it is now looked up **by id**, so it is already in the reader's language.

- **The two-arm verdict sentence is now a template.** The page composed it in English with the
  difference in it ("runs with lessons ended better by \u00a312 on average") - a sentence with a number
  in it can never be matched by whole-string lookup, so the Chinese interface showed English. The
  frame and the direction words are now vocabulary entries, and the page fills the numbers in.

- **A named exclusion now carries an id, so the Chinese interface stops leaking the server's English.**
  The server said why a run is not comparable as an English sentence ("provider quota exhausted"), and
  the page could only copy it - so the Chinese dashboard showed English in the middle of a Chinese
  sentence, and a sentence with numbers in it cannot be translated by whole-string matching anyway.
  The exclusion is now a **closed set of ids** (`not_measured`, `provider_quota_exhausted`,
  `cadence_not_honoured`, ...) with the server's sentence as the fallback: the page localizes by id, the
  server keeps one canonical wording, and a new id without a translation fails the gate.

- **The History page now shows the paired memory comparison.** The Memory panel gained the statistic
  the memory question is actually asked with: **one card per denominator** (operating profit per game
  day and per decision - the two can disagree, and the company reading is not a strategy reading),
  the **server's verdict** as a word, the **number of pairs** a pre-registered effect would need beside
  it, and every **voided pair by name** (an intervention that never arrived is not a difference of
  zero). The page computes none of it: the per-pair differences, the interval, the paired CV and the
  required n all come from the server, so the page and the experiment runner share one implementation.
  The wording stays the server's - the readings and the exclusion reasons carry ids, and the front end
  localizes them by id with the server's own sentence as the fallback.

- **The paired comparison is now product code.** The memory question is asked with **paired**
  differences (same map, one pair per seed), and that statistic used to live in a throwaway script -
  so a new scaffold could not reproduce it. The server now computes it: per-pair differences, a
  bootstrap 95% interval, the **paired CV**, and the number of pairs a pre-registered effect would
  need. Three rules come with it: a pair whose intervention never arrived is **voided by name**
  (not counted as a zero difference), a missing reading stays missing (not zero), and an interval
  that includes 0 means **"not determinable"** with the required n attached. Both denominators
  (per game day, per decision) are computed server-side; the page and the experiment runner share
  the one implementation.

- **`--decision-cadence-days N`: two decisions are at least N game days apart.** The decision loop was
  triggered by events, so how long the model thought decided where the next decision landed: two runs on
  the same seed covered **711 game days and 400** - two different lengths of work, compared as if they were
  the same one. The knob pins the gap between two decisions to N game days, and turns on the verified
  freeze while it is on (the world stands still while the model thinks, otherwise the cadence only hides
  the window difference). A run that declares a cadence but did not freeze for every decision is excluded
  by name ("cadence not honoured"). Default 0 = off, so old runs keep their meaning.

- **The dashboard now shows the evidence behind the numbers, not just the verdict.** The History page gained a **capability trend** (delivered or operating profit, per line or per vehicle) on its own chart - one axis at a time, because the units differ and a shared scale would be a lie. The Compare page's normalised table has **two modes**: the model means and the **per-run rows behind them**, so every average can be checked against the runs that produced it. The Live page gained a **"why?" button per line**, which opens the **route diagnosis** - the same server-side reason the agent's `diagnose_route` tool gets, with the facts split into loading end and unloading end, and "not measured" shown as such instead of 0.

- **The dashboard now shows what the last experiments measured.** The History page lists each run's **operating profit per game
day** (the promotion gate's own measure) and its **route count**, and draws the operating-profit trend on its own chart (separate
from the cash chart - the units differ). Every strategy card now shows the **per-game readings** behind its average ("3 games: -1.3,
16.4, 48.9 (mean 21.3)"), so a promotion's evidence is visible, not just its verdict. The Compare page gained the **normalised
readings** table (delivered and operating profit per line and per vehicle, with medians).

- **The benchmark can now answer "how much does one line deliver".** The result axis measured a **total**, and a total's spread is decided by how many
lines a run built - a building strategy, not the model's ability, which is why the matrix could not separate the two models. Four normalised axes are now
measured and paired: delivered and operating profit **per line** and **per vehicle**. A run that built no line is **not comparable** on the per-line axis, so
it is left out there rather than counted as zero; a missing reading stays "not measured".

- **`--context-budget-tokens N` (and `LLM_CONTEXT_BUDGET_TOKENS`): a token budget for the conversation the model
  sees.** The history was pruned by *message count* ("the last 40 messages"), which is not a cost limit: one
  `observe` payload is thousands of tokens of JSON, so a real run sent 87-108k tokens per request and 650-830k per
  game - the cost grew with the number of decisions. The budget trims by tokens instead, never leaves an orphaned
  tool result at the head of the window, and always keeps the current decision visible. It changes what the model
  sees, so it is recorded in the run manifest. The default is off (0) until the effect is measured.

- **The company now has an operating profit of its own.** The engine reports each vehicle's profit "so far this year", so the number drops when the year turns and a sold vehicle takes its history with it. The harness now keeps its own ledger: the first reading is only a baseline, later readings add the difference, a sold vehicle's
  profit stays on the books, and a year turn moves the reference point instead of clearing the total. It is
  **operating profit** (freight revenue minus running cost) - not the net cash flow, which also contains building,
  vehicles and interest - and it says when it is only a **lower bound**. Compare gained an operating-profit axis.

- **A probe can now answer whether the same savegame gives the same run.** `scripts/determinism-probe.ts` copies a map, starts two servers from
it (`-g <savegame>`), sends the same command to both and compares the money trajectories: **two loads produced identical money levels**, so a
counterfactual fork is possible. A script's own state does **not** travel in a savegame, so both fork arms must start from it.

- **The model can now do the economics of a freight line before it spends.** `estimate_route` takes a cargo and two
  industries and answers with the engine's numbers: price per cargo unit over that distance (`GSCargo.GetCargoIncome`),
  and per truck its capacity, price and running cost (`GSEngine.GetCapacity/GetPrice/GetRunningCost`). Every figure
carries its direction - revenue is an **upper** bound, cost a **lower** bound - and the tool does **not** say whether the line pays off.

- **A freight line that looked dead is not dead - and the model can now ask why.** 290 units of coal waited at the loading station and the
run delivered nothing (real machine, seed 4242). It is not broken: the vehicles stop, load 20 tons, unload, and the cargo monitor records
`own_by_industry = [{COAL, 53, 10}]` - the run was too short for a **round trip** (177 tiles each way), the first visit preceding the mine's
first production. The read-only `diagnose_route` tool reports where the vehicles are and what waits at each end; the server names a reason
from the engine's own criteria (unloading end accepts this cargo, loading end's rating zero, stop reachable by road).

- **The full map is now one question away.** The observation carries a **sample** of the industries (the top producers)
and only the cargo types that had production - small, but the model cannot tell "no production" from "not measured".
Two read-only tools (`get_industries`, `get_cargo`) now fetch the whole thing on demand, and the Run page's industry
table has an **expand all** button. Sample and full list come from **one scan**.

- **The server's own vocabulary is now translated too - by id.** The outcome classes, the problem codes, the delivery measures and the knob values are the
**server's** wording, and the server keeps exactly one canonical wording of them. The front end now looks them up **by id** (`outcome.token_cap`,
`problem.no_credential`) and falls back to the server's text when it has no translation. A test checks the table's coverage against the server's own lists.

- **The Chinese interface now covers the text the scripts render too**, and it keeps up with the language. The hints, empty states, legends and labels the
pages draw at runtime - about 440 more strings - are translated. Two timing faults are gone: the translation of newly rendered text was scheduled on
`requestAnimationFrame`, which only runs while the page is painted (in a background tab everything drawn afterwards stayed English, silently), and the
framework started in a microtask - before the language runtime had initialised - so the first paint was in the default language.

- **The dashboard's Chinese interface is now complete for its static copy.** Every visible sentence in the four pages (Run /
Compare / History / Configure) has a Chinese translation - 324 of them, where before 226 silently fell back to English. The
pages also had Chinese text hard-coded in the markup, so the **English** interface showed half-Chinese captions.

- **The freight axis has a paired comparison.** A benchmark comparison now also reports **cargo delivered per game day**
(the game script's cargo monitor, cargo half only - a different measure from the main axis, never added to it).
Passengers are not in it: the monitor does not count them, and a run with no cargo reading is **not measured**, not zero.

- **The freight numbers reach the screen, and a freight line says how much it delivered.** The server had been computing them
for a while - the scorecard splits cargo from passengers, and the attribution knows what each freight line delivered - but
neither was drawn anywhere. The Run page's route table now has a **Delivered** column (how much that line delivered; a
delivery that cannot be attributed to one line says so instead of showing a number, and a line with no reading shows a dash),
a freight route shows its two **industries** rather than two towns, and the Compare page draws the **cargo / passenger**
split on the Result axis, with the server's own wording of what the split measures. The per-line figure was always a
**derived** number (the engine does not record which vehicle delivered what where), and there was nothing to derive it from:
the script reported cargo totals but dropped the destination, and the route table did not say which industries a line served.
The script now also reports the **per (cargo, receiving industry)** and the **two industry ids of every freight line**, and
the harness attributes each delivery to the one line that serves that cargo at that industry; when several of our lines share
it the delivery is **not split** but reported as unattributable with the reason, and when no line of ours serves it, it is
reported separately rather than dropped. The decision ledger had one shape ("two towns"), so a freight line could arrive as
`null/null` - and those sentences are injected into the model's context: passenger and freight routes are now **two explicit
record kinds**, and the injected sentence says what the line really is, including how much it delivered and that the figure
is derived. Real machine (seed 4242, a coal line 28 -> 53): 160 tonnes attributed to that line, and no fact has a null end.

- **The paired comparison now answers on every axis.** It used to compute exactly one metric - cargo
+ passengers delivered per game day - so the efficiency axis (delivered per 1M tokens) and the
stability axis (share of tool calls that failed) had **no paired interval at all**. That is how "the
efficiency axis looks separable" could sit in a plan for a whole benchmark round without ever being
a verdict. The comparison is now a function of the axis; the registry of comparable metrics owns the
wording (what is counted, in what unit, which way is better) so report and page cannot drift apart;
the report and the Compare page list **every** axis with its verdict, its n and its interval. Growth
stays out on purpose (its metric is a slope across runs) and a pair with a missing reading on one side
is dropped, not counted as a zero difference. The verdict states a **direction**, which on the
efficiency axis is the *worse* one - so the server also says **which model came out better**.

operating profit per game day rose from +4.57/+5.06 to **+48.27/+25.49**, and the tokens per delivered unit **halved**. The default is now 24.


- **The two arms of a comparison are now measured over the same window.** One arm took its runs
  from the set that reached its declared horizon and the other took every run, including the
  short ones. The difference between the arms therefore mixed two things: the effect of the
  intervention and the length of the window. A run that stopped early spends less, so its mean is
  higher - which is why a short run in one arm could read as the other arm being worse. On this
  repository's own data the sign of the difference flipped: the control arm's mean went from
  96511 over five runs to 50118 over four, and the difference went from -30501 to +15892.
  **Numbers published under the old rule must not be mixed with the new ones.** The page now also
  says, per arm, how many runs the window rule removed. The paired statistics do not use this
  function, so the six-pair conclusion is unchanged.


- **A comparison cell that ran out of quota is no longer recorded as a finished cell.** The
  launcher returns an exit code - `3` means the provider's quota ran out - and the serve path
  used to throw it away. The queue then saw a cell that had not thrown, and wrote it down as
  done: a cell that never ran became a measured sample, with nothing on the page to show that
  it was missing. It now has a state of its own, "the quota ran out", which is counted apart
  from failures because the quota comes back and the cell can be run again.
- **A run that ends before the start call returns stays ended.** The supervisor marked the run
  as running after the start call returned, so a launcher that returned at once had its ending
  overwritten - the run showed as running forever on the page, and the exit code was lost.
- **The comparison page can now change language without leaving half-translated sentences.**
  The lookup this page used did not read the language counter, so the wording it had already
  computed stayed in the old language. A guard now checks every file that looks a term up.


- **The written session now says which price gap it was in.** A session's totals have two
  writers - one when the run ends, one after every decision - and the session store replaces the
  totals wholesale, so the second erased what the first had written. The file on disk said
  "unknown" with no reason, and anything reading only that file could not tell a model with no
  price table from one whose price table covers only some of what it was charged for.
- **A run stopped by a person is now marked as such.** The runner's comment promises that all
  three paths that hold the world still write the same place; only the agent's own did. A run a
  person stopped and left there had no mark, and the arms comparison filters on exactly that
  mark, so it stayed in the average as if the model had merely failed to learn.


- **The reflection no longer divides a run's profit by the wrong number.** "How much did each
  question earn" is divided by the number of **answers** the model gave, not by the number of
  times it was asked: a call the provider refused is not an action. A run with two answers and
  six rate limits read 7,861 per decision when divided by two and 1,965 when divided by eight -
  and the reflection saw the smaller number. Those facts become lessons, and lessons are injected
  into every later run, so a run cut short by the provider was teaching every run after it that
  each action earned a quarter of what it did. The session outcome already used the right
  denominator; now the reflection does too.

- **"Infinity min" is gone.** With no agent activity recorded at all, the idle minutes were
  `Infinity`, and the page printed that as a duration it had never observed. It now says the agent
  has left no activity record at all, which is what was actually known.
- **A missing reading is no longer reported as a number.** The town table folded an unmeasured
  population into zero, and the sample's total added that town as zero too, so the page reported
  "this sample holds 16,431 people" while part of that number was ours. A missing population stays
  missing, gets no bar, sorts last, and makes the sample total unknown. The same folding was
  happening in the industry table.
- **The bare tables have a skeleton.** Several tables on the Live page carry no class, so they fell
  back to the browser default (one pixel of padding, no separators) and the Chinese headers ran
  into each other: "货物/产量/运量/库存" became one unreadable run. Every table now shares one
  skeleton.
- **The legend shows formatted numbers.** The legend read the wrong series when it wrote a value
  (uPlot's series array starts with the x row), found no formatter, and printed the raw number -
  "-3.2784810265228" where the axis said "-£3".
- **A bar no longer claims more than the reading says.** On the real
  experiment data the Reliability axis drew a full-width bar for a 14.3%
  tool failure rate: the bars were scaled against the largest value on
  their axis, and with one model on the axis that largest value is the
  reading itself. A rate has its own scale (0 to 100 percent), so the bar
  is that rate, whether there is one model or ten. The Growth axis had the
  same problem from the other side: it is a verdict - rising, falling, not
  determinable - not a quantity, and a falling verdict was drawn as a bar
  two percent wide, which reads as "almost nothing". A verdict has no
  length, so it has a badge now.
- **The model list's freshness line can be translated.** It carries counts,
  which change every time the provider is refreshed, so it could never be
  matched as a whole string. It is a template with placeholders now, and
  the count and the noun are separate placeholders so English can still say
  "1 model" and not "1 models".
- **A chart with a single run is no longer blank.** uPlot cannot draw a line from one point and the
  points were off, so a reader saw an empty plot and could not tell a broken chart from a reading
  of zero. The single point is drawn now.
- **The timeline's "Delivered 0" no longer stays English** in the Chinese interface: that one label
  had no entry in the vocabulary while the five labels next to it did.
- (the older fixes moved to `docs/archive/CHANGELOG-UNRELEASED-FIXES.md`)

## [0.6.0] 及更早

已发布版本（v0.1.0 – v0.6.0）的完整记录见 **[`docs/archive/CHANGELOG-0.1-0.6.md`](docs/archive/CHANGELOG-0.1-0.6.md)** （冻结归档：不再维护；本文件只留未发布的变化）。
