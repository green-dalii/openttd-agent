/* openttd-agent dashboard — shared helpers.
 *
 * 职责: 页面间共享的**展示层原语**：格式化、事件分类/摘要、组合框、Toast、
 *   确认框、视图偏好持久化、WS 客户端、导航。
 * 事实来源: docs/DASHBOARD-UI.md §2/§3/§6（组件与组合框契约）、
 *   docs/DASHBOARD-API.md §5（categoryOf/briefOf 规则）、§4（WS 协议）。
 * 禁止:
 *   - 依赖任何框架/构建链（本项目要求离线可用、无 CDN）。
 *   - 在此发业务请求（各页面自己 fetch；本文件只做展示与交互）。
 *   - 在此写业务状态（服务端是真源）。
 */
"use strict";

/* ----------------------------- tiny DOM ----------------------------- */
const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------------------------- formatting ---------------------------- */
/*
 * 数字由平台 `Intl` 渲染；**单位阶梯是本项目的显式约定**。
 *
 * 为什么换（2026-09-11，docs/FRONTEND.md §3.3）: 手写实现要自己维护
 * 小数位与稀有量级回退，而且硬编了 en-US。
 *
 * 为什么不直接用 `notation:"compact"`（同一轮实测踩到的坑）:
 *   **compact 的后缀拼写是 CLDR 版本数据，不是契约**。同一次调用实测：
 *     | 值    | Node 24 | Chrome 149 | 本项目 charts.js |
 *     |-------|---------|------------|------------------|
 *     | 1500  | 1.5K    | 1.5k       | 1.5k             |
 *     | 1.5e6 | 1.5M    | 1.5m       | 1.5M             |
 *     | 1.5e9 | 1.5B    | **1.5bn**  | 1.5B             |
 *   让 ICU 决定单位会导致同一页面 KPI 写 `£1.5bn`、图表轴写 `1.5B` 自相矛盾，
 *   而且换一次运行时就会变。所以: **Intl 只负责数字部分**（千分位/舍入/小数位），
 *   **k/M/B/T 由本文件定义**，与 charts.js 保持一致。
 *
 * 关键约束: 格式化器在模块加载时构造一次并复用。
 * `new Intl.NumberFormat()` 的构造成本远高于 format()，而这些函数在渲染循环里高频调用。
 * `test/unit/format-intl.test.ts` 会数构造次数，并在一个拒绝 compact notation 的
 * 敌对 Intl 下重跑，防止有人改回让 ICU 决定单位。
 */
const LOCALE = "en-GB";

/** Ordinal grouping for counts (1,234,567). */
const FMT_INT = new Intl.NumberFormat(LOCALE);
/** ≤1 decimal: token counts, chart magnitudes. */
const FMT_1DP = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 });
/** ≤2 decimals: money, where the extra digit matters. */
const FMT_2DP = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 2 });
/** Rounded whole numbers, for money below the ladder threshold. */
const FMT_0DP = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });
/** Provider token costs are quoted in USD and routinely fall below one cent. */
const FMT_COST = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 3,
  maximumFractionDigits: 4,
});
/** Wall-clock, 24h, zero-padded. */
const FMT_CLOCK = new Intl.DateTimeFormat(LOCALE, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
/**
 * The relative-time formatters, **one per interface language**.
 *
 * Why not the number locale: the numbers on this dashboard are deliberately
 * fixed to one locale (so two runs' numbers read the same), but "3 minutes
 * ago" is **prose** - in the Chinese interface an English "3 minutes ago"
 * is a leak. ⇒ The relative time follows the **interface's** language, the
 * numbers do not.
 */
const FMT_AGO = new Map();
function agoFormatter() {
  let loc = "en";
  try {
    if (window.I18n && typeof window.I18n.locale === "function") loc = String(window.I18n.locale() || "en");
  } catch {
    /* the runtime is optional */
  }
  let f = FMT_AGO.get(loc);
  if (!f) {
    f = new Intl.RelativeTimeFormat(loc, { numeric: "auto" });
    FMT_AGO.set(loc, f);
  }
  return f;
}
/** Percent formatters are keyed by decimal digits; normally 0-2 variants. */
const FMT_PCT = new Map();
function pctFormatter(digits) {
  let f = FMT_PCT.get(digits);
  if (!f) {
    f = new Intl.NumberFormat(LOCALE, {
      style: "percent",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    FMT_PCT.set(digits, f);
  }
  return f;
}

/**
 * Magnitude ladder - the dashboard's shared vocabulary.
 * Mirrors `charts.js` `util.fmtCompact` so a KPI tile and an axis agree.
 */
const COMPACT_UNITS = [
  { limit: 1e12, div: 1e12, suffix: "T" },
  { limit: 1e9, div: 1e9, suffix: "B" },
  { limit: 1e6, div: 1e6, suffix: "M" },
  { limit: 1e3, div: 1e3, suffix: "k" },
];

/**
 * Compact a magnitude using the shared ladder; Intl renders only the digits.
 * `digits` selects the decimal budget (1 for counts, 2 for money).
 * Beyond the largest unit the scaled value simply keeps grouping (18,446,744T),
 * which stays honest instead of overflowing into a wrong unit.
 */
function compact(v, digits) {
  const fmt = digits === 2 ? FMT_2DP : FMT_1DP;
  const a = Math.abs(v);
  for (const u of COMPACT_UNITS) {
    if (a >= u.limit) return fmt.format(v / u.div) + u.suffix;
  }
  return FMT_0DP.format(v);
}

/** Shared guard: these formatters throw on non-finite input, so filter first. */
function finite(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}

/**
 * True for "no data at all". Note `Number(null) === 0`, which is how a missing
 * value used to render as a confident `0` - that is a lie, not a default.
 */
function isBlank(n) {
  return n === null || n === undefined || n === "";
}

function fmtInt(n) {
  if (isBlank(n)) return "—";
  const v = finite(n);
  return v === null ? "—" : FMT_INT.format(v);
}

function fmtMoney(n) {
  if (isBlank(n)) return "—";
  const v = finite(n);
  if (v === null) return "—";
  // Sign goes outside the symbol: "-£2.5M", matching the old output.
  const sign = v < 0 ? "-" : "";
  return `${sign}£${compact(Math.abs(v), 2)}`;
}

/**
 * Y-axis money label with enough precision to tell adjacent ticks apart.
 *
 * fmtMoney compacts to two decimals ("£3.79M"); on a chart whose range is a few
 * thousand pounds, several ticks round to the same string. The axis keeps up to
 * three decimals and trims trailing zeros, while the legend and big number keep
 * the friendlier fmtMoney.
 */
function fmtMoneyAxis(n, ticks) {
  if (isBlank(n)) return "—";
  const v = finite(n);
  if (v === null) return "—";
  const list = Array.isArray(ticks) ? ticks.map((t) => finite(t)).filter((t) => t !== null) : [];
  const scaleOf = (absMax) => (absMax >= 1e9 ? { div: 1e9, unit: "B" } : absMax >= 1e6 ? { div: 1e6, unit: "M" } : absMax >= 1e3 ? { div: 1e3, unit: "k" } : { div: 1, unit: "" });
  const absMax = Math.max(Math.abs(v), ...list.map((t) => Math.abs(t)));
  const { div, unit } = scaleOf(absMax);
  // One decimal count for the whole tick list: the smallest d for which all
  // rounded tick labels are distinct (so a £5k step on a £3.8M cash chart
  // prints 3.817M / 3.813M instead of rounding every tick to 3.82M).
  let decimals = unit === "k" ? 2 : absMax >= 100 ? 0 : 2;
  if (list.length > 1) {
    const sorted = [...new Set(list.map((t) => Math.round((t / div) * 1e6) / 1e6))].sort((a, b) => a - b);
    const steps = [];
    for (let i = 1; i < sorted.length; i++) steps.push(Math.abs(sorted[i] - sorted[i - 1]));
    const step = Math.min(...steps.filter((x) => x > 0));
    if (Number.isFinite(step) && step > 0) {
      decimals = Math.max(0, Math.min(4, Math.ceil(-Math.log10(step) + 1e-9)));
    }
  }
  const sign = v < 0 ? "-" : "";
  return `${sign}£${(Math.abs(v) / div).toFixed(decimals)}${unit}`;
}

function fmtTok(n) {
  const v = finite(n);
  return v === null || v === 0 ? "0" : compact(v, 1);
}

/**
 * Format a run's cost, or **why** it is unknown when the model had no price
 * table.
 *
 * `costKnown === false` means the number is 0 for lack of pricing, not because
 * the run was free (custom endpoints register zero prices). Printing "$0" there
 * would make the efficiency axis lie.
 *
 * Why the reason is spelled out (DASHBOARD-VISUALIZATION-PLAN P2-6, F1–F2):
 * a bare "unknown" does not say **which** reading is unknown, and the token
 * count sits right next to it in the same column ⇒ the reader takes the token
 * number for money. Naming the cause ("no price table") tells them what to
 * fix.
 *
 * Why the wording is looked up **by id** and not written here (2026-12-06 真机):
 * this phrase is **glued into a longer sentence** (the run summary: "... tokens
 * · spend unknown (no price table)"). The i18n layer translates a text node by
 * its **whole** text, or by a `{0}` pattern of the whole text, or by splitting
 * on " · " — a fixed phrase matches **none** of those once it is embedded ⇒
 * the Chinese interface showed "花费 unknown (no price table)" (measured on
 * the real experiment). A **by-id** lookup is resolved **before** the sentence
 * is composed ⇒ the phrase is already in the reader's language wherever it
 * lands.
 *
 * `reason` (P3-4) says **which** gap it is, by the server's id:
 *   - `no_price_table` — there is no price for this model.
 *   - `incomplete_price_table` — the operator wrote a price, but it does not
 *     cover both kinds every provider charges (`input` **and** `output`). The
 *     server refuses such a table whole (a half price would leave the output
 *     tokens at 0 and quietly halve the bill), so the reader must be told
 *     **which** half is missing — otherwise they fix the wrong thing.
 * The ids are a closed set owned by the server; the page localizes them.
 */
function fmtCostKnown(n, costKnown, reason) {
  if (costKnown === false) {
    if (reason === "incomplete_price_table") {
      return term("cost.unknown.incomplete", "unknown (the price does not cover input and output)");
    }
    return term("cost.unknown", "unknown (no price table)");
  }
  return fmtCost(n);
}

function fmtCost(n) {
  const v = finite(n);
  if (v === null) return "—";
  // A run that has spent nothing reads better as "$0" than "$0.000".
  return v === 0 ? "$0" : FMT_COST.format(v);
}

/**
 * Compact durations: `500ms`, `1.5s`, `1m30s`, `1h10m`.
 *
 * 刻意保留手写: `Intl.DurationFormat` 尚未在目标浏览器普遍可用，
 * 且这里的单位选择（毫秒/秒/分时）是仪表盘的展示约定，不是 locale 问题。
 */
function fmtDuration(ms) {
  const v = finite(ms);
  if (v === null) return "—";
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60000) return `${(v / 1000).toFixed(1)}s`;
  if (v < 3600000) return `${Math.floor(v / 60000)}m${Math.round((v % 60000) / 1000)}s`;
  return `${Math.floor(v / 3600000)}h${Math.round((v % 3600000) / 60000)}m`;
}

/**
 * "5 minutes ago" via `Intl.RelativeTimeFormat` (plural rules for free).
 * 输入是 epoch 毫秒；`<= 0` 视为无数据。
 */
function fmtAgo(ts) {
  const v = finite(ts);
  if (v === null || v <= 0) return "—";
  const secs = Math.max(0, Math.round((Date.now() - v) / 1000));
  // Under a minute reads as "now"; RTF has no unit coarser than seconds.
  if (secs < 45) return agoFormatter().format(0, "second");
  if (secs < 3600) return agoFormatter().format(-Math.round(secs / 60), "minute");
  if (secs < 86400) return agoFormatter().format(-Math.round(secs / 3600), "hour");
  return agoFormatter().format(-Math.round(secs / 86400), "day");
}

function fmtClock(ts) {
  const v = finite(ts);
  return v === null ? "—" : FMT_CLOCK.format(new Date(v));
}

function fmtPct(v, digits) {
  const n = finite(v);
  if (n === null) return "—";
  return pctFormatter(digits === undefined ? 1 : digits).format(n);
}

/** "1950-02-01" from a date payload (never "undefined-NaN"). */
function fmtGameDate(d) {
  if (!d || d.year === undefined) return "—";
  const mm = d.month === undefined ? 1 : d.month;
  const dd = d.day === undefined ? 1 : d.day;
  return `${d.year}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}

/** Class name for a signed delta (up = good by default). */
function deltaClass(v, positiveIsGood) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return "flat";
  const good = positiveIsGood === false ? n < 0 : n > 0;
  return good ? "up" : "down";
}

/** Render a delta chip, or "" when there is nothing to compare. */
function deltaChip(v, fmt, positiveIsGood) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "";
  const sign = n > 0 ? "+" : n < 0 ? "−" : "";
  const fn = fmt || ((x) => fmtTok(Math.abs(x)));
  return `<span class="delta ${deltaClass(n, positiveIsGood)}">${sign}${fn(Math.abs(n))}</span>`;
}

/* ------------------------ event classification ------------------------ */
/* Frozen mapping (docs/DASHBOARD-API.md §5): kind -> category. */
const CATEGORY_OF = {
  date: "date",
  company_economy: "economy",
  company_stats: "economy",
  company_new: "company",
  company_info: "company",
  company_remove: "company",
  vehicle_new: "vehicle",
  vehicle_info: "vehicle",
  vehicle_update: "vehicle",
  station_new: "station",
  station_info: "station",
  town_new: "town",
  town_info: "town",
  industry_new: "industry",
  industry_info: "industry",
  gamescript: "script",
  welcome: "protocol",
  protocol: "protocol",
  error: "protocol",
  rcon_end: "protocol",
  console: "protocol",
};

const CATEGORY_LABELS = {
  date: "Date",
  economy: "Economy",
  company: "Company",
  vehicle: "Vehicle",
  station: "Station",
  town: "Town",
  industry: "Industry",
  script: "Bridge GS",
  protocol: "Protocol",
  other: "Other",
};

/** Category display order (stable chips; not alphabetical jitter). */
const CATEGORY_ORDER = [
  "date", "economy", "company", "vehicle", "station", "town", "industry", "script", "protocol", "other",
];

function categoryOf(kind) {
  return CATEGORY_OF[kind] || "other";
}

function categoryLabel(cat) {
  return CATEGORY_LABELS[cat] || cat;
}

/** Stable tag color class for a category. */
function categoryClass(cat) {
  return `tag-${cat}`;
}

/** Counts per category, plus a total — the numbers shown on the filter chips. */
function categoryCounts(events) {
  /** @type {Record<string, number>} */
  const counts = {};
  let total = 0;
  for (const ev of events || []) {
    const c = categoryOf(ev && ev.kind);
    counts[c] = (counts[c] || 0) + 1;
    total++;
  }
  const order = Object.keys(counts).sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a);
    const ib = CATEGORY_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
  return { counts, total, order };
}

/** Case-insensitive search across kind, category, brief and payload keys. */
function eventMatches(ev, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  if (String(ev && ev.kind).toLowerCase().includes(needle)) return true;
  const cat = categoryOf(ev && ev.kind);
  if (categoryLabel(cat).toLowerCase().includes(needle)) return true;
  if (briefOf(ev).toLowerCase().includes(needle)) return true;
  try {
    return JSON.stringify(ev && ev.payload).toLowerCase().includes(needle);
  } catch {
    return false;
  }
}

/* ---------------------------- event summary ---------------------------- */
/* One human-readable line instead of a truncated JSON blob (§5). */
function briefOf(ev) {
  const p = (ev && ev.payload) || {};
  switch (categoryOf(ev && ev.kind)) {
    case "date":
      return fmtGameDate(p);
    case "economy": {
      const parts = [];
      if (p.money !== undefined) parts.push(`${fmtMoney(p.money)} cash`);
      if (p.loan !== undefined) parts.push(`loan ${fmtMoney(p.loan)}`);
      if (p.income !== undefined) parts.push(`income ${fmtMoney(p.income)}`);
      if (p.vehicles !== undefined || p.stations !== undefined)
        parts.push(`${p.vehicles ?? "—"} veh · ${p.stations ?? "—"} stn`);
      return parts.join(" · ") || "—";
    }
    case "company": {
      const parts = [];
      if (p.id !== undefined) parts.push(`#${p.id}`);
      if (p.name) parts.push(`"${p.name}"`);
      if (p.isAi !== undefined) parts.push(p.isAi ? "AI" : "human");
      if (p.manager) parts.push(`president ${p.manager}`);
      if (p.inauguratedYear) parts.push(`since ${p.inauguratedYear}`);
      return parts.join(" · ") || "—";
    }
    case "script": {
      const parts = [];
      if (p.kind) parts.push(`kind=${p.kind}`);
      if (p.cmd) parts.push(`cmd=${p.cmd}`);
      if (p.job !== undefined) parts.push(`job=${p.job}`);
      if (p.company !== undefined) parts.push(`company=${p.company}`);
      if (p.company_signs !== undefined) parts.push(`signs=${p.company_signs}`);
      if (p.phase) parts.push(`phase=${p.phase}`);
      if (p.ok !== undefined) parts.push(p.ok ? "ok" : "FAILED");
      return parts.join(" · ") || "—";
    }
    case "vehicle": {
      const parts = [];
      if (p.id !== undefined) parts.push(`#${p.id}`);
      if (p.name) parts.push(p.name);
      if (p.vehicleType !== undefined) parts.push(`type ${p.vehicleType}`);
      if (p.profit !== undefined) parts.push(`profit ${fmtMoney(p.profit)}`);
      return parts.join(" · ") || "—";
    }
    case "station": {
      const parts = [];
      if (p.id !== undefined) parts.push(`#${p.id}`);
      if (p.name) parts.push(p.name);
      if (p.cargoWaiting !== undefined) parts.push(`waiting ${p.cargoWaiting}`);
      return parts.join(" · ") || "—";
    }
    case "protocol":
      return typeof p.message === "string" ? p.message : JSON.stringify(p).slice(0, 120);
    default: {
      // Compact key=value pairs, capped — never a raw JSON wall (§5).
      const keys = Object.keys(p).slice(0, 6);
      if (!keys.length) return "—";
      return keys.map((k) => {
        const v = p[k];
        const sv = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
        return `${k}=${sv.length > 32 ? sv.slice(0, 31) + "…" : sv}`;
      }).join(" · ");
    }
  }
}

/* --------------------- container-local scrolling --------------------- */
/**
 * Scroll a container to its end **without touching the page**.
 *
 * 为什么不用 `el.scrollIntoView()`（2026-09-11 用户实测报告）:
 *   `scrollIntoView` 会滚动 **所有可滚动祖先，包括文档本身**。
 *   Agent steps 每追加一条就调用它，于是页面不停自己往下跳，
 *   把用户正在读的地方顶走 —— 一个局部列表的更新却抢走了整页焦点。
 *   直接设置 `scrollTop` 只影响这个元素。
 *
 * 禁止: 用 `scrollIntoView` 做"跟随最新"（它表达不了"只滚这个容器"）；
 *   `web-assets.test.ts` 有静态护栏阻止它回来。
 */
function scrollToEnd(el) {
  if (!el) return false;
  const sh = Number(el.scrollHeight);
  const ch = Number(el.clientHeight);
  if (!Number.isFinite(sh) || !Number.isFinite(ch)) return false;
  // Nothing to do when the content already fits (also avoids a pointless reflow).
  if (sh <= ch) return false;
  el.scrollTop = sh;
  return true;
}

/**
 * Scroll `container` just enough to reveal `child`, and nothing else.
 *
 * Same reasoning as `scrollToEnd`: `scrollIntoView` walks up and scrolls every
 * scrollable ancestor, so a dropdown opened low on the page would yank the page.
 * Uses rects, so it does not depend on `offsetParent`.
 */
function keepVisible(container, child) {
  if (!container || !child || !container.getBoundingClientRect) return false;
  const c = container.getBoundingClientRect();
  const b = child.getBoundingClientRect();
  if (b.top < c.top) {
    container.scrollTop -= c.top - b.top;
    return true;
  }
  if (b.bottom > c.bottom) {
    container.scrollTop += b.bottom - c.bottom;
    return true;
  }
  return false;
}

/* ------------------------------ toasts ------------------------------ */
/* Feedback used to live in one dim line under a form, which is easy to miss.
   Contract: docs/DASHBOARD-UI.md §2. */
function toast(message, kind, ms) {
  let box = $("toasts");
  if (!box) {
    box = document.createElement("div");
    box.id = "toasts";
    box.className = "toasts";
    box.setAttribute("aria-live", "polite");
    document.body.appendChild(box);
  }
  const el = document.createElement("div");
  el.className = `toast ${kind || "info"}`;
  el.innerHTML = `<span class="toast-msg">${esc(message)}</span>`;
  box.appendChild(el);
  const kill = () => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 250);
  };
  el.onclick = kill;
  setTimeout(kill, ms || 3800);
  return el;
}

/* ---------------------------- confirm dialog ---------------------------- */
/** Promise<boolean>; falls back to window.confirm when <dialog> is absent. */
function confirmDialog(opts) {
  const o = opts || {};
  if (typeof document.createElement("dialog").showModal !== "function") {
    return Promise.resolve(window.confirm(`${o.title || "Are you sure?"}\n\n${o.body || ""}`));
  }
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "modal";
    dlg.innerHTML = `
      <h3>${esc(o.title || "Are you sure?")}</h3>
      <p>${esc(o.body || "")}</p>
      <div class="modal-actions">
        <button type="button" class="ghost" data-act="cancel">${esc(o.cancel || "Cancel")}</button>
        <button type="button" class="danger" data-act="ok">${esc(o.confirm || "Confirm")}</button>
      </div>`;
    document.body.appendChild(dlg);
    const done = (v) => { dlg.close(); dlg.remove(); resolve(v); };
    // The DOM lib types `querySelector` as Element, which has no `onclick`;
    // these are buttons we just created, so narrow explicitly.
    /** @type {HTMLButtonElement | null} */ (dlg.querySelector('[data-act="ok"]')).onclick = () => done(true);
    /** @type {HTMLButtonElement | null} */ (dlg.querySelector('[data-act="cancel"]')).onclick = () => done(false);
    dlg.oncancel = (e) => { e.preventDefault(); done(false); };
    dlg.showModal();
  });
}

/* --------------------------- view preferences --------------------------- */
/* Keeps the user's view settings across reloads (docs §6). Never throws:
   private mode / disabled storage must degrade silently. */
function getPref(key, fallback) {
  try {
    const raw = localStorage.getItem(`dash.${key}`);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function setPref(key, value) {
  try {
    localStorage.setItem(`dash.${key}`, JSON.stringify(value));
  } catch {
    /* storage unavailable — view prefs are a nice-to-have */
  }
}

/* --------------------- combobox (searchable select) --------------------- */
/* First-principles fix for the Provider/Model pickers: choosing one item out
   of ~1900 is a *search* task, not a *scroll* task. Keyboard-complete and
   ARIA-correct; see docs/DASHBOARD-UI.md §3 for the full behaviour contract. */
let cbxSeq = 0;

function defaultCbxSearch(o, q) {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return String(o.id).toLowerCase().includes(needle) ||
    String(o.label || "").toLowerCase().includes(needle) ||
    String(o.search || "").toLowerCase().includes(needle);
}

function cbxOptionHtml(o) {
  const label = o.html !== undefined
    ? o.html
    : `<span class="cbx-name">${esc(o.label === undefined ? o.id : o.label)}</span>`;
  const sub = o.sub ? `<div class="cbx-sub">${o.sub}</div>` : "";
  return `${label}${sub}`;
}

/**
 * Turns `root` into a combobox. Returns { refresh, close, value }.
 * opts: { options, value, onChange, placeholder, search, groups, empty,
 *         render, allowEmpty, className, disabled }
 *
 * `disabled` is a predicate: when it says yes the picker is visibly inert and
 * cannot be opened. It exists because a picker whose data depends on something
 * the user has not provided yet (a key) must not look like it is waiting for
 * a click that will never work.
 */
function combobox(root, opts) {
  const o = opts || {};
  const search = o.search || defaultCbxSearch;
  const groups = o.groups || null;
  // Optional ordering. Grouping only reads as grouping when members are
  // contiguous, so callers that group should also sort (stable sort keeps the
  // natural order inside each group).
  const sort = o.sort || null;
  const emptyText = o.empty || "No matches";

  root.classList.add("cbx");
  if (o.className) root.classList.add(o.className);
  root.innerHTML = "";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cbx-btn";
  btn.setAttribute("role", "combobox");
  btn.setAttribute("aria-expanded", "false");
  btn.setAttribute("aria-haspopup", "listbox");
  const labelEl = document.createElement("span");
  labelEl.className = "cbx-label";
  const caret = document.createElement("span");
  caret.className = "cbx-caret";
  caret.setAttribute("aria-hidden", "true");
  caret.textContent = "▾";
  btn.append(labelEl, caret);

  const pop = document.createElement("div");
  pop.className = "cbx-pop";
  pop.hidden = true;

  const input = document.createElement("input");
  input.type = "search";
  input.className = "cbx-input";
  input.placeholder = o.placeholder || "Search…";
  input.setAttribute("aria-label", o.placeholder || "Search");

  const list = document.createElement("div");
  list.className = "cbx-list";
  list.setAttribute("role", "listbox");
  list.id = `cbx-list-${++cbxSeq}`;
  input.setAttribute("aria-controls", list.id);

  const noMatch = document.createElement("div");
  noMatch.className = "cbx-empty";
  noMatch.hidden = true;

  pop.append(input, list, noMatch);
  root.append(btn, pop);

  /** Currently displayed options (flat, i.e. without group headers). */
  let flat = [];
  let active = -1;

  function currentLabel() {
    const id = o.value();
    const all = o.options() || [];
    const hit = all.find((x) => x.id === id);
    if (hit) {
      const text = hit.label === undefined ? hit.id : hit.label;
      return { text, ready: hit.ready === true };
    }
    // No selection yet: show a short prompt, not the long search placeholder.
    return { text: id || o.emptyLabel || "Select…", ready: false };
  }

  /** Is this picker inert right now? */
  function isDisabled() {
    return typeof o.disabled === "function" ? !!o.disabled() : false;
  }

  function paintTrigger() {
    const cur = currentLabel();
    labelEl.innerHTML = `${esc(cur.text)}${cur.ready ? ' <span class="badge ok">ready</span>' : ""}`;
    labelEl.classList.toggle("placeholder", !o.value());
    const off = isDisabled();
    btn.disabled = off;
    root.classList.toggle("disabled", off);
    // A disabled picker must not keep an open popup around.
    if (off && !pop.hidden) close();
  }

  function paintList() {
    const q = input.value;
    const filtered = (o.options() || []).filter((x) => search(x, q));
    const opts2 = sort ? filtered.slice().sort(sort) : filtered;
    flat = opts2;
    active = -1;
    noMatch.hidden = opts2.length > 0;
    noMatch.textContent = emptyText;

    const html = [];
    let lastGroup = null;
    opts2.forEach((item, i) => {
      const g = groups ? groups(item) : null;
      if (g && g !== lastGroup) {
        html.push(`<div class="cbx-group">${esc(g)}</div>`);
        lastGroup = g;
      } else if (!g) {
        lastGroup = null;
      }
      const selected = item.id === o.value();
      html.push(
        `<div class="cbx-opt${selected ? " sel" : ""}" role="option" id="${list.id}-${i}" ` +
        `aria-selected="${selected ? "true" : "false"}" data-i="${i}">${cbxOptionHtml(item)}</div>`,
      );
    });
    list.innerHTML = html.join("");
    for (const el of list.querySelectorAll(".cbx-opt")) {
      el.addEventListener("mousedown", (ev) => {
        // mousedown (not click) so the choice wins over the input's blur.
        ev.preventDefault();
        pick(Number(el.getAttribute("data-i")));
      });
    }
  }

  function setActive(i) {
    const nodes = list.querySelectorAll(".cbx-opt");
    if (!nodes.length) return;
    active = Math.max(0, Math.min(i, nodes.length - 1));
    nodes.forEach((n, idx) => n.classList.toggle("active", idx === active));
    const node = nodes[active];
    if (node) {
      // Mirror on both: the button carries role=combobox, but focus is inside
      // the search input while open, and AT reads the focused element.
      input.setAttribute("aria-activedescendant", node.id);
      btn.setAttribute("aria-activedescendant", node.id);
      keepVisible(list, node);
    }
  }

  function pick(i) {
    const item = flat[i];
    if (!item) return;
    const changed = item.id !== o.value();
    o.onChange && o.onChange(item.id, item);
    paintTrigger();
    close();
    if (changed) refresh();
  }

  function onDocDown(ev) {
    if (!root.contains(ev.target)) close();
  }

  function open() {
    if (isDisabled()) return;
    if (!pop.hidden) return;
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    root.classList.add("open");
    input.value = "";
    paintList();
    input.focus();
    const sel = flat.findIndex((x) => x.id === o.value());
    setActive(sel >= 0 ? sel : 0);
    document.addEventListener("mousedown", onDocDown, true);
  }

  function close() {
    if (pop.hidden) return;
    pop.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    root.classList.remove("open");
    document.removeEventListener("mousedown", onDocDown, true);
  }

  btn.onclick = () => (pop.hidden ? open() : close());
  input.oninput = () => {
    paintList();
    setActive(0);
  };
  input.onkeydown = (ev) => {
    if (ev.key === "ArrowDown") { ev.preventDefault(); setActive(active + 1); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); setActive(active - 1); }
    else if (ev.key === "Home") { ev.preventDefault(); setActive(0); }
    else if (ev.key === "End") { ev.preventDefault(); setActive(flat.length - 1); }
    else if (ev.key === "Enter") { ev.preventDefault(); if (active >= 0) pick(active); }
    else if (ev.key === "Escape") { ev.preventDefault(); close(); btn.focus(); }
    else if (ev.key === "Tab") { close(); }
  };
  btn.onkeydown = (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      open();
    }
  };

  function refresh() {
    paintTrigger();
    if (!pop.hidden) paintList();
  }

  paintTrigger();
  return { refresh, close, open, el: root };
}

/* -------------------------- segmented control -------------------------- */
/** Radio-style group; opts: { options:[{id,label,hint}], value:()=>id, onChange } */
function segmented(root, opts) {
  const o = opts || {};
  root.classList.add("seg");
  root.setAttribute("role", "radiogroup");
  function paint() {
    const cur = o.value();
    root.innerHTML = (o.options || []).map((it) => `
      <button type="button" role="radio" aria-checked="${it.id === cur ? "true" : "false"}"
        class="seg-item${it.id === cur ? " active" : ""}" data-id="${esc(it.id)}"
        title="${esc(it.hint || "")}">${esc(it.label)}</button>`).join("");
    for (const b of root.querySelectorAll(".seg-item")) {
      b.onclick = () => { o.onChange && o.onChange(b.getAttribute("data-id")); paint(); };
    }
  }
  paint();
  return { refresh: paint };
}

/* --------------------------- WS client --------------------------- */
/** Connect to the dashboard WS with auto-reconnect; handlers are optional. */
function connectWs(handlers) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  let ws = null;
  let closed = false;
  let attempts = 0;
  let everOpen = false;
  /** 收到的最后一帧数据（墙钟 ms）；null = 还没收到过。 */
  let lastFrameAt = null;

  const setLink = (text, cls) => {
    if (handlers.onLink) handlers.onLink(text, cls);
  };

  function open() {
    if (closed) return;
    ws = new WebSocket(`${proto}://${location.host}`);
    ws.onopen = () => {
      attempts = 0;
      everOpen = true;
      setLink("live", "ok");
    };
    ws.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      // 数据新鲜度（2026-09-25 用户："Fleet Detail 不会自动更新"）：连接是"活的"，
      // 数据却可能早就停了 —— 页面必须能区分这两者，否则用户无法判断
      // "数字没变"还是"根本没在更新"。`lastFrameAt` 是**收到的最后一帧**的时间。
      if (msg.type === "snapshot" || msg.type === "event" || msg.type === "telemetry" || msg.type === "step" || msg.type === "run") {
        lastFrameAt = Date.now();
        if (handlers.onFrame) handlers.onFrame(lastFrameAt);
      }
      switch (msg.type) {
        case "snapshot": handlers.onSnapshot && handlers.onSnapshot(msg.data); break;
        case "event": handlers.onEvent && handlers.onEvent(msg.data); break;
        case "telemetry": handlers.onTelemetry && handlers.onTelemetry(msg.data); break;
        case "step": handlers.onStep && handlers.onStep(msg.data); break;
        case "checkpoint": handlers.onCheckpoint && handlers.onCheckpoint(msg.data); break;
        case "run": handlers.onRun && handlers.onRun(msg.data); break;
        case "stage": handlers.onStage && handlers.onStage(msg.data); break;
        case "stageImage": handlers.onStageImage && handlers.onStageImage(msg.data); break;
      }
    };
    ws.onclose = () => {
      if (closed) return;
      attempts++;
      setLink(everOpen ? `reconnecting… (${attempts})` : "waiting for server…", "bad");
      setTimeout(open, Math.min(1000 + attempts * 500, 5000));
    };
    ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }
  open();
  return {
    close() { closed = true; try { ws && ws.close(); } catch { /* ignore */ } },
    /** 收到的最后一帧数据的时间；null = 还没收到过（"不知道"不是"0"）。 */
    lastFrameAt: () => lastFrameAt,
  };
}

/* --------------------------- chrome / nav --------------------------- */
/**
 * 页头品牌块：标题 + 导航，**一处生成**。
 *
 * 为什么必须集中（2026-09-25 真实缺陷）：四个页面各手写了一份页头，evolution 那份
 * 把 `<nav>` 写成 `.brand` 的**兄弟**——而 `header` 是 `justify-content: space-between`，
 * 于是导航被推到最右边，与其他页面不一致。这不是"样式没调好"，是**同一结构有 4 份副本**。
 * 现在页面只声明 `<div class="brand" data-brand="live"></div>`，内容由本函数填充；
 * `test/unit/web-assets.test.ts` 会守住"没有页面再手写 h1/nav"，防止副本重新长出来。
 */
function renderChrome() {
  const el = document.querySelector("[data-brand]");
  if (!el) return;
  // Idempotent: the History page carries two Alpine roots (the runs and the
  // memory section), and both call this. Rendering twice would rewrite the
  // same header with the same content - harmless, but wasteful.
  if (el.getAttribute("data-chrome") === "1") return;
  el.setAttribute("data-chrome", "1");
  const page = el.getAttribute("data-brand") || "";
  const active = { live: "/", compare: "/compare", configure: "/configure", sessions: "/sessions" }[page];
  // The four questions (CoDesign §4): Run / Compare / History / Configure.
  // The brand label follows the nav label, so the page says the same word as
  // the tab that leads to it.
  // The 404 page has no nav entry (it is not a page of its own) ⇒ its label
  // names the state, not the URL.
  const label = { live: "Run", compare: "Compare", configure: "Configure", sessions: "History", "404": "not found" }[page] || page;
  // 注意：原先 evolution 页的 `.brand` 里有个 `#app-version` 元素，而
  // `window.APP_VERSION` **从来没有任何地方赋值** —— 那段是死代码（版本永远不显示）。
  // 统一页头时删掉，而不是把它复制到另外三页。
  // The active tab already names the page (with its underline); repeating the
  // name right after the brand read "openttd-agent Run [Run] Compare ..." on
  // every page. Only the 404 page keeps a suffix (it has no tab of its own).
  el.innerHTML =
    (page === "404"
      ? `<h1>openttd-agent <span class="dim">${esc(label)}</span></h1>`
      : `<h1>openttd-agent</h1>`) + renderNav(active);
  renderLangSwitch(el.parentElement || el);
  syncHeaderHeight();
}

/**
 * The sticky header's height, published as `--header-h`.
 *
 * 为什么需要：分节标题（.group）要**吸在顶栏下面**（P3-1）⇒ 它必须知道顶栏有多高。
 * 而顶栏高度是**内容决定的**（窄屏时 runbar 会换行）⇒ 写死一个像素值会在某个
 * 宽度下错位（标题被顶栏盖住，或者留一道缝）。
 *
 * 变化时重算：窗口改宽、runbar 的数字变长（局数变了）都会改高度 ⇒ 监听
 * ResizeObserver；没有它就退化成只在首屏算一次（错位一次）。
 */
function syncHeaderHeight() {
  const header = document.querySelector("header");
  if (!header) return;
  const apply = () => {
    const h = Math.round(header.getBoundingClientRect().height);
    if (h > 0) document.documentElement.style.setProperty("--header-h", h + "px");
  };
  apply();
  if (typeof ResizeObserver === "undefined") {
    window.addEventListener("resize", apply);
    return;
  }
  const ro = new ResizeObserver(apply);
  ro.observe(header);
}

/**
 * 语言切换（EN / 中文）——**一处生成**（页头的最后一个元素）。
 *
 * 为什么在 JS 里而不是每个页面写一遍：页头本来就是一处生成的（renderChrome），
 * 切换器跟着它走 ⇒ 四页不会长出四份副本。
 */
function renderLangSwitch(header) {
  if (!header || header.querySelector(".lang-switch")) return;
  const current = window.I18n ? window.I18n.locale() : "en";
  const wrap = document.createElement("div");
  wrap.className = "lang-switch";
  wrap.setAttribute("role", "group");
  wrap.setAttribute("aria-label", "Language");
  wrap.innerHTML = ["en", "zh"]
    .map(
      (l) =>
        `<button type="button" class="lang-btn${l === current ? " active" : ""}" data-locale="${l}"` +
        ` aria-pressed="${l === current ? "true" : "false"}" data-i18n-keep>` +
        `${l === "zh" ? "中文" : "EN"}</button>`,
    )
    .join("");
  wrap.addEventListener("click", (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest("[data-locale]") : null;
    if (!btn || !window.I18n) return;
    window.I18n.setLocale(btn.getAttribute("data-locale"));
  });
  header.appendChild(wrap);
  if (window.I18n) {
    window.I18n.onChange((locale) => {
      for (const btn of wrap.querySelectorAll("[data-locale]")) {
        const on = btn.getAttribute("data-locale") === locale;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      }
    });
  }
}

function renderNav(active) {
  const items = [
    ["/", "Run"],
    ["/compare", "Compare"],
    ["/sessions", "History"],
    ["/configure", "Configure"],
  ];
  return `<nav class="nav">${items
    .map(([href, label]) =>
      `<a href="${href}" class="${href === active ? "active" : ""}">${esc(label)}</a>`)
    .join("")}</nav>`;
}

/* --------------------------- KPI tile --------------------------- */
/**
 * One headline number with optional delta chip and sparkline.
 * kpi({label, value, delta, deltaFmt, positiveIsGood, spark, color, hint, href})
 */
function kpi(k) {
  const sparkId = k.spark && k.spark.length > 1 ? `sp-${Math.random().toString(36).slice(2, 9)}` : null;
  const chip = k.delta !== undefined && Number.isFinite(Number(k.delta))
    ? deltaChip(k.delta, k.deltaFmt, k.positiveIsGood) : "";
  return `<div class="kpi${k.href ? " clickable" : ""}"${k.href ? ` data-href="${esc(k.href)}"` : ""}>
    <div class="kpi-k">${esc(k.label)}</div>
    <div class="kpi-v">${k.value}</div>
    ${chip || k.hint ? `<div class="kpi-hint">${chip}${k.hint ? esc(k.hint) : ""}</div>` : ""}
    ${sparkId ? `<canvas class="kpi-spark" id="${sparkId}" height="26"></canvas>` : ""}
  </div>`;
}

/**
 * Draw the sparkline of each `.kpi` tile that carries one.
 * `perTile` is aligned to the tile order; entries may be null (no spark).
 */
function paintSparks(root, perTile) {
  const tiles = root.querySelectorAll(".kpi");
  tiles.forEach((tile, i) => {
    const spec = (perTile || [])[i];
    const cv = tile.querySelector(".kpi-spark");
    if (!cv || !spec || !spec.data || spec.data.length < 2) return;
    window.Charts.sparkline(cv, spec.data, { color: spec.color || PALETTE[0] });
  });
}

/* --------------------------- chart palette --------------------------- */
/* Mirrors --c1..--c8 in style.css so legends/tables match the chart series. */
const PALETTE = ["#ffb347", "#5fb3ff", "#7bc96f", "#c3a6ff", "#e06c75", "#e5c07b", "#56d4dd", "#f28fad"];

/** Stable per-index series color (negative/NaN-safe). */
function pickColor(i) {
  return PALETTE[Math.abs(Number(i) || 0) % PALETTE.length];
}

/* Expose to page scripts (no modules => no build concerns). */
/**
 * Make an Alpine component redraw itself when the language changes.
 *
 * Why it is needed: `x-text` is evaluated **when the element renders**, and the
 * language switch happens **later** ⇒ the value it wrote is stale ⇒ the page
 * keeps the old language. The i18n runtime can fix that for ordinary text (it
 * walks the DOM), but **not** for the server's terms (the outcome classes, the
 * knob options): those are looked up **by id**, and the DOM only holds the
 * rendered text.
 *
 * The counter has to be read **inside** the computed properties that show a
 * term, so that reading them again (which Alpine does when the counter
 * changes) re-runs the whole chain.
 *
 * Call it from the component's `init()` with `this` (the reactive proxy) —
 * mutating a plain object would not trigger a redraw.
 */
function bindLocale(component) {
  component.localeTick = 0;
  if (!window.I18n || typeof window.I18n.onChange !== "function") return;
  window.I18n.onChange(() => {
    component.localeTick += 1;
  });
}

/**
 * The **shared locale counter** (2026-12-05, D-class audit).
 *
 * Why it exists: Alpine re-runs an expression only when a **reactive
 * dependency** it read changes. The locale used to be a dependency only where a
 * getter happened to read `this.localeTick` - so a getter that forgot it
 * **froze in the language of the first paint** (measured on hardware: the
 * Chinese interface showed `provider_failed` and English reason prose, because
 * those expressions were computed while the locale was still English).
 *
 * Why it is shared: fixing that by adding `void this.localeTick` to every
 * getter is a rule nobody can enforce - the next getter forgets it and the
 * leak comes back. Instead the **lookup itself** depends on the locale:
 * `term()` reads this counter, so *any* expression that shows a localized
 * value re-runs when the language changes, with no per-getter bookkeeping.
 *
 * Why it must be an **Alpine reactive** object: a plain object would not
 * trigger a redraw (the whole point is the redraw).
 */
let localeCounter = null;

/** The reactive counter (created on first use: Alpine may not be loaded yet). */
function localeCounterRef() {
  if (localeCounter === null) {
    const alpine = typeof window !== "undefined" ? window.Alpine : null;
    localeCounter =
      alpine && typeof alpine.reactive === "function" ? alpine.reactive({ v: 0 }) : { v: 0 };
  }
  return localeCounter;
}

/** Bump the counter: every expression that showed a localized value re-runs. */
function bumpLocale() {
  const counter = localeCounterRef();
  counter.v += 1;
}

/**
 * Translate a **server-owned term** by id (B5: the server keeps one canonical
 * wording; the front end localises by id and falls back to that wording).
 *
 * Why it lives here and not in every view: the lookup must be the **same**
 * everywhere (a second implementation is a second list of ids).
 *
 * Why it reads the locale counter: that read is what makes the caller
 * **reactive to the language** (see `localeCounterRef`).
 */
function term(id, fallback) {
  // Read the counter ⇒ Alpine re-runs this expression when the language changes.
  void localeCounterRef().v;
  return window.I18n && typeof window.I18n.term === "function" ? window.I18n.term(id, fallback) : fallback;
}

/** The unit of a paired metric, by the metric's id (see PAIRED_METRICS). */
function termUnit(metricId, fallback) {
  return term(`metric.${metricId}.unit`, fallback);
}

/**
 * A **named exclusion** shown to the reader (2026-12-05, D-class audit).
 *
 * The server sends `{id, text}` (a closed set of ids); the page owns no
 * vocabulary of its own ⇒ it localizes by id and falls back to the server's
 * wording. A legacy row may still carry the plain sentence.
 */
function exclusionText(excluded) {
  // `null` means **not excluded** and must stay `null`: the pages test it to
  // decide whether a run is comparable (a reason is always a string).
  if (excluded === null || excluded === undefined) return null;
  if (typeof excluded === "string") return excluded;
  const id = String(excluded.id || "");
  return term(`exclusion.${id}`, String(excluded.text || id));
}

/** The four states a reading can be in (the server's closed set). */
const VERDICT_STATES = ["measured", "not_measured", "failed", "excluded"];
/**
 * The English wording of the four states.
 *
 * Why: the fallback of `term(id, fallback)` is what the **English** interface
 * shows, and the raw id ("not_measured") is not English - it is a code.
 * The ids stay the join key; this is only the default-language rendering.
 */
const VERDICT_STATE_WORDS = {
  measured: "measured",
  not_measured: "not measured",
  failed: "failed",
  excluded: "excluded",
};

/**
 * The **one** verdict card (D165–D167).
 *
 * The server owns the rule and the numbers (`src/evolution/verdict.ts`): it
 * hands over an id, a state and the readings. The page **only** formats them:
 *
 *   - the verdict's word comes from the **id** (a locale entry) — never from
 *     the server's English sentence, because that sentence has numbers inside
 *     and therefore cannot be translated (D166: it leaked into the Chinese
 *     interface and nobody noticed);
 *   - the **four states** get **four different forms** (measured / not
 *     measured / failed / excluded) ⇒ a reader can tell "measured 0" from
 *     "not measured" (D60's visual form);
 *   - the reasons are localized **by id** too, and each keeps the server's
 *     wording as the fallback.
 *
 * The numbers are returned **unchanged**: the page formats them with the unit
 * the server gave (the card does not re-scale a reading).
 *
 * Why it is a **projection**, not an Alpine component: Alpine 3.17 does **not**
 * put an element's attributes into a registered provider's scope (实测：`:card`
 * 只落在 DOM 属性上，作用域里没有 ⇒ 卡片永远不渲染）⇒ 与其和框架的道具机制
 * 较劲，不如让**页面组件**先投影好，模板直接照抄（逻辑仍然只有这一份）。
 */
/** The reading of a card, formatted (null = not measured — never 0). */
function verdictValueText(card) {
  if (!card || card.value === null || card.value === undefined) return "—";
  const abs = Math.abs(card.value);
  const body = abs >= 1000 ? fmtInt(Math.round(abs)) : String(Number(abs.toFixed(2)));
  return `${card.value >= 0 ? "+" : "\u2212"}${body}`;
}

/** The interval of a card, formatted (null = the rule produces none). */
function verdictCiText(card) {
  if (!card || !card.ci) return "—";
  const fmt = (n) => (Math.abs(n) >= 1000 ? fmtInt(Math.round(n)) : String(Number(n.toFixed(2))));
  return `[${fmt(card.ci[0])}, ${fmt(card.ci[1])}]`;
}

/**
 * How much more is needed, as a line (null = unknown ⇒ **no line at all**).
 *
 * Why "no line" and not "unknown": a line that says "unknown" next to a verdict
 * looks like a missing reading; the rule's own wording ("the required n is
 * unknown because…") belongs to the server, not to a badge.
 */
function verdictNeedText(card) {
  if (!card || typeof card.requiredN !== "number" || !isFinite(card.requiredN)) return "";
  const effect = card.declaredEffect === null || card.declaredEffect === undefined
    ? 20
    : Math.round(card.declaredEffect * 100);
  // The **unit** is the server's (pairs vs runs) ⇒ 页面不自己决定。
  const unit = card.requiredUnit === "runs"
    ? term("verdictUnit.runs", "run(s)")
    : term("verdictUnit.pairs", "pair(s)");
  // The sentence is a **template with placeholders** ⇒ the whole line is one
  // locale entry ⇒ it can be translated (D166: a composed string never matches
  // a locale entry, so it stayed English).
  const tpl = term("verdict.need", "{0} {1} needed for +{2}%");
  return tpl.replace("{0}", fmtInt(card.requiredN)).replace("{1}", unit).replace("{2}", String(effect));
}

/**
 * The **next step** as a line (empty when there is nothing to do).
 *
 * Why it is a projection and not a getter on the page: "how many more pairs"
 * and "which arm is short" are the **server's** rules (power arithmetic and
 * assignment) ⇒ the page must not recompute them (D104/D166). The server
 * sends an id + numbers; this function only turns them into a sentence.
 *
 * Why every sentence is a **template with placeholders**: a composed string
 * never matches a locale entry ⇒ it stays English forever (D166).
 */
function nextStepText(step) {
  if (!step || typeof step !== "object") return "";
  const id = typeof step.id === "string" ? step.id : "";
  if (!id) return "";
  const count = typeof step.count === "number" && isFinite(step.count) ? step.count : null;
  const unit = step.unit === "runs" ? term("verdictUnit.runs", "run(s)") : term("verdictUnit.pairs", "pair(s)");
  const arm = step.arm === "treatment"
    ? term("arm.treatment", "with-memory arm")
    : step.arm === "control"
      ? term("arm.control", "control arm")
      : "";
  const seeds = Array.isArray(step.seeds) ? step.seeds : [];
  const seedText = seeds.length
    ? seeds
        .map((s) => term("nextStep.seeds", "seed {0}").replace("{0}", String(s)))
        .join(term("nextStep.seedsJoin", ", "))
    : "";
  let text = "";
  switch (id) {
    case "collect_pairs":
      text = term("nextStep.collect_pairs", "collect {0} {1} more.").replace("{0}", fmtInt(count ?? 0)).replace("{1}", unit);
      break;
    case "collect_arm_runs":
      // The arm word **already names the arm** ("干预臂" / "with-memory arm")
      // ⇒ the template must not append another "臂" / "arm" (it would read
      // "干预臂臂" / "with-memory arm arm").
      text = term("nextStep.collect_arm_runs", "run {1} more {2} on the {0}.")
        .replace("{0}", arm)
        .replace("{1}", fmtInt(count ?? 0))
        .replace("{2}", unit);
      break;
    case "collect_runs":
      text = term("nextStep.collect_runs", "run {0} {1} more.").replace("{0}", fmtInt(count ?? 0)).replace("{1}", unit);
      break;
    case "retry_excluded":
      text = term("nextStep.retry_excluded", "retry the {0} {1} the provider's quota cut off ({2}) - they are missing samples, not bad ones.")
        .replace("{0}", fmtInt(count ?? 0))
        .replace("{1}", unit)
        .replace("{2}", seedText);
      break;
    case "resolve_confound":
      text = term("nextStep.resolve_confound", "the arms are not comparable - fix that first; more runs will not help.");
      break;
    case "design_cannot_decide":
      text = term("nextStep.design_cannot_decide", "this axis's pre-registered cap decides it - more runs will not change the answer.");
      break;
    default:
      return "";
  }
  // "And after the retries, how many pairs are still missing?" — a second
  // fact, so a second template (one sentence cannot carry both counts).
  const thenPairs = typeof step.thenPairs === "number" && isFinite(step.thenPairs) ? step.thenPairs : null;
  if (thenPairs !== null && thenPairs > 0) {
    text += " " + term("nextStep.thenPairs", "after that, {0} {1} are still missing.")
      .replace("{0}", fmtInt(thenPairs))
      .replace("{1}", term("verdictUnit.pairs", "pair(s)"));
  }
  return text;
}

function verdictCard(card) {
  if (!card || typeof card !== "object") return null;
  const id = typeof card.id === "string" ? card.id : "";
  const state = VERDICT_STATES.indexOf(card.state) >= 0 ? card.state : "not_measured";
  const measure = card.measure && typeof card.measure === "object"
    ? {
        id: String(card.measure.id || ""),
        label: String(card.measure.label || ""),
        unit: String(card.measure.unit || ""),
      }
    : null;
  const reasons = (Array.isArray(card.reasons) ? card.reasons : []).map((r) => ({
    id: String((r && r.id) || ""),
    text: term(`verdictReason.${(r && r.id) || ""}`, (r && r.text) || ""),
    count: r && typeof r.count === "number" && isFinite(r.count) ? r.count : null,
  }));
  return {
    id,
    /** The verdict as a word — the locale's, or the server's sentence. */
    word: term(`verdict.${id}`, card.text || id),
    /** The server's own sentence (shown as the explanation under the word). */
    text: typeof card.text === "string" ? card.text : "",
    state,
    /** The state's word (a badge) — "not measured" is not "measured 0". */
    stateWord: term(`verdictState.${state}`, VERDICT_STATE_WORDS[state] || state),
    /** The CSS tone that makes the four states look different. */
    tone: state === "measured" ? "" : state === "failed" ? "bad" : state === "excluded" ? "warn" : "dim",
    measure,
    value: typeof card.value === "number" && isFinite(card.value) ? card.value : null,
    ci: Array.isArray(card.ci) ? [Number(card.ci[0]), Number(card.ci[1])] : null,
    requiredN: typeof card.requiredN === "number" && isFinite(card.requiredN) ? card.requiredN : null,
    requiredUnit: card.requiredUnit === "runs" || card.requiredUnit === "pairs" ? card.requiredUnit : null,
    declaredEffect:
      typeof card.declaredEffect === "number" && isFinite(card.declaredEffect) ? card.declaredEffect : null,
    reasons,
  };
}

/**
 * The bar's geometry — the **one** description every bar on this dashboard uses.
 *
 * 职责: 把「一个数 + 一把尺子」变成条形要用的描述子，并把三条视觉规则
 *   （缺读数没有条 / 真实零是空轨道 / 跨零的量分两侧）**只写一遍**。
 *
 * 为什么放在这里（2026-12-11 全面审计）：条的几何此前在**三处**各写了一遍
 *   （`live-view.js` 的五组、`evolution-view.js`、`compare-view.js`）⇒
 *   「缺读数没有条」这条规则每处都自己写 ⇒ 将来改一条要改三处 ⇒ 必然漂移。
 *   ⇒ 现在：**尺子**与**文案**仍归各页（它们是各页的事实），
 *   **怎么把数变成条**归这里（它是一条规则，不是一页的事实）。
 *
 * 三条规则为什么重要（它们是「读者会不会误读数字」的分界）：
 *   ① **缺读数没有条** —— 没测到的东西画成 0 长的条 ⇒ 读者读成「真的是 0」；
 *   ② **真实零是空轨道** —— CSS 的 `min-width` 最小点必须关掉，否则 2px 的
 *      绿点会让读者以为「运了一点」（2026-12-09 真机截图）；
 *   ③ **跨零的量分两侧** —— 亏损向左、盈利向右 ⇒ 一根条就能看出正负。
 */

/**
 * One bar's description, or null when the reading was not measured.
 *
 * `max` is the scale of this column (its own largest reading). A negative
 * reading keeps its length in absolute value and carries its sign separately,
 * so the signed view can put it on the left of the zero line.
 */
/**
 * 一个点不是趋势：少于两个可比的点，图上就看不出方向。
 *
 * 为什么要它：读者会把单个点读成「在涨 / 在跌」⇒ 那是编造的趋势。
 * 训练图与跨局图各画各的线 ⇒ 规则只写一份（否则两处会漂移）。
 */
/**
 * The x-axis labels for a chart that plots **runs** (2026-12-13 audit).
 *
 * Why not the session id's tail: "d99-94f7" says nothing, so a reader cannot
 * find that run in the list - the chart's points are not addressable. The
 * **seed** is what the reader thinks in ("seed 111"), so that is the label.
 *
 * When one seed appears more than once (a control and a treatment run on the
 * same map), the second and later get an ordinal ("111·2") so no two points
 * share a label. A row without a seed keeps the id's tail - a missing record
 * stays missing, it does not become a zero.
 *
 * One implementation for every chart that plots runs (the training chart and
 * the across-games charts): two copies of "how do I name a run" would drift.
 */
function runLabels(rows) {
  const counts = new Map();
  return (Array.isArray(rows) ? rows : []).map((r) => {
    const seed =
      r && r.seed !== undefined && r.seed !== null && Number.isFinite(Number(r.seed))
        ? Number(r.seed)
        : null;
    if (seed === null) return String((r && (r.id !== undefined ? r.id : r.key)) || "").slice(-8);
    const n = (counts.get(seed) || 0) + 1;
    counts.set(seed, n);
    return n === 1 ? String(seed) : `${seed}·${n}`;
  });
}

function tooFewToTrend(count) {
  const n = Number(count);
  if (!Number.isFinite(n)) return true; // 读不到点数 ⇒ 不装作有趋势
  return n < 2;
}

function barDescriptor(value, max) {
	if (value === null || value === undefined) return null;
	const n = Number(value);
	if (!Number.isFinite(n)) return null;
	const scale = Number(max);
	const denom = Number.isFinite(scale) && scale > 0 ? scale : 0;
	return {
		value: n,
		ratio: denom > 0 ? Math.abs(n) / denom : 0,
		sign: n < 0 ? -1 : 1,
		nonZero: n !== 0,
	};
}

/** The bar's width in percent (not signed). A missing bar has no width. */
function barWidth(bar) {
	return bar ? bar.ratio * 100 : 0;
}

/**
 * The width of one side of a signed bar: the positive side grows right, the
 * negative side grows left, and each takes half of the track.
 */
function barSignedWidth(bar, side) {
	if (!bar) return 0;
	if (bar.sign !== side) return 0;
	return bar.ratio * 50;
}

/**
 * The fill class: a missing reading paints no bar, a real zero paints an
 * empty track (the CSS minimum-width dot is switched off), anything else is
 * solid.
 */
function barFillClass(bar) {
	if (!bar) return "bar-fill";
	return bar.nonZero ? "bar-fill" : "bar-fill is-zero";
}

window.UI = {
  // dom
  $, esc,
  // format
  fmtInt, fmtMoney, fmtMoneyAxis, fmtTok, fmtCost, fmtCostKnown, fmtDuration, fmtAgo, fmtClock, fmtPct, fmtGameDate,
  deltaClass, deltaChip,
  // bars (one geometry for the whole dashboard)
  barDescriptor, barWidth, barSignedWidth, barFillClass,
  /**
   * 一个点不是趋势（**唯一一份实现**）。
   *
   * 为什么要有这条：一张只有一两个点的折线，读者会把那个点读成一个**方向**
   * （"在涨" / "在跌"）⇒ 那是**编造的趋势**（D61：可比局 < 2 时不可判定）。
   * ⇒ 图照画（画出来总比空白好），但必须同时告诉读者「样本不足，看不出趋势」。
   *
   * 为什么放在这里：训练图与跨局图各画各的线，若各写一遍「点数 < 2」，
   * 两处迟早会漂移（一个说 2、一个说 3）⇒ 规则只有一份。
   */
  tooFewToTrend,
  runLabels,
  // i18n
  term, termUnit, exclusionText, bindLocale, bumpLocale,
  /**
   * The language counter's **value**, as a function.
   *
   * 为什么是函数而不是 counter 对象：Alpine 的响应式依赖建立在**被读的属性**上
   * ⇒ 必须读 `.v` ⇒ 只把对象传出去（不读它的属性）**不会**建立依赖 ⇒
   * 切语言后已经算好的文案不会重算。
   */
  localeTick: () => localeCounterRef().v,
  // the one verdict card
  verdictCard, verdictValueText, verdictCiText, verdictNeedText, nextStepText, VERDICT_STATES,
  VERDICT_STATE_WORDS,
  // events
  categoryOf, categoryClass, categoryLabel, categoryCounts, eventMatches, briefOf,
  // widgets
  toast, confirmDialog, combobox, segmented, kpi, paintSparks, scrollToEnd, keepVisible,
  // prefs
  getPref, setPref,
  // charts helpers
  PALETTE, pickColor,
  /** Sum [{values:number[]}] — for chart legends. */
  utilTotals: (items) => (items || []).reduce(
    (a, it) => a + (it.values || []).reduce((x, v) => x + (Number(v) || 0), 0), 0),
  // infra
  connectWs, renderNav, renderChrome, renderLangSwitch,
};
