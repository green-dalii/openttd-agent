# Changelog

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

> **文档边界**（范围以 `AGENTS.md` §9 为唯一权威）：本文件是每个版本**改了什么**的
> 权威记录（面向使用者与回滚）。
> **不收录**：未来计划（→ `ROADMAP.md`）、开发准则（→ `AGENTS.md`）、
> 踩过的坑的复盘（→ `MEMORY.md`；此处只写"改了什么"，不写"我为什么犯错"）。

## [Unreleased]

### Changed

- **The batch log now says which scope it reports, and reports both scopes.** After a
  batch, the log's verdict counted only the pairs of that batch, while the dashboard
  read every pair in the experiment root - so the reader had two different numbers for
  the same question (a batch of two said "CV 182%, 1319 pairs needed"; the dashboard
  said "CV 85%, 290 pairs needed"). Both numbers were recomputable from disk, but they
  were two different ranges and nothing said which was which. The log now prints the
  batch scope and the whole-experiment scope, each labelled, and the whole-experiment
  line is the same one the dashboard shows.

### Fixed
- **A test that checked the whole command line for a flag now checks the flag list.**
  The check "the command line does not contain -g" matched anywhere in the line, and the
  temporary directory's name is a random suffix behind a prefix that ends in a dash - so
  a suffix that happens to start with "g" put "-g" into the *path*, and the check failed
  about one run in sixty (the CI caught it; five local runs were green). The check now
  looks at the argument tokens, which is what it was about.

### Added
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

### Changed

### Changed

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

- **Freight deliveries are measured now, and a freight line can be built.** The game script reports
what *this company* delivered, per cargo, with the engine's own cargo monitor (one axis, accumulated
on our side because the monitor hands out the delta and resets, every gap reported - a total with a
gap is a **lower bound**), and the model can now order a **freight line**:
`build_freight_route(cargo, from_industry, to_industry)` - the model picks the cargo and the two
industries; the scaffold finds the station sites by the engine's own rules, lays the road, builds the
depot, buys and refits the truck and starts it. Real machine (seed 4242): coal mine 28 -> power
station 53, **5 tonnes delivered**. A station that does not accept a cargo still receives it from the
industry (that is its *rating*), but a vehicle **cannot unload** where the cargo is not accepted, so the
unloading site must accept it. A refused command now reaches the model.

- **The model can now ask the game a question and get the answer.** The observation surface is a **periodic sample**: it says what the world looks like right now,
  never what *its own vehicle* is doing, how much it carries or what it earned. Two read-only tools close that gap: `inspect_vehicle` (name, location, type, engine,
  age, speed, load, profit this year) and `inspect_town` (name, population, houses, location, growth rate). The channel is the admin port's gameScript **with an
  answer**: the client injects an id, the GS replies `{kind:"answer", id, ok, data}`, and the two are matched by id; when there is no answer the tool says it could not
  ask.

- **A decision now has a result on the world's side.** "The executor says it built the line" is not a result; "the first
vehicle reached the station" is. The join is the **vehicle id**: the executor's route statistics report the line's
`vehiclesIds`, the pushed events report the vehicle, and the two together make "the route decision 3 ordered had its
first vehicle arrive on 1950-03-01" a fact that can be booked - it lands in the route ledger and, from there, in the
cross-run memory. An event about a vehicle we do not know is **not attributed** (attribution must not be guessed).

- **The model can finally see what the game pushes at it.** The engine pushes events to the GameScript (a vehicle was lost, the first vehicle reached a station, an
  industry opened) - and our Bridge GS **drained them and threw them away**: only the admin-port event was handled, so a model could never see "my bus arrived" unless
  it happened to look at exactly the right moment. The GS now maps the engine's event types onto a **closed vocabulary** (the seven kinds are listed in SPEC §10.78),
  the world state keeps them in order (bounded to 50), and the projection carries them - so `observe()` and every decision context show what happened. Real machine
  (real model, seed 4242): the first vehicle reaching each station arrived twice. Two Squirrel traps came with it (MEMORY D95): a **class member must be declared**
  before it is assigned, and **reading a missing key throws**.

- **A comparison only compares one question.** Runs that answered a **different** question - a different scaffold, a
different observation surface, a different slice of the world - are no longer mixed into one table. The server groups
the metric rows by the manifest's own fields (scaffold + observation shape + observation policy), the page offers the
groups, and the numbers below belong to **one** group; the other groups are counted, not dropped.

- **The model can finally see its financing, and it knows why its balance moves.** The company facts already carried the
loan, but not how much more could be borrowed - and the **interest rate is not exposed by the engine at all**, so that one
stays "not measured" rather than a guess. The Bridge GS now reads the company's loan ceiling (it has to enter company mode to
do it) and reports it, so the projection carries `financing { loanCeiling, loanInterval }` (real machine: 300000 / 10000).

- **The model can finally see every town, and the dashboard knows which slice it saw.** The Bridge GS reported the ten
biggest towns only, so every other town reached the model as a bare number (`#14 -> #2`) - it could not even name the
place it was routing to. The GS now reports **every** town with its name (real machine: all 26 towns, with names, in
`observe()`). And because "all 26 towns" and "the ten biggest" are **different questions** even when the facts have the
same shape, the GS now **states its own policy** (`towns=all;industries=top12`) and that statement lands in the manifest

- so Compare can say "these runs did not answer the same question" instead of quietly comparing them.

- **The observation surface now has a fingerprint of its own.** Two runs could share a scaffold and still have seen
different worlds - and nothing said so. The payload fingerprint cannot answer it across runs (it contains the world, so
it differs on every seed - it would cry wolf), so there is now a third fingerprint: the **structure** of the world facts
the model sees (which facts, which types; values and array lengths ignored). It depends on the code only ⇒ it can be
computed **before** a run, both backends record it, and the preview promises it.

- **A comparison can start from the comparison.** The Compare page could only look at runs that already existed: picking the models, the worlds and the caps and then *starting that plan* was impossible. The plan is now computed **server-side** (the page estimates nothing): how many runs it would start, which caps apply, whether the spend is measurable, which model each cell uses - with the same field names the manifest uses, so plan and finished run compare field by field. Launching runs the cells **one after another** (one process, one game port); a failed cell is recorded and the rest still run. The refusals happen before anything starts: a cost cap on a model without a price table, an unknown model, or a plan that collides with a running game.

- **The configuration page is now called what it does.** The page that used to live at `/providers` answers "how is this run configured?", so it is now at `/configure`; the old URL redirects (and the older `/llm` alias still resolves).

- **The score now says what it actually counts.** The delivery counter the harness reads is OpenTTD's *per-cargo-type* array
summed up - and OpenTTD keeps passengers in that same array, so the number has always counted **cargo and passengers**, not
tonnes of freight. The scorecard, the benchmark report, the History page and the model-facing system prompt all said "cargo",
which was untrue. The wording now comes from one place on the server (`DELIVERED_MEASURE`), and the page copies it.

- **The dashboard speaks two languages now.** A switch in the header flips the whole interface between English and Chinese, and the choice is remembered. The English text stays where it always was (the translation table is keyed by it, the gettext way), so there is no second copy to keep in sync, and a guard test fails the build when a translation no longer matches its source. Raw evidence stays raw (the JSON in the agent steps is not translated) and so does the server's own vocabulary.

- **A run can now explain itself.** The run's detail shows the **full manifest**: the same world (seed + game version), the same scaffold (scaffold / payload-shape hashes), and whether the run was capped (token / cost limit). When the provider answered with a different model than the one requested - a substituting gateway - that is flagged instead of hidden. Hashes are shown short, copied in full.

- **The runs can be grouped** by model, seed or backend. The keys come from the ledger, because "which model" has two sources - requested and served - and a guessing page would disagree.

- **The navigation follows the four questions now**: Run / Compare / History / Configure. The "Evolution" page was renamed **Memory** and moved into History, because it manages what the agent *remembers*, not "evolution"; `/evolution` redirects to `/sessions#memory`.

- **Every run now says what kind of run it was.** The backend could already name ten outcomes, but the pages showed a fraction of them - and the most actionable one ("every tool call was refused" - the signal that a model is flailing) was invisible. The vocabulary is now **closed** (twelve classes, no more, no less) and its names and meanings come from the server, so History shows each run's class and Compare shows how many runs of each class a model has. A run whose readings are missing reads "unknown" - not "nothing happened".

- **Errors carry a code instead of a sentence.** A failed model-list refresh, a rejected key, a missing credential, an unknown model: each now arrives as `{code, message, hint}`, and **each code has exactly one canonical hint**. The refresh endpoint's status says whose fault it is: 400 when the request cannot be honored (no key), 502 when the provider upstream failed. Pages render by code and never reverse-engineer intent from the wording; a guard keeps it that way.

- **A Compare page.** It answers "how do these models compare on the same worlds": one row per model across the four axes (result, efficiency, reliability, growth), the excluded runs counted **by reason**, and - once two models are picked - the paired verdict with its interval or the reason it cannot be decided. Every run in the list drills through to that run in History.
  The numbers are the server's: the four axes come from the scorecard, the paired verdict from the paired comparison, the exclusion reasons from the existing enum. The page computes nothing and judges nothing; a missing reading reads "not measured", and an unpriced model's cost reads "not measured" rather than $0.

- **The Run page now reads as three bands, and one decision is one row.** The page answers "is it
  playing" (health, score, the current goal), then "what just happened" - a **causal timeline**
  where a row is a decision and expanding it shows the four pieces of evidence together: the tools it called, the GS job they ordered (with its phases), and what changed until the next decision. The pieces are joined **by the job id**, not by guessing from timestamps. The newest 20 rows are shown, older ones load on demand, and the diagnostics moved into a collapsed band.

- **The Run page starts with three steps instead of a screen of dashes.** With nothing measured it showed eight "-" and a red "world frozen" tile, which reads as "this is broken" rather than "nothing has started". It now answers the only question an empty page can answer - choose the model, set the limits, start - and keeps the world sections out of the layout until they have something to say.

- **The timeline is a server fact.** `GET /api/sessions/:id/timeline` returns the rows and the page only draws them; a reading the server did not have reads "not measured", never zero. The GS phases are archived with the session, so a finished run can still be explained.

- **The dashboard can start a run, and says what the next run will use.** The run knobs (seed, game days, scenario, memory arm, thinking level, tool budget, token and cost caps, backend) are settable from the Configure page, and `POST /api/run/start` carries them with the run; the rules are the ones the command line already used - the page cannot introduce a second set. A next-run preview (`POST /api/run/preview`) resolves the knobs server-side and shows the values the next run would use; its field names are the manifest's own, so "the preview equals the manifest" is a contract a test can check field by field. An illegal knob is refused with a reason and a hint, before any game process starts.

- **Benchmark mode (D5)**: a matrix planner that gives every cell its own data dir and refuses to run before the comparison is pre-registered, a four-axis scorecard, paired bootstrap comparison, and JSON + Markdown reports (`scripts/bench.ts`).

- **Run manifest**: every run records the served model, backend, thinking level, tool budget, scaffold fingerprint, real payload fingerprint, first-payload shape, game version and spend caps - in `meta.json` **and** the metrics row (SPEC §10.114–§10.115).

- **Named outcomes**: every run ends with a reason (`delivered`, `delivered_nothing`, `no_construction`, `refused`, `paused_by_agent`, `world_frozen`, `wall_clock_cap`, `token_cap`, `cost_cap`, `action_budget_spent`, `provider_failed`, `unknown`), so a zero is never a bare number.

- **Spend caps**: `LLM_TOKEN_LIMIT` / `LLM_COST_LIMIT` (and CLI flags) stop a run at a decision boundary; a cost cap on an unpriced model refuses to start.

- **Second decision backend**: `AGENT_HARNESS=1` drives the same scaffold through pi-agent-core's `AgentHarness` (replayable transcript, retry/fault visibility). Both backends were verified to send byte-identical system prompts and the same tool set.

- **Scaffold knobs**: `--thinking` and `--tool-budget` (recorded as *resolved* values).

- **Score visibility**: the decision context carries the project's own score, deltas keep `null` instead of folding to 0, and past runs' scores are injected (the control arm `--no-memory` disables the injection too).

- **Dashboard**: manifest comparison rows (backend / scaffold / payload), a "Wire" health KPI, industry & cargo panel, towns panel, minimap, chart zoom/pan, run control from the page, per-session archive with savegame location.

- **`capabilities()`**: the agent can ask which actions exist before trying them.

- **The promotion gate's default threshold now follows its measure.** The gate reads either operating
  profit per game day (the company's reading) or per decision (the quality reading) - and the two
  readings differ by one to two orders of magnitude (a real run: +20.66 per game day, +2,755 per
  decision). One default threshold could not serve both: comparing a per-decision reading against the
  per-day threshold would open the gate for everything. Each measure now has its own threshold
  (**16.67 per game day**, **2,222 per decision**), and the per-decision one is stated together with
  the regime it belongs to (400 game days of horizon, an action budget of 3, a 30-day decision
  cadence) - change the regime and it needs its own calibration. Reachability was measured on three
  clean real runs in that regime: +20.66, +36.90 and +36.91 per game day and +2,755, +4,944 and
  +4,921 per decision. Three strategy cards each accumulated three verified games (mean +31.49 per
  game day, +4,207 per decision), so the promotion gate opened on the new scaffold. The sample is
  three games: the threshold is a conversion, not a quantile, and the variance is still not measured.

- **The tool catalogue is smaller, and says the same things.** Every request re-sends the schema and
  description of all 17 tools (about 2,710 tokens of the roughly 3,200-token fixed cost per request). The
  fact "commands are applied in order, each construction job runs to completion before the next one starts"
  had been written out in six tool descriptions while the system prompt already said that actions are
  asynchronous. It now lives in the system prompt once, and each description keeps only its own contract:
  10,840 -> 9,641 characters (about 2,410 tokens, -11%), with no fact dropped. A test now pins the budget,
  because every "let me add one clarifying sentence" quietly raises the price of every request. Honest
  accounting: this is about 2% of a run's tokens - the bill is dominated by the conversation history that
  is re-sent, not by the catalogue.

- **The dashboard can now show what one decision was worth, next to what one line or one vehicle was worth.**
  The per-game-day reading mixes "how much did the agent do" with "how well did it do it" - the same pair of
  runs scored +19.12 per game day but -3.22 per decision. The History page's capability chart now switches
  between the three denominators, and the Compare page's normalised table does the same (one denominator at a
  time: they answer different questions). The numbers come from the server, so the page never recomputes a
  reading.
- **A chart now says what it is showing.** Switching the capability chart's denominator changed the numbers but
  left the legend saying "Delivered / line" - the chart's reuse test ignores the series name on purpose (on
  the Live page that name changes every frame), and the key that was meant to take its place never reached
  the chart's options. The key is wired through now, so switching what a chart is about rebuilds it and the
  legend and axis format follow.
- **`--decision-budget N` (and `LLM_DECISION_BUDGET`): how many times the framework may ask the model in one
  run** (default 12). How often the model was asked used to depend on how long the game happened to run, so
  two arms of the same experiment could ask once and seventeen times - and the per-day reading then mixed the
  two. The budget is a knob like the tool budget, it is recorded in the manifest (runs with different budgets
  are not comparable), and it travels to both arms of an experiment.
- **`--context-budget-tokens` now works as a flag.** It had no case of its own in the argument parser, so
  typing it answered "unknown option" and `--tool-budget` quietly ate the argument after it. The experiment
  runner passes that flag to both arms, so an A/B over it would have failed at the first run instead of
  measuring anything.
- **The model no longer reads the world twice, and the transcript stops keeping it.** Every decision put the
  world in front of the model twice - once as the decision context's projection (9.3k characters measured) and
  once as the `observe()` result in the transcript (8.9k) - and the transcript kept every one of those dumps
  for the whole game, so each request re-sent the world as it had been a dozen decisions ago: 87-108k tokens
  per request, 650-830k per game. The transcript now keeps what the agent **did** (its own words, its tool
  calls, what it did since the previous decision) and lets the current prompt carry what the world **is**; an
  earlier observation becomes one line, and an earlier decision prompt loses the world-carrying fields. The
  current decision is untouched, and every tool call keeps its result, so the message shape stays valid. The
  decision facts are also written as compact JSON now - the indented form was 59% larger for the same
  information. Measured on a 12-decision transcript, including the system prompt and the tool schemas that
  every request pays for: the peak request goes from 56,925 to 7,914 tokens and the game from 388,740 to
  87,972.
- **The experiment runner can run a measurement, and it now says which delivery figure it used.** `--measure-only` makes a
round that asks "how big would the effect have to be?" explicit instead of shrinking the declared effect to slip past the
power gate (the gate still reports how many runs that effect would need, and the output says in as many words that no effect
is claimed). `--arm-order trt-first` alternates which arm runs first: the control arm always ran first, so the second run of a
pair enjoyed the warm start while the first one paid the provider's rate limit - a positive result could have been an order
effect. **But** with one data dir per pair the treatment arm's memory comes from the *previous* run in that dir, so it has
to run second: alternating voids the intervention instead of cancelling the bias (the first memory A/B lost two of its five
pairs to exactly this). Alternating only makes sense when every pair has its own base run. The arm summary now also names the **delivery figure** it used: the run total (comparable across runs) or the admin's
quarterly counter (not comparable - the comparison falls back to it when the sample is too small for the run total).

- **The per-decision tool budget was cutting off the agent's actions.** The budget allowed 12 tool calls per decision, chosen to cap a measured
runaway - but a controlled experiment (2 arms x 2 seeds, same model, same horizon) showed it cut the model's **actions**, not its idling: the
blocked calls were `build_freight_route`, `build_bus_route` and `set_route_vehicles`. With 24 calls the blocked calls fell from 11 and 6 to 3 and 1,
operating profit per game day rose from +4.57/+5.06 to **+48.27/+25.49**, and the tokens per delivered unit **halved**. The default is now 24.

### Fixed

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

### Fixed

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

### Fixed

- **The written session now says which price gap it was in.** A session's totals have two
  writers - one when the run ends, one after every decision - and the session store replaces the
  totals wholesale, so the second erased what the first had written. The file on disk said
  "unknown" with no reason, and anything reading only that file could not tell a model with no
  price table from one whose price table covers only some of what it was charged for.
- **A run stopped by a person is now marked as such.** The runner's comment promises that all
  three paths that hold the world still write the same place; only the agent's own did. A run a
  person stopped and left there had no mark, and the arms comparison filters on exactly that
  mark, so it stayed in the average as if the model had merely failed to learn.

### Fixed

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
