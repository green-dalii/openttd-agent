/**
 * ExecCore — GS-side road/station/depot construction state machine + greedy fallback pathing.
 *
 * Extracted from bridge-gs/main.nut (#126) so the controller shell and
 * execution state machine stay maintainable while remaining one BridgeV1 GS pack.
 */

/* 贪心路径节点：PathFinder.Road 节点的最小形状（GetTile/GetParent），
 * 这样 LayPath/LastTileOf 原样复用，不为回退写第二套铺路代码。 */
class GreedyNode {
    _t = -1;
    _p = null;
    constructor(t, p) { this._t = t; this._p = p; }
    function GetTile() { return this._t; }
    function GetParent() { return this._p; }
}

/* 贪心分段寻路（探针 road 阶段同款：直线优先，左右侧步，走不动即停）。
 * 返回节点链（尾是 from）或 null（一步都走不动）。部分链 = 可推进的部分进度，
 * 调用方按 _lastLaid 推进前沿。 */
function GreedyPath(from, to) {
    local head = GreedyNode(from, null);
    local cur = from;
    local steps = 0;
    local tx = GSMap.GetTileX(to);
    local ty = GSMap.GetTileY(to);
    while (cur != to && steps < 64) {
        steps++;
        local cx = GSMap.GetTileX(cur);
        local cy = GSMap.GetTileY(cur);
        local nx = cx;
        local ny = cy;
        if (cx != tx) nx = (tx > cx) ? cx + 1 : cx - 1;
        else if (cy != ty) ny = (ty > cy) ? cy + 1 : cy - 1;
        else break;
        local cands = [[nx, ny], [cx, cy + 1], [cx, cy - 1]];
        local moved = false;
        foreach (c in cands) {
            local gx = c[0];
            local gy = c[1];
            if (gx < 1 || gy < 1) continue;
            if (gx >= GSMap.GetMapSizeX() - 1 || gy >= GSMap.GetMapSizeY() - 1) continue;
            local nxt = GSMap.GetTileIndex(gx, gy);
            if (nxt == cur) continue;
            // 只走上得去的瓦片（BestPaxCandidate 同款判据）：水/建筑/不可建 = 换候选。
            if (GSTile.IsWaterTile(nxt)) continue;
            if (!GSTile.IsBuildable(nxt) && !GSRoad.IsRoadTile(nxt)) continue;
            head = GreedyNode(nxt, head);
            cur = nxt;
            moved = true;
            break;
        }
        if (!moved) break;
    }
    if (cur == from) return null;
    return head;
}

class ExecCore {
    _gs = null;
    _company = -1;
    _queue = [];        // 待建线路 FIFO: {company, job, siteA, fA, siteB, fB, fleet}
    _fleetReqs = [];    // 车队请求: {job, want}
    _retireReqs = [];   // 退役请求: job
    _lastPh = "";
    _hbSeq = 0;
    _failStreak = 0;    // 同一 job 连续异常次数（有界：超过上限放弃该 job）
    _lastFailJob = -1;

    constructor(gs, company) {
        this._gs = gs;
        this._company = company;
    }

    /* ---- 入口（BridgeV1.Dispatch 直调；标牌邮箱已废） ---- */
    /* `cargo` >= 0 = 货运线路（带货种与两个**锚点产业**：`indA` 装货侧产方、
     * `indB` 卸货侧收方）。客运线路 cargo = -1，锚点为空 ⇒ 行为与从前一致。
     * `reqEngine` / `reqVehicles` / `orderMode` 为模型显式参数（#124，解耦 GS 隐性策略）。 */
    function Enqueue(company, job, siteA, fA, siteB, fB, fleet, cargo = -1, indA = -1, indB = -1, reqEngine = -1, reqVehicles = -1, orderMode = "normal") {
        this._queue.append({ company = company, job = job, siteA = siteA, fA = fA,
                             siteB = siteB, fB = fB, fleet = (fleet == null ? -1 : fleet),
                             cargo = (cargo == null ? -1 : cargo), indA = indA, indB = indB,
                             reqEngine = (reqEngine == null ? -1 : reqEngine),
                             reqVehicles = (reqVehicles == null ? -1 : reqVehicles),
                             orderMode = (orderMode == null ? "normal" : orderMode) });
        this._gs.ReportExec({ kind = "exec", job = job, stage = "queued" });
    }
    function CancelJob(job) {
        if (job == null || job < 0) return "invalid_job";
        if (this.IsDoneJob(job)) return "job_already_done";
        local kept = [];
        local removedQueued = false;
        foreach (q in this._queue) {
            if (q.job == job) { removedQueued = true; continue; }
            kept.append(q);
        }
        this._queue = kept;
        if (this._job == job && this._stage != "done") {
            this._doneJobs.append(job);
            this._job = -1;
            this._stage = "boot";
            this._pf = null;
            this._gs.ReportExec({ kind = "exec", job = job, stage = "cancelled" });
            return "cancelled_active";
        }
        if (removedQueued) {
            this._doneJobs.append(job);
            this._gs.ReportExec({ kind = "exec", job = job, stage = "cancelled" });
            return "cancelled_queued";
        }
        return "job_not_found";
    }
    function FleetRequest(job, want) {
        this._fleetReqs.append({ job = job, want = want });
        this._gs.ReportExec({ kind = "exec", job = job, stage = "fleet_req", note = "want " + want });
    }
    function RetireRequest(job) {
        this._retireReqs.append(job);
        this._gs.ReportExec({ kind = "exec", job = job, stage = "retire_req" });
    }

    /* 导出可序列化快照供 BridgeV1.Save() 持久进存档（#123）。
     * 仅含纯表/数组/标量（无类实例/GSList）。进行中的施工任务回插队列头，读档后无缝续建。 */
    function ExportState() {
        local qCopy = [];
        if (this._job >= 0 && this._stage != "done") {
            local sA = (this._slotA != null && this._slotA.bp != null) ? this._slotA.bp[0] : -1;
            local fA = (this._slotA != null && this._slotA.bp != null) ? this._slotA.bp[1] : -1;
            local sB = (this._slotB != null && this._slotB.bp != null) ? this._slotB.bp[0] : -1;
            local fB = (this._slotB != null && this._slotB.bp != null) ? this._slotB.bp[1] : -1;
            qCopy.append({
                company = this._company, job = this._job,
                siteA = sA, fA = fA, siteB = sB, fB = fB,
                fleet = this._fleetApplied, cargo = this._cargo,
                indA = this._indA, indB = this._indB,
                reqEngine = this._reqEngine,
                reqVehicles = this._reqVehicles,
                orderMode = this._reqOrderMode,
            });
        }
        foreach (q in this._queue) {
            if (q.job == this._job && this._stage != "done") continue;
            qCopy.append({
                company = q.company, job = q.job,
                siteA = q.siteA, fA = q.fA, siteB = q.siteB, fB = q.fB,
                fleet = q.fleet, cargo = q.cargo, indA = q.indA, indB = q.indB,
                reqEngine = (q.rawin("reqEngine") ? q.reqEngine : -1),
                reqVehicles = (q.rawin("reqVehicles") ? q.reqVehicles : -1),
                orderMode = (q.rawin("orderMode") ? q.orderMode : "normal"),
            });
        }
        local doneCopy = [];
        foreach (dj in this._doneJobs) { doneCopy.append(dj); }
        local retiredList = [];
        foreach (rj, _ in this._retiredJobs) { retiredList.append(rj); }
        local routesList = [];
        foreach (rk, rv in this._routes) {
            local vehCopy = [];
            if (rv.rawin("vehicles") && rv.vehicles != null) {
                foreach (vid in rv.vehicles) { vehCopy.append(vid); }
            }
            routesList.append({
                job = rk,
                vehicles = vehCopy,
                lead = rv.rawin("lead") ? rv.lead : -1,
                depot = rv.rawin("depot") ? rv.depot : -1,
                retired = rv.rawin("retired") ? rv.retired : false,
                applied = rv.rawin("applied") ? rv.applied : -1,
                stA = rv.rawin("stA") ? rv.stA : -1,
                stB = rv.rawin("stB") ? rv.stB : -1,
                endA = rv.rawin("endA") ? rv.endA : null,
                endB = rv.rawin("endB") ? rv.endB : null,
                cargo = rv.rawin("cargo") ? rv.cargo : -1,
                engine = rv.rawin("engine") ? rv.engine : -1,
                lineCargo = rv.rawin("lineCargo") ? rv.lineCargo : -1,
            });
        }
        local fReqs = [];
        foreach (fr in this._fleetReqs) { fReqs.append({ job = fr.job, want = fr.want }); }
        local rReqs = [];
        foreach (rr in this._retireReqs) { rReqs.append(rr); }
        local fSell = [];
        foreach (sv in this._fleetSell) { fSell.append(sv); }
        return {
            company = this._company,
            doneJobs = doneCopy,
            retiredJobs = retiredList,
            routes = routesList,
            queue = qCopy,
            fleetReqs = fReqs,
            retireReqs = rReqs,
            fleetSell = fSell,
        };
    }

    /* 从 BridgeV1.Load() 快照恢复执行器状态（读档后可管理前缀线路、job 不撞车，#123）。 */
    function ImportState(st) {
        if (st == null) return;
        if (st.rawin("company")) this._company = st.company;
        if (st.rawin("doneJobs") && st.doneJobs != null) {
            this._doneJobs = [];
            foreach (dj in st.doneJobs) { this._doneJobs.append(dj); }
        }
        if (st.rawin("retiredJobs") && st.retiredJobs != null) {
            this._retiredJobs = {};
            foreach (rj in st.retiredJobs) { this._retiredJobs.rawset(rj, true); }
        }
        if (st.rawin("routes") && st.routes != null) {
            this._routes = {};
            foreach (rt in st.routes) {
                local vehs = [];
                if (rt.rawin("vehicles") && rt.vehicles != null) {
                    foreach (vid in rt.vehicles) { vehs.append(vid); }
                }
                local rec = {
                    vehicles = vehs,
                    lead = rt.rawin("lead") ? rt.lead : -1,
                    depot = rt.rawin("depot") ? rt.depot : -1,
                    retired = rt.rawin("retired") ? rt.retired : false,
                    applied = rt.rawin("applied") ? rt.applied : -1,
                    stA = rt.rawin("stA") ? rt.stA : -1,
                    stB = rt.rawin("stB") ? rt.stB : -1,
                    endA = rt.rawin("endA") ? rt.endA : null,
                    endB = rt.rawin("endB") ? rt.endB : null,
                    cargo = rt.rawin("cargo") ? rt.cargo : -1,
                    engine = rt.rawin("engine") ? rt.engine : -1,
                    lineCargo = rt.rawin("lineCargo") ? rt.lineCargo : -1,
                };
                this._routes.rawset(rt.job, rec);
            }
        }
        if (st.rawin("queue") && st.queue != null) {
            this._queue = [];
            foreach (q in st.queue) { this._queue.append(q); }
        }
        if (st.rawin("fleetReqs") && st.fleetReqs != null) {
            this._fleetReqs = [];
            foreach (fr in st.fleetReqs) { this._fleetReqs.append(fr); }
        }
        if (st.rawin("retireReqs") && st.retireReqs != null) {
            this._retireReqs = [];
            foreach (rr in st.retireReqs) { this._retireReqs.append(rr); }
        }
        if (st.rawin("fleetSell") && st.fleetSell != null) {
            this._fleetSell = [];
            foreach (sv in st.fleetSell) { this._fleetSell.append(sv); }
        }
    }

    /* ---- 上报出口（唯一）：错误**全文**，31 字符分块协议就此退役 ---- */
    function Report(ev) { this._gs.ReportExec(ev); }
    function Ph(p, hold = null) {
        if (p == this._lastPh) return;   // 同相位不重发（旧通道的指纹抑制，现在一行）
        this._lastPh = p;
        this._phase = p;
        this.Report({ kind = "exec", job = this._job, stage = this._stage, note = p });
    }
    function Fail(msg) {
        // 异常兜底：**全文**上报，状态机保持存活（历史教训：catch 里的 bug 会让脚本彻底静默）。
        try {
            this._errMsg = "" + msg;
            this.Report({ kind = "exec", job = this._job, stage = this._stage,
                          error = this._errMsg });
            if (this._lastFailJob == this._job) this._failStreak++;
            else { this._lastFailJob = this._job; this._failStreak = 1; }
            // 有界：同一个 job 连续异常 50 轮还不健康 → 放弃它，别堵住 FIFO。
            if (this._failStreak >= 50) {
                this._doneJobs.append(this._job);
                this.Report({ kind = "exec", job = this._job, stage = "abandoned",
                              error = this._errMsg });
                this._failStreak = 0;
                this._job = -1;
            }
        } catch (e) {}
    }
    function ReportDone() {
        local ids = [];
        foreach (v in this._fleetOwned) { if (v != null && v >= 0) ids.append(v); }
        if (this._vehicle >= 0 && this._fleetOwned.len() == 0) ids.append(this._vehicle);
        this.Report({ kind = "exec", job = this._job, stage = "done",
                      fleet = { owned = ids.len(), ids = ids, applied = this._fleetApplied } });
    }

    /* ---- 每个 GS 主循环调用一次 ---- */
    /* GSController.Sleep 的代理（ExecCore 不继承 GSController）。 */
    function Sleep(n) { GSController.Sleep(n); }

    function Tick() {
        try {
        if (!this._pfTried) {
            this._pfTried = true;
            try { this._PF = import("pathfinder.road", "Road", 4); } catch (e) { this._PF = null; }
        }
        if (this._job < 0) {
            local next = this.FindNextJob();
            if (next == null) {
                // 队列空 ≠ 躺平：车队请求/卖车/退役是**线路级**操作，施工队列空了
                // 它们还要生效。曾经在这里直接 return —— 于是 done 后发出的
                // set_route_vehicles/retire_route 永远排队（真机 2026-10-08：
                // fleet_req/retire_req 有回执，世界纹丝不动）。
                this._loopSeq++;
                try {
                    local im = GSCompanyMode(this._company);
                    if (GSCompanyMode.IsValid()) {
                        this.CheckAddVehicles();
                        this.ProcessFleetSells();
                        this.ProcessFleetRefits();
                    }
                    this.CheckRetireRequests();
                } catch (e) { this.Fail(e); }
                return;
            }
            this._job = next.job;
            this._company = next.company;
            this._slotA = { label = "A", bp = [next.siteA, next.fA], tried = 0 };
            this._slotB = { label = "B", bp = [next.siteB, next.fB], tried = 0 };
            this._slotD = { label = "D", bp = null, tried = 0 };
            this._pf = null; this._pfFrom = -1; this._pfTo = -1;
            this._reportDone = false; this._vehicle = -1; this._paxCargo = -1;
            // 货运线路的状态（货运 F3）：货种 + 两个锚点产业瓦片。
            // 客运线路 cargo = -1 ⇒ `_freight` 为 false ⇒ 走的还是从前那条路。
            this._cargo = (next.cargo == null ? -1 : next.cargo);
            this._freight = (this._cargo >= 0);
            this._indA = (next.indA == null ? -1 : next.indA);
            this._indB = (next.indB == null ? -1 : next.indB);
            this._reqEngine = (next.rawin("reqEngine") && next.reqEngine != null ? next.reqEngine : -1);
            this._reqVehicles = (next.rawin("reqVehicles") && next.reqVehicles != null ? next.reqVehicles : -1);
            this._reqOrderMode = (next.rawin("orderMode") && next.orderMode != null ? next.orderMode : "normal");
            this._radius = -1; this._fleetApplied = next.fleet;
            this._fleetOwned = []; this._fleetWaitAnnounced = "";
            this._routeCargo = -1; this._routeEngine = -1;
            this._fleetSell = []; this._fleetRefused = "";
            this._roadCur = -1; this._roadSeg = 0; this._roadSegStep = 0;
            this._lastLaid = -1; this._layErr = ""; this._builtRoad = null;
            this._stage = "buildA";
            // #124: loan management is explicit via `set_loan`; ExecCore no longer forces max loan.
            this.Ph("work j" + this._job);
        }
        this._loopSeq++;
        local mode = GSCompanyMode(this._company);
        if (!GSCompanyMode.IsValid()) { this.Ph("cm_invalid"); return; }
        if (this._stage == "buildA") { this.TryBuildStation(this._slotA); }
        else if (this._stage == "buildB") { this.TryBuildStation(this._slotB); }
        else if (this._stage == "road") { this.PhaseRoad(); }
        else if (this._stage == "depot") { this.PhaseDepot(); }
        else if (this._stage == "bus") { this.PhaseBus(); }
        if (this._stage == "done" || this._loopSeq % 40 == 0) { this.CheckAddVehicles(); }
        this.ProcessFleetSells();
        this.ProcessFleetRefits();
        this.CheckRetireRequests();
        if (this._stage == "done" && !this._reportDone) {
            this._reportDone = true;
            this.ReportDone();
        }
        if (this._stage == "done" && this._reportDone) {
            this._doneJobs.append(this._job);
            this._routes[this._job] <- {
                vehicles = this._fleetOwned, lead = this._vehicle,
                depot = (this._slotD.bp == null ? -1 : this._slotD.bp[0]),
                retired = false, applied = this._fleetApplied,
                stA = (this._slotA.bp == null ? -1 : this._slotA.bp[0]),
                stB = (this._slotB.bp == null ? -1 : this._slotB.bp[0]),
                // 两端的**门前格**（road tile）：诊断"路通不通"与"车停在哪"要用它。
                // 少了这两个字段 ⇒ 诊断永远只能说"没测到"（Issue #113）。
                endA = (this._slotA.bp == null ? null : this._slotA.bp[1]),
                endB = (this._slotB.bp == null ? null : this._slotB.bp[1]),
                cargo = this._routeCargo, engine = this._routeEngine,
                lineCargo = (this._freight ? this._cargo : this._gs.PaxCargoId()),
            };
            this._job = -1;   // 下一轮取队列里的下一个（字段整套复位）
        }
        } catch (e) { this.Fail(e); }
    }

    /* 队列 FIFO：按提交顺序取第一个未完成任务（不按 job id 大小排序，避免客运插队货运，#122）。 */
    function FindNextJob() {
        local alive = [];
        local best = null;
        foreach (q in this._queue) {
            if (this.IsDoneJob(q.job)) continue;
            alive.append(q);
            if (best == null && q.job != this._job) best = q;
        }
        this._queue = alive;
        return best;
    }

    _phase = "boot";
    _job = -1;
    _doneJobs = [];   // jobs this executor has completed (FIFO bookkeeping)
    _stage = "boot";   // boot -> buildA -> buildB -> road -> done
    _slotA = { label = "A", bp = null, tried = 0 };
    _slotB = { label = "B", bp = null, tried = 0 };
    _lastBeat = -1;
    _loopSeq = 0;
    _pf = null;      // persisted pathfinder (see FindSegment)
    _pfFrom = -1;
    _pfTo = -1;
    _reportDone = false;
    _slotD = { label = "D", bp = null, tried = 0 };
    _vehicle = -1;
    _paxCargo = -1;
    _cargo = -1;      // 当前 job 的货种 id（货运线路 >= 0；客运 = -1）
    _freight = false; // 当前 job 是不是货运线路
    _indA = -1;       // 装货锚点（产方产业瓦片）
    _indB = -1;       // 卸货锚点（收方产业瓦片）
    _reqEngine = -1;  // 模型指定的车型 id（#124；-1 = 回退最快可用车型）
    _reqVehicles = -1; // 模型指定的初始车数（#124；-1 = 客运 3 / 货运 2）
    _reqOrderMode = "normal"; // "normal" | "full_load_any"（#124）
    _radius = -1;
    _fleetApplied = -1;  // last applied fleet size from a V sign
    _routeCargo = -1;    // 这条线**改装**到的货物 id（set_route_cargo 生效值）
    _routeEngine = -1;   // 这条线当前**车型**（set_route_engine 生效值；-1 = 未记）
    _fleetRefit = [];    // 改装请求（送库→到库改装→重启），最新意图顶替
    _fleetOwned = [];    // vehicles cloned for the CURRENT job (per-route accounting, G3)
    _fleetWaitAnnounced = ""; // last deferred request we announced (M3-1b: one phase per request)
    _fleetSell = [];     // clones told to go to the depot, waiting to be sold (M3-1b)
    _fleetRefused = "";  // last "job:want" refused for being another job's request
    /* 按线路登记（M3-2a，SPEC §10.86）。
     * 为什么必须存在：`_fleetOwned` / `_vehicle` 在切 job 时被重置，于是执行器
     * **不记得旧线路的车队**——"关掉一条正在亏钱的旧线路"（真实场景恰恰是先建的线）
     * 就永远做不到。`_routes[job]` 是**跨 job 保留**的唯一目的地：
     *   vehicles = 该线路的车（含头车）；lead = 头车；depot = 车库瓦片；retired = 已退役
     */
    _routes = {};        // job -> { vehicles = [], lead = -1, depot = -1, retired = false }
    _retiredJobs = {};   // job -> true：已退役的线路（table 集合；array 没有 rawin/in）
    _roadCur = -1;       // segmented-road: current front reached
    _roadSeg = 0;
    _roadSegStep = 0;
    _lastLaid = -1;      // tile reached by the most recent LayPath (contiguous)
    _layErr = "";        // why the last LayPath stopped early
    _dumpSeq = 0;
    _hbSeq = 0;
    _errMsg = null;        // 最后一次上报的错误原文（同一错误每轮重抛一次，不能重启队列）
    // Pathfinder.Road class (library, imported once at load). Local sandbox
    // has v4 (needs graph.aystar v6); arena used v3 — API is compatible:
    //  pf = Road(); pf.cost.*; pf.InitializePath([from],[to]); pf.FindPath(n)
    //  -> node with GetTile()/GetParent(), or false (more iterations), null (none).
    // pathfinder.road 在 **GS 上下文**不可用（2026-10-08 真机实测：import 报
    // "couldn't find library"，库只对 AI 上下文可见）。能装载就用，装载失败走
    // 贪心分段回退（GreedyPath，与探针同款算法）。绝不能在这里抛——抛 = 整个 GS 静默。
    _PF = null;
    _pfTried = false;
    _builtRoad = null;   // list of [from,to] road pairs built



    /* One loop iteration of the build state machine. */


    /* 错误文本 → 公司名单行文本：控制字符转空格、连续空白折叠成一个、去掉首尾空白。
     * 为什么：`"" + e` 常带换行/制表符，写进公司名后 harness 会把它们读成噪音，而且白白
     * 吃掉 31 字符的预算（分块的宽度必须可预测）。
     * 注：字符串索引在 OpenTTD 的 Squirrel 里是整数，所以一律 slice 后按字符串比较。 */


    /* 写出当前那一块。marker 由“是不是末块”与“有没有被截断”决定（见 ReportError）。
     * 每块都粘滞 5 轮：GS 约每 20 script ticks（≈每 4 轮）轮询一次，不粘滞的话末块会被
     * 下一轮的施工相位盖掉，harness 永远拼不完整。错误相位由此**抢占**普通粘滞窗口。 */


    /* 每 5 轮推进一块错误分块（Sleep(5) ⇒ 约 1.4 s），保证 GS 的轮询采样到每一块。 */




    /* Short error text for the phase channel. SetPhase truncates at 31 chars, so
     * keep only the first token of the engine's error string ("Flat land
     * required" -> "Flat"). The full string is useless if it gets cut mid-word. */


    /* How many NUTZ: signs THIS AI can see via AISignList().
     * Separate from the GS's own count: the GS reports what it PLACED, this
     * reports what the executor can READ, and the difference between the two is
     * exactly the failure we could not previously observe. */


    /* SetPhase: 公司名编码汇报; ≤31 字符 (OpenTTD 公司名上限). */
    /* 公司名是**单值、被采样**的通道：harness 每 500ms 轮询，而执行器每轮都改写它。
     * 于是稀疏但重要的事件（退役、卖出、推迟）会被施工相位（`R45 d0 a0 #2`）**盖掉**——
     * 动作生效了，归因信号却随机丢失（SPEC §10.86，真机 /tmp/m32c）。
     *
     * 因此按**消费者**分两个入口：
     *   SetPhase(p)        —— "现在在做什么"（要新鲜）：可以覆盖任何东西。
    /* ⚠️ `hold` 必须给**默认值**：Squirrel 对调用时的参数个数强校验，
     * 单参调用会抛 `wrong number of parameters`——而且是在**动作已执行、相位未发出**的位置，
     * 症状与 §10.86 的两个缺陷完全一样（`/tmp/m32d`：三次操作全部生效、相位一条没进日志）。 */




    /* 扫描 GS 放的 NUTZ:bp:<job>: 标牌 (arena 语法); 命中后借贷 + 进施工阶段. */


    /* Build one bus station from its blueprint sign.
     *  slot: state table {label, bp=null, tried=0} — mutated in place.
     *  "A" uses the S sign (site at sign location), "B" the E sign;
     *  front comes from `fr=<tile>` in the sign name. Uses the arena-verified
     *  pattern: clear both tiles then GSRoad.BuildRoadStation (a normal stop
     *  needs no prebuilt road; the connecting road lands on `front` in the S3
     *  road phase). If the exact sign site is blocked (town ownership,
     *  terrain, cost), scan a small ring for an alternative pair nearby. */
    /* Build one bus station near its blueprint sign. Two attempts:
     *  1. Pax scan: walk a 7x7 grid around the sign anchor, rank candidates
     *     by passenger PRODUCTION in the stop's catchment (GSTile
     *     GetCargoProduction — arena's proven profitability gate), try to
     *     build in descending order. This is what makes the route earn.
     *  2. Plain fallback: any buildable pair near the anchor (route still
     *     builds, may not carry passengers).
     * Arena's TryBuildStation also enforced MIN_PROD and aborted the pair —
     * here we keep it soft (fall back) so the skeleton still completes. */
    function TryBuildStation(slot) {
        // 货运线路（货运 F3）：站址**必须**按引擎规则选（装货站要收货、卸货站要
        // 罩住收方），所以不能沿用客运那套"按人流量重选"的扫描 —— 重选会把
        // 收货判定弄丢（矿场旁的站**不收煤**）。这里走引擎规则的站址扫描。
        if (this._freight) { this.TryBuildFreightStation(slot); return; }
        if (slot.bp == null) {
            // GS-only：站点由 Enqueue 预填（标牌邮箱已废）。
            this.Ph("st" + slot.label + "_noslot");
            return;
        }
        local anchor = slot.bp[0];  // sign tile = original station site
        local anchorF = slot.bp[1];
        // 1. Pax-ranked scan (try up to 12 candidates per tick slice).
        if (slot.tried < 24) {
            local cand = this.BestPaxCandidate(anchor, anchorF, slot.tried);
            if (cand != null) {
                slot.bp = cand;
                if (this.TryPlaceStop(cand[0], cand[1])) {
                    this.Ph("st" + slot.label + "_ok");
                    if (slot.label == "A") { this._stage = "buildB"; }
                    else { this._stage = "road"; }
                    return;
                }
            }
            slot.tried++;
            this.Ph("st" + slot.label + "_scan");
            return;
        }
        // 2. Plain fallback: any buildable pair (bounded).
        if (slot.tried > 24) {
            this.Ph("st" + slot.label + "_giveup");
            this._stage = "done";
            return;
        }
        local alt = this.FindAltSite(anchor, anchorF, 1 + (slot.tried % 6), 4);
        slot.tried++;
        if (alt != null) slot.bp = alt;
        else this.Ph("st" + slot.label + "_retry");
    }

    /* 货运站：按**引擎规则**选站址并建站（门前格接路，与客运同款）。
     *
     * 为什么不用客运的扫描：客运按"人流量"重选站址，而货运的站址必须满足
     * **收货 >= 8**（`GSTile.GetCargoAcceptance`）—— 引擎按集货区算accepts，
     * 矿场旁的站不收煤 ⇒ 重选会把唯一能装货的站址换掉。
     *
     * 选不到就换下一个候选（`slot.tried` 递增 ⇒ 扫到下一个可用站址），
     * 试完仍不行 ⇒ 明确报放弃（不假装建成）。
     */
    function TryBuildFreightStation(slot) {
        local anchor = (slot.label == "A") ? this._indA : this._indB;
        // A = 装货侧（产方）：**不要求收货**（产业按 rating 交货，见 FreightSite 注释）。
        // B = 卸货侧（收方）：**必须收货 >= 8**，否则车卸不下来（货被退回，不算交付）。
        local needAcc = (slot.label == "B");
        if (anchor < 0 || !GSMap.IsValidTile(anchor)) {
            this.Ph("st" + slot.label + "_noslot");
            this._stage = "done";
            return;
        }
        if (slot.bp != null) {
            if (this.TryPlaceStop(slot.bp[0], slot.bp[1], true)) {
                this.Ph("st" + slot.label + "_ok");
                if (slot.label == "A") { this._stage = "buildB"; }
                else { this._stage = "road"; }
                return;
            }
            slot.bp = null;   // 这个站址建不成 ⇒ 换下一个候选
        }
        local site = this._gs.FreightSite(anchor, this._cargo, needAcc, slot.tried);
        if (site != null) slot.bp = site;
        slot.tried++;
        if (slot.tried > 6) {
            this.Ph("st" + slot.label + "_giveup");
            this._stage = "done";
            return;
        }
        this.Ph("st" + slot.label + "_scan");
    }

    /* Next pax-ranked candidate for a station anchored at `anchor`. Returns
     * [tile, front] or null when the (bounded) candidate list is exhausted.
     * Ring order: step outward from the anchor; within each ring prefer the
     * neighbour that points toward the town centre is unnecessary — the
     * anchor already sits near the town — so we just take the best
     * production tile in each ring slice and let the caller advance. */
    function BestPaxCandidate(anchor, anchorF, step) {
        local pax = this.GetPaxCargoId();
        if (pax < 0) return null;
        local ax = GSMap.GetTileX(anchor);
        local ay = GSMap.GetTileY(anchor);
        // Keep the GS-chosen front DIRECTION (front - tile offset). The GS
        // picked a pair on flat terrain; translating both tiles together
        // stays on compatible terrain, so the later road connect won't hit
        // ERR_LAND_SLOPED (the bug that stranded the first bus).
        local fdx = 1; local fdy = 0; // default east
        if (anchorF >= 0 && GSMap.IsValidTile(anchorF)) {
            fdx = GSMap.GetTileX(anchorF) - ax;
            fdy = GSMap.GetTileY(anchorF) - ay;
            if (fdx < -1 || fdx > 1 || fdy < -1 || fdy > 1) { fdx = 1; fdy = 0; }
        }
        local r = this.StationRadius();
        local ring = step % 5;
        local best = null;
        local bestProd = -1;
        for (local dy = -ring; dy <= ring; dy++) {
            for (local dx = -ring; dx <= ring; dx++) {
                if (ring > 0 && (dx != -ring && dx != ring && dy != -ring && dy != ring)) continue;
                local x = ax + dx; local y = ay + dy;
                if (x < 0 || y < 0) continue;
                if (x >= GSMap.GetMapSizeX() || y >= GSMap.GetMapSizeY()) continue;
                local tile = GSMap.GetTileIndex(x, y);
                if (GSTile.IsWaterTile(tile)) continue;
                if (!GSTile.IsBuildable(tile)) continue;
                // front must also be valid/buildable (translated direction)
                local fx = x + fdx; local fy = y + fdy;
                if (fx < 0 || fy < 0) continue;
                if (fx >= GSMap.GetMapSizeX() || fy >= GSMap.GetMapSizeY()) continue;
                local front = GSMap.GetTileIndex(fx, fy);
                if (GSTile.IsWaterTile(front)) continue;
                if (!GSTile.IsBuildable(front)) continue;
                // production within the catchment this stop would cover
                local prod = GSTile.GetCargoProduction(tile, pax, 1, 1, r);
                if (prod > bestProd) {
                    bestProd = prod;
                    best = tile;
                }
            }
        }
        if (best == null) return null;
        local bfx = GSMap.GetTileX(best) + fdx;
        local bfy = GSMap.GetTileY(best) + fdy;
        return [best, GSMap.GetTileIndex(bfx, bfy)];
    }

    /* Station coverage radius (cached); bus stops normally cover 4 (or 3
     * with modified_catchment). Ask the game. */
    function StationRadius() {
        if (this._radius > 0) return this._radius;
        this._radius = GSStation.GetCoverageRadius(GSStation.STATION_BUS_STOP);
        if (this._radius <= 0) this._radius = 3;
        return this._radius;
    }

    /* True when this job id has already been completed by this executor. */
    function IsDoneJob(job) {
        foreach (j in this._doneJobs) {
            if (j == job) return true;
        }
        return false;
    }

    /* OLDEST pending blueprint not yet completed, or -1 (FIFO).
     *
     * Why FIFO and not newest-wins: the queue semantics are part of the action
     * contract the agent plans against ("commands are built in submission
     * order"). Newest-wins silently discards a submitted plan with no feedback,
     * which breaks action->outcome causality - and it was a policy the harness
     * chose FOR the agent, based on a guess about its intent. cal2 measured the
     * guess being wrong: four commands meant FOUR wanted routes, not "supersede
     * the old one". Every submitted plan is now built, in order.
     *
     * (A done-SET, not a monotonic id check: the agent may pass explicit job
     * ids, so ids are NOT guaranteed to increase - cal2 sent "job 2".) */


    /* S3: build a road between station A's front and station B's front using
     * the Pathfinder.Road library (imported as _PF). Mirrors arena PhaseRoad:
     * cost tuning + FindPath(50) loop, walk path emitting BuildRoad both
     * directions per segment, then connect both stops to their fronts.
     * Runs once per tick slice; stage advances to "done" only when the road
     * and both stop connections are in place (or abort after bounded retries).
     * Report every road action via SetPhase so the runner sees progress. */
    /* S3: build a road from station A's front to station B's front in
     * GREEDY SEGMENTS. Pathfinder.Road v4 + AyStar v6 (2012) deadlocks on
     * long single searches (>~60 manhattan; probe: FindPath(1000) never
     * returns for a 111-tile gap while a 25-tile one returns instantly).
     * So each PhaseRoad tick searches only a SHORT segment (~18 tiles)
     * toward B with a small probe-goal, lays it, and advances _roadCur.
     * The probe auto-retreats on failure so we always make progress or
     * abort cleanly. Final segment (<~25 tiles) goes straight to fB. */
    function PhaseRoad() {
        // 1. Initialize per-route state once.
        if (this._roadCur < 0) {
            if (this._slotA.bp == null || this._slotB.bp == null) {
                this.Ph("road_nofront");
                this._stage = "done";
                return;
            }
            this._builtRoad = [];
            GSRoad.SetCurrentRoadType(GSRoad.ROADTYPE_ROAD);
            this._roadCur = this._slotA.bp[1]; // station A front
            this._roadSeg = 0;
            this.Ph("road_start");
        }
        local fB = this._slotB.bp[1];
        local dist = GSMap.DistanceManhattan(this._roadCur, fB);
        if (dist <= 0) {
            // Already at B (degenerate); just connect stops.
            this.FinishRoad();
            return;
        }
        // 2. Pick this segment's probe goal (retreating on failure). When the
        //    remaining distance is short, aim straight at fB so the final
        //    segment terminates ON the destination (never past it).
        local step = this._roadSegStep;
        local segLen = (dist <= 22) ? dist : 20;
        local direct = (dist <= 22);
        // Count probe failures so the give-up message can say WHICH half of the
        // search failed: "could not pick a goal tile" (terrain/water around us)
        // versus "picked a goal but no path reaches it" (blocked/bridge needed).
        // Without this the operator and the agent only saw the search spinning.
        local probeFails = 0;
        while (segLen >= 4) {
            local goal = direct ? fB : this.SegmentProbe(this._roadCur, fB, segLen);
            if (!direct && goal < 0) { probeFails++; segLen -= 4; continue; }
            local path = this.FindSegment(this._roadCur, goal);
            if (path == null) {
                // No route to this probe: shorten and retry (rate-limited).
                if (step >= 3) {
                    segLen -= 4;
                    if (direct && segLen < dist) { direct = false; segLen = 20; }
                    step = 0;
                } else {
                    this._roadSegStep = step + 1;
                    this.Ph("rd retry" + (step + 1));
                    return;
                }
                continue;
            }
            if (path == false) {
                this._roadSegStep = step + 1;
                // 40 chunks x 50 iterations = the same ~2000-iteration budget the
                // old single-tick loop had, but spread over 40 ticks so the AI
                // yields between them and stays observable.
                if (step > 40) { segLen -= 4; step = 0; }
                // d<dist> = tiles still to go, p<fails> = goal tiles we could not
                // find. "EX rd s0 r7 d42 p0 j100" is 25 chars, inside the 31 limit.
                this.Ph("rd s" + this._roadSeg + " r" + step + " d" + dist + " p" + probeFails);
                return; // more search iterations next tick
            }
            // 3. Lay this segment's path.
            local built = this.LayPath(path);
            if (built <= 0) {
                // Lay failure (terrain/funds): retry a shorter probe next
                // tick instead of aborting the whole route.
                if (step >= 6) {
                    // Report WHY: without the reason the agent (and the operator)
                    // cannot tell terrain from funds from obstruction, so it
                    // cannot learn anything from the failure (SPEC §10.20).
                    this.Ph("road_stuck:" + this.ShortErr());
                    this._stage = "done";
                    return;
                }
                this._roadSegStep = step + 1;
                this.Ph("rd layr" + (step + 1));
                return;
            }
            // Advance to the tile we actually reached, NOT to the path's goal.
            // If only part of the path was laid, claiming the goal would skip the
            // unbuilt middle. _lastLaid is always contiguous with _roadCur now
            // that LayPath builds away from us.
            this._roadCur = this._lastLaid >= 0 ? this._lastLaid : this._roadCur;
            this._roadSeg++;
            this._roadSegStep = 0;
            local nd = GSMap.DistanceManhattan(this._roadCur, fB);
            this.Ph("road seg" + this._roadSeg + " d" + nd);
            // 4. Route complete when the last segment ended on fB.
            if (this._roadCur == fB) {
                this.FinishRoad();
            }
            return;
        }
        // Probe could not advance even at short range -> give up cleanly, and
        // SAY WHY: distance still to go + how many probe goals we could not find.
        this.Ph("rd_stuck " + this._roadSeg + " d" + dist + " p" + probeFails);
        this._stage = "done";
    }

    /* Pick a probe tile ~`len` tiles from `cur` in the direction of `goal`,
     * preferring buildable non-water land. Returns tile or -1. */
    function SegmentProbe(cur, goal, len) {
        local cx = GSMap.GetTileX(cur); local cy = GSMap.GetTileY(cur);
        local gx = GSMap.GetTileX(goal); local gy = GSMap.GetTileY(goal);
        local dx = 0; local dy = 0;
        if (gx > cx) dx = 1; else if (gx < cx) dx = -1;
        if (gy > cy) dy = 1; else if (gy < cy) dy = -1;
        // Walk outward up to `len` along the primary axis, then relax on failure.
        //
        // **8 个方向**（2026-11-17，E2 seed 22）：原来只试 4 个（主轴 + 两个侧轴 +
        // 一个反向斜轴）⇒ 目标被水/山挡住时**没有任何可达的探针** ⇒ 寻路返回 null
        // ⇒ 铺路反复重试却永远走不通（真机：rd retry1/2/3 循环）。
        // 侧向（甚至背向）绕行仍可能"离目标更近"，所以它们是**合法候选**——
        // 下面的"必须更近"判据会挡掉真正走偏的探针。
        local tries = [ [dx,dy], [dx,0], [0,dy], [dx,-dy], [0,-dy], [-dx,0], [-dx,-dy], [-dx,dy] ];
        for (local t = 0; t < 8; t++) {
            local px = cx + tries[t][0] * len;
            local py = cy + tries[t][1] * len;
            // keep in bounds
            if (px < 0) px = 0; if (py < 0) py = 0;
            if (px >= GSMap.GetMapSizeX()) px = GSMap.GetMapSizeX() - 1;
            if (py >= GSMap.GetMapSizeY()) py = GSMap.GetMapSizeY() - 1;
            local tile = GSMap.GetTileIndex(px, py);
            if (GSTile.IsWaterTile(tile)) continue;
            if (GSRoad.IsRoadTile(tile)) return tile; // existing road is fine
            if (!GSTile.IsBuildable(tile)) continue;
            // also check we're actually closer than current
            if (GSMap.DistanceManhattan(tile, goal) >=
                GSMap.DistanceManhattan(cur, goal)) continue;
            return tile;
        }
        return -1;
    }

    /* Run Pathfinder.Road from `from` to a single probe `to`. Returns a
     * path node, false (needs more iterations) or null (no path). */
    /* 短错误文本（相位 note 用；完整错误走 error 字段）。取错误串的首个词。 */
    function ShortErr() {
        local e = this._layErr;
        if (e == null || e == "") e = "" + GSError.GetLastErrorString();
        if (e == null || e == "" || e == "(null)") return "unknown";
        local sp = e.find(" ");
        return (sp == null || sp <= 0) ? e : e.slice(0, sp);
    }

    function FindSegment(from, to) {
        // ONE search chunk per call, with the pathfinder PERSISTED across calls.
        //
        // Was: up to 40 x FindPath(50) in a single tick - 2000 iterations inside
        // one Tick(). This file already documents that Pathfinder.Road v4 hangs
        // on long searches ("FindPath(1000) never returns"). Because the search
        // runs INSIDE Tick(), a hang freezes the entire AI: no heartbeat, no
        // phase change, no further construction. From the outside that is
        // indistinguishable from "the executor is dead", which is exactly the
        // undiagnosable stall in ROADMAP 4b/5 (2026-09-12).
        //
        // Yielding between chunks means the AI always gets back to its loop, so
        // the heartbeat keeps reporting and a slow search is visible as slow
        // rather than as silence.
        if (this._PF == null) {
            // 无库：贪心分段（一次性返回节点链或 null；调用方的 node/false/null
            // 契约里 false=“还要迭代”，这里永远一次做完，故不产生 false）。
            return GreedyPath(from, to);
        }
        if (this._pf == null || this._pfFrom != from || this._pfTo != to) {
            local pf = this._PF();
            pf.cost.tile = 100;
            pf.cost.turn = 50;
            pf.cost.no_existing_road = 120;
            pf.cost.slope = 200;
            pf.cost.bridge_per_tile = 100;
            pf.cost.tunnel_per_tile = 100;
            pf.cost.coast = 20;
            pf.cost.max_bridge_length = 12;
            pf.cost.max_tunnel_length = 10;
            pf.InitializePath([from], [to]);
            this._pf = pf;
            this._pfFrom = from;
            this._pfTo = to;
        }
        local res = this._pf.FindPath(50); // node, false (more to do), or null
        // **搜索失败后必须丢弃缓存的寻路器**（2026-11-17，E2 seed 22 的真因之一）：
        // AyStar 在"没找到路"时把 `_open` 清空（AyStar::FindPath 结尾）⇒ 同一个
        // (from,to) 再查一次就会抛 "can't execute over an uninitialized path" ⇒
        // 铺路不是"换个探针重试"，而是**带着异常放弃**（真机日志：连续
        // "can't execute over an uninitialized path" ⇒ 线路永远建不成 ⇒
        // 测量窗从未打开）。
        //
        // ⇒ 失败就把缓存丢掉：下一次调用会重新 InitializePath，探针换短后重试。
        if (res == null) {
            this._pf = null;
            this._pfFrom = -1;
            this._pfTo = -1;
        }
        return res;
    }

    /* Build road/bridge/tunnel along a path node chain. Returns count of
     * segments laid. */
    function LayPath(path) {
        // Flatten the parent chain first. FindPath returns the GOAL node and
        // GetParent() walks back toward the source, so the chain is
        // [goal, ..., source].
        local chain = [];
        local n = path;
        while (n != null) { chain.append(n.GetTile()); n = n.GetParent(); }

        // Build SOURCE -> GOAL, i.e. walk the chain backwards.
        //
        // Why the direction matters (fixed 2026-09-12): building goal->source
        // meant a partial failure left a road island near the goal that was NOT
        // connected to the tile we were standing on, while the caller still
        // advanced the front all the way to the goal. The route then had an
        // invisible hole in the middle. Building away from where we already are
        // keeps every laid segment contiguous with the road behind us, so a
        // partial failure is always a safe place to stop and retry.
        local segs = 0;
        this._lastLaid = -1;
        for (local i = chain.len() - 1; i > 0; i--) {
            local from = chain[i];
            local to = chain[i - 1];
            if (GSMap.DistanceManhattan(from, to) == 1) {
                local ok1 = GSRoad.BuildRoad(from, to);
                // 探针同款清障重试（真机：树/岩石挡住是常态，road_stuck:ERR_AREA_NOT_CLEAR）。
                if (!ok1) {
                    GSTile.DemolishTile(to);
                    ok1 = GSRoad.BuildRoad(from, to);
                }
                if (!ok1 && GSError.GetLastError() != GSError.ERR_ALREADY_BUILT) {
                    this._layErr = "" + GSError.GetLastErrorString();
                    return segs > 0 ? segs : -1;
                }
                GSRoad.BuildRoad(to, from);
                this._builtRoad.append([from, to]);
                segs++;
                this._lastLaid = to;
            } else if (!GSBridge.IsBridgeTile(from) && !GSTunnel.IsTunnelTile(from)) {
                if (GSRoad.IsRoadTile(from)) GSTile.DemolishTile(from);
                if (GSTunnel.GetOtherTunnelEnd(from) == to) {
                    if (!GSTunnel.BuildTunnel(GSVehicle.VT_ROAD, from)) {
                        this._layErr = "" + GSError.GetLastErrorString();
                        return segs > 0 ? segs : -1;
                    }
                } else {
                    local bl = GSBridgeList_Length(GSMap.DistanceManhattan(from, to) + 1);
                    bl.Valuate(GSBridge.GetMaxSpeed);
                    bl.Sort(GSList.SORT_BY_VALUE, false);
                    if (!GSBridge.BuildBridge(GSVehicle.VT_ROAD, bl.Begin(), from, to)) {
                        this._layErr = "" + GSError.GetLastErrorString();
                        return segs > 0 ? segs : -1;
                    }
                }
                this._builtRoad.append([from, to]);
                segs++;
                this._lastLaid = to;
            } else {
                this._lastLaid = to;
            }
        }
        return segs;
    }

    /* Tile at the far end of a path chain. FindPath returns the GOAL node
     * whose GetParent() chain walks back to the source; the goal tile is the
     * returned node's own tile (the head), not the tail. */
    function LastTileOf(path) {
        if (path == null) return -1;
        return path.GetTile();
    }

    /* Called when the full route is laid: connect both stops to their
     * fronts and move to the depot stage. */
    function FinishRoad() {
        local tA = this._slotA.bp[0];
        local fA = this._slotA.bp[1];
        local tB = this._slotB.bp[0];
        local fB = this._slotB.bp[1];
        this.Ph("road_built");
        this.ConnectStop(tA, fA);
        this.ConnectStop(tB, fB);
        this._stage = "depot";
    }


    function PhaseDepot() {
        if (this._slotD.bp == null) {
            // No D sign (GS best-effort) -> find near station A's front.
            if (this._slotA.bp != null) {
                local site = this.FindAltSite(this._slotA.bp[0], this._slotA.bp[1], 3, 6);
                if (site != null) this._slotD.bp = site;
            }
        }
        if (this._slotD.bp == null) {
            this.Ph("dpt_nowhere");
            this._stage = "done";
            return;
        }
        local tile = this._slotD.bp[0];
        local front = this._slotD.bp[1];
        if (!this.TryPlaceDepot(tile, front)) {
            if (this._slotD.tried > 20) {
                this.Ph("dpt_giveup");
                this._stage = "done";
                return;
            }
            local alt = this.FindAltSite(tile, front, 1 + (this._slotD.tried % 5), 6);
            this._slotD.tried++;
            if (alt != null) this._slotD.bp = alt;
            else this.Ph("dpt_retry");
            return;
        }
        // Depot built. Ensure the depot tile connects to its own front
        // (a depot whose door faces an unconnected front strands the bus
        // forever inside - seen live), then road from that front to the
        // nearer station front.
        this.Ph("dpt_ok");
        this.ConnectStop(tile, front);
        if (!GSRoad.AreRoadTilesConnected(front, tile)) {
            this.Ph("dpt_door_e");
            this._stage = "done";
            return;
        }
        this.ConnectDepotToStation(tile, front);
        this._stage = "bus";
    }

    /* One BuildRoadDepot attempt (clear land first). */
    function TryPlaceDepot(tile, front) {
        GSTile.DemolishTile(tile);
        GSTile.DemolishTile(front);
        if (!GSTile.IsBuildable(tile)) return false;
        GSRoad.SetCurrentRoadType(GSRoad.ROADTYPE_ROAD);
        local ok = GSRoad.BuildRoadDepot(tile, front);
        if (!ok) {
            local es = GSError.GetLastErrorString();
            if (es == null) es = "" + GSError.GetLastError();
            if (es.len() > 14) es = es.slice(0, 14);
            this.Ph("dpt_e" + es);
        }
        return ok;
    }

    /* Road from the depot front to the nearer station front so buses can
     * actually drive out. Bidirectional BuildRoad per segment. */
    function ConnectDepotToStation(depotTile, depotFront) {
        local near = null;
        local tA = this._slotA.bp == null ? -1 : this._slotA.bp[1];
        local tB = this._slotB.bp == null ? -1 : this._slotB.bp[1];
        local dA = (tA < 0) ? 999999 : GSMap.DistanceManhattan(depotFront, tA);
        local dB = (tB < 0) ? 999999 : GSMap.DistanceManhattan(depotFront, tB);
        near = (dA <= dB) ? tA : tB;
        if (near < 0) return;
        local dpath = null;
        if (this._PF == null) {
            dpath = GreedyPath(depotFront, near);
        } else {
            local pf = this._PF();
            pf.cost.tile = 100;
            pf.cost.turn = 50;
            pf.cost.no_existing_road = 40;
            pf.cost.slope = 200;
            pf.InitializePath([depotFront], [near]);
            dpath = false;
            local di = 0;
            while (dpath == false && di < 300) {
                dpath = pf.FindPath(1000);
                di++;
                if (di % 10 == 0) this.Sleep(1);
            }
        }
        if (dpath == null || dpath == false) {
            this.Ph("dpt_noconn");
            return;
        }
        local okSegs = 0;
        while (dpath != null) {
            local par = dpath.GetParent();
            if (par != null) {
                local from = dpath.GetTile();
                local to = par.GetTile();
                if (GSMap.DistanceManhattan(from, to) == 1) {
                    GSRoad.BuildRoad(from, to);
                    GSRoad.BuildRoad(to, from);
                    this._builtRoad.append([from, to]);
                    okSegs++;
                }
            }
            dpath = par;
        }
        if (okSegs > 0) this.Ph("dpt_conn");
    }

    /* S4b: buy a passenger road vehicle at the depot, refit, give it orders
     * A -> B -> A, and start it. Mirrors arena PhaseBus (engine pick by
     * CC_PASSENGERS + ROADTYPE_ROAD, best speed). */
    function PhaseBus() {
        // 货运线路（货运 F3）：买**货车**并改装到该货种。
        if (this._freight) { this.PhaseTruck(); return; }
        local cl = GSCargoList();
        cl.Valuate(GSCargo.HasCargoClass, GSCargo.CC_PASSENGERS);
        cl.KeepValue(1);
        if (cl.IsEmpty()) {
            this.Ph("bus_nocargo");
            this._stage = "done";
            return;
        }
        local cargo = cl.Begin();
        local engine = -1;
        if (this._reqEngine >= 0 && GSEngine.IsValidEngine(this._reqEngine) &&
            GSEngine.IsBuildable(this._reqEngine) && GSEngine.CanRefitCargo(this._reqEngine, cargo)) {
            engine = this._reqEngine;
        } else {
            engine = this.PickRoadEngine(cargo);
        }
        if (engine < 0) {
            this.Ph("bus_noeng");
            this._stage = "done";
            return;
        }
        local depotTile = this._slotD.bp[0];
        local v = GSVehicle.BuildVehicle(depotTile, engine);
        if (GSVehicle.IsValidVehicle(v)) {
            // 头车也是这条线路的车队成员（`V:N` 现在表示"线路应有 N 辆车"）。
            // 不把它计入会让 `cur` 永远比真实车队少 1，于是"设为 1"会克隆出 2 辆。
            this._fleetOwned.append(v);
            this.RegisterRoute(this._job);
        }
        if (!GSVehicle.IsValidVehicle(v)) {
            local es = GSError.GetLastErrorString();
            if (es == null) es = "" + GSError.GetLastError();
            if (es.len() > 14) es = es.slice(0, 14);
            this.Ph("bus_buy_e" + es);
            this._stage = "done";
            return;
        }
        this._vehicle = v;
        GSVehicle.RefitVehicle(v, cargo);
        local stA = this._slotA.bp[0];
        local stB = this._slotB.bp[0];
        local flagsA = (this._reqOrderMode == "full_load_any")
            ? (GSOrder.OF_NON_STOP_INTERMEDIATE | GSOrder.OF_FULL_LOAD_ANY)
            : GSOrder.OF_NON_STOP_INTERMEDIATE;
        GSOrder.AppendOrder(v, stA, flagsA);
        GSOrder.AppendOrder(v, stB, GSOrder.OF_NON_STOP_INTERMEDIATE);
        if (!GSVehicle.StartStopVehicle(v)) {
            this.Ph("bus_start_e");
        }
        // Fleet scaling (arena-verified): one bus cannot clear the queue a
        // healthy route builds; clone to 3 sharing the same orders (or caller's initial_vehicles, #124).
        local targetVehs = (this._reqVehicles >= 1 && this._reqVehicles <= 20) ? this._reqVehicles : 3;
        for (local i = 1; i < targetVehs; i++) {
            local cv = GSVehicle.CloneVehicle(this._slotD.bp[0], v, true);
            if (!GSVehicle.IsValidVehicle(cv)) break;
            GSVehicle.StartStopVehicle(cv);
            // 克隆车也是这条线的车队（P1-3 归因）：不登记就是"引擎有 3 辆、
            // 注册表说 1 辆"（真机 2026-10-08 实测）。
            this._fleetOwned.append(cv);
        }
        this.RegisterRoute(this._job);
        this.Ph("bus_live");
        this._stage = "done";
    }

    /* 货运车（货运 F3）：在车库买一辆**能拉这个货**的公路车，改装，给
     * A → B → A 的订单，启动。 */
    function PhaseTruck() {
        local cargo = this._cargo;
        local engine = -1;
        if (this._reqEngine >= 0 && GSEngine.IsValidEngine(this._reqEngine) &&
            GSEngine.IsBuildable(this._reqEngine) && GSEngine.CanRefitCargo(this._reqEngine, cargo)) {
            engine = this._reqEngine;
        } else {
            engine = this.PickRoadEngine(cargo);
        }
        if (engine < 0) {
            this.Ph("trk_noeng");
            this._stage = "done";
            return;
        }
        local depotTile = this._slotD.bp[0];
        local v = GSVehicle.BuildVehicle(depotTile, engine);
        if (!GSVehicle.IsValidVehicle(v)) {
            local es = GSError.GetLastErrorString();
            if (es == null) es = "" + GSError.GetLastError();
            if (es.len() > 14) es = es.slice(0, 14);
            this.Ph("trk_buy_e" + es);
            this._stage = "done";
            return;
        }
        this._fleetOwned.append(v);
        this.RegisterRoute(this._job);
        this._vehicle = v;
        GSVehicle.RefitVehicle(v, cargo);
        local stA = this._slotA.bp[0];
        local stB = this._slotB.bp[0];
        local flagsA = (this._reqOrderMode == "full_load_any")
            ? (GSOrder.OF_NON_STOP_INTERMEDIATE | GSOrder.OF_FULL_LOAD_ANY)
            : GSOrder.OF_NON_STOP_INTERMEDIATE;
        GSOrder.AppendOrder(v, stA, flagsA);
        GSOrder.AppendOrder(v, stB, GSOrder.OF_NON_STOP_INTERMEDIATE);
        if (!GSVehicle.StartStopVehicle(v)) this.Ph("trk_start_e");
        local targetVehs = (this._reqVehicles >= 1 && this._reqVehicles <= 20) ? this._reqVehicles : 2;
        for (local i = 1; i < targetVehs; i++) {
            local cv = GSVehicle.CloneVehicle(this._slotD.bp[0], v, true);
            if (!GSVehicle.IsValidVehicle(cv)) break;
            GSVehicle.StartStopVehicle(cv);
            this._fleetOwned.append(cv);
        }
        this.RegisterRoute(this._job);
        this.Ph("trk_live");
        this._stage = "done";
    }

    /* Pick the fastest buildable road vehicle that can carry `cargo`.
     * Passenger routes use it with the passenger cargo, freight routes with the
     * freight cargo — the filter (`CanRefitCargo`) is what makes it cargo-aware. */
    function PickRoadEngine(cargo) {
        local el = GSEngineList(GSVehicle.VT_ROAD);
        el.Valuate(GSEngine.IsBuildable);          el.KeepValue(1);
        el.Valuate(GSEngine.GetRoadType);          el.KeepValue(GSRoad.ROADTYPE_ROAD);
        el.Valuate(GSEngine.CanRefitCargo, cargo); el.KeepValue(1);
        el.Valuate(GSEngine.GetMaxSpeed);
        el.Sort(GSList.SORT_BY_VALUE, false);
        if (el.IsEmpty()) return -1;
        return el.Begin();
    }

    /* Connect a bus stop tile to its front with a road stub (bidirectional),
     * unless already connected. */
    function ConnectStop(stop_tile, front_tile) {
        if (stop_tile == null || front_tile == null) return;
        if (GSRoad.AreRoadTilesConnected(front_tile, stop_tile)) return;
        GSRoad.SetCurrentRoadType(GSRoad.ROADTYPE_ROAD);
        local ok = GSRoad.BuildRoad(front_tile, stop_tile);
        if (!ok && GSError.GetLastError() == GSError.ERR_ALREADY_BUILT) ok = true;
        if (!ok) {
            ok = GSRoad.BuildRoad(stop_tile, front_tile);
            if (!ok && GSError.GetLastError() == GSError.ERR_ALREADY_BUILT) ok = true;
        }
        if (ok && this._builtRoad != null) this._builtRoad.append([front_tile, stop_tile]);
    }

    /* Run a fresh pathfinder with huge no_existing_road penalty: if it finds
     * a route it means the tiles we built form a connected road. */
    /* Locate the blueprint sign for station `label` ("A"/"B" -> sign slot
     * "S"/"E"). Returns [tile, front] or null. */


    /* One BuildRoadStation attempt on cleared land. Reports via SetPhase on
     * failure so we can see the engine error code from the admin port. */
    function TryPlaceStop(tile, front, freight = false) {
        GSTile.DemolishTile(tile);
        GSTile.DemolishTile(front);
        GSRoad.SetCurrentRoadType(GSRoad.ROADTYPE_ROAD); // precondition (pre-15 defaults vary)
        // 站型由**车型**决定（`script_road.cpp` 的 `_BuildRoadStationInternal`）：
        // `ROADVEHTYPE_TRUCK` ⇒ 货车停靠站（truck stop）。引擎规则：**货车只能停
        // 货车站，客车只能停公交站**（`station.cpp` 的 `GetPrimaryRoadStop`），
        // 而且**客车站不收货、货车站不收客**（`station_cmd.cpp` 的
        // `CanMoveGoodsToStation`）⇒ 货运必须是货车站。
        local vtype = freight ? GSRoad.ROADVEHTYPE_TRUCK : GSRoad.ROADVEHTYPE_BUS;
        local ok = GSRoad.BuildRoadStation(tile, front, vtype, GSStation.STATION_NEW);
        if (ok) {
            // Best-effort immediate connection; report-only on failure. The
            // real fix for sloped pairs is keeping the GS-chosen front
            // direction during the pax scan (BestPaxCandidate), which stays
            // on the same terrain as the anchor the GS validated.
            GSRoad.SetCurrentRoadType(GSRoad.ROADTYPE_ROAD);
            if (!GSRoad.AreRoadTilesConnected(front, tile)) {
                local c1 = GSRoad.BuildRoad(front, tile);
                if (!c1 && GSError.GetLastError() == GSError.ERR_ALREADY_BUILT) c1 = true;
                if (!c1) c1 = GSRoad.BuildRoad(tile, front);
                if (!c1 && GSError.GetLastError() == GSError.ERR_ALREADY_BUILT) c1 = true;
                if (!c1) this.Ph("st_slope_warn");
            }
            return true;
        }
        local es = GSError.GetLastErrorString();
        if (es == null) es = "" + GSError.GetLastError();
        if (es.len() > 14) es = es.slice(0, 14);
        this.Ph("st_place_e" + es);
        return false;
    }

    /* Scan a square ring of radius `radius` around `center` for an alternative
     * buildable [tile, front] pair. Shifts by multiples of 3 so repeated calls
     * walk outward. */
    function FindAltSite(center, _front, ring, _maxR) {
        local cx = GSMap.GetTileX(center);
        local cy = GSMap.GetTileY(center);
        local dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        local r = ring;
        for (local dx = -r; dx <= r; dx++) {
            for (local dy = -r; dy <= r; dy++) {
                if (dx != -r && dx != r && dy != -r && dy != r) continue;
                local x = cx + dx; local y = cy + dy;
                if (x < 0 || y < 0) continue;
                if (x >= GSMap.GetMapSizeX() || y >= GSMap.GetMapSizeY()) continue;
                local tile = GSMap.GetTileIndex(x, y);
                if (GSTile.IsWaterTile(tile)) continue;
                if (!GSTile.IsBuildable(tile)) continue;
                foreach (d in dirs) {
                    local fx = x + d[0]; local fy = y + d[1];
                    if (fx < 0 || fy < 0) continue;
                    if (fx >= GSMap.GetMapSizeX() || fy >= GSMap.GetMapSizeY()) continue;
                    local front = GSMap.GetTileIndex(fx, fy);
                    if (GSTile.IsWaterTile(front)) continue;
                    if (!GSTile.IsBuildable(front)) continue;
                    return [tile, front];
                }
            }
        }
        return null;
    }

    /* Parse a `key=value` token; -1 if key mismatch or malformed. */
    function ParseKV(pair, key) {
        local pfx = key + "=";
        if (pair == null || pair.len() <= pfx.len()) return -1;
        if (pair.slice(0, pfx.len()) != pfx) return -1;
        return this.ToInt(pair.slice(pfx.len()));
    }

    /* Split via find/slice — s[i] returns an integer in OpenTTD's Squirrel,
     * single-quoted literals are integers; use double quotes + find/slice. */
    function Split(s, sep) {
        local out = [];
        for (;;) {
            local idx = s.find(sep);
            if (idx == null || idx < 0) { out.push(s); break; }
            out.push(s.slice(0, idx));
            s = s.slice(idx + sep.len());
            if (s.len() == 0) { out.push(""); break; }
        }
        return out;
    }

    /* Parse a decimal integer; -1 if malformed.
     * NOTE: "7".tointeger() == 7 (numeric), NOT ASCII 55. */
    function ToInt(s) {
        if (s == null || s.len() == 0) return -1;
        local neg = false;
        if (s.slice(0, 1) == "-") { neg = true; s = s.slice(1); }
        local v = 0;
        for (local i = 0; i < s.len(); i++) {
            local ch = s.slice(i, i + 1);
            if (ch < "0" || ch > "9") return -1; // not 0-9
            v = v * 10 + ch.tointeger();
        }
        return neg ? -v : v;
    }

    /* Find the passenger cargo id (cached). */
    function GetPaxCargoId() {
        if (this._paxCargo >= 0) return this._paxCargo;
        local cl = GSCargoList();
        foreach (c, _ in cl) {
            if (GSCargo.HasCargoClass(c, GSCargo.CC_PASSENGERS)) {
                this._paxCargo = c;
                return c;
            }
        }
        return -1;
    }

    /* Live bus diagnostic encoded into the company name (31 chars):
     *   EX [R|S|D|@|B|X]<speed> a<waitA> b<waitB> j<job>
     * R=running, S=stopped, D=depot, @=at station, B=broken, X=crashed.
     * a/b = passengers waiting at station A/B — distinguishes a working
     * route from one where nobody boards. */
    /* S6: apply a `NUTZ:bp:<job>:V:<count>` fleet-size sign from the GS
     * (placed by the agent's add_vehicles tool). Grows by cloning the lead
     * vehicle (clones share orders); shrinks by selling the newest vehicles.
     * Acts only when the requested count differs from what we last applied. */
    /* 解析所有 `V:` 请求（**任意 job**，不只当前 job）。
     *
     * G3 时代这里只找"当前 job"的标牌，其他 job 一律回 `fleet_otherjob`。
     * 后果有实测（D20）：agent 在建 job 102 时给 job 101 调车队被拒，
     * **同一个请求重发 8 次**、车队始终不变 —— 它学到的因果是"请求车队没用"。
     * M3-2a 的 `_routes` 登记表已经能提供旧线路的车队，所以现在：
     * **认识的线路就应用，不认识的才拒绝**，且拒绝必须具名（SPEC §10.88）。 */
    function FleetRequests() {
        // GS-only：车队请求由 Dispatch 直接入队（V: 标牌已废）。
        local out = this._fleetReqs;
        this._fleetReqs = [];
        return out;
    }

    /* 登记表里某条线的记录（**没登记 ⇒ null**，**不抛**）。
     *
     * 为什么不能直接读：Squirrel 的表是**严格**的——读不存在的键会抛
     * `the index '1014' does not exist` ⇒ 那条错误会**进模型上下文**，模型会
     * 把它当成“引擎坏了”，而真实原因常常只是“这条线还没建完”。
     * 真机 2026-11-18：agent 退役**还在施工**的线路 1014 ⇒ 抛异常 ⇒ 退役没发生，
     * 而模型读到的是一句看不懂的引擎错误（D44 的同款纪律：读之前先问登记了没有）。
     */
    function RouteRecord(job) {
        return this._routes.rawin(job) ? this._routes[job] : null;
    }

    /* 一个 job 的车队目标状态：当前 job 用活字段，旧 job 用登记表。 */
    function FleetTarget(job) {
        if (job == this._job) {
            return { known = true, retired = false, vehicles = this._fleetOwned,
                     lead = this._vehicle,
                     depot = (this._slotD.bp == null ? -1 : this._slotD.bp[0]),
                     applied = this._fleetApplied,
                     stA = (this._slotA.bp == null ? -1 : this._slotA.bp[0]),
                     stB = (this._slotB.bp == null ? -1 : this._slotB.bp[0]),
                     cargo = this._routeCargo, engine = this._routeEngine };
        }
        if (this._routes.rawin(job)) {
            local r = this._routes[job];
            return { known = true, retired = (r.retired == true), vehicles = r.vehicles,
                     lead = r.lead, depot = r.depot,
                     applied = (r.rawin("applied") ? r.applied : -1),
                     stA = (r.rawin("stA") ? r.stA : -1), stB = (r.rawin("stB") ? r.stB : -1),
                     cargo = (r.rawin("cargo") ? r.cargo : -1),
                     engine = (r.rawin("engine") ? r.engine : -1) };
        }
        return { known = false, retired = false, vehicles = null, lead = -1, depot = -1, applied = -1 };
    }

    /* 把目标状态写回（当前 job 或登记表），保证下次读到同一份账。 */
    function SaveFleetTarget(job, vehicles, applied) {
        if (job == this._job) {
            this._fleetOwned = vehicles;
            this._fleetApplied = applied;
            return;
        }
        // **就地改字段，不要重建这张表**（2026-11-16）：重建会把表里**其它字段丢掉**
        // ——之前这里只写回 5 个键，于是 `lineCargo`（⇒ 线路运的货）、`stA/stB`、
        // `endA/endB`（⇒ 诊断用的两端格）每次车队变更后**都没了**。
        // 后果不是"少几个字段"：货运线因此**没有 cargo 标签** ⇒ 逐 (货种, 收方产业)
        // 的归因**永远归不出来** ⇒ F4 的逐线交付量一直是 null。
        // 未登记 ⇒ 具名失败（不抛）：见 RouteRecord 的注释。
        local r = this.RouteRecord(job);
        if (r == null) { this.Ph("fleet_target_unregistered" + job); return; }
        r.vehicles = vehicles;
        r.applied = applied;
    }

    function CheckAddVehicles() {
        local reqs = this.FleetRequests();
        foreach (req in reqs) {
            local job = req.job;
            local want = req.want;
            if (want < 1) continue; // "无请求"，不是"清零"
            local t = this.FleetTarget(job);
            if (!t.known) {
                this.Ph("fleet_unknown" + job);
                continue;
            }
            if (t.retired) {
                this.Ph("fleet_retired" + job);
                continue;
            }
            if (want == t.applied) continue; // 已满足（真正的"无事发生"）
            local cur = 0;
            foreach (vid in t.vehicles) {
                if (GSVehicle.IsValidVehicle(vid)) cur++;
            }
            // 推迟通报（事件通道，要粘住）：说出"我看到了、现在还不能做"。
            local waitKey = job + ":" + want;
            if (waitKey != this._fleetWaitAnnounced) {
                this._fleetWaitAnnounced = waitKey;
                this.Ph("fleet_wait" + want + "j" + job + "c" + cur + "L" + t.vehicles.len());
            }
            if (cur < want) {
                if (!GSVehicle.IsValidVehicle(t.lead)) {
                    this.Ph("fleet_noveh" + job);
                    continue;
                }
                if (t.depot < 0) {
                    this.Ph("fleet_nodepot" + job);
                    continue;
                }
                while (cur < want) {
                    local cv = GSVehicle.CloneVehicle(t.depot, t.lead, true);
                    if (!GSVehicle.IsValidVehicle(cv)) break;
                    GSVehicle.StartStopVehicle(cv);
                    t.vehicles.append(cv);
                    cur++;
                }
                local applied = (cur < want ? cur : want);
                this.SaveFleetTarget(job, t.vehicles, applied);
                this.Ph("fleetg" + cur + "j" + job + "L" + t.vehicles.len() +
                                    "C" + this.CountOwnVehicles());
            } else if (cur > want) {
                local toSell = cur - want;
                local pending = [];
                local i = t.vehicles.len() - 1;
                while (i >= 0 && toSell > 0) {
                    local vid = t.vehicles[i];
                    i--;
                    if (!GSVehicle.IsValidVehicle(vid)) continue;
                    if (vid == t.lead) continue; // 头车永不卖：缩编不是退役
                    if (GSVehicle.SendVehicleToDepot(vid)) { pending.append(vid); toSell--; }
                }
                foreach (vid in pending) this._fleetSell.append(vid);
                this.SaveFleetTarget(job, t.vehicles, want);
                this.Ph("fleetsend" + pending.len() + "j" + job + "C" + this.CountOwnVehicles());
            } else {
                this.SaveFleetTarget(job, t.vehicles, want);
                this.Ph("fleetok" + want + "j" + job + "C" + this.CountOwnVehicles());
            }
        }
    }

    /* 推进"送回车库 → 卖出"：每轮尝试一次，直到车库里的车被卖掉。
     * 单独成函数是因为卖车跨多个游戏 tick（车要开回车库），不能在一个循环里等。 */
    function ProcessFleetSells() {
        if (this._fleetSell.len() == 0) return;
        local waiting = [];
        local sold = 0;
        local blocked = 0;
        local gone = 0;
        foreach (vid in this._fleetSell) {
            // 车辆"不在了"必须**单独计数**：真机上 `fleetsend8` 只卖出 4 辆就 `w0`，
            // 其余 4 辆是**静默消失**的（它们没被卖，却也不存在了）。把"消失"与"卖出"
            // 分开报，才不会把一次删除读成一次成功的卖出（D20 同源）。
            if (!GSVehicle.IsValidVehicle(vid)) { gone++; continue; }
            if (!GSVehicle.IsStoppedInDepot(vid)) { waiting.append(vid); continue; }
            if (GSVehicle.SellVehicle(vid)) sold++; else { blocked++; waiting.append(vid); }
        }
        this._fleetSell = waiting;
        if (this._fleetSell.len() == 0) {
            // 清掉已卖掉的条目（失效 id 会被计数忽略，但留着会让人误解车队规模）。
            // M3-2c：**每条线路的列表都要清**——旧线路的车现在也会被送去车库卖掉。
            local live = [];
            foreach (vid in this._fleetOwned) {
                if (GSVehicle.IsValidVehicle(vid)) live.append(vid);
            }
            this._fleetOwned = live;
            foreach (job, r in this._routes) {
                local live2 = [];
                foreach (vid in r.vehicles) {
                    if (GSVehicle.IsValidVehicle(vid)) live2.append(vid);
                }
                // 就地改（不重建）：理由同 SaveFleetTarget（重建会丢 lineCargo 等字段）。
                r.vehicles = live2;
            }
        }
        if (sold > 0 || gone > 0 || (blocked > 0 && this._fleetSell.len() == 0)) {
            this.Ph(
                "fleetsold" + sold + "g" + gone + "w" + this._fleetSell.len() +
                    "b" + blocked + "C" + this.CountOwnVehicles()
            );
        }
    }

    /* 把当前线路的状态写进登记表（幂等）。切 job 时也会调用同一份逻辑。 */
    function RegisterRoute(job) {
        local prev = this._routes.rawin(job) ? this._routes[job] : null;
        this._routes[job] <- {
            vehicles = this._fleetOwned,
            lead = this._vehicle,
            depot = (this._slotD.bp == null ? -1 : this._slotD.bp[0]),
            // 两端的**门前格**（road tile）：车站本身占两块地 —— 标牌格与
            // 路旁格。**路旁格才是车停的地方**，也才是"路通不通"能查的格。
            // 只记标牌格 ⇒ "路不连通"这个诊断永远是假的（Issue #113）。
            endA = (this._slotA.bp == null ? null : this._slotA.bp[1]),
            endB = (this._slotB.bp == null ? null : this._slotB.bp[1]),
            retired = (prev != null && prev.retired == true),
            applied = this._fleetApplied,
            // 这条线**天生运的货**（货运 F3）：货运线路建起来就改装到该货种；
            // 客运线路运乘客（货种 id 0 = PASS）。与 `cargo`（set_route_cargo
            // 的**改装生效值**）是两件事：前者是这条线的性质，后者是后来的指令。
            lineCargo = (this._freight ? this._cargo : this._gs.PaxCargoId()),
        };
    }

    /* 执行器的**原始**状态（诊断用）：当前 job、两端的站址与门前格、
     * 登记表里有没有这条线。读不到读数时，这是"为什么读不到"的底牌。 */
    function RouteRawState(job) {
        // 变量名**别用 r**：D44 的静态守卫按名字收集表键 ⇒ 同名会让别处的
        // `r.amount = ...` 被误判成"这张表没有 amount 键"（守卫本身是哑的教训）。
        local raw = {};
        // **被问的那条线**（不是执行器当前正在做的那条）。
        raw.rawset("job", job);
        // 执行器**当前**的 job：问的是别的线时，这两件事不是一回事。
        raw.rawset("currentJob", this._job);
        local isCurrent = (job == this._job);
        raw.rawset("isCurrentJob", isCurrent);
        // 槽位读数（slotA/slotB/…）是**当前 job 的**：问别的线时报它们
        // 就是**拿另一条线的地址冒充这一条** ⇒ 只有当前 job 才报。
        if (isCurrent) {
            raw.rawset("slotA", (this._slotA.bp == null ? null : this._slotA.bp[0]));
            raw.rawset("slotFrontA", (this._slotA.bp == null ? null : this._slotA.bp[1]));
            raw.rawset("slotB", (this._slotB.bp == null ? null : this._slotB.bp[0]));
            raw.rawset("slotFrontB", (this._slotB.bp == null ? null : this._slotB.bp[1]));
            raw.rawset("depot", (this._slotD.bp == null ? null : this._slotD.bp[0]));
        } else {
            raw.rawset("slotA", null);
            raw.rawset("slotFrontA", null);
            raw.rawset("slotB", null);
            raw.rawset("slotFrontB", null);
            raw.rawset("depot", null);
        }
        raw.rawset("hasRecord", this._routes.rawin(job));
        raw.rawset("recordEndA", (this._routes.rawin(job) && this._routes[job].rawin("endA") ? this._routes[job].endA : null));
        raw.rawset("recordEndB", (this._routes.rawin(job) && this._routes[job].rawin("endB") ? this._routes[job].endB : null));
        return raw;
    }

    /* 该线路两端的**门前格**（road tile）；没登记 = null。 */
    function RouteEndRoadTiles(job) {
        if (job == this._job) {
            return { a = (this._slotA.bp == null ? null : this._slotA.bp[1]),
                     b = (this._slotB.bp == null ? null : this._slotB.bp[1]) };
        }
        if (this._routes.rawin(job)) {
            // 变量名别用 `r`（D44 的静态守卫按名字收集表键 ⇒ 同名会误判别处）。
            local rec = this._routes[job];
            return { a = (rec.rawin("endA") ? rec.endA : null),
                     b = (rec.rawin("endB") ? rec.endB : null) };
        }
        return null;
    }

    /* 该线路的目标车队规模（set_route_vehicles 的生效值；未登记 = null）。 */
    function RouteApplied(job) {
        if (job == this._job) return this._fleetApplied;
        if (this._routes.rawin(job)) return this._routes.rawget(job).rawin("applied") ? this._routes[job].applied : null;
        return null;
    }

    /* 该线路**运的货**（货运 F3）：-1 = 不知道（不是"不运货"）。
     * BridgeV1 的 route-stats 从这里取（它自己的 `_routes` 只记端点瓦片）。 */
    function RouteLineCargo(job) {
        if (job == this._job) return (this._freight ? this._cargo : this._gs.PaxCargoId());
        if (this._routes.rawin(job)) {
            local c = this._routes[job].rawin("lineCargo") ? this._routes[job].lineCargo : -1;
            return (c == null ? -1 : c);
        }
        return -1;
    }

    /* 该线路的车队（当前线路用活字段，旧线路用登记表）。 */
    function RouteVehicles(job) {
        if (job == this._job) return this._fleetOwned;
        if (this._routes.rawin(job)) return this._routes[job].vehicles;
        return null;
    }

    /* 退役：把一条线路的**全部**车辆（含头车）送回车库并卖掉。
     *
     * 与普通缩编的区别只有两点，但两点都关键：
     *   ① 下限 1 不适用——头车也要卖，否则线路永远留着一辆车在跑；
     *   ② 退役是**终态**：标牌要清掉、job 要记入 `_retiredJobs`，
     *      否则 FindNextJob 会把它当成待建工作再建一遍。
     * 车辆本身仍然必须"停在车库内"才能卖（引擎前置条件，见 §10.84）。
     */
    function RetireRoute(job) {
        // Check registration BEFORE sending vehicles to depot so an in-construction
        // job fails cleanly with retire_building without sidelining vehicles (#122).
        local rr = this.RouteRecord(job);
        if (rr == null) {
            this.Ph((job == this._job) ? "retire_building" + job : "retire_unknown" + job);
            return;
        }
        local list = this.RouteVehicles(job);
        if (list == null) {
            this.Ph("retire_unknown" + job);
            return;
        }
        local queued = 0;
        foreach (vid in list) {
            if (!GSVehicle.IsValidVehicle(vid)) continue;
            local already = false;
            foreach (q in this._fleetSell) if (q == vid) already = true;
            if (already) { queued++; continue; }
            if (GSVehicle.SendVehicleToDepot(vid)) {
                this._fleetSell.append(vid);
                queued++;
            }
        }
        rr.vehicles = list;
        rr.lead = (job == this._job ? this._vehicle : rr.lead);
        rr.depot = (job == this._job ? (this._slotD.bp == null ? -1 : this._slotD.bp[0]) : rr.depot);
        rr.retired = true;
        // table 集合：`in` 判断存在、`<-` 新建槽位（array 没有 rawin，用错就是运行时异常）
        if (!(job in this._retiredJobs)) this._retiredJobs[job] <- true;
        this.Ph("retire" + queued + "C" + this.CountOwnVehicles());
    }

    /* 货物 id 解析：数字直接用；字符串按**标签**匹配（GSCargo.GetCargoLabel，实测存在）。 */
    function ResolveCargo(cargo) {
        if (typeof cargo == "integer") return cargo;
        local label = "" + cargo;
        local cl = GSCargoList();
        foreach (c, _ in cl) {
            if (GSCargo.GetCargoLabel(c) == label) return c;
        }
        return -1;
    }

    /* 选货（P1-2）：把一条线的车队**改装**到指定货物。
     * 引擎前置（真机实测）：RefitVehicle 要求**车停在库里**（ERR_PRECONDITION 系），
     * 所以流程是「送库 → 到库改装 → 重启」，跨多个 tick（与卖车机器同构）。
     * 观测 = 引擎回执（RefitVehicle 返回值逐辆计数）+ 登记表只记**生效值**。 */
    function RefitRoute(job, cargo) {
        local t = this.FleetTarget(job);
        if (!t.known) { this.Report({ kind = "exec", job = job, stage = "refit", error = "refit_unknown" + job }); return; }
        if (t.retired) { this.Report({ kind = "exec", job = job, stage = "refit", error = "refit_retired" + job }); return; }
        local cid = this.ResolveCargo(cargo);
        if (cid < 0) { this.Report({ kind = "exec", job = job, stage = "refit", error = "refit_nocargo:" + cargo }); return; }
        local queued = 0; local blocked = 0; local live = 0;
        // 公司作用域：SendVehicleToDepot/RefitVehicle 都是公司动作（真机：在
        // Dispatch 上下文裸调返回 false，三辆车全记 blocked）。
        local cm = GSCompanyMode(job == this._job ? this._company : 0);
        if (!GSCompanyMode.IsValid()) {
            this.Report({ kind = "exec", job = job, stage = "refit", error = "refit_nocompany" });
            return;
        }
        foreach (vid in t.vehicles) {
            if (!GSVehicle.IsValidVehicle(vid)) continue;
            live++;
            // 已在库的车不用"送"——直接算进改装队列（真机：刚造的车就在库里，
            // SendVehicleToDepot 对它是 false，不计就永远改装不到）。
            if (GSVehicle.IsStoppedInDepot(vid)) { queued++; continue; }
            if (GSVehicle.SendVehicleToDepot(vid)) queued++; else blocked++;
        }
        if (live == 0) {
            this.Report({ kind = "exec", job = job, stage = "refit", error = "refit_nofleet" + job });
            return;
        }
        // 同线的新请求**顶替**旧请求（最新意图为准，与 FleetRequests 同语义）
        local kept = [];
        foreach (rq in this._fleetRefit) if (rq.job != job) kept.append(rq);
        this._fleetRefit = kept;
        this._fleetRefit.append({ job = job, cid = cid, done = {}, ok = 0, bad = blocked });
        this.Report({ kind = "exec", job = job, stage = "refit",
                      note = "refitq" + queued + "c" + cid });
    }

    /* 送库 → 到库改装 → 重启：每 tick 推进（挂 Tick 的维护段，公司作用域内）。 */
    function ProcessFleetRefits() {
        if (this._fleetRefit.len() == 0) return;
        local pending = [];
        foreach (rq in this._fleetRefit) {
            local t = this.FleetTarget(rq.job);
            if (!t.known) {
                this.Report({ kind = "exec", job = rq.job, stage = "refit", error = "refit_gone" + rq.job });
                continue;
            }
            local remaining = 0;
            foreach (vid in t.vehicles) {
                if (!GSVehicle.IsValidVehicle(vid)) continue;
                if (vid in rq.done) continue;
                if (!GSVehicle.IsStoppedInDepot(vid)) { remaining++; continue; }
                if (GSVehicle.RefitVehicle(vid, rq.cid)) rq.ok++; else rq.bad++;
                GSVehicle.StartStopVehicle(vid);
                rq.done[vid] <- true;
            }
            if (remaining > 0) { pending.append(rq); continue; }
            // 只记**生效值**（ok=0 时登记表保持原样：失败不是事实变更）
            if (rq.ok > 0) this.SaveRouteCargo(rq.job, rq.cid);
            this.Report({ kind = "exec", job = rq.job, stage = "refit",
                          note = "refit" + rq.ok + "f" + rq.bad + "c" + rq.cid });
        }
        this._fleetRefit = pending;
    }

    /* 把一条线的「改装到的货物」写进登记表（当前 job 用活字段，旧 job 用登记表）。 */
    function SaveRouteCargo(job, cid) {
        if (job == this._job) { this._routeCargo = cid; return; }
        // 未登记 ⇒ 具名失败（不抛）：见 RouteRecord 的注释。
        local r = this.RouteRecord(job);
        if (r == null) { this.Ph("cargo_unregistered" + job); return; }
        r.cargo = cid;
    }

    /* 换车（P1-2）：把一条线的车队换成**指定车型**。
     * 做法：先买新（同数、同订单、同货物）再送走旧车卖掉——线路运力不断档。
     * 引擎前置：IsBuildable（已验证）。观测 = 新车 id 进登记表 + 具名相位。 */
    function ReengineRoute(job, engine) {
        local t = this.FleetTarget(job);
        if (!t.known) { this.Report({ kind = "exec", job = job, stage = "reeng", error = "reeng_unknown" + job }); return; }
        if (t.retired) { this.Report({ kind = "exec", job = job, stage = "reeng", error = "reeng_retired" + job }); return; }
        if (!GSEngine.IsBuildable(engine)) { this.Report({ kind = "exec", job = job, stage = "reeng", error = "reeng_nobuild:" + engine }); return; }
        if (t.depot < 0) { this.Report({ kind = "exec", job = job, stage = "reeng", error = "reeng_nodepot" + job }); return; }
        local want = 0;
        foreach (vid in t.vehicles) if (GSVehicle.IsValidVehicle(vid)) want++;
        if (want < 1) { this.Report({ kind = "exec", job = job, stage = "reeng", error = "reeng_nofleet" + job }); return; }
        local stA = (job == this._job) ? (this._slotA.bp == null ? -1 : this._slotA.bp[0])
                                       : (t.stA != null ? t.stA : -1);
        local stB = (job == this._job) ? (this._slotB.bp == null ? -1 : this._slotB.bp[0])
                                       : (t.stB != null ? t.stB : -1);
        if (stA < 0 || stB < 0) { this.Report({ kind = "exec", job = job, stage = "reeng", error = "reeng_nostations" + job }); return; }
        local cargo = (job == this._job) ? this._routeCargo : t.cargo;
        if (cargo == null) cargo = -1;
        local made = [];
        // 公司作用域：BuildVehicle/Refit 是公司动作——在 Dispatch 里裸调会报
        // ERR_PRECONDITION_INVALID_COMPANY（真机实测 2026-10-08）。
        local cm = GSCompanyMode(job == this._job ? this._company : 0);
        if (!GSCompanyMode.IsValid()) {
            this.Report({ kind = "exec", job = job, stage = "reeng", error = "reeng_nocompany" });
            return;
        }
        for (local i = 0; i < want; i++) {
            local nv = GSVehicle.BuildVehicle(t.depot, engine);
            if (!GSVehicle.IsValidVehicle(nv)) break;
            if (cargo >= 0) GSVehicle.RefitVehicle(nv, cargo);
            GSOrder.AppendOrder(nv, stA, GSOrder.OF_NON_STOP_INTERMEDIATE);
            GSOrder.AppendOrder(nv, stB, GSOrder.OF_NON_STOP_INTERMEDIATE);
            GSVehicle.StartStopVehicle(nv);
            made.append(nv);
        }
        if (made.len() == 0) {
            this.Report({ kind = "exec", job = job, stage = "reeng", error = "reeng_buyfail:" + GSError.GetLastErrorString() });
            return;
        }
        // 旧车送库卖掉（复用退役的送库→卖车机器）
        foreach (vid in t.vehicles) {
            if (!GSVehicle.IsValidVehicle(vid)) continue;
            if (GSVehicle.SendVehicleToDepot(vid)) this._fleetSell.append(vid);
        }
        if (job == this._job) {
            this._fleetOwned = made;
            this._vehicle = made[0];
            this._routeEngine = engine;
            this.RegisterRoute(job);
        } else {
            // 未登记 ⇒ 具名失败（不抛）：见 RouteRecord 的注释。
            local r = this.RouteRecord(job);
            if (r == null) { this.Ph("reeng_unregistered" + job); return; }
            r.vehicles = made;
            r.lead = made[0];
            r.depot = t.depot;
            r.retired = false;
            r.stA = stA;
            r.stB = stB;
            r.engine = engine;
        }
        this.Report({ kind = "exec", job = job, stage = "reeng",
                      note = "reeng" + made.len() + "e" + engine + "j" + job });
    }

    /* 清掉某个 job 的 NUTZ 标牌（退役后必须清：否则会被重新捡起来重建）。 */


    /* 已登记的线路里有没有待处理的退役（X:1）请求。 */
    function CheckRetireRequests() {
        // GS-only：退役请求由 Dispatch 直接入队（X: 标牌已废）。
        local out = this._retireReqs;
        this._retireReqs = [];
        foreach (job in out) {
            if (job in this._retiredJobs) continue;
            this.RetireRoute(job);
        }
    }

    function CountOwnVehicles() {
        local n = 0;
        foreach (vid, _ in GSVehicleList()) n++;
        return n;
    }

    function DumpBus() {
        if (!GSVehicle.IsValidVehicle(this._vehicle)) return;
        local stA = this._slotA.bp == null ? -1 : this._slotA.bp[0];
        local stB = this._slotB.bp == null ? -1 : this._slotB.bp[0];
        local st = GSVehicle.GetState(this._vehicle);
        local ch = "?";
        if      (st == GSVehicle.VS_RUNNING)  ch = "R";
        else if (st == GSVehicle.VS_STOPPED)  ch = "S";
        else if (st == GSVehicle.VS_IN_DEPOT) ch = "D";
        else if (st == GSVehicle.VS_AT_STATION) ch = "@";
        else if (st == GSVehicle.VS_BROKEN)   ch = "B";
        else if (st == GSVehicle.VS_CRASHED)  ch = "X";
        local sp = GSVehicle.GetCurrentSpeed(this._vehicle);
        local loc = GSVehicle.GetLocation(this._vehicle);
        local dA = GSMap.DistanceManhattan(loc, stA);
        // On every 3rd dump, also report the bus tile coords + whether the
        // road continues from the bus tile toward station A (for stuck debug).
        if (this._dumpSeq % 3 == 0) {
            local lx = GSMap.GetTileX(loc) % 1000;
            local ly = GSMap.GetTileY(loc) % 1000;
            local rd = GSRoad.IsRoadTile(loc);
            local dep = GSRoad.IsRoadDepotTile(loc);
            local sta = GSRoad.IsRoadStationTile(loc);
            local obj = "?";
            if (dep) obj = "depot";
            else if (sta) obj = "station";
            else if (rd) obj = "road";
            else obj = "other";
            this.Ph("@" + lx + "," + ly + " " + obj + " d" + dA);
            this._dumpSeq++;
            return;
        }
        local pax = this.GetPaxCargoId();
        local sa = GSStation.GetStationID(stA);
        local wA = (pax >= 0 && GSStation.IsValidStation(sa))
            ? GSStation.GetCargoWaiting(sa, pax) : -1;
        this._dumpSeq++;
        // "R37 d6 a3 #4" - running 37, 6 tiles from A, 3 waiting at A.
        this.Ph(ch + sp + " d" + dA + " a" + wA + " #" + this._dumpSeq);
    }
}
