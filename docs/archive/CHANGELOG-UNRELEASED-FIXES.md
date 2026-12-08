# CHANGELOG — 归档：早期版本的修复记录

> **冻结归档：不再维护，不是当前权威。** 这些条目是 2026-12 之前各次发布的
> 「改了什么」，已从 `CHANGELOG.md` 移出以保持它只留**未发布**的变化
> （`AGENTS.md` §9.1b 的减法义务：主文档只留当前权威内容，历史进 `docs/archive/`）。
> **现状判断请读 `CHANGELOG.md` 与 `SPEC.md`**，不要读这里。
>
> **指针**：`CHANGELOG.md`（未发布的变化）· `docs/archive/CHANGELOG-0.1-0.6.md`
> （v0.1.0 – v0.6.0）· `SPEC.md`（**仍然为真的事实**）· `MEMORY.md`（教训）。

### Fixed

- **The run list covers a whole experiment.** The runs of an experiment live in its
  **pair directories** (`pair-*/sessions/`), but the sessions index was read from the
  **root only** ⇒ `/api/sessions` answered "0 runs" ⇒ the History page's run list and
  the replay panel were **empty** for a real experiment, while the same screen's
  ledger-backed tiles said "6 comparable runs" - **two truths on one screen**. The
  sessions index now reads the same scope as the ledger (the data dir plus every pair
  directory), the same id is listed once, and a run can be opened, replayed and
  diagnosed from wherever it lives.
- **One chart implementation for the whole site.** The training chart was the
  last hand-drawn SVG: it had no ticks, no labels and no hover readout, and -
  worse - its line **jumped over the excluded runs**, drawing a continuity that
  does not exist. It is now drawn with the same library as every other chart,
  where a missing reading **breaks** the line and the excluded runs are dots
  without a line.
- **A chart now says which point you are looking at.** uPlot printed the raw
  sample index in the legend's x cell ("x: 0"), so a reader could not tell
  which run a number belonged to. The cell now shows the **label** of the
  hovered point (the run, the pair) and names the axis at rest ("run",
  "each pair"), and the capability chart states its axes ("x: run (by start
  time) · y: delivered (per line)").
- **The run list shows the experiment's structure.** The runs of a pair now
  sit next to each other (the control arm first) under a header that names the
  pair and its map, and every run carries its **arm** as a badge. Before this
  the list was in reverse-chronological order with no arm anywhere, so in a
  paired experiment the reader could not tell the control run from the treated
  one - the pairing was invisible even though the data had it.
- **One range for every reader of a data dir.** The experiment runner's own
  verdict read `<dataDir>/sessions` and therefore reported **0 runs** of
  reflection for a whole experiment (the runs live in `pair-<n>-seed<n>/`).
  It now sees **8 runs, 73 record-tool calls and 51 saved lessons** on the
  real experiment. A guard now fails the build when a new reader picks its own
  scope instead of the shared one (`src/evolution/pair-layout.ts`).
- **One verdict card for every verdict.** The paired comparison, the two-arm
  comparison and the growth trend now render through the **same** shape: the
  server sends a verdict **id**, the **state** of the reading and the numbers,
  and the page localizes the id and writes the numbers out. Before this the
  three verdicts were three different things - the paired one was rebuilt in the
  page, the other two were the server's English sentences pasted into the
  Chinese interface (`Not enough runs to compare: ...`, `slope -2.04/run, 95%
  CI [...] includes 0 ...`), so a reader could not tell them apart and could
  not read them in their own language.
- **Four readings, four shapes.** "Measured", "not measured", "failed" and
  "excluded" are four different facts, so they now look different: a solid
  badge, a dashed hollow badge, a red badge and a hatched badge. A number that
  was never taken can no longer be mistaken for a measured zero.
- **A comparison that is not established shows no number.** Below the sample
  floor the two-arm verdict reports the **named** gap ("the with-lessons arm has
  2 runs, 5 are needed") instead of a difference nobody should believe yet.
- **The pairing is visible.** The memory experiment's pairs are drawn as a dot
  plot - one dot per pair, against the zero line and the mean - so the reader
  sees which arm was ahead on each map instead of two arms flattened into one
  line. The dots are **not** connected: the pairs are independent, and a line
  between them would draw a continuity that does not exist.
- **Chinese text stops standing up.** A narrow flex item or table header
  collapsed Chinese to one character per line ("已/被/取/代" instead of
  "已被取代"); short labels now keep their words together.
- **The last label of a chart is no longer cut off.** uPlot centres tick labels
  on their tick, so the last one hung over the right edge ("种子 3" instead of
  "种子 33"); the chart now reserves the room it needs.
- **The Dashboard picks up pairs that finish while it is open.** The experiment's pair
  directories are created *as the experiment runs*, so the directory list has to be
  recomputed per request - computed once, the page never saw the last pairs (the third
  pair finished while the page was open, and the panel still showed one).
- **The Dashboard can now show a whole experiment.** The experiment runner gives each
  pair its own data dir (so the memory dose never crosses pairs), which meant an
  experiment's runs were spread over those subdirectories - and the dashboard read
  only one dir, so pointing it at an experiment root reported **zero runs and zero
  pairs**: the paired panel was always empty on a real batch. The ledger layout now
  has one home (`src/evolution/pair-layout.ts`), shared by the runner and the server,
  and the dashboard reads the root plus every pair directory under it.
- **A cell the provider's quota cut short is now retried instead of thrown away.** The first
  real seed-11 pair (2026-12-03) showed the measurement never completing: the control arm
  reached the 400-day horizon, and the treatment arm was cut off by six consecutive 429s at
  day 365 - **with exit code 0**. The runner therefore believed the cell had run, so it did
  not retry, and 25 minutes of game plus a real dose (8 lessons, 14 route facts) were lost.
  The pair was voided by name, leaving **no usable pair at all**. The runner's own rule - a
  rate-limited cell is a missing sample, wait for the quota and run it again - was only wired
  to the **preflight**, where a run never starts. Three coupled defects are fixed: the **exit
  code** now says what the batch should do (3 = quota, retry; 1 = any other provider failure,
  retrying is pointless; 0 = a normal ending); the **pairing** no longer lets an excluded
  attempt consume a partner, so a successful retry still pairs (before, the failed attempt
  would have voided the pair and the retry was written off as "no partner"); and the **retry
  restores the memory ledgers** to the state the cell started from, so the retried pair
  measures the dose the plan promised instead of its own failed attempt's memory. The metric
  row records which kind of provider failure it was, and the exclusion reason now says
  "provider quota exhausted" (worth retrying) instead of "provider failed" (not worth
  retrying).
- **The wall clock no longer truncates the horizon it declares.** The wall clock is only a **safety
  cap** - the measurement unit is the simulated horizon - but the defaults were sized for the short runs (900 seconds for the experiment runner, 180 for the CLI). A declared 400-game-day run was therefore cut off **mid-way**: the first real pair stopped at **day 77** ("horizon 400 NOT reached"), so that run was not comparable, the pair was void, and a whole run's quota was spent for nothing. Measured (400-day horizon, 3 decisions, 30-day cadence): 1057 / 1419 / 1466 seconds. The cap now follows the horizon (4 seconds per game day plus a margin) and an explicit `--demo-seconds` still wins - the operator may know their machine is faster than the measured default. One rule, one place (`src/agent/wall-clock.ts`), so the CLI and the experiment runner cannot drift.

- **A run cut short by the provider is no longer reported as the wall clock.** The batch said one run
  "hit the wall-clock cap before the horizon", but that run had actually been cut off by **six provider rate-limit failures** - it never got near the cap. A named reason has to be the real one: an operator reading "wall-clock cap" goes looking at the machine, while the cause was the quota.

- **A chart legend is an axis's name, not a pattern match.** Two of the History charts' legends said
  something else than the axis they drew, in the Chinese interface: "Delivered / line" was rewritten as "交付 / line" by a leftover translation pattern whose source text no longer exists (a **mis- translation**, which is worse than no translation - the reader is told it is looking at "delivered" when the axis is "delivered per line"), and "Operating profit / game day" had no entry at all and stayed English. Every legend has its own entry now, the stale pattern is gone, and two guard tests keep the class of bug from coming back.

- **A pair is now a pair.** The experiment runner let every pair share one data dir and one seed:
  pair *i*'s treatment arm injected the lessons pairs 1..*i*-1 had accumulated (the dose grew with the pair index, so "memory helps" could not be told from "more memory helps"), and *n* pairs on one seed were *n* repeats of one map rather than *n* maps. Each pair now has its own dir and its own seed (`--seeds 11,22,33`). The memory arm's dose comes from the previous run in its dir, so it must run second; running it first leaves it with nothing to inject and the pair measures nothing - silently. The runner now refuses that order **by name before it spends a token** (a freeze comparison may still alternate: its intervention does not depend on the order).

- **The experiment runner kills a run that cannot end.** A run's own wall-clock cap is soft while a
  decision is in flight (a throttled provider can hold a request open), so the cap never fires and the batch waits forever on a slot that will not come. Each run is now wrapped in a hard timeout (the run's cap plus ten minutes, or `--run-timeout-seconds`).

- **A spent provider quota no longer reads as a broken setup.** When the Token Plan quota runs out,
  the preflight refused the run: the game never started, so a batch lost a 20-minute slot, and the message said to check the key - the key was fine, the quota was spent. The preflight now reads the provider's own words ("429", "rate_limit_error") and reports a rate limit as a rate limit (it refills by itself). The CLI exits with **3** for that case, and the experiment runner waits (`--rate-limit-wait-seconds`, 15 minutes by default) and retries the same cell instead of writing it off as a broken sample. Every other failure (a rejected key, a malformed request, a dropped connection) still fails fast and still says to check the key.

- **A comparison now runs what its plan promised.** The plan carried the action budget, but the launch
  did not pass it on - the cells ran with the default instead - and the decision cadence was not in the plan at all, so two cells decided on different game days and measured different windows (the same seed once produced 711 days against 400). The plan now carries the cadence, every cell gets the plan's budget and cadence, and a comparison of more than one cell without a cadence is refused by name ("the cells would decide on different game days"). The Compare page has the knob (30 game days by default). The experiment runner refuses to start a multi-game experiment without one - the games would decide on different game days and each would be measured over a different window.
- **The provider's failures no longer end up inside the readings.** A real run showed what a rate limit
  does to the numbers: the model answered twice, then failed six times in a row. The per-decision readings divided by the decisions *started* (8) instead of the actions taken (2), so the failures diluted the reading; the metric row dropped the fact that the provider had failed, so a run whose actions were cut short read as a good one ("delivered 2,719"); and the exclusion said "horizon not reached", pressing two different reasons into one name. The denominator is now the model's answers, the two ending facts are projected into the row, a provider failure is its own named exclusion, and the denominator travels with the reading.
- **A tool call refused by the framework is no longer counted as a tool failure.** The budget stops the
  agent on purpose and the tool never runs; counting that as "the model used the tools badly" blames the model for the harness's decision. A real check on the same seed found 27 "failures" of which **0** were budget refusals and **27** were real tool errors - the two can now be told apart in the audit, in the telemetry and on the Live page (a separate "Budget refusals" count). Older runs, which have no such field, keep the old reading.

- **A spent tool budget now ends the turn.** A real run made 56 tool calls in one decision: 24 ran,
  32 were refused - and every refusal costs a request, because the model has to be told. The model kept asking (it had a plan to keep the queue full), so half the decision's tokens went into refusals. A refusal now ends the turn: the model gets the same reason as before and then gets to answer. The same run on the same seed wastes four calls instead of thirty-two.
- **The Live page shows the run's own score.** The Result panel had money, fleet and tokens but not the
  number the run is measured by. Delivered and delivered per game day are now on the page, computed by the server from the same source as the metric row, so the page and the ledger cannot disagree.
- **A run now names the two ways it can end by design.** The action budget running out and the provider
  refusing too many calls were reported as something else - usually the wall-clock cap, which reads like the run was too slow rather than finished or broken. Both are classes of their own now, with the facts that produce them recorded on the session.
- **The dashboard speaks Chinese in more places.** The outcome badge showed a raw class id, and the Live
  page's small print ("not measured yet", "no run is active", "no error") stayed English inside a Chinese interface.

- **A rate-limited provider no longer ends the run, eats the action budget, or hides.** A real run on
  2026-12-01 showed what a provider that says no does to a run: eleven model calls failed, the run never recovered, and the page only said that the agent had been silent for forty-two minutes. The provider's own words now travel with the step, count as a fault, and show up in the page's runtime issues - so a rate limit, a rejected key and a dead network stop looking the same. A failed call is not an action, so it no longer consumes the action budget (the budget counts answers; the failed calls are counted separately). A failed call re-arms the trigger and is retried with a backoff (15s to 300s, a knob: `LLM_FAILURE_BACKOFF_MS`), so the agent resumes by itself once the provider answers again; a provider that never recovers ends the run and says why. And when the action budget is spent, the page names it instead of telling the user to wait for an action that will never come.
- **The transcript window no longer breaks the tool calls it keeps.** The window cut the transcript in
  the middle of a tool call, so a request carried a tool result whose call had been cut away, and the provider refused the whole request (`tool result's tool id ... not found`). One decision with 29 tool calls was enough to trigger it, and the run degenerated into one decision and no deliveries. The window now cuts at a decision boundary, so every request starts where the provider requires it to start and every tool call keeps its result. The token budget follows the same rule, and its meaning is now explicit: it trims the history, it cannot trim the decision in progress - the size of a decision is bounded by the tool budget.
- **The Chinese interface no longer flashes English.** Alpine writes the English source text into
  every label it re-renders, and the translation used to arrive one task later - a task boundary the browser may paint in between. The translation now happens inside the mutation observer, before the browser can paint. The dashboard smoke check watches for it in a real browser: it re-renders a label and reads the DOM right after each mutation, and it fails if the English is ever observable.
- **The reachability probe waits long enough for a thinking model.** MiniMax-M3.1-Flash thinks before
  its first token (2.8-4s measured, more when the provider is busy), and the old 15-second window called a working key unreachable - refusing to start the run at all, with a hint about the key.

- **A failed run kept the game running, and the next run blamed the ports.** The agent starts the game before
  it builds the model client, so a failure in between (an unknown model, for instance) left the OpenTTD process alive and holding the admin and game ports. The next run then failed with `ports: already in use: 3977, 3979`, which points at the user's configuration instead of at the previous run. The process now belongs to the wrapper and is stopped on every exit path, and a port conflict **names the holder** (pid and command line) and reaps the orphan game this machine started for an earlier run - a process the user did not start is left alone.

- **A failed model refresh deleted the models it had found before.** `minimax-cn`'s model-list endpoint
  answers `401` even with a valid key, so every "refresh model list" failed - and the empty result was written back as the new complete list, which erased `MiniMax-M3.1-Flash` from the cache. After that, every run refused with `provider "minimax-cn" does not know model "MiniMax-M3.1-Flash"`. A failed refresh now keeps the last known list (both in memory and on disk); "the refresh failed" and "this provider has no models" are no longer the same answer.

- **The Providers page could not be used for a model that only a live refresh can reveal.** Typing a key, picking
  `minimax-cn` and pressing "refresh model list" failed with `no credential configured`, while saving the key failed with `unknown model` - because the bundled snapshot has no `MiniMax-M3.1-Flash` and an unauthenticated refresh is skipped by the provider layer. The two refused each other: no key before the refresh, no valid model before the key. A key is now a **provider-level** fact and can be stored on its own (`POST /api/llm/credentials/:id`), a save stores the key before validating the model, and the page stores the typed key before it asks the provider for a list.

- **Providers page: the key comes first, the model below.** The model list is what the API key buys, but the
  page showed the model picker above the key field, so it read as "a model is needed before a key can be configured" - the opposite of the truth, and it deadlocked the user (MEMORY D139). The order is now provider, then API key, then model; without a key the model picker is disabled **and says why** (a control that looks clickable but does nothing is indistinguishable from a bug); "Save key" stores the credential on its own, fetches the model list right away, and clears the field so no secret stays in the page.

- **Retiring a line that is still being built no longer throws an engine error.** The game script read its route registry without
asking whether the job was registered - and Squirrel's tables are strict: reading a key that does not exist throws `the index '1014' does not exist`. On a real run the agent retired a line that was still under construction, so the retirement never happened and the model read a meaningless "engine error" instead of the truth. Every write back to the registry now asks first ("not registered" -> a **named** failure: `retire_building` for a line still under construction, `retire_unknown` for one that does not exist, and the same for the fleet, cargo and engine writes).

- **A line that works is no longer diagnosed as broken.** The route diagnosis asked the game what a vehicle would carry if it were
refitted to the line's cargo - but the game only answers that for a vehicle **stopped in a depot**, and when it cannot answer it returns 4294967295 (the unsigned/signed conversion in OpenTTD's `res.Succeeded() ? refit_capacity : -1`, PR #15507). Every vehicle on the road read as that sentinel, so the diagnosis concluded that a **working** freight line "was never refitted to its cargo" and printed 4294967295 as a capacity in the panel. The sentinel is now reported as "not measured", a line whose vehicles carry none of the cargo gets its **own** named reason instead of being forced into one of the two measurable causes, "no fault found" no longer claims the vehicles can carry the cargo, and the diagnosis reports **the line it was asked about** (the executor's current job and its slot readings are reported separately, so another line's addresses can no longer stand in for this one's).

- **The prebuilt scenario builds a route that can be measured.** The harness left the town pair to the game, which picks by population and
often lands on a pair too far apart to finish inside the run's wait budget - so the measurement window never opened and the cell was no valid measurement. The harness now picks the **nearest** town pair itself and tries the next candidates in distance order, each with its own attempt budget; the game script honours an explicit pair, drops its cached pathfinder after a failed search (the retry used to raise "can't execute over an uninitialized path"), and probes 8 directions instead of 4 (a target behind water had no reachable probe at all). Verified on the real machine (seed 22): the route came up within 15 samples, the window opened, and the run scored delivered=57 over 80 game days.

- **A broken blueprint no longer wastes a run, and never burns 20 minutes.** On some maps the blueprint's road gives up after a retry, so the route
never becomes operable and the measurement window never opens (the harness already called such a run "not a valid measurement"). Such runs are now excluded with a named reason, and the prebuilt wait is bounded by the run's own wall-clock budget instead of always waiting 20 minutes.

- **The agent is asked again after a slow decision.** The margin that keeps a question from starting too close to the end of the run was
taken from the last decision's own cost in game days - and the world keeps moving while the model thinks. In the benchmark's prebuilt scenario the model's first decision used 28 tool calls, which ate more than 90 game days; the margin was then larger than the rest of the run, so the agent was **never asked again** and the game measured one decision plus an empty wait (two of the six benchmark cells had exactly one decision). The margin is now capped at a month: one slow decision can delay the question, not cancel the rest of the run.

- **A freight line now says which cargo it carries.** The game script rewrote the route's record whenever the fleet changed, a route was
retired or its cargo or engine was changed, and each rewrite wrote back only the few keys that change touched - so the rest were silently dropped, among them the cargo the line carries: **a freight line had no cargo label at all**, so the per (cargo, receiving industry) attribution could never match it and the per-line delivery figure stayed empty on a real machine. The records are now updated in place, and a guard keeps the table from being rewritten wholesale anywhere else.

- **The benchmark matrix can run a real provider.** Every cell gets its own data directory, and the provider configuration (`llm.json`) was not copied into it -
so every cell stopped at the start-up gate with "no provider/model configured" and the matrix failed in seconds. The matrix now copies the settings file into each cell (0600, it may carry a key) and checks it before the first cell runs.

- **A route's own vehicles and profit are now counted on that route.** The game script counted the vehicles standing at a route's two end
stations - but that list holds the vehicles *serving* a station, so one route's fleet was counted twice (10 vehicles reported as 20) and, at a shared station, another route's vehicles were counted as well (a route that was never built reported 10 vehicles and 7076 profit belonging to someone else). The numbers reach the model's context, so the model judged routes on untrue facts. They now come from the executor's registry - the route's own fleet - and an unknown route simply has no vehicles. A route's profit now matches the company fleet reading to the cent (-123 vs -41 x 3; -246 before).

- **The documentation had drifted away from the code.** Several pointers aimed at things that do not exist: a SPEC
section number that was never created (referenced from the source, the game script and two tests), an index table with leftover counts that broke the table, a probe command quoted with flags the script does not accept, and three documents still marked "to be reviewed" after they had been implemented. The roadmap now carries only unfinished work, the lesson index covers every lesson, and the volatile environment facts (binary, ports, credentials, gate) have a single home.

- **The benchmark matrix could not use a real provider, and it could also do nothing at all.** Every cell is its own data directory while
the key lives outside the repository, so a cell had no credentials and failed; `--credentials` now copies the file into each cell (0600, never printed, checked before the first cell runs). Separately, the script's "do not run on import" check compared paths as strings - under a symlinked path it **exited silently having done nothing**; it now compares real paths, and a test fails if it goes quiet.

- **A run that stopped at its budget no longer exits 1.** A run that ends because the token cap, the cost cap, the horizon or the wall clock ran
out - or because the construction did not finish - has produced its data, so it is a **result**, not a failure: the exit code is now 0. Real failures (the game script never came up, the game crashed, the runner threw) still exit 1. The run's *result* is in the manifest's outcome.

- **The language switch did not translate everything, and it did not translate it back.** Three silent faults: a sentence written across two
lines kept its line breaks in the DOM (the lookup key never matched); a sentence broken up by an inline `<code>` was never translated at all; and switching back to English left the page mixed, because the original text was remembered on the **parent** element.

- **The harness was counting days on a calendar of its own.** The game day came from a **fictional 360-day year** (31
January and 1 February mapped to the same index), so a "250 game day" run was really about 256 **calendar** days, and the copy lived in six places. The clock is now the **engine's calendar** in one module: the game day is the calendar day, quarter boundaries are the engine's quarters (1/4/7/10 January), and a route's "income per day" divides by the day of the year the engine reports. The reading this exposed - that the promotion gate's `income / 365` is a year-to-date net cash flow and not a per-game-day profit - is written down in SPEC §10.55 / §10.76.

- **The profit reading was the wrong quantity, the readings were never written down, and the gate was reading the wrong
one.** The gate read `income / 365`, but the engine's `income` is the **current year's** net cash flow (it resets on 1 January) and 365 is a year length, not the run's length - so it was never "this run's profit per game day". It is now the **net cash flow** (`money - loan`, continuous across the year boundary) over the **game days the run actually took**, and the model sees the same denominator it is scored on. But the gate asks "does this strategy pay", and net cash flow answers "did the company overspend": while a run is building it is negative by construction, so the gate could never open for a strategy that includes building. A real run (MiniMax-M3.1-Flash, seed 11, 151 days) measured the gap - net cash flow **-1499.28/game day** against operating profit **+14.13/game day**, the 1513/day difference being exactly the construction and the vehicles. The gate now reads **operating profit**; both measures stay on the card and both are shown on the page (net cash flow is the company's health, operating profit the strategy's quality - showing only one would make the page do the very substitution that broke the gate), and a card with no operating-profit reading is **not determinable**, not zero. The readings are **written down** too: the archive used to drop every economy event (BigInt payloads hit `JSON.stringify` and the error was swallowed), so a finished run could not be re-read offline - the Run page shows the net cash flow, its per-game-day rate, and whether it reconciled with the engine's own yearly reading. A real run crossing 1 January (seed 4242, 381 days) reconciles exactly, and `scripts/recompute-profit.ts` recomputes it from the archive alone.

- **A pair could have compared the wrong two runs, and "not applicable" was reported as zero.** The repeat index was counted over
the rows that **had a reading**, so a run with no reading for one metric shifted its partner - the cells are now the **runs**. Separately, the game script encodes a missing reading as JSON `null` (so the payload shape never changes), but two readers went through `Number(value)` - and `Number(null)` is `0` - so "this industry does not accept this cargo" became "stockpile: 0 tonnes". Every raw counter now asks "missing?" first; world-frozen runs and unfinished horizons are named and excluded from comparisons.

- **The decision context swallowed two facts it had already been given.** The financing facts and the pushed events
  were passed into the decision context and then dropped. The readings were in the projection all along.

- **The navigation now reaches every page.** A page URL was a hand-written table in the server's memory, so a page added
after the server started was unreachable ("not found"). The routes are now **derived from the files** in `public/pages/`.

- **The model can finally see the freight world.** A freight line is "which mine, which plant", and the model could see neither: the GS now reports a
**cargo catalogue** (which cargo is freight, which industries produce it, which **accept** it - the engine's own answer), the **position and name of every industry**, and the cargo each road engine carries. Real machine (seed 4242): the model planned to link "a producer industry to a consumer industry".

- **The cargo monitor was never missing - our own accumulator was broken.** On 2026-11-01 this project concluded that OpenTTD 15.3's Squirrel API has no cargo
  monitor; that conclusion was **wrong**. The API exists (`script_cargomonitor.hpp` carries `@api game`); the empty split was **our** bug: the accumulator wrote into a Squirrel table with a key that did not exist yet, Squirrel tables are strict - the write threw, the facts collector died, and the empty result was read as "the API returns null". What the engine really does not expose stays unmeasured: **per station / per route**. The research: `docs/PER-LINE-DELIVERY-FEASIBILITY.md` - **do not change the engine**.

- **Compare now says when the runs did not answer the same question.** The manifest recorded two fingerprints but nothing compared them; runs whose payload shape differs now print the distinct hashes. The observation surface stays out of `scaffoldHash` on purpose: it depends on the world (unknowable before a run, and it would make the hash seed-dependent) and belongs to `payloadShapeHash` - which today is only recorded on the harness backend, so the check is silent rather than wrong for default-backend runs (follow-up tracked in ROADMAP).

- **A strategy card's identity belongs to the code now, not to the model's wording.** The id used to be a hash of a free-text action plus *every* parameter, so a different town id or a rephrased sentence became a new card - which made "verified in 2 games" structurally unreachable. Identity is now the action name (a closed vocabulary that mirrors the tool catalogue) plus three whitelisted parameters; an unknown action is rejected with the list in the error. Its value is a **measured profit rate per game day** (`income / 365`, stamped from the run's own record), not a number the model reports about itself; cards without that reading stay unpromotable rather than being treated as zero.

- **The Configure page leads with what the next run would use**, and an empty selection is a state, not an error. A fresh install
used to show a red `unknown_provider` before a single field was touched: the server now answers with a `needs` marker ("no model selected yet") instead of a problem, Start is disabled with the reason beside it, and the file paths moved into a folded note.

- **History answers "which run matters" before it shows a single field.** The page is now three bands: four conclusion
KPIs from the ledger (comparable runs, delivered per game day, tokens per decision, spend), a compact run list whose rows carry the ledger's own outcome class, and - for the selected run - a conclusion head (outcome, delivered, game days, cash, fleet, tokens, failures) with the evidence folded behind it (outcome, manifest, token breakdown, staged summaries, event log). A page that used to be ~9,800px of equally-weighted tables is ~2,900px of conclusions, and the same numbers stop appearing twice: the header keeps run counts, the strip keeps the measured rates.

- **A training chart that is flat at 0 is now a sentence.** A 900x300 plot with one line on the floor carries no information and reads as a rendering failure; when every comparable run delivered 0 the page says so instead of drawing it.

- **Dropped ledger rows are disclosed on History too.** The ledger keeps the newest row per session id; on pre-2026-10-31
data that silently halved the sample. `/api/evolution` now returns the collisions and the page prints how many rows are missing and which ids, so its "N comparable runs" cannot be read as the whole ledger. When a colliding row belongs to a different run, the selected run's delivered reading says "not measured" instead of borrowing a stranger's number.

- **Spend reads "unknown" rather than a partial sum** when any comparable run had no price table (the same rule the header already applied, now applied to the conclusion).

- **The Run header stopped lying about elapsed time and the session id.** Both displayed fields the page never wrote, so they read "-" even mid-run; they now come from the server (the telemetry snapshot, or the supervisor's run record) and the elapsed time actually ticks.

- **The Compare page has a chart now, and the model picker sits on top.** The four axes used to be a table and nothing else.
Each axis gets its own chart - one bar per model, scaled against that axis' own maximum, because the axes have different units and a shared scale would misrepresent them - while the table keeps the exact values. A reading the server did not measure is an empty dashed slot, never a zero-length bar: "not measured" and "measured: 0" must not look the same. The picker moved to the top of the page, so asking for a comparison is one click away instead of a scroll down.

- **The metric ledger no longer loses runs to a session-id collision.** Two runs started in the same second on the same seed used to get the *same* session id, and the ledger keeps "newest wins per id", so one of them disappeared without a trace - in the first benchmark matrix that silently swallowed three of six runs (the Compare page showed "1 model(s)"). Session ids now carry a short random suffix, and the ledger *reports* the collisions, so the Compare page says out loud which runs were dropped and that they are in none of the numbers below.

- **The cargo facts are there from the first heartbeat now.** The Bridge GS recomputed its industry / cargo / delivery
facts every 1000 ticks, so the first thousand ticks of every game reported no cargo at all - and the first thing an agent does is look at the world. The GS now computes them on its first heartbeat, so the very first observation already answers "what is produced here, and has any of it moved". Verified on a real machine: the first `observe()` of a fresh game now carries the cargo totals and the industries.

- **The training panel had been reading an endpoint that never existed.** It asked for `/api/metrics` while the ledger has always lived under `/api/evolution` - so the panel showed "no metrics ledger yet" while the ledger was full of runs. A false empty state is worse than no panel: it says your runs were never recorded.

- **The manifest's "served a different model" flag was invisible.** The warning colour was scoped to the list chips, so the detail table showed the substituted model in plain text.

- **The probe mode carried its own copy of the admin client** (148 lines of protocol code next to the real, tested one) - and it used the one-shot connect, the very mistake that made a probe time out for weeks. It uses the real client now: the handshake is bounded and retried, and the duplicated protocol code is gone.

- **The evolution hooks had drifted into two copies.** The runner re-attaches its own hooks when a run starts, and only the server's copy carried the per-row exclusion reason - so the same run could show a different exclusion depending on which path served the page. They are built in one place now, and a guard keeps them there.

- **The timeline did not survive the start of a run.** The runner re-attaches its own session hooks when a run starts, which **replaced** the server's hooks with a narrower copy - so the feature worked on an idle dashboard and vanished the moment a run began. The hooks are now built in one place, and a guard keeps them there.

- **A cost cap the model cannot enforce is now a bad request, not a conflict.** Setting a cost cap on a model without a
price table could never fire, so it was refused before the game started — but the refusal was reported as "409 conflict", which told the user their request collided with a running game. It is now `400` with the structured reason `unpriced_with_cost_cap`, and the preview refuses it too (a preview must not promise a run that cannot start).

- **The run knobs form renders.** Alpine's `x-for` has to sit on a `<template>`; on a plain element the loop variable is not in
scope for that element's own directives, so the whole form rendered empty while the page looked fine (the errors only appear in `console.warn`). The knob fields also had two controls sharing one id, so `#knob-toolBudget` resolved to the hidden one.

- **The preview follows the form.** It was fetched once on load, so the panel kept showing the values of the previous knobs while claiming to describe the next run.

- **One resolver for the run configuration.** The view, the save path, the startup gate and the runner now derive the
selection from the same function, so they cannot answer differently. The gate in particular stopped rejecting models the runner could run: it built its brain without the persisted model overlay, so a model the Providers page had listed was reported as "unknown model" and no run could start. The view also reports the model's own api/context/limits instead of the values the settings file happened to carry.

- **A saved run configuration is now the one that runs.** `GET /api/llm` re-reads `llm.json` on every call instead of
re-merging a snapshot taken at process start, so a save is visible without a restart; the `POST` response is the post-save view; a catalog save stores the model's own `api`/`contextWindow`/`maxTokens` instead of inheriting the previous selection's; and an unknown model is rejected with `400 {error, problems[]}` without touching the file. Restoring a persisted live-model overlay no longer requires a credential, so a model the page listed stays selectable after a restart.

- **The model list never refreshed, and the configuration had two truths.** The list on the Providers page came from the
**bundled pi-ai snapshot** (generated 2026-09-04), and pi-ai's `refresh()` skips static providers, so a model released later could neither be listed **nor chosen**; the page now has "Refresh from provider", which asks the provider's own `/models` endpoint and reports failures with the exact URLs and statuses — including "no credential, so the refresh was skipped", which pi-ai does silently. Models that only the provider knows are marked "live · price unknown" and persisted. Separately, the view, the save path, the startup gate and the runner now derive the configuration from **one** resolver, so they cannot answer differently; the gate had been rejecting a run the runner could run, and the view now reports the model's own api/context/limits instead of whatever the settings file happened to carry.

- **`get_industries` really filters by cargo now.** The tool promised a cargo filter and the game script ignored it, so the model asked for "only COAL" and got the whole map - a promise the world did not keep. The filter runs on the game side, and a cargo label that does not exist in this game is reported as "no such cargo" (with the labels that do exist), not as "0 industries".

- **Several readings that disagreed with themselves**: deltas folded unread readings to zero ("no change" where nothing had been measured), fleet counts
disagreed (route table vs company stats), a partial game-script failure was silent (one bad API call could kill a whole reply), and runs that were stopped could look like failures - pause attribution, world-frozen runs and unfinished horizons are now named and excluded from comparisons.

- **Charts flickered and grew** (per-frame `devicePixelRatio` multiplication; width→height feedback loop) - fixed and guarded by a time-series smoke check at dpr=2. `--serve` also kept a stale `llm.json`, so Start after saving a provider still said "not configured", and **`test:live` was red on main** (it picked `events.jsonl` as the newest session) and left OpenTTD running when it failed, which disabled 13 preflight tests.

