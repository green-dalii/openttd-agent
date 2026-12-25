/**
 * BridgeV1 GS — admin <-> in-game command relay + state heartbeat.
 *
 * 职责 (SPEC §3.2 Bridge GS): 唯一 GS。收 AdminGameScript JSON (ScriptEventAdminPort)
 *   → 处理高层动作 (ping/blueprint/status/clear) → GSSign 放 `NUTZ:` 标牌给
 *   Executor AI 消费; 周期 GSAdmin.Send 状态心跳给外部。
 * 事实来源: SPEC §10.11 (事件 API/双向通道), arena bridge_gs.py 蓝图标牌语法。
 * 禁止: 不做施工决策 (Executor AI 的活); 不碰其它公司。
 */

require("exec-core.nut");

class BridgeV1 extends GSController {
    _last_send = 0;
    _admin_seen = 0;
    _last_cmd = "";
    _sign_count = 0;
    _route_seq = 0;
    _freight_seq = 0;   // 货运 job 的独立计数（**不能**与客运 job 撞号：
                        // job 是台账/线路统计的主键，撞号会把两条线并成一条）
    _lastJob = -1;      // 最近一条线路的 job（客运或货运）——缩编/退役的缺省目标
    // Fingerprint of the last exec event we emitted. On-change emission
    // retires the heartbeat concept: "no event = no change". All semantics
    // mirror src/game/executor-status.ts decodeExecutorPhase (REFACTOR Phase A).
    _last_exec_key = "";
    // N2-1: routes this GS laid out (job -> tiles), so route economics can be
    // attributed exactly. Attribution is by the **executor's registry** (the
    // route's own fleet), NOT by guessing from positions and NOT by scanning
    // the two end stations - a station scan returns the vehicles *serving* it,
    // so one route's fleet was counted twice and shared stations pulled in
    // other routes' vehicles (2026-11-15, SPEC §10.129).
    _routes = null;
    // 诊断：每辆车**上一次的位置**与**上一次移动的 tick** ⇒ "车多久没动了"可测
    // （周期读数看不见这件事 ⇒ MEMORY D121）。**字段必须和用它的方法在同一个类里**：
    // Squirrel 的类成员是固定的 ⇒ 在别的类里写 `this._x = ...` 会抛
    // "the index 'x' does not exist"（D44）。
    _lastVehTiles = null;
    _lastVehTick = null;
    _last_stats = 0;
    // AB-4a 探针状态（NEXT-4：GS 能否自己建完并**运营**一条线路）。
    // null = 未启动；表 = 进行中。生命周期是有意的一等状态：
    // plan → stationA → stationB → road → depot → engine → buy → orders → run。
    _pr = null;
    // P1/P2（2026-09-25）：产业/货种/公司口径的**缓存**。
    // 重活（扫全图产业 + 监视所有城镇/产业）每 1000 tick 一次；心跳照旧每 200 tick。
    // 用缓存而不是"按需才算"的原因：Squirrel 里**条件创建表键**是最容易出事的写法
    //（D44：未建的键会让整个 GS 静默不加载），所以载荷永远是同一个字面量形状。
    _facts = null;
    _facts_tick = 0;
    // 货运计量（F2，2026-11-08）：`GSCargoMonitor` 是**读一次清零**的增量口径
    // （`script_cargomonitor.hpp`：每次读返回"上次读之后的增量"并把累计清零），
    // 所以累计**必须由我们做**，否则每次读到的都是 0 ⇒ 等于没测。
    // 三个状态都用**数组**（Squirrel 的表不能动态建键，D44）：
    //   _own_totals = [{label, amount}]：每个被监视货种的会话累计；
    //   _own_pairs  = [{cargo, industry, label}]：当前在监视的目的地；
    //   _own_lost：计量缺口（丢掉的增量数，见 CollectFacts 的说明）；
    //   _own_err：最后一次读失败的错误全文（失败不许静默，D95）。
    _own_totals = null;
    _own_pairs = null;
    _own_lost = 0;
    _own_err = "";
    // 货运 F4（A3）：逐 **(货种, 产业)** 的会话累计。
    //   _own_by_industry = [{label, industry, amount}]：每次 monitor 读到增量时
    //   **按目的地产业分开记**（不合并到货种）⇒ 归因时才能知道"这批货送到了哪"。
    // 为什么必须多带这一层：GS 本来就**逐对去读**（`GetIndustryDeliveryAmount`
    //   循环），合并到货种就把"送到哪"这个信息**丢掉了** ⇒ 逐线路归因缺的不是
    //   算法，是这个读数（SPEC §10.126）。
    // 用**数组**不用动态键的表（Squirrel 的表是严格的，D44/D95）。
    _own_by_industry = null;
    // 施工方（executor）的公司 id。
    //
    // 为什么不能用 `GSCompany.COMPANY_SELF`：Bridge GS 是**服务器脚本**
    // （`[game_scripts]`），它**自己没有公司**；公司是 executor AI 建的，
    // executor 通过命令把公司 id 告诉它。于是 COMPANY_SELF 解析成无效公司 ⇒
    // cargo monitor 直接返回 -1（真机实测：38 个目的地全部 failed）。
    // 默认 0：沙盒里 executor 建的**第一家公司**（与 `GetQuarterlyCargoDelivered(0, 0)`
    // 同一个假设），命令到达后以命令里的为准。
    _exec_company = 0;
    _core = null;   // ExecCore（P1-1a：施工状态机，标牌邮箱已废）
    _loaded = null; // 存档恢复快照（Load() 早于 Start() 运行，#123）


    /**
     * Parse an executor company-name phase string into a typed event payload.
     * Returns null when the string is not an `EX ...` phase (e.g. uninitialised).
     *
     * Scope: STAGE + JOB + HB only. Detail parsing stays on the harness side
     * (TS regex in executor-status.ts) — the GS Squirrel runtime in OpenTTD 15
     * has reliability quirks on table assignment that make populating nested
     * detail unreliable. The contract still requires raw so the harness can
     * rebuild detail deterministically (REFACTOR Phase A note).
     *
     * Mirrors src/game/executor-status.ts decodeExecutorPhase for stage mapping.
     */
    function Trim(s) {
        // Squirrel string indexing yields integer ASCII codes (32=' ', 9='\t', 10='\n', 13='\r').
        while (s != null && s.len() > 0 && (s[0] == 32 || s[0] == 9 || s[0] == 10 || s[0] == 13)) {
            s = s.slice(1);
        }
        while (s != null && s.len() > 0 && (s[s.len()-1] == 32 || s[s.len()-1] == 9 || s[s.len()-1] == 10 || s[s.len()-1] == 13)) {
            s = s.slice(0, s.len() - 1);
        }
        return s;
    }



/** Fingerprint = stage+job+hb+detail keys; values change => new event.
     *  We include only KEYS (not values) in the key, then compare the
     *  whole event by re-emitting only when stage/job/hb differ — details
     *  like `seq` and `signs` change every tick, so we don't want to spam
     *  the harness. On-change emission already happens at the consumer
     *  side (stage gate), so we only NEED to gate on stage/job/hb.
     */


    /**
     * Poll the executor company name and emit a typed event on change.
     * Called EVERY loop iteration (~20 ticks, ~0.6 s) so phase changes reach
     * the harness without the 200-tick summary latency. Heartbeat = "no event".
     */


    /**
     * Resolve the station a route's endpoint actually got (N2-1).
     *
     * The executor builds the station ON the blueprint sign tile in the normal
     * path, but it has a FindAltSite fallback that shifts the site by a few
     * tiles when the sign tile cannot be built on. Reading only the exact tile
     * would then report "no vehicles" for a route that is running fine -
     * silently, and in the direction of "nothing works". So: exact tile first,
     * then a small radius scan, and -1 when there is genuinely nothing.
     */
    function StationNear(tile, radius) {
        local sid = GSStation.GetStationID(tile);
        if (GSStation.IsValidStation(sid)) return sid;
        local cx = GSMap.GetTileX(tile);
        local cy = GSMap.GetTileY(tile);
        for (local dx = -radius; dx <= radius; dx++) {
            for (local dy = -radius; dy <= radius; dy++) {
                local x = cx + dx;
                local y = cy + dy;
                if (x < 0 || y < 0) continue;
                if (x >= GSMap.GetMapSizeX() || y >= GSMap.GetMapSizeY()) continue;
                local cand = GSMap.GetTileIndex(x, y);
                // `GSStation.IsStationTile` does NOT exist in the GS API (the
                // predicate lives on GSTile), and calling it made the whole
                // route-stats reply fail with "the index 'IsStationTile' does not
                // exist" - but only when the executor had shifted the site, i.e.
                // exactly in the runs where the route was already in trouble
                // (SPEC §10.66: every one of 17 runs hit this; one run lost 92%
                // of its route-economics replies). Same check as above the loop,
                // which is the pair actually verified against OpenTTD.
                local cs = GSStation.GetStationID(cand);
                if (GSStation.IsValidStation(cs)) return cs;
            }
        }
        return -1;
    }

    /* 乘客 cargo id（线路经济的等待量按乘客算），与 executor 的判定同源。 */
    function PaxCargoId() {
        local cl = GSCargoList();
        foreach (c, _ in cl) {
            if (GSCargo.HasCargoClass(c, GSCargo.CC_PASSENGERS)) return c;
        }
        return -1;
    }

    /**
     * Emit one flat `route-stats` event per known route (N2-1).
     *
     * Raw readings only: vehicles on the route, year-to-date profit, passengers
     * waiting. The harness derives per-day rates (route-stats.ts) - Squirrel
     * keeps the arithmetic out (SPEC §10.45 quirks).
     *
     * Deliberate: a route whose stations do not exist yet is still reported
     * (zero vehicles, zero waiting). "Planned but not built" is a fact the
     * agent should see, and silence would read as "no such route".
     */
    function EmitRouteStats() {
        if (this._routes == null) return;
        try {
            local exec = 0;
            local pax = this.PaxCargoId();
            foreach (job_str, rec in this._routes) {
                local tA = rec.rawget("tA");
                local tB = rec.rawget("tB");
                local sa = this.StationNear(tA, 6);
                local sb = this.StationNear(tB, 6);
                // 逐线的车辆与利润：**按这条线自己的车队**（执行器注册表）算。
                //
                // 为什么不能按"停在两端站上的车"算（2026-11-15 真机证据，SPEC §10.129）：
                //   ① `GSVehicleList_Station(s)` 返回的是**服务该站的车**（不是此刻停在
                //      那儿的车）⇒ 一条线的车在**两个端点站**各出现一次 ⇒ 扫两个站
                //      把同一批车**数了两遍**（真机 job 1：注册表 10 辆车，报成 20，
                //      利润 7076 报成 14152）；
                //   ② 站被**共用**时，**别条线的车**也会被算进来（真机 job 9：它自己
                //      一辆车都没有，却报了别人的 10 辆车和 7076 利润）。
                // 这两个数**进模型上下文**（模型据此判断哪条线赚钱）⇒ 错了就是让模型
                // 按假事实决策。
                //
                // 注册表（`RouteVehicles`）不认识这条线 ⇒ 执行器还没建它 ⇒ 它**没有车**
                // ⇒ 0 是**真的读数**，不是"没测到"（不许用 -1，那会被读成读数失败）。
                local vehIds = [];
                local profit = 0;
                local fleetIds = null;
                if (this._core != null) fleetIds = this._core.RouteVehicles(job_str.tointeger());
                if (fleetIds != null) {
                    foreach (v in fleetIds) {
                        // 卖掉的车会被注册表剪掉（ProcessFleetSells）；这里再挡一次，
                        // 免得把失效 id 当成车。
                        if (!GSVehicle.IsValidVehicle(v)) continue;
                        vehIds.append(v);
                        // GetProfitThisYear returns -1 for a NON-primary vehicle
                        // (wagons). Routes here are single road vehicles, always
                        // primary, so a genuine -1 pound loss is not confused with
                        // the sentinel. 读不到（null）就不计 —— 不是 0。
                        local p = GSVehicle.GetProfitThisYear(v);
                        if (p == null) continue;
                        profit += p;
                    }
                }
                local waiting = 0;
                // 逐站上报等待量（而不是只报两端之和）：harness 要按**站点去重**求和，
                // 共享车站的等待量被重复计入是同一个双重计数错误（2026-09-25 真机：
                // 1 951 人 vs 公司实际在等的人数）。
                // 等待量按**这条线运的货**读：货运线路等的是煤/粮，不是乘客。
                // `lineCargo` 是这条线的性质（建起来就定的货种）；客运线路没有它 ⇒ 用乘客货。
                local lineCargo = -1;
                if (this._core != null) lineCargo = this._core.RouteLineCargo(job_str.tointeger());
                if (lineCargo == null || lineCargo < 0) {
                    lineCargo = rec.rawin("lineCargo") ? rec.lineCargo : -1;
                }
                local waitCargo = (lineCargo != null && lineCargo >= 0) ? lineCargo : pax;
                local waitA = -1;
                local waitB = -1;
                if (waitCargo >= 0) {
                    if (GSStation.IsValidStation(sa)) { waitA = GSStation.GetCargoWaiting(sa, waitCargo); waiting += waitA; }
                    if (GSStation.IsValidStation(sb)) { waitB = GSStation.GetCargoWaiting(sb, waitCargo); waiting += waitB; }
                }
                // 车队真值（执行器注册表，引擎 id）。无核心/未登记 → 不带字段
                // （未计量 ≠ 空车队，D60）。`vehiclesIds` 现在**就是**这条线自己的
                // 车队（不再按站点归属）⇒ 仪表盘的跨线路去重不再需要。
                local fleetApplied = null;
                if (this._core != null) {
                    fleetApplied = this._core.RouteApplied(job_str.tointeger());
                }
                local payload = {
                    kind = "route-stats",
                    job = job_str.tointeger(),
                    vehicles = vehIds.len(),
                    vehiclesIds = vehIds,
                    endsA = sa,
                    endsB = sb,
                    waitA = waitA,
                    waitB = waitB,
                    profit = profit,
                    waiting = waiting,
                    gameDate = GSDate.GetCurrentDate(),
                };
                if (fleetIds != null) payload.rawset("fleetIds", fleetIds);
                if (fleetApplied != null) payload.rawset("fleetApplied", fleetApplied);
                // **这条线运的货**（F3 的看板要用）：客运线 = PASS，货运线 = 煤/粮/…
                // 与 `cargoApplied`（后来的改装指令的生效值）是两个事实。
                if (lineCargo != null && lineCargo >= 0) {
                    payload.rawset("cargoCarried", GSCargo.GetCargoLabel(lineCargo));
                }
                // 货运 F4（A3）：货运线的**两端产业 id**（产方 / 收方）。
                // 客运线没有（它的两端是城镇）⇒ 字段缺席 = 不适用，不是 0。
                // 有了它，harness 才能把"送到产业 X 的货"归到"唯一服务 X 的线"。
                if (rec.rawin("fromIndustry") && rec.rawin("toIndustry")) {
                    payload.rawset("fromIndustry", rec.fromIndustry);
                    payload.rawset("toIndustry", rec.toIndustry);
                }
                // P1-3：登记车辆中此刻**停在库里**的 id（IsStoppedInDepot 已验证）。
                // 有了它 harness 才能分解「在途/在库」；缺失保持字段缺席。
                if (fleetIds != null) {
                    local dep = [];
                    foreach (vid in fleetIds) {
                        if (GSVehicle.IsValidVehicle(vid) && GSVehicle.IsStoppedInDepot(vid)) dep.append(vid);
                    }
                    payload.rawset("fleetDepot", dep);
                }
                // P1-2 生效值：改装到的货物（标签，人可读）/车型（引擎 id）。
                // 缺失 = 未计量/未改装，字段缺席（D60）。
                if (this._core != null) {
                    local tgt = this._core.FleetTarget(job_str.tointeger());
                    if (tgt.known) {
                        if (tgt.cargo != null && tgt.cargo >= 0) {
                            payload.rawset("cargoApplied", GSCargo.GetCargoLabel(tgt.cargo));
                        } else if (lineCargo != null && lineCargo >= 0) {
                            // 货运线路：车**建起来时**就改装到该货种了（没有
                            // set_route_cargo 指令），所以生效值就是它天生的货。
                            payload.rawset("cargoApplied", GSCargo.GetCargoLabel(lineCargo));
                        }
                        if (tgt.engine != null && tgt.engine >= 0) {
                            payload.rawset("engineApplied", tgt.engine);
                        }
                    }
                }
                GSAdmin.Send(payload);
            }
        } catch (e) {
            GSAdmin.Send({ kind = "err", cmd = "route_stats", detail = { reason = "" + e } });
        }
    }

    /* ===================================================================
     * 线路诊断（**按需**）：一条线**为什么不跑**。
     *
     * 为什么必须有（Issue #113，2026-11-11 真机）：线建成了、车改装了、
     * 货在装货站等着、整局**交付 0**。周期读数只报"几辆车在等多少"⇒
     * **看不出车卡在哪、订单对不对** ⇒ 这种线是"静默死线"，模型只能瞎猜。
     *
     * 只读、只按需（周期载荷不变，SPEC §10.126）：诊断走 answer 通道。
     * 事实自己读，**不替模型下结论**：报的是"车在哪、订单是什么、货在等"。
     * =================================================================== */
    function RouteDiag(obj) {
        local ans_id = -1;
        if (obj.rawin("id")) ans_id = obj["id"];
        local job = obj.rawin("job") ? obj["job"] : -1;
        local routes = [];
        local errors = [];
        if (this._routes != null) {
            foreach (job_str, rec in this._routes) {
                local j = job_str.tointeger();
                if (job >= 0 && j != job) continue;
                // 一条线诊断失败**不许拖垮整份答案**：写下它自己的错误，其余照常
                // （不静默，也不因为一条坏线就说"没有路线"）。
                try {
                    routes.append(this.RouteDiagOne(j, rec));
                } catch (err) {
                    errors.append("job " + j + ": " + "" + err);
                }
            }
        }
        this.SafeSend({ kind = "answer", id = ans_id, ok = true, data = { routes = routes, errors = errors } });
    }

    /* 一条线的诊断事实。 */
    function RouteDiagOne(job, rec) {
        local out = {};
        out.rawset("job", job);
        local cargo = -1;
        if (this._core != null) cargo = this._core.RouteLineCargo(job);
        if (cargo == null || cargo < 0) {
            if (rec.rawin("lineCargo")) cargo = rec["lineCargo"];
        }
        local label = "";
        if (cargo != null && cargo >= 0) label = GSCargo.GetCargoLabel(cargo);
        out.rawset("cargo", label);
        local tA = rec.rawget("tA");
        local tB = rec.rawget("tB");
        // 门前格（road tile）：车**停**的地方，也是"路通不通"能查的格。
        local roadA = null;
        local roadB = null;
        if (this._core != null) {
            local rt = this._core.RouteEndRoadTiles(job);
            if (rt != null) {
                roadA = rt.a;
                roadB = rt.b;
            }
        }
        local stA = (tA == null ? -1 : this.StationNear(tA, 6));
        local stB = (tB == null ? -1 : this.StationNear(tB, 6));
        local ends = [];
        ends.append(this.RouteDiagEnd("load", tA, cargo, roadA, stB));
        ends.append(this.RouteDiagEnd("unload", tB, cargo, roadB, stA));
        out.rawset("ends", ends);
        // **"路通不通"这件事本 API 答不了**：`GSRoad.AreRoadTilesConnected` 只回答
        // "这两块**相邻**的格子连着吗"（引擎实现第一句就是 `DistanceManhattan != 1 ⇒ false`）
        // ⇒ 拿它问"两站之间通不通"永远得到 false ⇒ 那是**假读数**，比没有更坏。
        // ⇒ 只有相邻时才有意义，否则写 null（没测到）。
        out.rawset("roadConnected", this.RoadConnected(roadA, roadB));
        // 执行器那边的**原始**状态（站址/门前格/当前 job）：诊断自己的读数
        // 解释不了"为什么读不到"时，这就是底牌。
        if (this._core != null) {
            local raw = this._core.RouteRawState(job);
            if (raw != null) out.rawset("core", raw);
        }
        local fleet = [];
        if (this._core != null) {
            local ids = this._core.RouteVehicles(job);
            if (ids != null) {
                foreach (vid in ids) fleet.append(this.RouteDiagVehicle(vid, cargo));
            }
        }
        out.rawset("vehicles", fleet);
        return out;
    }

    /* 一端：登记瓦片、**真的在那儿的车站**、在等的货。
     *
     * 为什么"登记瓦片"与"真车站"分开报：站址可能因为建站失败而**换过**
     * （Issue #113 的真机：第一次建站 ERR_PRECONDITION ⇒ 换候选点）⇒
     * 登记的瓦片与真的车站**可能不是同一个** ⇒ 只报一个会把"线建在哪"说错。
     */
    function RouteDiagEnd(role, tile, cargo, roadTile, viaStation) {
        local e = {};
        e.rawset("role", role);
        e.rawset("tile", (tile == null ? -1 : tile));
        e.rawset("roadTile", (roadTile == null ? -1 : roadTile));
        local st = -1;
        if (tile != null && tile >= 0) st = this.StationNear(tile, 6);
        e.rawset("station", st);
        local waiting = -1;
        if (st != null && st >= 0 && GSStation.IsValidStation(st) && cargo != null && cargo >= 0) {
            waiting = GSStation.GetCargoWaiting(st, cargo);
        }
        e.rawset("waiting", waiting);
        // **经由另一端运走的货**（引擎的流向）：车在装货站只装"下一跳是它下一站"
        // 的货（`StationCargoList::Load` 按 next hop 取包）⇒ 这两个数对不上，
        // 就说明"货在等"与"这条线能运走它"是两件事。
        local waitingVia = -1;
        if (st != null && st >= 0 && GSStation.IsValidStation(st) && cargo != null && cargo >= 0 &&
            viaStation != null && viaStation >= 0 && GSStation.IsValidStation(viaStation)) {
            waitingVia = GSStation.GetCargoWaitingVia(st, viaStation, cargo);
        }
        e.rawset("waitingVia", waitingVia);
        // 引擎的货包按**下一跳**分类：这一端在等三种货 —— 经由另一端（这条线要的）、
        // 经由自己（回到自己）、**没有下一跳**（引擎兜底：谁路过谁都能装）。
        // 三个数一起看，才知道货**卡在哪一类**。
        local viaSelf = -1;
        local viaNone = -1;
        if (st != null && st >= 0 && GSStation.IsValidStation(st) && cargo != null && cargo >= 0) {
            viaSelf = GSStation.GetCargoWaitingVia(st, st, cargo);
            viaNone = GSStation.GetCargoWaitingVia(st, -1, cargo);
        }
        e.rawset("waitingViaSelf", viaSelf);
        e.rawset("waitingViaNone", viaNone);
        // **引擎自己怎么看这个停靠点**（Issue #113 的决定性事实）。
        //
        // 为什么需要：车“开过站不停”有三种可能（引擎判据不同）：
        //   ① 站牌格**没有路** ⇒ 车根本开不上去；
        //   ② 停靠点是**穿行式**（drive-through）⇒ 停靠规则完全不同；
        //   ③ **入口方向**与车来的方向相反 ⇒ 车开过去也不会停
        //      （引擎的 `entrance_dir` = 从 front tile 指向站牌格的方向）。
        // 这三条都是**事实**，由引擎回答；具名原因由服务端算（不在 GS 里下判断）。
        local isRoad = null;
        local isStationTile = null;
        local isDriveThrough = null;
        local hasRoadType = null;
        local neighbourRoads = null;
        local engineFront = null;
        try {
            if (tile != null && tile >= 0 && GSMap.IsValidTile(tile)) {
                isRoad = GSRoad.IsRoadTile(tile);
                isStationTile = GSRoad.IsRoadStationTile(tile);
                isDriveThrough = GSRoad.IsDriveThroughRoadStationTile(tile);
                hasRoadType = GSRoad.HasRoadType(tile, GSRoad.ROADTYPE_ROAD);
                neighbourRoads = GSRoad.GetNeighbourRoadCount(tile);
                // 引擎自己的**入口格**（bay stop 的停靠方向）：车要从这个方向
                // 开过来才会停 ⇒ 入口方向与车来的方向相反 ⇒ 车只会开过去。
                engineFront = GSRoad.GetRoadStationFrontTile(tile);
            }
        } catch (errStop) {
            isRoad = null;
        }
        e.rawset("stationIsRoad", isRoad);
        e.rawset("stationIsRoadStation", isStationTile);
        e.rawset("stationIsDriveThrough", isDriveThrough);
        e.rawset("stationHasRoadType", hasRoadType);
        e.rawset("stationNeighbourRoads", neighbourRoads);
        e.rawset("engineFrontTile", (engineFront == null ? -1 : engineFront));
        // **这一端收不收这个货**（引擎按 catchment 算）。
        //
        // 为什么关键：卸货时引擎先看车站**是否收货**
        // （`station_cmd.cpp`：`GoodsEntry::State::Acceptance`，未收货就把货**留在车上**）
        // ⇒ “车到了卸货站却没卸” 与 “货没送到” 是两件事。
        // 收货额度来自**产业的近期产量**（`Industry::GetAcceptance`）⇒ 会随时间波动 ⇒
        // 建站时够（>= 8）不代表卸货时还够 ⇒ 这两个读数必须**随时间**看。
        local acceptAround = null;
        local rating = null;
        try {
            if (tile != null && tile >= 0 && GSMap.IsValidTile(tile) && cargo != null && cargo >= 0) {
                local rad = GSStation.GetCoverageRadius(GSStation.STATION_TRUCK_STOP);
                if (rad <= 0) rad = 3;
                acceptAround = GSTile.GetCargoAcceptance(tile, cargo, 1, 1, rad);
            }
            if (st != null && st >= 0 && GSStation.IsValidStation(st) && cargo != null && cargo >= 0) {
                rating = GSStation.GetCargoRating(st, cargo);
            }
        } catch (errAcc) {
            acceptAround = null;
        }
        e.rawset("acceptanceAroundTile", acceptAround);
        e.rawset("cargoRating", rating);
        return e;
    }

    /* 两端之间**路是否连通**。
     *
     * ⚠️ 这个 API 只对**相邻**的两格有意义（引擎：`DistanceManhattan != 1 ⇒ false`）
     * ⇒ 两站之间隔着几十格时它**必然**返回 false ⇒ 那是假读数。
     * ⇒ 相邻时给引擎的答案，不相邻时写 null（**没测到**，不是"不通"）。
     */
    function RoadConnected(tA, tB) {
        if (tA == null || tB == null || tA < 0 || tB < 0) return null;
        if (GSMap.DistanceManhattan(tA, tB) != 1) return null;
        try { return GSRoad.AreRoadTilesConnected(tA, tB); } catch (err) { return null; }
    }

    /* 这辆车**动过吗**（与上一次诊断比位置）。
     *
     * 为什么要有："车卡住了"必须**可测**。周期读数只报"几辆车在等多少"，
     * 看不见车在不在动（MEMORY D121）。GS 自己记上一次的位置 ⇒ 纯事实。
     */
    function VehicleIdleTicks(vid) {
        // **两张表都要先初始化**：Squirrel 里 `null.rawin(...)` 直接抛异常 ⇒
        // 诊断命令会**整条失败**（模型看到"没有路线"，而不是"诊断不了"）。
        if (this._lastVehTiles == null) this._lastVehTiles = {};
        if (this._lastVehTick == null) this._lastVehTick = {};
        local tile = GSVehicle.GetLocation(vid);
        local now = GSController.GetTick();
        local prev = this._lastVehTiles.rawin(vid) ? this._lastVehTiles[vid] : null;
        local last = this._lastVehTick.rawin(vid) ? this._lastVehTick[vid] : null;
        // **必须用表的 rawset 方法**：`t[k] = v` 在键不存在时抛"the index 'k' does not
        // exist"（D44 的老教训）⇒ 动态键（车 id）只能用 `table.rawset(k, v)` 写
        // （Squirrel 里 rawset 是**方法**，没有同名全局函数 ⇒ 写成 rawset(t,k,v) 会炸）。
        if (prev == null) {
            // 第一次见这辆车：只记位置 ⇒ 这次**没测到**它多久没动（不是"0"）。
            this._lastVehTiles.rawset(vid, tile);
            this._lastVehTick.rawset(vid, now);
            return null;
        }
        if (prev != tile) {
            this._lastVehTiles.rawset(vid, tile);
            this._lastVehTick.rawset(vid, now);
            return 0;
        }
        return (last == null ? null : now - last);
    }

    /* 一辆车：状态、位置、订单、载量。
     *
     * 订单是**逐条**报的：订单**存在**不等于订单**去的是这条线的站**
     * （"有两条订单但都不是车站"这种死线，光看订单数看不出来）。
     */
    function RouteDiagVehicle(vid, cargo) {
        local v = {};
        v.rawset("id", vid);
        if (!GSVehicle.IsValidVehicle(vid)) {
            v.rawset("valid", false);
            return v;
        }
        v.rawset("valid", true);
        v.rawset("state", GSVehicle.GetState(vid));
        v.rawset("tile", GSVehicle.GetLocation(vid));
        // 速度：0 = 停着（装货中 / 卡住）⇒ 区分"在站上装货"与"停 elsewhere"。
        v.rawset("speed", GSVehicle.GetCurrentSpeed(vid));
        // "它多久没动了"（游戏 tick）：GS 记上一次的位置 ⇒ **车不动**是能测的，
        // 不能靠感觉（周期读数看不见这件事 ⇒ MEMORY D121）。
        v.rawset("idleTicks", this.VehicleIdleTicks(vid));
        local loaded = -1;
        local capacity = -1;
        local refitCapacity = -1;
        if (cargo != null && cargo >= 0) {
            loaded = GSVehicle.GetCargoLoad(vid, cargo);
            // **两个**容量是一对：
            //   capacity       = 车**此刻**的货种是这个时的载量（货种不对 ⇒ 0）
            //   refitCapacity  = 改成这个货种**能**有多少（引擎行不行）
            // capacity=0 而 refitCapacity>0 ⇒ **车没被改成这个货**（改装没生效）。
            capacity = GSVehicle.GetCapacity(vid, cargo);
            refitCapacity = GSVehicle.GetRefitCapacity(vid, cargo);
            // `GetRefitCapacity` 只对**停在库里的车**答得出来（引擎前置条件：
            // "you must own the vehicle; the vehicle must be stopped in the depot"）。
            // 读不到时 OpenTTD 15.x 回 **4294967295**（UINT32_MAX）——那是
            // `res.Succeeded() ? refit_capacity : -1` 的有符号/无符号转换的副产品
            // （OpenTTD PR #15507）⇒ **失败哨兵，不是载量** ⇒ 写 -1（没测到）。
            // 真机 2026-11-18：路上的车全部读成哨兵，服务端据此把一条**活着**
            // 的线判成"车没被改装"（并把 4294967295 原样写进诊断文案）。
            if (refitCapacity == 4294967295) refitCapacity = -1;
        }
        v.rawset("loaded", loaded);
        v.rawset("capacity", capacity);
        v.rawset("refitCapacity", refitCapacity);
        local orders = [];
        local oc = -1;
        try { oc = GSOrder.GetOrderCount(vid); } catch (err) { oc = -1; }
        v.rawset("orderCount", oc);
        if (oc > 0) {
            for (local i = 0; i < oc; i++) {
                local o = {};
                o.rawset("index", i);
                local dest = -1;
                local isStation = false;
                local flags = 0;
                try {
                    dest = GSOrder.GetOrderDestination(vid, i);
                    isStation = GSOrder.IsGotoStationOrder(vid, i);
                    flags = GSOrder.GetOrderFlags(vid, i);
                } catch (err2) { dest = -2; }
                o.rawset("tile", dest);
                o.rawset("isStation", isStation);
                o.rawset("flags", flags);
                orders.append(o);
            }
        }
        v.rawset("orders", orders);
        // **当前订单**（Issue #113 的决定性事实）：引擎只在
        // “当前订单是去这个车站” 时才让车在货车站装货
        // （`roadveh_cmd.cpp`：`current_order.GetDestination() == st->index`
        // 才 `BeginLoading()`，否则车**开过站不停**）。
        // ⇒ “车带着正确的订单” 与 “车此刻的**当前**订单就是这座站” 是**两件事**：
        // 前者订单表看得出来，后者只有当前订单看得出来。
        // ⇒ 读不到就写 null（**没测到**），不写 0（“没有当前订单”是另一个说法）。
        local curIdx = null;
        local curTile = null;
        local curIsStation = null;
        local pos = -1;
        try {
            pos = GSOrder.ResolveOrderPosition(vid, GSOrder.ORDER_CURRENT);
            if (pos != null && pos >= 0 && pos < oc) {
                curIdx = pos;
                curTile = GSOrder.GetOrderDestination(vid, pos);
                curIsStation = GSOrder.IsGotoStationOrder(vid, pos);
            }
        } catch (err3) { curIdx = null; }
        v.rawset("currentOrder", curIdx);
        v.rawset("currentOrderTile", curTile);
        v.rawset("currentOrderIsStation", curIsStation);
        return v;
    }

    /* ===================================================================
     * AB-4a 探针：**GS 自己**建完并运营一条线路（NEXT-4 的决定性验收）。
     *
     * 为什么单独写而不是搬 executor：executor 的 880 行里大半是**寻路**
     * （SegmentProbe / FindSegment / 失败回退）。本探针要回答的是**能力问题**：
     *   ① GS 能不能跨 tick 自己建完一条线路（含站点/车库/车/订单/启动）；
     *   ② 车真的会跑起来并**运走货**吗（交付量 > 0）。
     * 所以它只做**直线铺路**：线路短就够用。若因地形失败，就如实汇报
     * **引擎错误码 + 出错坐标**，而不是假装成功（D37/D40：动作执行了但报告被吞是同一族 bug）。
     *
     * 每 tick 只做一小段（在周期循环里被调用），因此它天然具备"生命周期"形态——
     * 这正是动作总线要求的一等公民（§ACTION-BUS I1）。
     * =================================================================== */
    function StartProbeRoute() {
        if (this._pr != null) {
            GSAdmin.Send({ kind = "probe_route", stage = "already-running" });
            return;
        }
        this._pr = {
            stage = "plan", mode = "?", note = "",
            a = -1, b = -1, fA = -1, fB = -1, depot = -1, engine = -1,
            cur = -1, road = 0, fails = 0, nextReport = 0, depotFront = -1,
            line = [], buses = [], lastTiles = [], settleStartTick = 0,
            settleStartTiles = [], err = "",
        };
        GSAdmin.Send({ kind = "probe_route", stage = "started", tick = GSController.GetTick() });
    }

    /* 一行一报：阶段变化与失败都必须**被说出来**（报告被吞 = 无从诊断）。 */
    function PrReport() {
        local pr = this._pr;
        local m = {
            kind = "probe_route", stage = pr.stage, mode = pr.mode,
            road = pr.road, fails = pr.fails, buses = pr.buses.len(),
            money = GSCompany.GetBankBalance(0), tick = GSController.GetTick(),
        };
        // 需求与运动的**子事实**（否则"交付 0"无法与"没需求"区分开）：
        //   候客量 = 站点是否真的覆盖了住户；veh/vehstate = 车是否在动。
        local pax = this.PaxCargoId();
        if (pax >= 0 && pr.a >= 0) {
            local sa = GSStation.GetStationID(pr.a);
            local sb = GSStation.GetStationID(pr.b);
            local w = 0;
            if (GSStation.IsValidStation(sa)) w += GSStation.GetCargoWaiting(sa, pax);
            if (GSStation.IsValidStation(sb)) w += GSStation.GetCargoWaiting(sb, pax);
            m.waiting <- w;
        }
        if (pr.buses.len() > 0) {
            local v0 = pr.buses[0];
            if (GSVehicle.IsValidVehicle(v0)) {
                m.vehState <- GSVehicle.GetState(v0);
                m.vehTile <- GSVehicle.GetLocation(v0);
                m.profit <- GSVehicle.GetProfitThisYear(v0);
                // 订单自省：订单**存在**不等于订单**是"去某站"**。
                local oc = -1; local isStation = false; local dest = -1;
                try {
                    oc = GSOrder.GetOrderCount(v0);
                    if (oc > 0) {
                        isStation = GSOrder.IsGotoStationOrder(v0, 0);
                        local o = GSOrder.GetOrderDestination(v0, 0);
                        local od = GSOrder.GetOrderFlags(v0, 0);
                        if (o != null) dest = o;
                        if (od != null) m.ord0Flags <- od;
                    }
                } catch (e) { oc = -2; }
                m.orderCount <- oc;
                m.ord0Station <- isStation;
                m.ord0Dest <- dest;
            }
            // 移动检测：与上一次报告比位置是否变化（"车没动"必须可测，不能靠感觉）
            local tiles = [];
            foreach (v in pr.buses) {
                if (GSVehicle.IsValidVehicle(v)) tiles.push(GSVehicle.GetLocation(v));
            }
            if (pr.lastTiles.len() == tiles.len() && tiles.len() > 0) {
                local same = true;
                for (local i = 0; i < tiles.len(); i++) if (tiles[i] != pr.lastTiles[i]) same = false;
                m.stillForOneReport <- same;
            }
            pr.lastTiles = tiles;
        }
        // 车库与路的连接（"车出不来"最常见的物理原因，必须可测）
        if (pr.depot >= 0 && pr.depotFront >= 0) {
            local conn = false;
            try { conn = GSRoad.AreRoadTilesConnected(pr.depot, pr.depotFront); } catch (e) { conn = false; }
            m.depotConn <- conn;
        }
        if (pr.note != "") m.note <- pr.note;
        if (pr.err != "") m.err <- pr.err;
        if (pr.a >= 0) m.stationA <- pr.a;
        if (pr.b >= 0) m.stationB <- pr.b;
        if (pr.depot >= 0) m.depot <- pr.depot;
        if (pr.engine >= 0) m.engine <- pr.engine;
        GSAdmin.Send(m);
    }

    function PrFail(why) {
        this._pr.stage = "failed";
        this._pr.err = why;
        this.PrReport();
    }

    function ProcessProbeRoute() {
        if (this._pr == null) return;
        local pr = this._pr;
        if (pr.stage == "failed" || pr.stage == "run") {
            if (pr.stage == "run" && GSController.GetTick() > pr.nextReport) {
                pr.nextReport = GSController.GetTick() + 200;
                this.PrReport();
            }
            return;
        }
        if (pr.stage == "settle") {
            // **观测到移动才进入 run**（每 tick 异步建设 → 车出来需要时间）。
            // 但也设个硬上限，免得在不可行的场景里永远卡住。
            local moved = false;
            for (local i = 0; i < pr.buses.len(); i++) {
                local v = pr.buses[i];
                if (!GSVehicle.IsValidVehicle(v)) continue;
                local t0 = (i < pr.settleStartTiles.len()) ? pr.settleStartTiles[i] : -1;
                local t1 = GSVehicle.GetLocation(v);
                if (t0 >= 0 && t1 != t0) { moved = true; break; }
                // 即使起点是 -1（车还没拿到），现在的位置若离开 depot 也算动
                if (t0 < 0 && t1 >= 0 && t1 != pr.depot) { moved = true; break; }
            }
            local elapsed = GSController.GetTick() - pr.settleStartTick;
            if (moved) {
                pr.note = "settled after " + elapsed + " ticks";
                pr.stage = "run";
                pr.nextReport = GSController.GetTick() + 200;
                this.PrReport();
                return;
            }
            if (elapsed > 2000) {
                // 2000 tick (~27 游戏日) 还不动——具名失败，不假装"在跑"。
                this.PrFail("settle: no bus moved after " + elapsed + " ticks (vehTile stayed at depot)");
                return;
            }
            // 在路上：心报 + 不退出（继续等下一 tick）。
            this.PrReport();
            return;
        }
        try {
        local mode = GSCompanyMode(0);
        if (!GSCompanyMode.IsValid()) { this.PrFail("company mode invalid"); return; }
        GSRoad.SetCurrentRoadType(GSRoad.ROADTYPE_ROAD);

        if (pr.stage == "plan") {
            // 站点选择：优先**最近**的另一座城（线路越短，直线铺路越可能成功）。
            // 找不到 60 格内的城就在**同一座城**里放两个站——乘客仍会在两点间流动，
            // 因此"交付量 > 0"这个能力问题依然被回答（模式如实记在 mode 里）。
            local tlist = GSTownList();
            if (tlist.Count() < 1) { this.PrFail("no towns"); return; }
            tlist.Valuate(GSTown.GetPopulation);
            tlist.Sort(GSList.SORT_BY_VALUE, false);
            local ids = [];
            foreach (tid, _pop in tlist) { ids.push(tid); if (ids.len() >= 10) break; }
            local la = GSTown.GetLocation(ids[0]);
            local best = -1; local bestD = 100000;
            for (local i = 1; i < ids.len(); i++) {
                local l = GSTown.GetLocation(ids[i]);
                local d = this.Manhattan(l, la);
                if (d < bestD) { bestD = d; best = i; }
            }
            local siteA = this.FindPaxStationSite(la, 12, -1, 0);
            local siteB = null;
            // 只接受**很短**的两城线路：本探针回答的是**能力**（GS 能否自己建完并运营），
            // 不是**寻路**。真机实测：47 格直线第一个瓦片就撞上地形（err 260）。
            // 长线路寻路（executor 的 880 行）仍然是独立的、未解决的工程问题，
            // 把它混进来会让"能力"这个问题永远得不出答案。
            if (best >= 0 && bestD <= 25) {
                siteB = this.FindPaxStationSite(GSTown.GetLocation(ids[best]), 12, siteA[0], 6);
                if (siteB != null) pr.mode = "two-towns d" + bestD;
            }
            if (siteB == null) {
                local cx = GSMap.GetTileX(la); local cy = GSMap.GetTileY(la);
                local ox = cx + 12;
                if (ox > GSMap.GetMapSizeX() - 3) ox = cx - 12;
                if (ox < 3) ox = cx + 6;
                siteB = this.FindPaxStationSite(GSMap.GetTileIndex(ox, cy), 10, siteA[0], 6);
                if (siteB != null) pr.mode = "same-town";
            }
            if (siteA == null || siteB == null) { this.PrFail("no station site"); return; }
            pr.a = siteA[0]; pr.fA = siteA[1];
            pr.b = siteB[0]; pr.fB = siteB[1];
            pr.note = "dist " + this.Manhattan(pr.fA, pr.fB);
            pr.stage = "stationA";
            this.PrReport();
            return;
        }

        if (pr.stage == "stationA") {
            if (!GSRoad.BuildRoadStation(pr.a, pr.fA, GSRoad.ROADVEHTYPE_BUS, GSStation.STATION_NEW)) {
                this.PrFail("stationA err=" + this.LastErr() + " [" + this.LastErrStr() + "]");
                return;
            }
            pr.stage = "stationB"; this.PrReport(); return;
        }

        if (pr.stage == "stationB") {
            if (!GSRoad.BuildRoadStation(pr.b, pr.fB, GSRoad.ROADVEHTYPE_BUS, GSStation.STATION_NEW)) {
                this.PrFail("stationB err=" + this.LastErr() + " [" + this.LastErrStr() + "]");
                return;
            }
            pr.stage = "road"; this.PrReport(); return;
        }

        if (pr.stage == "road") {
            if (pr.cur < 0) pr.cur = pr.fA;
            local tx = GSMap.GetTileX(pr.fB); local ty = GSMap.GetTileY(pr.fB);
            local steps = 0;
            while (steps < 8 && pr.cur != pr.fB) {
                local cx = GSMap.GetTileX(pr.cur); local cy = GSMap.GetTileY(pr.cur);
                local nx = cx; local ny = cy;
                if (cx != tx) { nx = (tx > cx) ? cx + 1 : cx - 1; }
                else if (cy != ty) { ny = (ty > cy) ? cy + 1 : cy - 1; }
                else break;
                // Candidates: the preferred step first, then a **bounded sidestep**.
                // 真机实测 47 格直线第一个瓦片就撞地形（err 260），所以"直线或死"
                // 不足以回答能力问题；但也不能变成无边界的绕行（那会掩盖"这里过不去"）。
                // 因此：最多尝试 3 个候选、每个最多重试 1 次（清掉目标格再试），
                // 全部失败就**具名失败**（失败次数与坐标都进报告）。
                local cands = [[nx, ny], [cx, cy + 1], [cx, cy - 1]];
                local placed = false;
                local tried = 0;
                foreach (c in cands) {
                    tried++;
                    local gx = c[0]; local gy = c[1];
                    if (gx < 2 || gy < 2) continue;
                    if (gx > GSMap.GetMapSizeX() - 3 || gy > GSMap.GetMapSizeY() - 3) continue;
                    local next = GSMap.GetTileIndex(gx, gy);
                    if (GSRoad.BuildRoad(pr.cur, next)) {
                        pr.line.push(pr.cur);
                        pr.cur = next;
                        pr.road++;
                        placed = true;
                        break;
                    }
                    // One retry after clearing the target: foliage is the common
                    // cause, and DemolishTile is what the executor does too.
                    GSTile.DemolishTile(next);
                    if (GSRoad.BuildRoad(pr.cur, next)) {
                        pr.line.push(pr.cur);
                        pr.cur = next;
                        pr.road++;
                        placed = true;
                        break;
                    }
                }
                if (!placed) {
                    pr.fails++;
                    this.PrFail("road " + cx + "," + cy + " tried " + tried + " err=" + this.LastErr() + " [" + this.LastErrStr() + "]");
                    return;
                }
                steps++;
            }
            if (pr.cur == pr.fB) pr.stage = "depot";
            this.PrReport(); return;
        }

        if (pr.stage == "depot") {
            local dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
            local tried = 0;
            foreach (t in pr.line) {
                if (tried > 24) break;
                local x = GSMap.GetTileX(t); local y = GSMap.GetTileY(t);
                foreach (d in dirs) {
                    local nx = x + d[0]; local ny = y + d[1];
                    if (nx < 2 || ny < 2) continue;
                    if (nx > GSMap.GetMapSizeX() - 3 || ny > GSMap.GetMapSizeY() - 3) continue;
                    local cand = GSMap.GetTileIndex(nx, ny);
                    if (cand == pr.a || cand == pr.b) continue;
                    if (!GSTile.IsBuildable(cand)) continue;
                    if (GSRoad.BuildRoadDepot(cand, t)) {
                        pr.depot = cand;
                        pr.depotFront = t;
                        pr.stage = "engine";
                        this.PrReport();
                        return;
                    }
                }
                tried++;
            }
            this.PrFail("no depot site along " + pr.line.len() + " road tiles");
            return;
        }

        if (pr.stage == "engine") {
            local engine = -1;
            try {
                local el = GSEngineList(GSVehicle.VT_ROAD);
                el.Valuate(GSEngine.IsBuildable);
                el.KeepValue(1);
                el.Valuate(GSEngine.GetRoadType);
                el.KeepValue(GSRoad.ROADTYPE_ROAD);
                el.Valuate(GSEngine.GetMaxSpeed);
                el.Sort(GSList.SORT_BY_VALUE, false);
                if (!el.IsEmpty()) engine = el.Begin();
            } catch (e) { engine = -1; }
            if (engine < 0) { this.PrFail("no road engine"); return; }
            pr.engine = engine;
            pr.stage = "buy"; this.PrReport(); return;
        }

        if (pr.stage == "buy") {
            while (pr.buses.len() < 2) {
                local veh = GSVehicle.BuildVehicle(pr.depot, pr.engine);
                if (!GSVehicle.IsValidVehicle(veh)) {
                    this.PrFail("buy err=" + this.LastErr() + " [" + this.LastErrStr() + "] after " + pr.buses.len());
                    return;
                }
                pr.buses.push(veh);
            }
            pr.stage = "orders"; this.PrReport(); return;
        }

        if (pr.stage == "orders") {
            local started = 0;
            foreach (v in pr.buses) {
                local o1 = GSOrder.AppendOrder(v, pr.a, GSOrder.OF_NON_STOP_INTERMEDIATE);
                local o2 = GSOrder.AppendOrder(v, pr.b, GSOrder.OF_NON_STOP_INTERMEDIATE);
                local st = GSVehicle.StartStopVehicle(v);
                if (o1 && o2 && st) started++;
            }
            if (started == 0) { this.PrFail("no bus got orders+start"); return; }
            pr.note = "started " + started + "/" + pr.buses.len();
            // **不再立刻报 run**：OpenTTD 的路/车建设是每 tick 异步完成的，`BuildRoad`
            // 只是**安排**了瓦片建设，真正的"路"要等下一两个 tick 才存在。
            // 第一版直接报 run → 车永远停在 depot tile（这是被测出来的：D44 之后修了
            // 报告路径，**测量**发现 vehTile 在 60 游戏日内没有离开 depot）。
            //
            // 现在：先进入 settle，等"车真的动了"再算成功。这正是 ACTION-BUS I1
            // （观测或具名拒绝）在探针侧的具体实现——"启动成功"不等于"在跑"。
            pr.stage = "settle";
            pr.settleStartTick = GSController.GetTick();
            pr.settleStartTiles = [];
            foreach (v in pr.buses) {
                if (GSVehicle.IsValidVehicle(v)) pr.settleStartTiles.push(GSVehicle.GetLocation(v));
                else pr.settleStartTiles.push(-1);
            }
            this.PrReport();
            return;
        }
        } catch (e) {
            this.PrFail("uncaught " + ("" + e));
            return;
        }
    }

    /* 按**乘客生产量**选站址——executor 的 BestPaxCandidate 门槛，必须照抄。
     *
     * 为什么（AB-4a 真机第一次的失败）：原先用 FindStationSite（只找空地），
     * 站点可能完全不覆盖住户 → **候客量恒为 0**，车跑 60 游戏日交付 0。
     * 这不是"GS 做不到"，而是**选址没按需求**。空地与需求是两件事。 */
    function FindPaxStationSite(center, maxR, avoid, minSep) {
        local pax = this.PaxCargoId();
        if (pax < 0) return this.FindStationSite(center, maxR);
        local cx = GSMap.GetTileX(center); local cy = GSMap.GetTileY(center);
        local dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        local best = null; local bestProd = -1;
        for (local r = 0; r <= maxR; r++) {
            for (local dx = -r; dx <= r; dx++) {
                for (local dy = -r; dy <= r; dy++) {
                    if (dx != -r && dx != r && dy != -r && dy != r) continue; // ring only
                    local x = cx + dx; local y = cy + dy;
                    if (x < 3 || y < 3) continue;
                    if (x > GSMap.GetMapSizeX() - 4 || y > GSMap.GetMapSizeY() - 4) continue;
                    local tile = GSMap.GetTileIndex(x, y);
                    if (GSTile.IsWaterTile(tile)) continue;
                    // 车站/车库都要求**平地**；斜坡的瓦片对 IsBuildable 是
                    // true、对 BuildRoadStation/BuildRoadDepot 是 false——AB-4a 真机在
                    // 站点 B 上踩到过 `ERR_FLAT_LAND_REQUIRED`（err=263）。
                    //
                    // **GS API 不暴露 `GSMap.SLOPE_FLAT`**（已实测：`the index
                    // 'SLOPE_FLAT' does not exist`）。`SLOPE_FLAT = 0` 是引擎侧的稳定
                    // 常量（`src/slope_type.h`）；这里用字面量并标 KNOWN_BAD_CALLS。
                    if (GSTile.GetSlope(tile) != 0) continue;
                    if (!GSTile.IsBuildable(tile)) continue;
                    // 必须与已选的另一站**隔开**：两次扫描都会收敛到"全镇产量最高"的那一格，
                    // 第一版因此把两个站选到同一块瓦片上（真机 `dist 0` → stationB ERR_UNKNOWN）。
                    if (avoid >= 0 && this.Manhattan(tile, avoid) < minSep) continue;
                    local prod = GSTile.GetCargoProduction(tile, pax, 1, 1, 4);
                    if (prod <= bestProd) continue;
                    foreach (d in dirs) {
                        local fx = x + d[0]; local fy = y + d[1];
                        if (fx < 3 || fy < 3) continue;
                        if (fx > GSMap.GetMapSizeX() - 4 || fy > GSMap.GetMapSizeY() - 4) continue;
                        local front = GSMap.GetTileIndex(fx, fy);
                        if (GSTile.IsWaterTile(front)) continue;
                        if (GSTile.GetSlope(front) != 0) continue;
                        if (!GSTile.IsBuildable(front)) continue;
                        bestProd = prod;
                        best = [tile, front];
                        break;
                    }
                }
            }
        }
        if (best == null) {
            // pax 找不到任何候选时，尝试 FindStationSite（也要平地）
            return this.FindStationSiteFlat(center, maxR);
        }
        return best;
    }

    /* FindStationSite 的平地对口——原 FindStationSite 不挡坡，AB-4a 站点 B 因此报
     * `ERR_FLAT_LAND_REQUIRED`。 */
    function FindStationSiteFlat(center, maxR) {
        local cx = GSMap.GetTileX(center); local cy = GSMap.GetTileY(center);
        for (local r = 0; r <= maxR; r++) {
            for (local dx = -r; dx <= r; dx++) {
                for (local dy = -r; dy <= r; dy++) {
                    if (dx != -r && dx != r && dy != -r && dy != r) continue;
                    local x = cx + dx; local y = cy + dy;
                    if (x < 2 || y < 2) continue;
                    if (x >= GSMap.GetMapSizeX() || y >= GSMap.GetMapSizeY()) continue;
                    local t = GSMap.GetTileIndex(x, y);
                    if (GSTile.IsWaterTile(t)) continue;
                    if (GSTile.GetSlope(t) != 0) continue;
                    if (!GSTile.IsBuildable(t)) continue;
                    return t;
                }
            }
        }
        return center;
    }

    /* Manhattan distance from tile coordinates (no API guesswork: GSMap has X/Y). */
    function Manhattan(a, b) {
        return this.Abs(GSMap.GetTileX(a) - GSMap.GetTileX(b)) +
               this.Abs(GSMap.GetTileY(a) - GSMap.GetTileY(b));
    }

    function Abs(v) { return (v < 0) ? -v : v; }

    /* 引擎错误的**人话**（可能是空串）。数字码不是诊断：`err=260` 需要查源码才知道
     * 是什么，而 GetLastErrorString 直接给出引擎拒绝的理由。诊断能力本身是交付物。 */
    function LastErrStr() {
        local txt = "";
        try { txt = "" + GSError.GetLastErrorString(); } catch (e) { txt = ""; }
        return txt;
    }

    /* Engine error code, or a named sentinel when even that throws. */
    function LastErr() {
        local code = -1;
        try { code = GSError.GetLastError(); } catch (e) { code = -2; }
        return code;
    }

    /**
     * 采集产业/货种/公司口径事实（P1+P2）。
     *
     * 只发**原始计数**：比率（"利用率"）有两种口径 —— 产业口径（所有公司）与
     * 公司口径（`GSCargoMonitor`，本公司）。在 GS 里算比率就等于把口径藏进管道，
     * 所以派生放在前端（可单测）并显式标注口径。见 SPEC §10.99。
     *
     * 事实来源（已核对 GS API）：
     *   GSIndustry.GetLastMonthProduction / GetLastMonthTransported / GetStockpiledCargo
     *   GSIndustryList_CargoProducing（按货种过滤，避免 cargo × industry 全交叉）
     *   GSCargo.GetCargoLabel（标签稳定；本地化 GetName 不作玩家可见字符串）
     *   GSCargoMonitor.Get{Town,Industry}DeliveryAmount(company, cargo, id, keep_monitoring)
     *   GSCompany.GetQuarterlyCargoDelivered(company, 0)  // 0 = 当前经济季度
     */
    /**
     * 产业与货种的**全量扫描**（一次）。
     *
     * 为什么单独一个方法：周期快照（取样）与**按需全量**查询必须用**同一份**
     * 扫描 —— 两处各写一遍，两边的数字就会漂（而漂了没人知道）。
     *
     * 返回：
     *   industries —— 全部产业（id / 货种 / 名字 / 产量 / 运量 / 库存），按产量降序；
     *   catalog —— 货种目录（标签 / 是不是货运 / 谁产 / 谁收）；
     *   totals —— **有产量**的货种的合计（观测面用的那份）；
     *   readings —— **每一个**货种的读数（含 0 产量的：没测到 ≠ 0）；
     *   monitor —— 货运货种 × 收方产业（货运 F2 的监视集合）。
     */
    function ScanCargo() {
        local industry_list = [];
        local cargo_totals = [];
        local cargo_readings = [];
        // 货种目录（2026-11-03，货运 F1）：标签 + 是不是货运 + 谁产谁收。
        // 为什么单独一份：`cargo_totals` 只报**有产量的**货种，而"能不能用卡车运"
        // 是**货种本身的属性**（`GSCargo.IsFreight`）；"谁生产它 / 谁接受它"是引擎
        // 算得出的事实（`GSIndustryList_CargoProducing` / `_CargoAccepting`）——
        // 模型看不见它，就只能从"煤"两个字上猜哪座厂要煤（真机探针：矿场旁边的
        // 车站**不接受煤**，电站旁边的才接受 ⇒ 光有"哪里有煤"是没法修一条货运线的）。
        local cargo_catalog = [];
        // 货运计量（F2）的监视集合：货运货种 × 收方产业。在货种循环里顺手收集
        // （货种的数字下标只有那里有；目录里只留标签与名字，那是模型看得懂的部分）。
        local monitor_pairs = [];
        local monitor_cargoes = 0;

        // --- 产业侧（按货种遍历）---
        for (local c = 0; c < 64; c++) {
            if (!GSCargo.IsValidCargo(c)) continue;
            local label = GSCargo.GetCargoLabel(c);
            if (label == null) continue;
            local sum_prod = 0;
            local sum_trans = 0;
            local producers = [];
            local consumers = [];
            foreach (iid, _ in GSIndustryList_CargoProducing(c)) {
                producers.append(iid);
                local prod = GSIndustry.GetLastMonthProduction(iid, c);
                local trans = GSIndustry.GetLastMonthTransported(iid, c);
                // D60（2026-09-26）：缺失/负值 = 不适用，**不是 0**。这里曾折叠成 0 ——
                // 探针实测一个采样期 **548 个负读数**被这样报成「运了 0 吨」。
                // 键保持存在、值是 null（形状恒定，D44），harness 侧映射为 —。
                if (prod == null || prod < 0) prod = null;
                if (trans == null || trans < 0) trans = null;
                if (prod != null) sum_prod += prod;
                if (trans != null) sum_trans += trans;
                // 负值 = 该产业不接受此货 → **不适用**，不能当成"库存 0"。
                local stock = GSIndustry.GetStockpiledCargo(iid, c);
                if (stock != null && stock < 0) stock = null;
                local nm = GSIndustry.GetName(iid);
                if (nm == null) nm = "";
                if (nm.len() > 24) nm = nm.slice(0, 24);
                nm = this.Trim(nm);   // 截断会留下尾空格（真机实测 "…Coal "）
                industry_list.append({ id = iid, cargo = label, name = nm,
                                       produced = prod, transported = trans, stock = stock });
            }
            // 谁**接受**这个货（`GSIndustryList_CargoAccepting`）—— 引擎自己算的
            // 事实，与车站的收货判定同一套规则（`industry_cmd.cpp` 的
            // `AddAcceptedCargo_Industry` 看的是产业自己的 accepted 表）。
            foreach (cid, _ in GSIndustryList_CargoAccepting(c)) consumers.append(cid);
            local is_freight = GSCargo.IsFreight(c);
            cargo_catalog.append({ label = label, freight = is_freight,
                                   producers = producers, consumers = consumers });
            // 货运交付发生在**收方**产业 ⇒ 监视收方（不是产方）。
            if (is_freight) {
                monitor_cargoes++;
                foreach (cid in consumers) {
                    monitor_pairs.append({ cargo = c, industry = cid, label = label });
                }
            }
            // **每一个**货种的读数（含 0 产量的）：观测面的 `cargo_totals` 只报
            // 有产量的货种 ⇒ 模型分不清"这个货种没有产量"和"这个货种没测到"
            // （D60：缺失 ≠ 0）。按需全量查询给的是完整的一份。
            cargo_readings.append({ label = label, freight = is_freight,
                                    produced = sum_prod, transported = sum_trans });
            if (sum_prod > 0 || sum_trans > 0) {
                cargo_totals.append({ label = label, produced = sum_prod, transported = sum_trans });
            }
        }
        // 产量降序：null 产量排最后（null 不做算术，先归一再比）。
        industry_list.sort(function(ia, ib) {
            local pa = (ia.produced == null) ? -1 : ia.produced;
            local pb = (ib.produced == null) ? -1 : ib.produced;
            return pb - pa;
        });
        cargo_totals.sort(function(ca, cb) { return cb.produced - ca.produced; });

        return {
            industries = industry_list,
            catalog = cargo_catalog,
            totals = cargo_totals,
            readings = cargo_readings,
            monitor = monitor_pairs,
            monitor_cargoes = monitor_cargoes,
        };
    }

    // 车型目录（**按需**，Issue #105）：载量 / 价格 / 运行成本。
    //
    // 为什么单独一份：周期载荷不许变大（观测面的规矩）⇒ 周期里只带
    // id/name/speed/cargo，**经济学字段只在模型问的时候给**。
    //
    // API 依据（OpenTTD 15.3 源码，`script_engine.hpp`）：`GetCapacity` /
    // `GetPrice` / `GetRunningCost` / `GetMaxSpeed` 都是 `@api ai game` ⇒
    // 游戏脚本可调（真机探针已实测，见 SPEC §10.126）。
    function EngineCatalog() {
        local rows = [];
        try {
            local el = GSEngineList(GSVehicle.VT_ROAD);
            el.Valuate(GSEngine.IsBuildable);
            el.KeepValue(1);
            foreach (eid, _ in el) {
                // 车型带**它能拉什么货**（`GSEngine.GetCargoType`）："哪辆车拉煤"
                // 是引擎的属性，不是从名字里猜的。
                local ecargo = null;
                try {
                    local ct = GSEngine.GetCargoType(eid);
                    if (ct != null && GSCargo.IsValidCargo(ct)) {
                        local lb = GSCargo.GetCargoLabel(ct);
                        if (lb != null) ecargo = lb;
                    }
                } catch (e) { ecargo = null; }
                // 经济学三件套。读不到就报 null（**不编一个数**）。
                local cap = null;
                local price = null;
                local run = null;
                try { cap = GSEngine.GetCapacity(eid); } catch (e) { cap = null; }
                try { price = GSEngine.GetPrice(eid); } catch (e) { price = null; }
                try { run = GSEngine.GetRunningCost(eid); } catch (e) { run = null; }
                rows.append({ id = eid, name = GSEngine.GetName(eid),
                              speed = GSEngine.GetMaxSpeed(eid), cargo = ecargo,
                              capacity = cap, price = price, running_cost = run });
            }
        } catch (e) { rows = []; }
        return rows;
    }

    // 每单位货的运价（引擎自己的函数，Issue #105）。
    //
    // `GSCargo.GetCargoIncome(cargo, distance, days_in_transit)`（`script_cargo.hpp`）：
    // 这趟货运 `distance` 格、在途 `days` 天，引擎付多少钱（**每单位**）。
    // 距离是**曼哈顿格数**，且引擎按起点/终点的曼哈顿距离**封顶**
    // （`CargoPacket::GetDistance`）⇒ 直线距离就是最多能拿到的距离。
    // 时间因子随在途变长而下降（上限 255）⇒ 用**最快在途**算出来的是上界。
    function CargoIncome(cargo_label, distance, days) {
        if (cargo_label == null || cargo_label == "") return null;
        for (local c = 0; c < 64; c++) {
            if (!GSCargo.IsValidCargo(c)) continue;
            local lb = GSCargo.GetCargoLabel(c);
            if (lb == null || lb != cargo_label) continue;
            // **客运不算**：引擎的客运付费不是 `GetTransportedGoodsIncome`
            // （源码：那个函数只用于货物）⇒ 拿它当客运收入就是编一个数。
            if (!GSCargo.IsFreight(c)) return null;
            return GSCargo.GetCargoIncome(c, distance, days);
        }
        return null;
    }

    function CollectFacts() {
        local all_industries = GSIndustryList();
        // 产业位置与名字（**全部**产业）：模型要选线路就得知道"在哪儿"。
        // 以前只有产量前 12 的产业有名字，而且**一个坐标都没有**。
        local industry_index = [];

        // 扫描（产业 / 货种 / 货运监视集合）——与按需全量查询共用 `ScanCargo()`。
        local scan = this.ScanCargo();
        local industry_list = scan.industries;
        local cargo_totals = scan.totals;
        local cargo_catalog = scan.catalog;
        local monitor_pairs = scan.monitor;
        local monitor_cargoes = scan.monitor_cargoes;

        // 产量降序**已经**在扫描里排好；这里只做**上限**：不能把全图产业塞进
        // 每个载荷（全量留给按需查询）。
        if (industry_list.len() > 12) industry_list.resize(12);

        // 货运可运链路（货运 F3）：**能装货的产方**。
        // 车站收什么货是引擎按集货区算的 ⇒ "这里有煤"不等于"这里能装煤"
        // （真机探针：矿场旁的站不收煤）。模型看不见这件事就会反复提出
        // 根本装不上货的线路 ⇒ 这条事实是引擎算出来的，必须进观测面。
        local freight_links = this.FreightLinks();

        // 产业位置与名字（全部）：货运线路要选"哪座矿 → 哪座厂"，没坐标就选不了。
        foreach (iid, _ in all_industries) {
            local loc = GSIndustry.GetLocation(iid);
            local nm = GSIndustry.GetName(iid);
            if (nm == null) nm = "";
            if (nm.len() > 24) nm = nm.slice(0, 24);
            nm = this.Trim(nm);
            industry_index.append({ id = iid, name = nm,
                                    x = GSMap.GetTileX(loc), y = GSMap.GetTileY(loc) });
        }

        // --- 公司口径（货运 F2）：`GSCargoMonitor` 的**单轴**累计 ---
        //
        // 三个决定，都写在 `docs/FREIGHT-LINE-FEASIBILITY.md` 里：
        // ① **单轴**：城镇轴与产业轴会把**同一笔交付**记两次 ⇒ 只取**产业交付**
        //    （交付发生在卸货站，计入该站集货区里的收方产业）。
        // ② **累计**：monitor 每次读会清零，所以读到的增量要**自己加起来**。
        // ③ **只监视货运**：乘客不进产业轴（乘客送到城镇），所以产业轴天生是货运口径。
        //
        // 旧注释（2026-11-01）说"脚本 API 没有 cargo monitor"——**那是错的**：
        // API 存在（`script_cargomonitor.hpp` 带 `@api game`），当初空的原因是
        // 我们自己的累加器往 Squirrel 的严格表里写动态键，抛异常把整个
        // CollectFacts 打断了（MEMORY D94 / D95）。
        local own_by_cargo = [];
        local own_by_industry = [];
        local own_monitored = { cargoes = 0, destinations = 0 };
        local own_gaps = { dropped = this._own_lost, error = this._own_err };

        // 监视集合 = 每个**货运**货种 × 它的**收方**产业（在上面的货种循环里
        // 顺手收集：那里才有货种的数字下标）。收方才是交付发生的地方 ⇒ 监视收方。
        local pairs = monitor_pairs;
        local cargo_count = monitor_cargoes;

        // 上次的监视集合里有、这次没有的目的地 ⇒ 它未结算的增量**拿不回来了**
        // （产业没了 ⇒ monitor 读不出来）⇒ 记成缺口，累计值是**下界**。
        if (this._own_pairs != null) {
            foreach (old in this._own_pairs) {
                local still = false;
                foreach (p in pairs) {
                    if (p.cargo == old.cargo && p.industry == old.industry) { still = true; break; }
                }
                if (!still) this._own_lost++;
            }
        }

        // 累计：每个被监视的货种先建一条 0 的记录（0 是**真实测量值**：监视了，
        // 没收到交付），读到的增量再加上去。
        local totals = this._own_totals;
        if (totals == null) totals = [];
        foreach (cinfo in cargo_catalog) {
            if (!cinfo.freight) continue;
            local seen = false;
            foreach (t in totals) {
                if (t.label == cinfo.label) { seen = true; break; }
            }
            if (!seen) totals.append({ label = cinfo.label, amount = 0 });
        }
        // 逐 (货种, 产业) 的累计（货运 F4 / A3）：**不合并到货种** ⇒ 归因时知道
        // "送到哪"。同样用数组（表不能动态建键，D44/D95）。
        local by_industry = this._own_by_industry;
        if (by_industry == null) by_industry = [];

        // 公司还没建出来（executor 还没开工）⇒ **监视无从谈起**：monitor 是按
        // (公司, 货种, 产业) 三元组记的，公司不存在就没有增量 ⇒ 这既不是失败，
        // 也没有丢东西 ⇒ 不许计数（真机实测：早于公司存在的那一轮读全是 -1，
        // 把它算成"缺口"会让页面说"累计是下界"，而其实什么都没丢）。
        local comp = GSCompany.ResolveCompanyID(this._exec_company);
        if (comp != GSCompany.COMPANY_INVALID) {
            foreach (p in pairs) {
                local amt = -1;
                try {
                    amt = GSCargoMonitor.GetIndustryDeliveryAmount(
                        this._exec_company, p.cargo, p.industry, true);
                } catch (e) {
                    // 不静默（D95）：记住错误全文，随缺口一起报出去。
                    amt = -1;
                    this._own_err = "" + e;
                }
                if (amt == null || amt < 0) {
                    // -1 = 这个目的地读不出来了（产业没了）⇒ 它未结算的增量**拿不回来**
                    // ⇒ 累计值是**下界**（这才是真正的缺口）。
                    this._own_lost++;
                    if (this._own_err == "") {
                        this._own_err = "GetIndustryDeliveryAmount returned -1 (destination out of bounds)";
                    }
                    continue;
                }
                if (amt == 0) continue;
                foreach (t in totals) {
                    if (t.label == p.label) { t.amount = t.amount + amt; break; }
                }
                // 逐 (货种, 产业) 累加（F4/A3）：先找同一条，找不到就**新建一条**
                // （数组，不是动态键的表）。
                local found = false;
                foreach (r in by_industry) {
                    if (r.label == p.label && r.industry == p.industry) {
                        r.amount = r.amount + amt;
                        found = true;
                        break;
                    }
                }
                if (!found) by_industry.append({ label = p.label, industry = p.industry, amount = amt });
            }
        }

        this._own_totals = totals;
        this._own_pairs = pairs;
        this._own_by_industry = by_industry;
        foreach (t in totals) own_by_cargo.append({ label = t.label, amount = t.amount });
        // 逐 (货种, 产业) 的累计：模型看得见（"运到哪"是事实），harness 拿它归因。
        local own_by_industry = [];
        foreach (r in by_industry) {
            if (r.amount == 0) continue;   // 0 是"监视了但没交付"，不占一行
            own_by_industry.append({ label = r.label, industry = r.industry, amount = r.amount });
        }
        own_monitored = { cargoes = cargo_count, destinations = pairs.len() };
        own_gaps = { dropped = this._own_lost, error = this._own_err };

        // 游戏口径的季度总量（全货种，精确）—— 用来和上面的 monitor 累计交叉核对。
        local quarter = null;
        try { quarter = GSCompany.GetQuarterlyCargoDelivered(0, 0); } catch (e) { quarter = null; }

        return {
            industries = all_industries.Count(),
            industry_list = industry_list,
            industry_index = industry_index,
            cargo_catalog = cargo_catalog,
            cargo_totals = cargo_totals,
            // 货运可运链路（货运 F3）：哪些产方真的装得上货。
            freight_links = freight_links,
            own_delivered = own_by_cargo,
            own_by_industry = own_by_industry,
            own_quarter = quarter,
            own_monitored = own_monitored,
            own_gaps = own_gaps,
        };
    }

    /* ExecCore 的唯一上报出口（类型化 exec 事件；错误全文）。 */
    function ReportExec(ev) {
        try { GSAdmin.Send(ev); } catch (e) {}
    }

    /* OpenTTD GameScript 存档钩子（#123）：保存路线注册表、job 计数器、货运监控累计与执行器状态。 */
    function Save() {
        local routesArr = [];
        if (this._routes != null) {
            foreach (k, v in this._routes) {
                routesArr.append({
                    key = k,
                    tA = v.rawin("tA") ? v.tA : -1,
                    tB = v.rawin("tB") ? v.tB : -1,
                    fromIndustry = v.rawin("fromIndustry") ? v.fromIndustry : -1,
                    toIndustry = v.rawin("toIndustry") ? v.toIndustry : -1,
                });
            }
        }
        local totalsArr = [];
        if (this._own_totals != null) {
            foreach (t in this._own_totals) {
                totalsArr.append({ label = t.label, amount = t.amount });
            }
        }
        local byIndArr = [];
        if (this._own_by_industry != null) {
            foreach (r in this._own_by_industry) {
                byIndArr.append({ label = r.label, industry = r.industry, amount = r.amount });
            }
        }
        return {
            v = 1,
            route_seq = this._route_seq,
            freight_seq = this._freight_seq,
            lastJob = this._lastJob,
            exec_company = this._exec_company,
            routes = routesArr,
            own_totals = totalsArr,
            own_by_industry = byIndArr,
            own_lost = this._own_lost,
            core = (this._core != null ? this._core.ExportState() : null),
        };
    }

    /* OpenTTD GameScript 读档钩子（早于 Start() 执行）：暂存数据待 Start() 初始化 _core 后恢复。 */
    function Load(version, data) {
        this._loaded = data;
    }

    /* 在 Start() 中把 Load() 暂存的状态水合到 BridgeV1 与 ExecCore（#123）。 */
    function ApplyLoadedState() {
        local st = this._loaded;
        this._loaded = null;
        if (st == null) return;
        if (st.rawin("route_seq")) this._route_seq = st.route_seq;
        if (st.rawin("freight_seq")) this._freight_seq = st.freight_seq;
        if (st.rawin("lastJob")) this._lastJob = st.lastJob;
        if (st.rawin("exec_company")) this._exec_company = st.exec_company;
        if (st.rawin("own_lost")) this._own_lost = st.own_lost;
        if (st.rawin("routes") && st.routes != null) {
            this._routes = {};
            foreach (r in st.routes) {
                local rec = {};
                rec.rawset("tA", r.rawin("tA") ? r.tA : -1);
                rec.rawset("tB", r.rawin("tB") ? r.tB : -1);
                if (r.rawin("fromIndustry") && r.fromIndustry >= 0) rec.rawset("fromIndustry", r.fromIndustry);
                if (r.rawin("toIndustry") && r.toIndustry >= 0) rec.rawset("toIndustry", r.toIndustry);
                this._routes.rawset(r.key, rec);
            }
        }
        if (st.rawin("own_totals") && st.own_totals != null) {
            this._own_totals = [];
            foreach (t in st.own_totals) {
                this._own_totals.append({ label = t.label, amount = t.amount });
            }
        }
        if (st.rawin("own_by_industry") && st.own_by_industry != null) {
            this._own_by_industry = [];
            foreach (r in st.own_by_industry) {
                this._own_by_industry.append({ label = r.label, industry = r.industry, amount = r.amount });
            }
        }
        if (st.rawin("core") && st.core != null && this._core != null) {
            this._core.ImportState(st.core);
        }
    }

    function Start() {
        if (this._core == null) this._core = ExecCore(this, 0);
        this.ApplyLoadedState();
        while (true) {
            this.HandleEvents();
            if (this._core != null) this._core.Tick();
            this.ProcessProbeRoute();
            if (GSController.GetTick() > this._last_stats + 200) {
                this._last_stats = GSController.GetTick();
                this.EmitRouteStats();
            }
            if (GSController.GetTick() > this._last_send + 200) {
                this._last_send = GSController.GetTick();
                // Phase-1 spike. It fires HERE, not at boot, because a
                // GSAdmin.Send with no subscribed admin is silently dropped
                // (measured 2026-09-12: the boot-time probe produced nothing,
                // while this same periodic send reaches the agent every time).
                // The delay is the point: it proves the channel is live first.
                // DISARMED for verification (probe is interfering with the
                // executor's route; verify the fix first, run the probe separately).
                local sl = GSSignList();
                local sc = 0;
                local names = [];
                foreach (s, _ in sl) {
                    sc++;
                    if (names.len() < 5) {
                        local n = GSSign.GetName(s);
                        if (n != null) names.push(n);
                    }
                }
                this._sign_count = sc;
                // Publish the candidate towns, not just how many there are.
                //
                // SPEC §10.32: the M3 experiment was saturated because the agent
                // could not see the options it was choosing between, so every run
                // ended up doing exactly the same thing. A count is not a choice;
                // population and position are. Sorted by population so the order is
                // stable and meaningful; the ORDER states a fact about the world,
                // it does not recommend one town over another.
                // Use the GSList API rather than a hand-rolled comparator:
                // Squirrel has no `<=>` operator, and using one silently stopped
                // the whole GS from loading ("BridgeV1 GS never heartbeated").
                local tlist = GSTownList();
                tlist.Valuate(GSTown.GetPopulation);
                tlist.Sort(GSList.SORT_BY_VALUE, false);   // largest population first
                local towns = [];
                foreach (tid, pop in tlist) {
                    local loc = GSTown.GetLocation(tid);
                    // 城镇**名字**（2026-09-25 真机验证：`GSTown.GetName` 存在且返回
                    // 真实名字，如 "New Badworth"）。之前载荷只有 id/pop/x/y，于是线路
                    // 端点只能显示 `#4 → #8` —— 那是给机器看的编号，给人看不出是哪两座城。
                    //
                    // **全图都报**（2026-11-02，Issue #13）：以前只报人口前 10，于是
                    // 样本外的城镇对模型只剩一个编号（`#14 → #2`）—— 它连那座城叫什么
                    // 都不知道，怎么选？地图约 26 座城，名字一次 API 调用即可拿到
                    // （每 1000 tick 重算一次，见下）。
                    local nm = "";
                    try { nm = this.Trim("" + GSTown.GetName(tid)); } catch (e) { nm = ""; }
                    if (nm.len() > 24) nm = nm.slice(0, 24);
                    towns.push({ id = tid, pop = pop, name = nm,
                                 x = GSMap.GetTileX(loc), y = GSMap.GetTileY(loc) });
                }
                local now = GSController.GetTick();
                // 事实每 1000 tick 重算一次（心跳仍每 200 tick）：扫全图产业 +
                // 监视所有城镇/产业是重活，不能挂在每个心跳上。
                //
                // **第一次心跳就算**（2026-10-30 真机证伪）：原来等 `tick > 1000`
                // 才第一次算，于是开局的前 1000 tick 里事实是空的——而那正是
                // **模型第一轮观测**的窗口（它因此建了客运线，见 SPEC §10.124）。
                // `_facts_tick == 0` 是"还没算过"（Squirrel 没有 null 判断，用
                // 计数器当标志；首次成功后会置为 now，之后每 1000 tick 一次）。
                // 失败时 `_facts = null` 且 `_facts_tick = now` ⇒ 1000 tick 后重试，
                // 不会每次心跳都扫。
                if (this._facts_tick == 0 || this._facts_tick + 1000 < now) {
                    this._facts_tick = now;
                    try { this._facts = this.CollectFacts(); }
                    catch (e) { this._facts = null; }
                }
                local f = this._facts;
                // P1-2 动作面：可选车型目录（agent 要能看见选项才可能学选择）。
                // 只用实测存在的 API：GSEngineList(VT_ROAD)/IsBuildable/GetName/GetMaxSpeed。
                // 周期载荷**只带 id/name/speed/cargo**（经济学字段按需给，见
                // `EngineCatalog()` 与 Issue #105：载荷不许变大）。
                local engines = [];
                local catalog = this.EngineCatalog();
                // 变量名不要用 `e`（`catch (e)` 在同一个函数里也用它 ⇒ 静态守卫会判成
                // "先用后声明"；这是 Squirrel 的作用域规则，不是风格问题）。
                foreach (eng in catalog) {
                    engines.append({ id = eng.id, name = eng.name, speed = eng.speed, cargo = eng.cargo });
                }
                // **贷款上限**（2026-11-02，Issue #13）：模型看得见自己的 `loan`，却看不见
                // "还能借多少"；而**利息率脚本 API 根本没有**（引擎不暴露 ⇒ 那是"没测到"，
                // 不能猜）。上限只能在**公司模式**里读（`COMPANY_SELF` 在全局脚本里无效），
                // 所以这里短暂进入一次公司模式；读不到就报 null（不编造）。
                local loan_ceiling = null;
                local loan_interval = null;
                try { loan_interval = GSCompany.GetLoanInterval(); } catch (e) { loan_interval = null; }
                try {
                    // 公司 0 = 执行器自己的公司（`ExecCore(this, 0)` 用的是同一个 id）。
                    local mc = GSCompanyMode(0);
                    if (GSCompanyMode.IsValid()) {
                        loan_ceiling = GSCompany.GetMaxLoanAmount();
                    }
                } catch (e) { loan_ceiling = null; }
                GSAdmin.Send({
                    cmd = "state", tick = now,
                    loan_ceiling = loan_ceiling,
                    loan_interval = loan_interval,
                    // **观测策略**（2026-11-02，Issue #13）：模型看到的是世界的**哪一部分**
                    // —— 全部城镇，还是人口前 10？这不是"世界的读数"，是**观测面本身的
                    // 事实**：两次运行的策略不同 ⇒ 它们回答的不是同一个问题（哪怕结构
                    // 一模一样）。所以策略必须**由 GS 自己报**（它才知道自己取了多少），
                    // 不能由外面猜。
                    towns_policy = "all",
                    industries_policy = "top12",
                    engines = engines,
                    date = GSDate.GetCurrentDate(),
                    towns = tlist.Count(),
                    town_list = towns,
                    admin_seen = this._admin_seen,
                    last_cmd = this._last_cmd,
                    signs = sc,
                    sign_names = names,
                    // 形状恒定（不用条件建键）：没有事实时发 null/空表，
                    // harness 只在字段存在时更新世界状态。
                    industries = (f == null) ? null : f.industries,
                    industry_list = (f == null) ? [] : f.industry_list,
                    industry_index = (f == null) ? [] : f.industry_index,
                    cargo_catalog = (f == null) ? [] : f.cargo_catalog,
                    cargo_totals = (f == null) ? [] : f.cargo_totals,
                    freight_links = (f == null) ? [] : f.freight_links,
                    own_delivered = (f == null) ? [] : f.own_delivered,
                    // 逐 (货种, 产业)：归因的原料（A3）。形状恒定 ⇒ 字段一直在。
                    own_by_industry = (f == null) ? [] : f.own_by_industry,
                    own_quarter = (f == null) ? null : f.own_quarter,
                    own_monitored = (f == null) ? null : f.own_monitored,
                    own_gaps = (f == null) ? null : f.own_gaps,
                });
            }
            this.Sleep(20);
        }
    }

    function HandleEvents() {
        while (GSEventController.IsEventWaiting()) {
            local ev = GSEventController.GetNextEvent();
            if (ev == null) break;
            local t = ev.GetEventType();
            if (t == GSEvent.ET_VEHICLE_LOST) {
                // 推送事件（Issue #13 S7d）：车没了。引擎推给 GameScript 的事件队列
                // 原本被**整个丢掉**（只有 admin 端口事件被处理）⇒ 模型永远看不到
                // "我的车被报废了"。这里把引擎的事件类型映射到**封闭词表**。
                try {
                    local v = GSEventVehicleLost.Convert(ev);
                    this.ReportGameEvent({ event = "vehicle_lost", vehicle = v.GetVehicleID(),
                                           station = null, industry = null, town = null });
                } catch (e) {}
            } else if (t == GSEvent.ET_STATION_FIRST_VEHICLE) {
                try {
                    local s = GSEventStationFirstVehicle.Convert(ev);
                    this.ReportGameEvent({ event = "station_first_vehicle",
                                           station = s.GetStationID(), vehicle = s.GetVehicleID(),
                                           industry = null, town = null });
                } catch (e) {}
            } else if (t == GSEvent.ET_VEHICLE_WAITING_IN_DEPOT) {
                try {
                    local d = GSEventVehicleWaitingInDepot.Convert(ev);
                    this.ReportGameEvent({ event = "vehicle_waiting_in_depot",
                                           vehicle = d.GetVehicleID(), station = d.GetStationID(),
                                           industry = null, town = null });
                } catch (e) {}
            } else if (t == GSEvent.ET_VEHICLE_UNPROFITABLE) {
                try {
                    local u = GSEventVehicleUnprofitable.Convert(ev);
                    this.ReportGameEvent({ event = "vehicle_unprofitable", vehicle = u.GetVehicleID(),
                                           station = null, industry = null, town = null });
                } catch (e) {}
            } else if (t == GSEvent.ET_INDUSTRY_OPEN) {
                try {
                    local io = GSEventIndustryOpen.Convert(ev);
                    this.ReportGameEvent({ event = "industry_open", industry = io.GetIndustryID(),
                                           vehicle = null, station = null, town = null });
                } catch (e) {}
            } else if (t == GSEvent.ET_INDUSTRY_CLOSE) {
                try {
                    local ic = GSEventIndustryClose.Convert(ev);
                    this.ReportGameEvent({ event = "industry_close", industry = ic.GetIndustryID(),
                                           vehicle = null, station = null, town = null });
                } catch (e) {}
            } else if (t == GSEvent.ET_TOWN_FOUNDED) {
                try {
                    local tf = GSEventTownFounded.Convert(ev);
                    this.ReportGameEvent({ event = "town_founded", town = tf.GetTownID(),
                                           vehicle = null, station = null, industry = null });
                } catch (e) {}
            } else if (t == GSEvent.ET_ADMIN_PORT) {
                local ap = GSEventAdminPort.Convert(ev);
                local obj = ap.GetObject();
                this._admin_seen++;
                if (obj != null && obj.rawin("cmd")) {
                    this._last_cmd = "" + obj["cmd"];
                    try {
                this.Dispatch(obj);
            } catch (e) {
                // 护栏：一条命令的异常不许杀死整个 GS（否则世界事实也随之断流）。
                try { this.ReportExec({ kind = "exec", stage = "dispatch_error", error = "" + e }); } catch (e2) {}
            }
                } else {
                    GSAdmin.Send({ kind = "err", cmd = "admin_port",
                                   reason = "no cmd key",
                                   got = (obj == null ? "null" : typeof obj) });
                }
            }
        }
    }

    /* 推送事件的上报出口（Issue #13 S7d）。
     *
     * 形状恒定（D44）：键永远在，缺的就是 null —— 页面与模型看到的形状不会因为
     * 事件类型而变。异常不许杀死 GS（一条坏事件不该带走整条通道）。 */
    function ReportGameEvent(ev) {
        try {
            // **形状恒定**（D44）：四个键永远在，缺的就是 null。
            // `rawin` 是"这个键存在吗"——Squirrel 里**读不存在的键会抛**
            // （`the index 'x' does not exist`），所以先问再读。
            GSAdmin.Send({
                kind = "game_event",
                event = ev.event,
                vehicle = (ev.rawin("vehicle") && ev.vehicle != null) ? ev.vehicle : null,
                station = (ev.rawin("station") && ev.station != null) ? ev.station : null,
                industry = (ev.rawin("industry") && ev.industry != null) ? ev.industry : null,
                town = (ev.rawin("town") && ev.town != null) ? ev.town : null,
            });
        } catch (e) {
            // 不许静默：一条推事件丢了，模型就少知道一件事（走 err 通道）。
            try { GSAdmin.Send({ kind = "err", cmd = "game_event", reason = "" + e }); } catch (e2) {}
        }
    }

    /* Dispatch an admin command object. */
    /* PHASE-1b FEASIBILITY SPIKE - the full "make one working bus" sequence.

     * Phase 1 proved the GS can BUILD as the company (GSRoad.BuildRoad returned
     * true and 307 was charged to company 0). What it did NOT prove is the rest
     * of the chain: depot, engine choice, buying, orders, starting. If any of
     * those cannot be done by a GS, the GS-only plan collapses - and I would
     * rather find that out here, in a 60-line probe, than after porting 880
     * lines of executor into the GS.
     *
     * Every step records its own outcome, and each risky call is guarded, so a
     * throw reports WHERE it happened instead of losing the steps already done.
     *
     * It mirrors executor-ai PhaseBus/PickBusEngine deliberately: that code is
     * the known-good reference for this exact sequence, so any difference is my
     * mistake rather than an API difference.
     *
     * Note it does spend the company's money (a depot and a bus). It is NOT
     * auto-run - see the note in the periodic tick. */
    function ProbeCompanyMode() {
        local exec = 0;
        local out = {
            kind = "probe", cmd = "probe_cm", company = exec, stage = "init",
            cm_valid = false, road = "unset", depot = "unset", engine = "unset",
            vehicle = "unset", station = "unset", orders = "unset", started = "unset",
            money_before = -1, money_after = -1, note = ""
        };
        try {
            if (GSCompany.ResolveCompanyID(exec) == GSCompany.COMPANY_INVALID) {
                out.note = "company invalid";
                GSAdmin.Send(out);
                return;
            }
            out.money_before = GSCompany.GetBankBalance(exec);
            local mode = GSCompanyMode(exec);
            out.cm_valid = GSCompanyMode.IsValid();
            // A road type must be selected before any road command. The executor
            // does this too (AIRoad.SetCurrentRoadType); omitting it was my first
            // bug in this probe.
            GSRoad.SetCurrentRoadType(GSRoad.ROADTYPE_ROAD);

            local tl = GSTownList();
            if (tl.Count() == 0) {
                out.note = "no towns";
                GSAdmin.Send(out);
                return;
            }
            local c = GSTown.GetLocation(tl.Begin());

            // (1) road - already proven, kept so the sequence is self-contained
            out.stage = "road";
            local pair = this.FindAdjacentLandPair(c, 16);
            if (pair == null) {
                out.road = "no-site";
            } else {
                local built = GSRoad.BuildRoad(pair[0], pair[1]);
                if (built) { out.road = "ok"; } else {
                    local rc = -1; try { rc = GSError.GetLastError(); } catch (e1) { rc = -2; }
                    out.road = "fail:" + rc;
                }
            }

            // (2) depot - BuildRoadDepot(tile, front), needs the front to be road
            out.stage = "depot";
            local dp = this.FindAdjacentLandPair(c, 20);
            local depotTile = -1;
            if (dp != null) {
                // Make sure the front tile is road so the depot has a connection.
                GSRoad.BuildRoad(dp[0], dp[1]);
                if (GSRoad.BuildRoadDepot(dp[0], dp[1])) {
                    depotTile = dp[0];
                    out.depot = "ok";
                } else {
                    local dc = -1; try { dc = GSError.GetLastError(); } catch (e2) { dc = -2; }
                    out.depot = "fail:" + dc;
                }
            } else {
                out.depot = "no-site";
            }

            // (2b) bus station - **an order needs a station to point at**.
            // The first version of this probe pointed its orders at the depot
            // tile while passing OF_NON_STOP_INTERMEDIATE, which the API's
            // precondition (AreOrderFlagsValid) rejects: that flag is only legal
            // for stations/waypoints ("orders = fail"). Building the station
            // also answers the real architectural question - can a GS alone
            // run the whole bus loop, making the Executor AI optional?
            out.stage = "station";
            local stationTile = -1;
            local sp = this.FindAdjacentLandPair(c, 24);
            if (sp == null) {
                out.station = "no-site";
            } else {
                GSRoad.SetCurrentRoadType(GSRoad.ROADTYPE_ROAD);
                local stOk = GSRoad.BuildRoadStation(sp[0], sp[1],
                                                     GSRoad.ROADVEHTYPE_BUS,
                                                     GSStation.STATION_NEW);
                if (stOk) {
                    stationTile = sp[0];
                    out.station = "ok";
                } else {
                    local sc = -1; try { sc = GSError.GetLastError(); } catch (e5) { sc = -2; }
                    out.station = "fail:" + sc;
                }
            }

            // (3) engine - GSEngineList takes a VEHICLE TYPE. Calling it with no
            // argument is what produced "wrong number of parameters".
            out.stage = "engine";
            local engine = -1;
            try {
                local el = GSEngineList(GSVehicle.VT_ROAD);
                el.Valuate(GSEngine.IsBuildable);
                el.KeepValue(1);
                el.Valuate(GSEngine.GetRoadType);
                el.KeepValue(GSRoad.ROADTYPE_ROAD);
                el.Valuate(GSEngine.GetMaxSpeed);
                el.Sort(GSList.SORT_BY_VALUE, false);
                if (!el.IsEmpty()) engine = el.Begin();
                out.engine = (engine < 0) ? "none" : ("id" + engine);
            } catch (e3) {
                out.engine = "EXC:" + ("" + e3);
            }

            // (4) buy it
            out.stage = "buy";
            local veh = -1;
            if (depotTile >= 0 && engine >= 0) {
                veh = GSVehicle.BuildVehicle(depotTile, engine);
                if (GSVehicle.IsValidVehicle(veh)) {
                    out.vehicle = "ok:" + veh;
                } else {
                    local vc = -1; try { vc = GSError.GetLastError(); } catch (e4) { vc = -2; }
                    out.vehicle = "fail:" + vc;
                    veh = -1;
                }
            } else {
                out.vehicle = "skipped";
            }

            // (5) orders - the vehicle must have somewhere to go
            // (5) orders - report each one separately: a combined boolean hid
            // WHICH order the engine refused (the same reporting-path lesson as
            // D37/D40: "action happened, report swallowed").
            out.stage = "order";
            if (veh >= 0) {
                local o1 = false; local o2 = false;
                if (stationTile >= 0) {
                    o1 = GSOrder.AppendOrder(veh, stationTile, GSOrder.OF_NON_STOP_INTERMEDIATE);
                }
                o2 = GSOrder.AppendOrder(veh, depotTile, 0);
                out.orders = "station=" + (o1 ? "ok" : "fail") + ",depot=" + (o2 ? "ok" : "fail");
            } else {
                out.orders = "skipped";
            }

            // (6) start it - an unstarted vehicle is a very expensive decoration
            out.stage = "start";
            if (veh >= 0) {
                out.started = GSVehicle.StartStopVehicle(veh) ? "ok" : "fail";
            } else {
                out.started = "skipped";
            }

            out.stage = "done";
            out.money_after = GSCompany.GetBankBalance(exec);
        } catch (e) {
            out.note = "EXC " + ("" + e);
        }
        GSAdmin.Send(out);
    }

    /* Two adjacent land tiles near `center` - a legal site for one road tile. */
    function FindAdjacentLandPair(center, radius) {
        local cx = GSMap.GetTileX(center);
        local cy = GSMap.GetTileY(center);
        for (local dx = -radius; dx <= radius; dx++) {
            for (local dy = -radius; dy <= radius; dy++) {
                local x = cx + dx;
                local y = cy + dy;
                if (x < 2 || y < 2) continue;
                if (x >= GSMap.GetMapSizeX() - 2 || y >= GSMap.GetMapSizeY() - 2) continue;
                local a = GSMap.GetTileIndex(x, y);
                local b = GSMap.GetTileIndex(x + 1, y);
                if (GSTile.IsBuildable(a) && GSTile.IsBuildable(b)) return [a, b];
            }
        }
        return null;
    }


    /**
     * Send an admin-port table and detect silent oversize drops (OpenTTD 15.0
     * drops AdminGameScript frames > ~1460 bytes by returning false).
     */
    function SafeSend(tbl) {
        local ok = GSAdmin.Send(tbl);
        if (ok == false) {
            local cmd = tbl.rawin("cmd") ? tbl["cmd"] : (tbl.rawin("kind") ? tbl["kind"] : "unknown");
            local ans_id = tbl.rawin("id") ? tbl["id"] : -1;
            if (ans_id >= 0) {
                this.SafeSend({ kind = "answer", id = ans_id, ok = false, reason = "payload_too_large" });
            } else {
                GSAdmin.Send({ kind = "err", cmd = cmd, reason = "payload_too_large" });
            }
        }
        return ok;
    }

    function Dispatch(obj) {
        local cmd = obj["cmd"];
        // executor 的公司 id（货运计量要用：GS 是服务器脚本，没有自己的公司）。
        if (obj.rawin("company")) {
            local c = obj["company"];
            if (c != null && c >= 0) this._exec_company = c;
        }
        if (cmd == "ping") {
            GSAdmin.Send({ kind = "pong", cmd = "ping", ok = true });
        } else if (cmd == "demo") {
            // v0.2 demo: place a job sign visible to the executor AI. Signs must
            // be built in the executor's company mode (ScriptCompanyMode), else
            // AISignList ("signs your company created") won't show them.
            local exec = GSCompany.COMPANY_INVALID;
            if (obj.rawin("company")) exec = obj["company"];
            local tl = GSTownList();
            local towns = [];
            foreach (tid, _ in tl) { towns.push(tid); if (towns.len() >= 2) break; }
            if (towns.len() < 1) {
                GSAdmin.Send({ kind = "err", cmd = "demo", reason = "no towns" });
                return;
            }
            local job = 7;
            local tA = this.FindFreeTileNear(GSTown.GetLocation(towns[0]), 10);
            local placed = 0;
            local mode = GSCompanyMode(exec);
            if (GSSign.BuildSign(tA, "NUTZ:bp:" + job + ":S:fr=0:eg=-1")) placed++;
            // recount INSIDE company mode (deity GSSignList won't see co-owned)
            local names = [];
            local sl = GSSignList();
            foreach (sid, _ in sl) {
                local nm = GSSign.GetName(sid);
                if (nm != null && names.len() < 3) names.push(nm);
            }
            GSAdmin.Send({ kind = "ack", cmd = "demo", job = job, placed = placed,
                           town = towns[0], tile = tA, company = exec,
                           company_signs = names.len(), names = names });
        } else if (cmd == "inspect_vehicle") {
            // L2 查询（Issue #13）：**问一个具体的问题并把答案带回去**。
            // 与动作命令不同，这里必须回答案 —— 模型问的是"我这辆车在干什么"，
            // 没有答案它只能猜。
            local id = -1;
            if (obj.rawin("vehicle")) id = obj["vehicle"];
            local ans_id = -1;
            if (obj.rawin("id")) ans_id = obj["id"];
            if (!GSVehicle.IsValidVehicle(id)) {
                this.SafeSend({ kind = "answer", id = ans_id, ok = false,
                               reason = "no such vehicle", vehicle = id });
                return;
            }
            local data = {
                vehicle = id,
                name = GSVehicle.GetName(id),
                location = GSVehicle.GetLocation(id),
                type = GSVehicle.GetVehicleType(id),
                engine = GSVehicle.GetEngineType(id),
                age_days = GSVehicle.GetAge(id),
                speed = GSVehicle.GetCurrentSpeed(id),
                profit_this_year = GSVehicle.GetProfitThisYear(id),
                // 载客量（货种 0 = 客运；15.3 的脚本 API **没有**车辆当前站的读数 ⇒
                // 不编一个"它在哪一站"，只报它**在哪块地**）。
                cargo = GSVehicle.GetCargoLoad(id, 0),
            };
            this.SafeSend({ kind = "answer", id = ans_id, ok = true, data = data });
        } else if (cmd == "inspect_town") {
            local id = -1;
            if (obj.rawin("town")) id = obj["town"];
            local ans_id = -1;
            if (obj.rawin("id")) ans_id = obj["id"];
            if (!GSTown.IsValidTown(id)) {
                this.SafeSend({ kind = "answer", id = ans_id, ok = false,
                               reason = "no such town", town = id });
                return;
            }
            local data = {
                town = id,
                name = GSTown.GetName(id),
                population = GSTown.GetPopulation(id),
                houses = GSTown.GetHouseCount(id),
                location = GSTown.GetLocation(id),
                growth_rate = GSTown.GetGrowthRate(id),
            };
            this.SafeSend({ kind = "answer", id = ans_id, ok = true, data = data });
        } else if (cmd == "company_fleet") {
            // 公司车队与**运营利润**的原始读数（Phase D）。
            //
            // 为什么**按需**而不是周期载荷：周期载荷不许变大（SPEC §10.126）⇒
            // 这个读数走 answer 通道，harness 按需问。
            //
            // GS 只报**事实**（每辆车**当年迄今**的运营利润）：**累计**由服务端算
            // （`src/game/operating-profit.ts`）—— 跨年、卖车都要连续 ⇒ 算术在 TS 侧
            // （Squirrel 的表键与算术怪癖已经浪费过一轮，SPEC §10.45）。
            // 引擎口径：`profit_this_year` = 路线利润（运货收入 + 中转分成）− **运行成本**
            // ⇒ **不含**基建/购车/利息 ⇒ 与 admin 的 `income`（净现金流）**不是同一个量**。
            local ans_id = -1;
            if (obj.rawin("id")) ans_id = obj["id"];
            local exec = 0;
            if (obj.rawin("company")) exec = obj["company"];
            local rows = [];
            try {
                foreach (v, _ in GSVehicleList()) {
                    if (GSVehicle.GetOwner(v) != exec) continue;
                    local p = GSVehicle.GetProfitThisYear(v);
                    if (p == null) p = -1;   // 读不到就是 -1（没测到），不是 0
                    rows.append({ id = v, profit = p });
                }
            } catch (e) {
                this.SafeSend({ kind = "answer", id = ans_id, ok = false, reason = "vehicle list failed: " + "" + e });
                return;
            }
            this.SafeSend({ kind = "answer", id = ans_id, ok = true,
                           data = { date = GSDate.GetCurrentDate(), vehicles = rows } });
        } else if (cmd == "list_industries") {
            // 按需**全量**产业（"数据按需全量"）：观测面只带产量前 12 个
            // （载荷不能无限长），模型想要全图时**问一次**。
            // 全量与取样**同一个扫描**（`ScanCargo()`）⇒ 两边不会漂。
            local ans_id = -1;
            if (obj.rawin("id")) ans_id = obj["id"];
            local scan = this.ScanCargo();
            // **货种过滤**（可选）：工具的承诺必须兑现 —— 模型问"只要煤的产业"，
            // 拿到的就得是煤的产业，不是全图（拿了全图还说筛过了 = 对世界说假话）。
            // 过滤键是**货种标签**（模型看得懂的那一个）。
            // "这个标签不存在"与"这个货种没有产业"是**两件事** ⇒ 分开报（缺失 ≠ 0）。
            local wanted = null;
            if (obj.rawin("cargo")) {
                local w = obj["cargo"];
                if (w != null && ("" + w) != "") wanted = "" + w;
            }
            local rows = scan.industries;
            local cargoKnown = null;   // null = 没问过滤（不是"不知道"）
            local labels = [];
            if (wanted != null) {
                cargoKnown = false;
                foreach (r in scan.readings) {
                    if (r.label == wanted) { cargoKnown = true; break; }
                }
                if (cargoKnown) {
                    local filtered = [];
                    foreach (r in scan.industries) {
                        if (r.cargo == wanted) filtered.append(r);
                    }
                    rows = filtered;
                } else {
                    // 标签不存在 ⇒ 回一份**可用标签**让模型自己改（而不是报 0 个产业）。
                    rows = [];
                    foreach (r in scan.readings) labels.append(r.label);
                }
            }
            this.SafeSend({ kind = "answer", id = ans_id, ok = true,
                           data = { industries = rows,
                                    total = rows.len(),
                                    cargo = wanted,
                                    cargoKnown = cargoKnown,
                                    cargoLabels = labels } });
        } else if (cmd == "route_economics") {
            // 线路经济（Issue #105）：**按需**读引擎的事实 + 引擎自己的运价函数。
            //
            // 为什么不在周期载荷里：观测面的载荷不许变大（`EngineCatalog()` 的
            // 经济学字段只在这里给）⇒ 稳态流量不变（SPEC §10.126）。
            local ans_id = -1;
            if (obj.rawin("id")) ans_id = obj["id"];
            local income = null;
            local cargo_label = "";
            if (obj.rawin("cargo") && obj.rawin("distance")) {
                cargo_label = obj["cargo"];
                local dist = obj["distance"];
                // 最快在途（1 天）⇒ 引擎的**时间因子取上限** ⇒ 每单位运价是上界。
                local days = obj.rawin("days") ? obj["days"] : 1;
                try { income = this.CargoIncome(cargo_label, dist, days); }
                catch (e) { income = null; }
            }
            this.SafeSend({ kind = "answer", id = ans_id, ok = true,
                           data = { income_per_unit = income,
                                    cargo = cargo_label,
                                    engines = this.EngineCatalog() } });
        } else if (cmd == "list_cargo") {
            // 按需**全量**货种读数：含**没有产量**的货种（观测面的 `cargo_totals`
            // 只报有产量的 ⇒ 分不清"没有产量"与"没测到"，D60）。
            local ans_id = -1;
            if (obj.rawin("id")) ans_id = obj["id"];
            local scan = this.ScanCargo();
            this.SafeSend({ kind = "answer", id = ans_id, ok = true,
                           data = { readings = scan.readings,
                                    total = scan.readings.len() } });
        } else if (cmd == "route_diag") {
            // 线路诊断（Issue #113）：**按需**问一条线为什么不跑。
            // 只读、只按需 ⇒ 周期载荷不变。
            this.RouteDiag(obj);
        } else if (cmd == "probe_route_cm") {
            // AB-4a: build AND run a route with the GS alone (NEXT-4 acceptance).
            this.StartProbeRoute();
        } else if (cmd == "probe_cm") {
            // Company-mode capability probe (NEXT-4 fact: can a GS buy a vehicle?).
            // It was implemented but never dispatched - `unknown cmd` was the
            // answer for two runs. Sixth instance of "declared but not wired"
            // (MEMORY.md D41); the fix is one dispatch entry, the cost was two
            // machine runs. It spends company money (depot + bus), so it stays
            // opt-in: only reachable when a caller explicitly asks for it.
            this.ProbeCompanyMode();
        } else if (cmd == "build_bus_route") {
            this.BuildBusRoute(obj);
        } else if (cmd == "build_freight_route") {
            this.BuildFreightRoute(obj);
        } else if (cmd == "set_route_cargo") {
            if (this._core == null) {
                GSAdmin.Send({ kind = "err", cmd = "set_route_cargo", reason = "executor core not ready" });
            } else {
                this._core.RefitRoute("job" in obj ? obj.job : -1, "cargo" in obj ? obj.cargo : -1);
            }
        } else if (cmd == "set_route_engine") {
            if (this._core == null) {
                GSAdmin.Send({ kind = "err", cmd = "set_route_engine", reason = "executor core not ready" });
            } else {
                this._core.ReengineRoute("job" in obj ? obj.job : -1, "engine" in obj ? obj.engine : -1);
            }
        } else if (cmd == "add_vehicles") {
            this.AddVehicles(obj);
        } else if (cmd == "retire_route") {
            this.RetireRoute(obj);
        } else if (cmd == "set_loan") {
            this.SetLoan(obj);
        } else if (cmd == "cancel_job") {
            local ans_id = obj.rawin("id") ? obj["id"] : -1;
            local job = obj.rawin("job") ? obj["job"] : -1;
            if (this._core == null) {
                if (ans_id >= 0) this.SafeSend({ kind = "answer", id = ans_id, ok = false, reason = "executor core not ready" });
                else GSAdmin.Send({ kind = "err", cmd = "cancel_job", reason = "executor core not ready" });
            } else {
                local status = this._core.CancelJob(job);
                local ok = (status == "cancelled_active" || status == "cancelled_queued");
                if (ans_id >= 0) {
                    this.SafeSend({ kind = "answer", id = ans_id, ok = ok,
                                   reason = (ok ? null : status),
                                   data = { job = job, status = status } });
                } else if (ok) {
                    GSAdmin.Send({ kind = "ack", cmd = "cancel_job", job = job, status = status });
                } else {
                    GSAdmin.Send({ kind = "err", cmd = "cancel_job", job = job, reason = status });
                }
            }
        } else if (cmd == "blueprint") {
            // 邮箱已废（P1-1a）：标牌中继被 ExecCore 直调取代。明确拒绝而不是假装成功。
            GSAdmin.Send({ kind = "err", cmd = "blueprint",
                           reason = "sign mailbox retired (P1-1); use build_bus_route" });
        } else if (cmd == "status") {
            GSAdmin.Send({ kind = "status", ok = true,
                           signs = this._sign_count,
                           tick = GSController.GetTick() });
        } else if (cmd == "clear") {
            local removed = 0;
            local sl = GSSignList();
            foreach (s, _ in sl) {
                local n = GSSign.GetName(s);
                if (n != null && n.len() >= 5 && n.slice(0, 5) == "NUTZ:") {
                    if (GSSign.RemoveSign(s)) removed++;
                }
            }
            GSAdmin.Send({ kind = "ack", cmd = "clear", removed = removed });
        } else {
            GSAdmin.Send({ kind = "err", cmd = cmd, reason = "unknown cmd" });
        }
    }




    /* S1: v0.2 decision-loop — plan a bus route between two towns.
     * Picks the two most-populated towns (or explicit town ids from the
     * command), finds a [station, front] build-site pair near each town
     * center, and places S/E signs in the executor's company mode. The
     * Executor AI (S2+) reads the signs, fine-scans pax production, builds
     * the stops, then roads (Pathfinder.Road), a depot, a bus and orders.
     * Sign grammar (arena): NUTZ:bp:<job>:S:fr=<front>:eg=<engine> (station
     * A, sign tile = stop tile) and NUTZ:bp:<job>:E:fr=<front> (station B).
     * NOTE: building signs requires GSCompanyMode(company) so the executor's
     * AISignList can see them (SPEC 10.12). */
    function BuildBusRoute(obj) {
        if (!obj.rawin("company")) {
            GSAdmin.Send({ kind = "err", cmd = "build_bus_route", reason = "no company" });
            return;
        }
        local exec = obj["company"];
        // Job id: explicit or auto-increment (demo used 7; keep new ids clear).
        local job = obj.rawin("job") ? obj["job"] : (100 + this._route_seq);
        this._route_seq++;
        this._lastJob = job;
        // Towns: explicit ids win, else auto-pick a viable pair.
        local townA = obj.rawin("townA") ? obj["townA"] : -1;
        local townB = obj.rawin("townB") ? obj["townB"] : -1;
        if (townA < 0 || townB < 0) {
            // 显式指定优先（预置场景自己挑**最近**的一对：铺路时间随距离增长 ⇒
            // 近的对才能在等待预算内建成，E2 seed 22 的真因）；没指定才按人口挑。
            local pair = this.PickTownPair();
            if (pair == null) {
                GSAdmin.Send({ kind = "err", cmd = "build_bus_route", reason = "no town pair" });
                return;
            }
            if (townA < 0) townA = pair[0];
            if (townB < 0) townB = pair[1];
        }
        local cA = GSTown.GetLocation(townA);
        local cB = GSTown.GetLocation(townB);
        // A route needs two *different* town centers.
        if (cA == cB) {
            GSAdmin.Send({ kind = "err", cmd = "build_bus_route", reason = "same town" });
            return;
        }
        local siteA = this.FindStationSite(cA, 12);
        local siteB = this.FindStationSite(cB, 12);
        if (siteA == null || siteB == null) {
            GSAdmin.Send({ kind = "err", cmd = "build_bus_route", job = job,
                           reason = "no buildable site near " +
                                     (siteA == null ? "A" : "B") });
            return;
        }
        local tA = siteA[0]; local fA = siteA[1];
        local tB = siteB[0]; local fB = siteB[1];
        local job_str = "" + job;
        // S4: depot site midway（尽力而为；core 的 PhaseDepot 也能自建）。
        local siteD = this.FindDepotSite(tA, tB);
        // P1-1a：施工状态机在 GS 里（ExecCore）。标牌邮箱已废——直接入队。
        // N2-1：记下端点 tile（站 id -> 站上的车，精确归因用）。
        if (this._routes == null) this._routes = {};
        local rec = {};
        rec.rawset("tA", tA);
        rec.rawset("tB", tB);
        this._routes.rawset(job_str, rec);
        local reqEngine = obj.rawin("engine") ? obj["engine"] : -1;
        local reqVehicles = obj.rawin("initial_vehicles") ? obj["initial_vehicles"] : -1;
        local orderMode = obj.rawin("order_mode") ? obj["order_mode"] : "normal";
        this._core.Enqueue(exec, job, tA, fA, tB, fB, -1, -1, -1, -1, reqEngine, reqVehicles, orderMode);
        GSAdmin.Send({ kind = "ack", cmd = "build_bus_route", job = job,
                       townA = townA, townB = townB, popA = GSTown.GetPopulation(townA),
                       popB = GSTown.GetPopulation(townB),
                       distance = GSMap.DistanceManhattan(tA, tB),
                       tileA = tA, frontA = fA, tileB = tB, frontB = fB,
                       depot = (siteD == null ? -1 : siteD[0]),
                       company = exec, queued = 1 });
    }

    /* ===================================================================
     * 货运（F3）：站址解析、可运链路、建线。
     *
     * 分工（`docs/FREIGHT-LINE-FEASIBILITY.md` §3.2）：**模型决定运什么货、运去哪**；
     * 脚手架负责**怎么落地**（找站址 ⇒ 铺路 ⇒ 建车库 ⇒ 买车改装 ⇒ 挂路线）。
     * 站址规则是**引擎规则**，不是策略：
     *   - 车站收什么货由引擎按**集货区**算（`station_cmd.cpp` 的
     *     `GetAcceptanceAroundStation`）⇒ 矿场旁的车站**不收煤**（真机探针）；
     *   - 产业把货交给**集货区覆盖到它**的车站（`industry_cmd.cpp` 的
     *     `MoveGoodsToStation`）；
     *   - 交付发生在**卸货站**，且计入该站集货区里的收方产业（`economy.cpp` 的
     *     `DeliverGoodsToIndustry`）。
     * ⇒ 装货站必须**同时罩住产方与收方**，卸货站必须罩住收方。
     * =================================================================== */

    /* 货车停靠站的集货半径（`CA_UNMODIFIED = 4`；开了 modified_catchment 才是 3）。 */
    function FreightRadius() {
        local r = GSStation.GetCoverageRadius(GSStation.STATION_TRUCK_STOP);
        if (r <= 0) r = 4;
        return r;
    }

    /* 站址扫描：返回第 `idx` 个可用站址 `[tile, front]`，没有就 null。
     *
     * 规则（引擎口径，**两边的条件不同**）：
     *   - 站址可建、不在水上，且有一个可建的**门前格**（路要接在它旁边）；
     *   - **装货站**（needAcceptance = false）：只要**罩住产方**就行。
     *     为什么收货不是装货的前提：产业把货交给车站看的是**车站的 rating**
     *     （`station_cmd.cpp` 的 `CanMoveGoodsToStation` ⇒ `rating == 0` 才拒收），
     *     而新车站的 rating 是 175（`INITIAL_STATION_RATING`）⇒ **车站收不收这个货
     *     不影响产业交货**。真机 2026-11-08 证伪了旧结论："矿场旁的站不收煤 ⇒
     *     煤运不走" —— 不成立：货会到站上等着，车装走即可。
     *   - **卸货站**（needAcceptance = true）：必须**收货 >= 8**
     *     （`GSTile.GetCargoAcceptance` 与引擎同一套算法）—— 车在**不收货**的站
     *     是卸不下来的（`economy.cpp` 的 `LoadCargo`/`UnloadCargo`："The station does
     *     not accept our goods anymore" ⇒ 货被退回而不是交付）。收方产业自己就收货
     *     ⇒ 罩住收方即可（实测 8/16/24/96）。
     *
     * 扫描半径 = 集货半径 ⇒ 站址**一定**罩住锚点产业（集货区是方形扩张，
     * `station.cpp` 的 `GetCatchment`），所以"产方/收方在不在集货区"不用猜。
     */
    function FreightSite(anchor, cargo, needAcceptance, idx) {
        if (anchor == null || !GSMap.IsValidTile(anchor)) return null;
        local r = this.FreightRadius();
        local cx = GSMap.GetTileX(anchor);
        local cy = GSMap.GetTileY(anchor);
        local dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        local found = 0;
        for (local ring = 0; ring <= r; ring++) {
            for (local dx = -ring; dx <= ring; dx++) {
                for (local dy = -ring; dy <= ring; dy++) {
                    if (ring > 0 && dx != -ring && dx != ring && dy != -ring && dy != ring) continue;
                    local x = cx + dx; local y = cy + dy;
                    if (x < 0 || y < 0) continue;
                    if (x >= GSMap.GetMapSizeX() || y >= GSMap.GetMapSizeY()) continue;
                    local tile = GSMap.GetTileIndex(x, y);
                    if (GSTile.IsWaterTile(tile)) continue;
                    if (!GSTile.IsBuildable(tile)) continue;
                    if (needAcceptance) {
                        local acc = GSTile.GetCargoAcceptance(tile, cargo, 1, 1, r);
                        if (acc == null || acc < 8) continue;
                    }
                    local front = -1;
                    foreach (d in dirs) {
                        local fx = x + d[0]; local fy = y + d[1];
                        if (fx < 0 || fy < 0) continue;
                        if (fx >= GSMap.GetMapSizeX() || fy >= GSMap.GetMapSizeY()) continue;
                        local ft = GSMap.GetTileIndex(fx, fy);
                        if (GSTile.IsWaterTile(ft)) continue;
                        if (!GSTile.IsBuildable(ft)) continue;
                        front = ft;
                        break;
                    }
                    if (front < 0) continue;
                    if (found == idx) return [tile, front];
                    found++;
                }
            }
        }
        return null;
    }

    /* 货运**可运链路**：哪些产方真的能装货（货运 F3）。
     *
     * 为什么模型需要它：车站收什么货是**引擎按集货区算**的，模型看不见这件事，
     * 就会反复提出根本装不上货的线路（真机探针：矿场旁的站不收煤 ⇒ "把煤从矿场
     * 运走"这条线在那张图上根本不存在）。这条事实是**引擎算出来的**，不是策略。
     *
     * 形状：{cargo = 货种标签, producer = 产方产业 id}。
     * 收方不在这里：收方由模型从 `cargoCatalog.consumers` 里选（引擎保证"卸货站
     * 罩住收方"就能交付），把可达性写成"只有这几个收方"会是**假限制**。
     */
    function FreightLinks() {
        local links = [];
        for (local c = 0; c < 64; c++) {
            if (!GSCargo.IsValidCargo(c)) continue;
            if (!GSCargo.IsFreight(c)) continue;
            local label = GSCargo.GetCargoLabel(c);
            if (label == null) continue;
            foreach (iid, _ in GSIndustryList_CargoProducing(c)) {
                local loc = GSIndustry.GetLocation(iid);
                if (loc == null || !GSMap.IsValidTile(loc)) continue;
                // 装货站址必须存在：产方附近要有**可建的地**（收货不是装货的前提，
                // 见 FreightSite 的注释：产业按车站 rating 交货）。
                if (this.FreightSite(loc, c, false, 0) == null) continue;
                links.append({ cargo = label, producer = iid });
            }
        }
        return links;
    }

    /* 货运建线（货运 F3）：模型给"货 + 产方 + 收方"，脚手架落地。
     *
     * 校验全是**引擎事实**（不是策略）：货种是货运、产方产这个货、收方收这个货、
     * 装货站址存在、卸货站址存在。任何一条不满足 ⇒ 明确拒绝并说清原因
     * （不静默、不假装成功）。
     */
    function BuildFreightRoute(obj) {
        if (!obj.rawin("company")) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route", reason = "no company" });
            return;
        }
        local exec = obj["company"];
        local cargo = -1;
        // ResolveCargo 住在 ExecCore 里（它管"选货"那条命令），这里走同一个实现，
        // 不抄第二份（抄一份就会漂）。
        if (obj.rawin("cargo")) cargo = this._core.ResolveCargo(obj["cargo"]);
        if (cargo < 0) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route", reason = "unknown cargo" });
            return;
        }
        if (!GSCargo.IsFreight(cargo)) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route", reason = "cargo is not freight" });
            return;
        }
        local producer = -1;
        local consumer = -1;
        if (obj.rawin("from_industry")) producer = obj["from_industry"];
        if (obj.rawin("to_industry")) consumer = obj["to_industry"];
        if (!GSIndustry.IsValidIndustry(producer)) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route", reason = "unknown producer industry" });
            return;
        }
        if (!GSIndustry.IsValidIndustry(consumer)) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route", reason = "unknown consumer industry" });
            return;
        }
        // 产/收关系用引擎自己的清单（与货种目录同源），不用猜。
        local produces = false;
        foreach (iid, _ in GSIndustryList_CargoProducing(cargo)) {
            if (iid == producer) { produces = true; break; }
        }
        if (!produces) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route",
                           reason = "industry " + producer + " does not produce " + GSCargo.GetCargoLabel(cargo) });
            return;
        }
        local accepts = false;
        foreach (cid, _ in GSIndustryList_CargoAccepting(cargo)) {
            if (cid == consumer) { accepts = true; break; }
        }
        if (!accepts) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route",
                           reason = "industry " + consumer + " does not accept " + GSCargo.GetCargoLabel(cargo) });
            return;
        }
        local indA = GSIndustry.GetLocation(producer);
        local indB = GSIndustry.GetLocation(consumer);
        // 装货站址：只要**罩住产方**且有可建的地（产业按 rating 交货 ⇒ 不要求收货）。
        local siteA = this.FreightSite(indA, cargo, false, 0);
        if (siteA == null) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route",
                           reason = "no loading site: no buildable ground near industry " + producer });
            return;
        }
        // 卸货站址：罩住收方**且收货 >= 8**（否则车卸不下来 ⇒ 不算交付）。
        local siteB = this.FreightSite(indB, cargo, true, 0);
        if (siteB == null) {
            GSAdmin.Send({ kind = "err", cmd = "build_freight_route",
                           reason = "no unloading site that accepts " + GSCargo.GetCargoLabel(cargo) +
                                    " near industry " + consumer });
            return;
        }
        local job = obj.rawin("job") ? obj["job"] : (1000 + this._freight_seq);
        this._freight_seq++;
        local job_str = "" + job;
        this._lastJob = job;
        local reqEngine = obj.rawin("engine") ? obj["engine"] : -1;
        local reqVehicles = obj.rawin("initial_vehicles") ? obj["initial_vehicles"] : -1;
        local orderMode = obj.rawin("order_mode") ? obj["order_mode"] : "normal";
        // 站址由 ExecCore 按引擎规则扫（同一套 `FreightSite`）：GS 这里只做
        // **可行性预检**，建站时再扫一次是为了换一个建得成的站址。
        this._core.Enqueue(exec, job, -1, -1, -1, -1, -1, cargo, indA, indB, reqEngine, reqVehicles, orderMode);
        // 登记端点瓦片：**没有它，这条线就不会出现在 route-stats 里**（看板的线路表
        // 与决策上下文的线路事实都读那个事件）⇒ 货运线会"建成了却看不见"。
        if (this._routes == null) this._routes = {};
        local frec = {};
        frec.rawset("tA", siteA[0]);
        frec.rawset("tB", siteB[0]);
        // 货运 F4（A3）：这条线的**两端产业 id**（产方 / 收方）。
        // 为什么必须报上来：GS 的 cargo monitor 只知道"本公司往某个产业送了
        // 多少"，它**不知道是哪条线送的** ⇒ 要归因就得知道"哪些线服务这个
        // 产业" ⇒ 线路登记表必须带着它的两个产业 id（否则 harness 只能猜）。
        frec.rawset("fromIndustry", producer);
        frec.rawset("toIndustry", consumer);
        this._routes.rawset(job_str, frec);
        GSAdmin.Send({ kind = "ack", cmd = "build_freight_route", job = job,
                       cargo = GSCargo.GetCargoLabel(cargo),
                       producer = producer, consumer = consumer,
                       distance = GSMap.DistanceManhattan(siteA[0], siteB[0]),
                       tileA = siteA[0], tileB = siteB[0], company = exec, queued = 1 });
    }

    /* Find a depot site between station tiles `ta` and `tb`: scans around
     * the midpoint for a buildable, non-water [tile, front] pair where both
     * tiles are buildable (road depot + its approach). Returns [tile, front]
     * or null. Front chosen as the neighbour pointing back toward station A
     * so the depot connector road heads the right way. */
    function FindDepotSite(ta, tb) {
        local ax = GSMap.GetTileX(ta); local ay = GSMap.GetTileY(ta);
        local bx = GSMap.GetTileX(tb); local by = GSMap.GetTileY(tb);
        local mx = (ax + bx) / 2; local my = (ay + by) / 2;
        local dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        for (local r = 0; r <= 8; r++) {
            for (local dx = -r; dx <= r; dx++) {
                for (local dy = -r; dy <= r; dy++) {
                    if (dx != -r && dx != r && dy != -r && dy != r) continue;
                    local x = mx + dx; local y = my + dy;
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
        }
        return null;
    }

    /* AddVehicles: ask the Executor to scale the active route's fleet to
     * `count` vehicles. Placed as a `NUTZ:bp:<job>:V:<count>` sign in the
     * executor's company mode (same mailbox as S/E/D). job defaults to the
     * most recent route job this GS issued. */
    /* 找中心附近可放东西的空瓦片（通用 helper；demo 路径在用）。 */
    function FindFreeTileNear(center, radius) {
        local cx = GSMap.GetTileX(center);
        local cy = GSMap.GetTileY(center);
        for (local r = 0; r <= radius; r++) {
            for (local dy = -r; dy <= r; dy++) {
                for (local dx = -r; dx <= r; dx++) {
                    if (dx != r && dx != -r && dy != r && dy != -r) continue;
                    local x = cx + dx; local y = cy + dy;
                    if (x < 1 || y < 1) continue;
                    if (x >= GSMap.GetMapSizeX() - 1 || y >= GSMap.GetMapSizeY() - 1) continue;
                    local t = GSMap.GetTileIndex(x, y);
                    if (GSTile.IsBuildable(t)) return t;
                }
            }
        }
        return -1;
    }

    /* 退役一条线路（M3-2a）：放 `X:1` 标牌，执行器卖掉该线路全部车辆。
     * 与 add_vehicles 一样，ack 只说"请求已送达信箱"，不谎报结果。 */
    function RetireRoute(obj) {
        if (!obj.rawin("company")) {
            GSAdmin.Send({ kind = "err", cmd = "retire_route", reason = "no company" });
            return;
        }
        local exec = obj["company"];
        // 缺省目标 = **最近一条线路**（客运或货运）：旧代码写死客运计数，
        // 于是建完货运线再缩编会去缩编一条客运线（甚至不存在）。
        local job = obj.rawin("job") ? obj["job"] : this._lastJob;
        if (job == null || job < 0) {
            GSAdmin.Send({ kind = "err", cmd = "retire_route", reason = "no route to retire" });
            return;
        }
        // P1-1a：退役请求直入 ExecCore（X: 标牌已废）。
        this._core.RetireRequest(job);
        GSAdmin.Send({ kind = "ack", cmd = "retire_route", job = job, company = exec,
                       queued = 1,
                       note = "retirement requested; the core sells the route's vehicles "
                            + "once they are parked in a depot" });
    }

    /* 显式融资原语（#124）：模型主动调节公司贷款，取代 ExecCore 强制满额借款。 */
    function SetLoan(obj) {
        local ans_id = obj.rawin("id") ? obj["id"] : -1;
        local exec = obj.rawin("company") ? obj["company"] : 0;
        if (!obj.rawin("amount")) {
            if (ans_id >= 0) this.SafeSend({ kind = "answer", id = ans_id, ok = false, reason = "amount is required" });
            else GSAdmin.Send({ kind = "err", cmd = "set_loan", reason = "amount is required" });
            return;
        }
        local amount = obj["amount"];
        local mode = GSCompanyMode(exec);
        if (!GSCompanyMode.IsValid()) {
            if (ans_id >= 0) this.SafeSend({ kind = "answer", id = ans_id, ok = false, reason = "invalid company " + exec });
            else GSAdmin.Send({ kind = "err", cmd = "set_loan", reason = "invalid company " + exec });
            return;
        }
        local maxLoan = GSCompany.GetMaxLoanAmount();
        local interval = GSCompany.GetLoanInterval();
        if (amount < 0 || amount > maxLoan) {
            local why = "amount " + amount + " out of range [0, " + maxLoan + "]";
            if (ans_id >= 0) this.SafeSend({ kind = "answer", id = ans_id, ok = false, reason = why, data = { maxLoan = maxLoan, loanInterval = interval } });
            else GSAdmin.Send({ kind = "err", cmd = "set_loan", reason = why });
            return;
        }
        if (interval > 0 && (amount % interval) != 0) {
            local why = "amount " + amount + " must be a multiple of loan interval " + interval;
            if (ans_id >= 0) this.SafeSend({ kind = "answer", id = ans_id, ok = false, reason = why, data = { maxLoan = maxLoan, loanInterval = interval } });
            else GSAdmin.Send({ kind = "err", cmd = "set_loan", reason = why });
            return;
        }
        local ok = GSCompany.SetLoanAmount(amount);
        local curLoan = GSCompany.GetLoanAmount();
        local money = GSCompany.GetBankBalance(exec);
        if (!ok) {
            local errStr = GSError.GetLastErrorString();
            local why = (errStr != null && errStr != "") ? errStr : "SetLoanAmount failed";
            if (ans_id >= 0) this.SafeSend({ kind = "answer", id = ans_id, ok = false, reason = why, data = { company = exec, loan = curLoan, money = money, maxLoan = maxLoan, loanInterval = interval } });
            else GSAdmin.Send({ kind = "err", cmd = "set_loan", reason = why });
            return;
        }
        local payload = { company = exec, loan = curLoan, money = money, maxLoan = maxLoan, loanInterval = interval };
        if (ans_id >= 0) this.SafeSend({ kind = "answer", id = ans_id, ok = true, data = payload });
        else GSAdmin.Send({ kind = "ack", cmd = "set_loan", company = exec, loan = curLoan, money = money });
    }

    function AddVehicles(obj) {
        if (!obj.rawin("company")) {
            GSAdmin.Send({ kind = "err", cmd = "add_vehicles", reason = "no company" });
            return;
        }
        local exec = obj["company"];
        local count = obj.rawin("count") ? obj["count"] : 1;
        if (count < 1) count = 1;
        if (count > 20) count = 20;
        // 缺省目标 = 最近一条线路（客运或货运），见 RetireRoute 的注释。
        local job = obj.rawin("job") ? obj["job"] : this._lastJob;
        if (job == null || job < 0) {
            GSAdmin.Send({ kind = "err", cmd = "add_vehicles", reason = "no route to scale" });
            return;
        }
        // P1-1a：车队请求直入 ExecCore（V: 标牌已废）。
        this._core.FleetRequest(job, count);
        GSAdmin.Send({ kind = "ack", cmd = "add_vehicles", job = job,
                       count = count, company = exec, queued = 1,
                       note = "request queued; the core applies fleet changes, "
                            + "and only once the route has a lead vehicle" });
    }


    /* Pick a viable town pair for a first bus route. Pathfinder.Road v4 +
     * AyStar v6 (2012) dead-locks on long searches (>~60 tile manhattan in
     * real tests), so this prefers SHORT pairs. Uses all towns (not only the
     * biggest): nearest-pair stats on a 256x256 map show plenty of pairs in
     * the 15..60 band. Within [15, 60] tiles pick the pair with the largest
     * combined population; if none qualifies, widen to [15, 90].
     * Returns [townA, townB] or null. */
    function PickTownPair() {
        local all = [];
        local tl = GSTownList();
        foreach (tid, _ in tl) {
            local c = GSTown.GetLocation(tid);
            all.push([GSTown.GetPopulation(tid), tid, GSMap.GetTileX(c), GSMap.GetTileY(c)]);
        }
        local best = null;
        local bestScore = -1;
        // Segmented road building (executor S3+) lifts the old <=60-tile
        // AyStar deadlock cap, so long pairs are now allowed. Prefer
        // moderate (25..140) but accept up to 260 to let the planner reach
        // farther, more profitable towns.
        //
        foreach (lim in [140, 260]) {
            for (local i = 0; i < all.len(); i++) {
                for (local j = i + 1; j < all.len(); j++) {
                    local ddx = all[i][2] - all[j][2]; if (ddx < 0) ddx = -ddx;
                    local ddy = all[i][3] - all[j][3]; if (ddy < 0) ddy = -ddy;
                    local d = ddx + ddy;
                    if (d < 15 || d > lim) continue;
                    local score = all[i][0] + all[j][0];
                    if (score > bestScore) {
                        bestScore = score;
                        best = [all[i][1], all[j][1]];
                    }
                }
            }
            if (best != null) return best;
        }
        return best;
    }

    /* Find [station_tile, front_tile] near `center`: a buildable, non-water
     * tile (future bus stop) plus an adjacent buildable, non-water tile
     * (future road / vehicle approach). Rings outward from the center so the
     * anchor lands near town housing. */
    function FindStationSite(center, maxR) {
        local cx = GSMap.GetTileX(center);
        local cy = GSMap.GetTileY(center);
        local dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        for (local r = 1; r <= maxR; r++) {
            for (local dx = -r; dx <= r; dx++) {
                for (local dy = -r; dy <= r; dy++) {
                    if (dx != -r && dx != r && dy != -r && dy != r) continue; // ring only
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
        }
        return null;
    }
}
