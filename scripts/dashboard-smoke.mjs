/**
 * Dashboard 冒烟检查（AGENTS §5.2 的唯一**自动化**落点）。
 *
 * 为什么必须存在：本仓库的前端单测脚手架（test/unit/helpers/frontend-harness.ts）
 * **明令禁止** jsdom/headless（保持零依赖，真机画面由 @live 覆盖），
 * 所以**没有任何单测会求值 Alpine 表达式**。"0 控制台错误"这类结论在单测里
 * 永远是**空真**——2026-09-19 就是这样漏掉了一个每次页面加载都抛的
 * `Alpine Expression Error: Cannot read properties of null (reading 'actions')`。
 *
 * 这个脚本用真实 Chrome（CDP）打开一个**正在运行的** dashboard，断言：
 *   ①用户可见的元素真的渲染了；②控制台**任何级别**都没有 error/warning/exception；
 *   ③**图表健康**：每个图表宿主里真的有 uPlot DOM、且尺寸在合理区间。
 *
 * ③ 是 2026-09-22 加的：图表渲染失败时页面不会明显报错——
 * `.uplot` 不存在或宿主高度塌成 120px/涨到 600px，而面板看起来还在。
 * 用户当时看到的就是"闪烁 → 载入失败 → 成功但很长"反复循环。
 *
 * 用法：
 *   OPENTTD_DATA_DIR=/tmp/dash pnpm run cli --serve --web-port 8899 &
 *   pnpm run dashboard:smoke                 # 默认 http://127.0.0.1:8899/
 *   DASHBOARD_URL=http://127.0.0.1:9000/ pnpm run dashboard:smoke
 *
 * 退出码：0 = 通过；1 = 控制台有 error/warning/exception 或面板不可见；
 *         2 = 环境问题（没有 Chrome、dashboard 没起来）——与"页面坏了"区分开，
 *         否则 CI 里会把环境失败误读成产品失败。
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 没给 `DASHBOARD_URL` 就**自己起一个** dashboard（并自己收尾）。
 *
 * 为什么（2026-09-22）：检查写得再好，如果"需要先手动起服务"它就不会被跑——
 * 而这一轮的事故恰恰是"守卫存在但我没跑"。自带服务后它就是一条命令，
 * 也就能进收尾清单/CI。
 *
 * 只起 `--serve`（**不** `POST /api/run/start`），所以不会拉起 OpenTTD、不需要游戏二进制。
 */
let spawned = null;
let spawnTmpDir = null;
async function ensureDashboard() {
  if (process.env.DASHBOARD_URL) return process.env.DASHBOARD_URL;
  const port = Number(process.env.SMOKE_PORT || 8899);
  // Refuse to check a dashboard this script did not start: a stray server on the
  // port (an earlier interrupted run, or a stub) would make the poll below pass
  // while the page under test is someone else's build - and then hang.
  const busy = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) }).then(
    () => true,
    () => false,
  );
  if (busy) {
    throw new Error(
      `port ${port} is already serving something: this script must start its own dashboard ` +
        `(kill the process on ${port}, or set SMOKE_PORT to a free port)`,
    );
  }
  spawnTmpDir = mkdtempSync(join(tmpdir(), "dashboard-smoke-"));
  seedLedger(spawnTmpDir);
  const { spawn: spawnProc } = await import("node:child_process");
  spawned = spawnProc("pnpm", ["run", "cli", "--serve", "--web-port", String(port)], {
    env: { ...process.env, OPENTTD_DATA_DIR: spawnTmpDir },
    stdio: "ignore",
    detached: true,
  });
  const url = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        console.log(`[smoke] started a dashboard for this check: ${url}`);
        return url;
      }
    } catch {
      /* still booting */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the dashboard this script started never came up on ${url}`);
}
/**
 * Give the smoke's dashboard a **ledger with rows** (2026-12-12).
 *
 * Why: the narrow-screen check is about **layout**, and layout needs content:
 * an empty ledger renders empty tables ⇒ a wide table never appears ⇒ the check
 * would pass without ever looking at the thing it is meant to protect (a wide
 * table widening the page). The rows below are synthetic - they are a **fixture
 * for the layout**, not a claim about any real run.
 *
 * The numbers are deliberately ordinary: the pages must show them as ordinary
 * readings (a missing reading is "—", never 0), and the ids are long on purpose
 * (the ledger's real ids are long too, and a short one would not stress the
 * columns that actually overflow).
 */
function seedLedger(dataDir) {
  const dir = join(dataDir, "evolution");
  mkdirSync(dir, { recursive: true });
  const rows = [];
  // **两个模型**（2026-12-15）：Compare 页的职责是「比较两个模型」⇒ 只写一个
  // 模型的话，四轴上只有一根条、计划区只能说"再选一个"⇒ 页面**最核心的那条
  // 路径**在冒烟检查里从没被走過。⇒ 合成账本给两个模型（**fixture，不是事实**）。
  for (const model of ["MiniMax-M3.1-Flash", "gpt-4o-mini"]) {
    for (const seed of [11, 33, 55]) {
      for (const arm of ["control", "treatment"]) {
      const started = 1765500000000 + seed * 1000 + (arm === "treatment" ? 500 : 0);
      rows.push({
        // The id is the ledger's identity: **unique per model** (two models'
        // runs are different sessions) ⇒ a shared id would make the reader drop
        // one model's rows as duplicates.
        id: `20261212-120000-${model}-seed${seed}-${arm === "control" ? "aaaa" : "bbbb"}`,
        seed,
        mode: "agent",
        status: "completed",
        startedAt: started,
        durationMs: 1500000,
        appVersion: "0.6.0",
        llmKind: "real",
        // **一个真实的、长的模型名**（2026-12-13）：守卫必须有内容才有效 ——
        // 短名（"smoke-fixture"）永远触发不了「模型名被裁掉」那类缺陷。
        llmModel: model,
        constructionDone: true,
        money: 94150 + seed * 100,
        income: 12000,
        netCashFlow: 40000,
        netCashFlowVerified: true,
        profitPerDay: 13.5,
        operatingProfit: 25000,
        operatingProfitPerDay: 12.7 + (arm === "treatment" ? 4.3 : 0),
        decisions: 3,
        totalTokens: 120000,
        toolCalls: 30,
        toolFailures: 2,
        lines: 4,
        vehicles: 7,
        stations: 3,
        simulatedDays: 400,
        // **读数要散开**（2026-12-13）：合成账本原来每局的交付量几乎一样 ⇒
        // 成长轴的 CV ≈ 0 ⇒ 判决卡只说「还差 1 局」⇒ 页面上**没有长句子**
        // ⇒ 「文字被挤成一行一个词」那道守卫**没有内容可看**（守卫生效）。
        // 散开的读数既让成长轴算出「这个设计判不了」（服务端的长句子），
        // 也让表格里出现长数字 ⇒ 窄屏那一关才有东西可挤。
        deliveredRun: [400, 12000, 60000, 900, 25000, 40000][rows.length] ?? 4000,
        costTotal: 1.23,
        costKnown: true,
        pair: arm === "treatment" ? `seed-${seed}` : null,
        arm: arm === "treatment" ? "treatment" : "control",
      });
    }
  }
  }
  writeFileSync(join(dir, "metrics.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}
function stopSpawned() {
  if (spawned && spawned.pid) {
    try {
      process.kill(-spawned.pid, "SIGTERM"); // 整个进程组：pnpm → tsx → node
    } catch {
      /* already gone */
    }
  }
  if (spawnTmpDir) {
    try {
      rmSync(spawnTmpDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
process.on("exit", stopSpawned);
process.on("SIGINT", () => {
  stopSpawned();
  process.exit(130);
});

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
const PORT = Number(process.env.CDP_PORT || 9333);
const URL = await ensureDashboard();

if (!CHROME) {
  console.error("SKIP: no Chrome/Chromium found. Set CHROME_PATH to run this check.");
  process.exit(2);
}
try {
  const r = await fetch(URL, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
} catch (e) {
  console.error(`SKIP: dashboard not reachable at ${URL} (${String(e)}). Start it with: pnpm run cli --serve --web-port 8899`);
  process.exit(2);
}


const chrome = spawn(CHROME, [
  `--remote-debugging-port=${PORT}`,
  "--headless=new",
  "--no-first-run",
  "--user-data-dir=/tmp/cdp-probe-profile2",
  "about:blank",
], { stdio: "ignore" });

async function targets() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === "page");
      if (page) return page;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error("chrome devtools never came up");
}

const page = await targets();
const ws = new WebSocket(page.webSocketDebuggerUrl);
const logs = [];
let id = 0;
const pending = new Map();
// Every CDP call gets a deadline. Without one, a crashed renderer (or a closed
// socket) leaves the promise pending forever: the check "hangs", which reads as
// "slow" rather than "failed" and cost two 15-minute waits to notice.
const CDP_TIMEOUT_MS = Number(process.env.SMOKE_CDP_TIMEOUT_MS || 30_000);
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const n = ++id;
    const timer = setTimeout(() => {
      pending.delete(n);
      rej(new Error(`CDP ${method} got no reply within ${CDP_TIMEOUT_MS}ms (renderer crashed or socket closed?)`));
    }, CDP_TIMEOUT_MS);
    pending.set(n, (r) => { clearTimeout(timer); res(r); });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
ws.addEventListener("close", () => {
  for (const [n, res] of pending) { pending.delete(n); res({}); }
  pending.clear();
});

ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); return; }
  if (msg.method === "Runtime.consoleAPICalled") {
    logs.push({ level: msg.params.type, text: (msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ") });
  }
  if (msg.method === "Runtime.exceptionThrown") {
    logs.push({ level: "exception", text: msg.params.exceptionDetails?.exception?.description ?? "unknown" });
  }
});
await new Promise((r) => ws.addEventListener("open", r));
await send("Runtime.enable");
await send("Page.enable");
// **关掉缓存**：这个 Chrome profile 是复用的 ⇒ 浏览器会拿**上一轮的旧文件**
// ⇒ 冒烟检查测的不是当前代码（2026-12-01 实测：i18n.js 改了，页面还在用旧的）。
await send("Network.enable");
await send("Network.setCacheDisabled", { cacheDisabled: true });
// **设备像素比必须是 2**（Retina，用户机器的真实条件）。
// 为什么（2026-09-22，四轮误报的根因）：KPI 迷你图的高度曾每帧乘一次 `devicePixelRatio`，
// dpr=1 时增益恰好为 1 → 永远稳定 → 探针每次都报"修好了"；dpr=2 时 26→52→104→…
// 几千像素。**探针不复制用户的条件，就等于没验证**（MEMORY D48/D51）。
await send("Emulation.setDeviceMetricsOverride", {
  width: 1440,
  height: 900,
  deviceScaleFactor: 2, // = Retina
  mobile: false,
});
/* ======================================================================
 * 一个页面只能开**一条** WebSocket（2026-12-08，DOM churn 的根因）
 * ----------------------------------------------------------------------
 * 现象：Live 页在真机运行中以 **8,205 次 DOM 变更/秒** churn（审计记的坏值是
 * 12.5k/s ⇒ 当年的修复没生效）。根因**不是** Alpine 的 diff，而是
 * **Alpine 会自动调用数据对象的 `init()`**（vendored 源码里：
 * `hasOwnProperty("init") && typeof t.init == "function" && W[e].init()`）
 * 而页面**又**写了 `x-init="init()"` ⇒ init 跑**两次** ⇒ **两条连接** ⇒
 * **每个事件帧到达两次** ⇒ 事件列表里出现**重复的 seq** ⇒ `x-for :key="ev.seq"`
 * 的 key 重复 ⇒ Alpine 只能**整段拆掉重建** ⇒ 每帧几千次节点操作。
 *
 * 为什么这里能守住：**单测看不见「开了几条连接」**（那是浏览器的事），
 * 而这个缺陷的**症状**（DOM churn）只在**有真实事件流**时出现 ⇒ 冒烟检查
 * 必须自己数连接数。
 * ====================================================================== */
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `
    window.__wsCount = 0;
    const OrigWS = window.WebSocket;
    window.WebSocket = function (...a) {
      window.__wsCount++;
      return new OrigWS(...a);
    };
    window.WebSocket.prototype = OrigWS.prototype;
    Object.assign(window.WebSocket, OrigWS);
  `,
});
await send("Page.navigate", { url: URL });
await sleep(4000); // Alpine boots + fetch /api/capabilities resolves

// **语言从英文开始**（下面的断言按英文文案找元素）。
// 为什么必须显式设置：语言选择存在浏览器存储里，而这个 profile 是**复用**的
// ⇒ 上一轮跑过中文界面，这一轮就会带着中文开始 ⇒ 断言全错，而且看起来
// 像"页面坏了"（2026-12-01 实测：一次改动把后续检查全带偏了）。
await send("Runtime.evaluate", {
  expression: `(async () => { window.I18n && window.I18n.setLocale('en'); await new Promise(r => setTimeout(r, 300)); return window.I18n && window.I18n.locale(); })()`,
  awaitPromise: true,
  returnByValue: true,
});

// 图表健康：每个宿主里必须真的有 uPlot 的 DOM，且尺寸合理。
// 为什么单独查（2026-09-22 血泪）：图表渲染失败时**页面不报错就不明显**——
// `.uplot` 不存在、宿主高度塌成 120px（CSS min-height）或暴涨（图例挤成高列），
// 而面板本身还在。这正是用户报的"闪烁/载入失败/成功但很长"。
const charts = await send("Runtime.evaluate", {
  expression: `(() => {
    const hosts = [...document.querySelectorAll('.chart-box > div[id]')];
    return hosts.map((h) => {
      const box = h.getBoundingClientRect();
      const up = h.querySelector('.uplot');
      // **真的画了东西吗**（2026-12-09 用户审计）：uPlot 挂着但画布是空的
      // ⇒ 读者看到一张"空的图"。判据 = 画布上有非背景像素。
      let painted = null;
      const canvas = up && up.querySelector('canvas');
      if (canvas) {
        try {
          const ctx = canvas.getContext('2d');
          const w = canvas.width, h = canvas.height;
          const data = ctx.getImageData(0, 0, w, h).data;
          let lit = 0;
          for (let i = 0; i < data.length; i += 4) {
            // 背景是深色面板 ⇒ 任何明显更亮的像素都算"画了东西"
            if (data[i] > 60 || data[i + 1] > 60 || data[i + 2] > 60) lit++;
          }
          painted = lit;
        } catch (e) { painted = null; }
      }
      return {
        id: h.id,
        hasUplot: !!up,
        w: Math.round(box.width),
        h: Math.round(box.height),
        uplotH: up ? Math.round(up.getBoundingClientRect().height) : null,
        painted,
        // **图例静止时必须有读数**（不是三个破折号）。
        legendValues: [...(up ? up.querySelectorAll('.u-legend tr.u-series td.u-value') : [])]
          .map((c) => c.textContent.trim()),
      };
    });
  })()`,
  returnByValue: true,
});
// 空 dashboard（没有跑对局）本来就没有图表数据，不能算失败；
// 但**正在跑**的时候图表必须健康——那才是用户会看的时刻。
let runActive = false;
try {
  const r = await fetch(new global.URL("/api/run", URL), { signal: AbortSignal.timeout(3000) });
  if (r.ok) runActive = (await r.json())?.state === "running";
} catch {
  /* older servers may not expose /api/run; then assert nothing about charts */
}
const chartProblems = [];
const chartList = charts.result?.value ?? [];
console.log(
  "CHARTS:",
  runActive ? JSON.stringify(chartList, null, 2) : `${chartList.length} host(s) — no active run, chart health not asserted`,
);

for (const c of runActive ? chartList : []) {
  if (!c.hasUplot) chartProblems.push(`${c.id}: 没有渲染出 uPlot（图表未挂载）`);
  else if (c.h < 140 || c.h > 420) chartProblems.push(`${c.id}: 高度异常 ${c.h}px（预期 140–420）`);
  if (c.w < 120) chartProblems.push(`${c.id}: 宽度异常 ${c.w}px`);
  // **画布上必须有东西**（2026-12-09 用户审计）：uPlot 挂着但画布空 ⇒ 一张
  // "空的图"���读者看不出是没数据还是画坏了。
  if (c.hasUplot && c.painted === 0) chartProblems.push(`${c.id}: 画布上什么都没有（图表是空的）`);
  // **图例静止时必须有读数**：三个破折号 = 读者看不到任何数值。
  const dashes = (c.legendValues || []).filter((v) => v === "—" || v === "--" || v === "");
  if (c.hasUplot && (c.legendValues || []).length > 1 && dashes.length === (c.legendValues || []).length) {
    chartProblems.push(`${c.id}: 图例全是占位符（没有读数）`);
  }
}

/* ======================================================================
 * 稳定性采样：**尺寸随时间**是否恒定
 * ======================================================================
 * 用户报的是"规律的从很小骤然爆炸到几千像素、然后又恢复、如此往复"——
 * 那是一个**振荡**。单帧快照对它天然免疫：任何一帧看起来都可以是"正常"的。
 * 所以这里必须采**一段时间的高度轨迹**，并断言极差（max − min）足够小。
 * 这就是前面四轮"测过了、是好的"却抓不到问题的原因。
 */
const SAMPLES = 20;
const SAMPLE_MS = 500;
const stability = [];
for (let i = 0; i < SAMPLES; i++) {
  const r = await send("Runtime.evaluate", {
    expression: `(() => ({
      dpr: window.devicePixelRatio,
      sparks: [...document.querySelectorAll('canvas.kpi-spark')].map(c => Math.round(c.getBoundingClientRect().height)),
      hosts: [...document.querySelectorAll('.chart-box > div[id]')].map(h => ({ id: h.id, h: Math.round(h.getBoundingClientRect().height) })),
      tiles: [...document.querySelectorAll('.kpis .kpi')].map(t => Math.round(t.getBoundingClientRect().height)),
      docH: document.documentElement.scrollHeight,
    }))()`,
    returnByValue: true,
  });
  if (r.result?.value) stability.push(r.result.value);
  await sleep(SAMPLE_MS);
}
const dprSeen = stability[0]?.dpr ?? null;
const spread = (vals) => (vals.length ? Math.max(...vals) - Math.min(...vals) : 0);
const col = (pick) => stability.map(pick).filter((v) => v !== undefined);
// 每个迷你图槽位的轨迹（按位置对齐；元素数量可能变化，取最大槽位数）
const slotCount = Math.max(0, ...stability.map((s) => s.sparks.length));
const sparkTraj = [];
for (let k = 0; k < slotCount; k++) {
  const vals = col((s) => s.sparks[k]).filter((v) => Number.isFinite(v));
  sparkTraj.push({ slot: k, min: Math.min(...vals), max: Math.max(...vals), spread: spread(vals), samples: vals });
}
const hostTraj = {};
for (const s of stability) {
  for (const h of s.hosts) (hostTraj[h.id] ||= []).push(h.h);
}
const tileSpread = spread(col((s) => s.tiles.length ? Math.max(...s.tiles) : 0));
const docSpread = spread(col((s) => s.docH));
console.log("STABILITY:", JSON.stringify({
  dpr: dprSeen,
  samples: stability.length,
  seconds: (stability.length * SAMPLE_MS) / 1000,
  sparks: sparkTraj,
  hosts: Object.fromEntries(Object.entries(hostTraj).map(([k, v]) => [k, { min: Math.min(...v), max: Math.max(...v), spread: spread(v) }])),
  tileSpread,
  docSpread,
}, null, 2));

const stabilityProblems = [];
// 迷你图高度：必须**恒定**（设计值 26px）且远小于爆炸值
for (const t of sparkTraj) {
  if (t.spread > 1) stabilityProblems.push(`kpi-spark[${t.slot}]: 高度在 ${(SAMPLE_MS * SAMPLES) / 1000}s 内变化 ${t.spread}px（${t.min}–${t.max}）—— 高度必须恒定`);
  if (t.max > 60) stabilityProblems.push(`kpi-spark[${t.slot}]: 高度 ${t.max}px 远超设计值 26px（纵向爆炸）`);
}
for (const [id, v] of Object.entries(hostTraj)) {
  if (spread(v) > 4) stabilityProblems.push(`${id}: 宿主高度变化 ${spread(v)}px（${Math.min(...v)}–${Math.max(...v)}）`);
}
if (tileSpread > 30) stabilityProblems.push(`KPI 卡片高度极差 ${tileSpread}px（>30 说明网格在反复重排）`);
if (dprSeen !== 2) stabilityProblems.push(`devicePixelRatio = ${dprSeen}，探针**没有**复现 Retina 条件（必须为 2）`);

/* ======================================================================
 * 冷启动（2026-11-01 审计 A1/A2/A3）：没有局、也没有读数时，页面只应回答
 * "我现在能做什么" —— 三步引导 + 两条顶栏信息；数据区**不占版面**。
 * 这一条必须写在探针里：上一版的"8 个破折号 + 红色 world frozen"从任何单测
 * 都看不出来（模板没被求值就没有错误，空态也不是"报错"）。
 * ====================================================================== */
const cold = await send("Runtime.evaluate", {
  expression: `(() => {
    const d = window.Alpine && document.querySelector('[x-data]') ? window.Alpine.$data(document.querySelector('[x-data]')) : null;
    const guide = document.querySelector('.guide');
    const stack = document.querySelector('.stack');
    const steps = guide ? [...guide.querySelectorAll('.guide-step')] : [];
    const headerItems = [...document.querySelectorAll('header .runbar .item')]
      .filter((el) => getComputedStyle(el).display !== 'none')
      .map((el) => (el.querySelector('.lbl')?.textContent || '').trim());
    const box = (el) => (el ? Math.round(el.getBoundingClientRect().height) : 0);
    return {
      cold: d && typeof d.coldStart === 'function' ? d.coldStart() : null,
      guideVisible: box(guide) > 0,
      guideSteps: steps.length,
      stepTitles: steps.map((s) => (s.querySelector('strong')?.textContent || '').trim()),
      stackVisible: box(stack) > 0,
      headerItems,
      elapsed: d && typeof d.elapsedText === 'function' ? d.elapsedText(d.nowTick) : null,
    };
  })()`,
  returnByValue: true,
});
const coldView = cold.result?.value || {};
console.log("COLD START:", JSON.stringify(coldView, null, 2));
const coldProblems = [];
// 顶栏只有两个问题：通道活着吗、这一局在跑吗。其余读数移入页内。
const headerItems = coldView.headerItems || [];
if (headerItems.join(",") !== "Connection,Run") {
  coldProblems.push(`顶栏状态项应是 [Connection, Run]，实际 [${headerItems.join(", ")}]`);
}
if (coldView.cold === true) {
  if (!coldView.guideVisible) coldProblems.push("冷启动没有显示三步引导（首屏又变成一屏破折号）");
  if (coldView.guideSteps !== 3) coldProblems.push(`引导步骤是 ${coldView.guideSteps} 步（应为 3）`);
  if (coldView.stackVisible) coldProblems.push("冷启动时数据区仍占版面（应整块收起）");
} else if (coldView.cold === false) {
  if (coldView.stackVisible !== true) coldProblems.push("数据已经存在，但数据区仍是隐藏的");
  if (coldView.guideVisible) coldProblems.push("已有读数却仍在显示冷启动引导");
}

const probe = await send("Runtime.evaluate", {
  expression: `(() => {
    const el = document.getElementById('action-surface');
    if (!el) return { found: false };
    const style = getComputedStyle(el);
    const rows = [...el.querySelectorAll('.act-row')];
    const names = rows.map(r => (r.querySelector('.act-name')?.textContent || '').trim());
    const badges = rows.map(r => (r.querySelector('.act-name ~ .tag, .tag')?.textContent || '').trim());
    return {
      found: true,
      visible: style.display !== 'none' && style.visibility !== 'hidden' && el.getBoundingClientRect().height > 0,
      height: Math.round(el.getBoundingClientRect().height),
      text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 220),
      rowCount: rows.length,
      names,
      badges: badges.slice(0, 4),
    };
  })()`,
  returnByValue: true,
});
console.log("PANEL:", JSON.stringify(probe.result?.value, null, 2));
const mem = await send("Runtime.evaluate", {
  expression: `(() => {
    const el = document.getElementById('memory') || document.querySelector('[data-panel="memory"]');
    const lists = [...document.querySelectorAll('.now-list, .mem-list')];
    return {
      memoryPanelFound: !!el,
      listCount: lists.length,
      bodyText: (document.body.innerText || '').includes('Memory in effect'),
      snippets: lists.map(l => (l.innerText || '').replace(/\\s+/g,' ').trim().slice(0, 90)).slice(0, 3),
    };
  })()`,
  returnByValue: true,
});
console.log("MEMORY:", JSON.stringify(mem.result?.value, null, 2));

// 城镇面板：**诚实态**必须在循环里被检查（D49：守卫存在 ≠ 守卫在循环里）。
// 这个 smoke 自带 dashboard（没有 GS 通道）→ townsAvailable=false → 正确行为是
// 显示"读不到"，**绝不能**显示"0 个城镇"（那是编造事实，2026-09-25 修过同类问题）。
const towns = await send("Runtime.evaluate", {
  expression: `(() => {
    const d = window.Alpine && document.querySelector('[x-data]') ? window.Alpine.$data(document.querySelector('[x-data]')) : null;
    const kpi = [...document.querySelectorAll('section.kpis .kpi')].find(k => /Towns on map/.test(k.textContent));
    const sec = [...document.querySelectorAll('section')].find(s => /Towns on map/.test(s.textContent));
    const rows = sec ? [...sec.querySelectorAll('tbody tr')].length : 0;
    return {
      found: !!sec,
      available: d && d.townsAvailable === true,
      total: d ? d.townsSummary().total : null,
      note: d ? d.townsNote() : null,
      sampleNote: d ? d.townsSampleNote() : null,
      kpiText: kpi ? kpi.textContent.replace(/\\s+/g, ' ').trim().slice(0, 90) : null,
      rows,
    };
  })()`,
  returnByValue: true,
});
console.log("TOWNS:", JSON.stringify(towns.result?.value, null, 2));
const tv = towns.result?.value || {};
// Cargo & industry（P1+P2）：无 GS 通道时必须显示"读不到"且不给 0；
// 有数据时必须写明两种口径（"all companies" vs "this company"）。
const cargo = await send("Runtime.evaluate", {
  expression: `(() => {
    const d = window.Alpine && document.querySelector('[x-data]') ? window.Alpine.$data(document.querySelector('[x-data]')) : null;
    const sec = [...document.querySelectorAll('section')].find(s => /Cargo — last month/.test(s.textContent));
    return {
      found: !!sec,
      industryAvailable: d ? d.industryAvailable === true : null,
      companyCargoAvailable: d ? d.companyCargoAvailable === true : null,
      note: d ? d.industryNote() : null,
      cargoRows: d ? d.cargoRows().length : 0,
      ownTotal: d ? d.ownDeliveredTotal() : null,
      ownNote: d ? d.ownCargoNote() : null,
      ownHead: (() => {
        const h = [...document.querySelectorAll('.panel h2')].find(x => /delivered by this company/i.test(x.textContent || ''));
        return h ? h.textContent.replace(/\\s+/g, ' ').trim() : null;
      })(),
      quarter: d ? d.ownQuarterText() : null,
      text: sec ? sec.textContent.replace(/\\s+/g, ' ').trim().slice(0, 200) : null,
    };
  })()`,
  returnByValue: true,
});
console.log("CARGO:", JSON.stringify(cargo.result?.value, null, 2));
const cv = cargo.result?.value || {};
if (!cv.found) stabilityProblems.push("Cargo & industry 面板不存在（P1 的渲染链断了）");
if (cv.industryAvailable === false) {
  if (!cv.note) stabilityProblems.push("Cargo 面板没有 GS 通道却没有说明文字（会被读成「零产量」）");
  if (cv.cargoRows !== 0) stabilityProblems.push(`无通道时 cargoRows=${cv.cargoRows}（必须为 0）`);
  if (cv.ownTotal !== "—") stabilityProblems.push(`无通道时「Our deliveries」显示 ${cv.ownTotal}（必须是 —）`);
  if (cv.quarter !== "—") stabilityProblems.push(`无通道时「Delivered this quarter」显示 ${cv.quarter}（必须是 —）`);
}
if (cv.companyCargoAvailable === true) {
	// 有数据时，本公司交付面板的**口径**必须与事实一致（货运 F2）：
	// 它量的是「货运交付到产业」（单轴），不是"全部交付"，也不是"乘客"。
	if (!/freight/i.test(cv.ownNote || "")) {
		stabilityProblems.push("本公司交付面板的说明没有写明「货运」口径（它量的是货运交付到产业）");
	}
	if (!/monitored at/i.test(cv.ownNote || "")) {
		stabilityProblems.push("本公司交付面板的说明没有写明监视范围（货种数 / 目的地数）");
	}
	if (!/freight/i.test(cv.ownHead || "")) {
		stabilityProblems.push(`本公司交付面板的标题不是货运口径：${cv.ownHead || "(没有标题)"}`);
	}
}
if (cv.text && /all companies/i.test(cv.text) === false && cv.cargoRows > 0) {
  stabilityProblems.push("Cargo 表没有写明「所有公司」口径");
}
if (!tv.found) stabilityProblems.push("Towns 面板不存在（城镇链断了）");
if (tv.available === false) {
  // 没有 GS 通道时：必须有说明文字，且 KPI 不能是 0
  if (!tv.note) stabilityProblems.push("Towns 面板没有 GS 通道却没有说明文字（会读成「没有城镇」）");
  if (tv.total !== null) stabilityProblems.push(`Towns 在无通道时 total=${tv.total}（必须是 null → 显示「—」）`);
  if (/\b0\b/.test(tv.kpiText || "")) stabilityProblems.push(`Towns KPI 在无通道时显示 0：${tv.kpiText}`);
} else if (tv.available === true && tv.sampleNote) {
  // 有通道时必须说明这是取样，不是全图
  if (!/not the whole map/.test(tv.sampleNote)) stabilityProblems.push("Towns 有数据但没说明「这是取样、不是全图」");
}
/* ======================================================================
 * 四个页面都要能打开（2026-11 用户报"导航点'比较'/'配置'全是 not found"）
 * ----------------------------------------------------------------------
 * 真因不是页面没做，而是跑着的进程比磁盘旧：路由表在进程内存里，页面文件
 * 却是新加的 ⇒ 老进程不认新 URL。**只测首页**永远发现不了这件事，所以这里
 * 逐个导航点过去：每个 URL 必须 200、必须真的渲染出页头与四个导航链接、
 * 并且**不是**那句光秃秃的 "not found"。
 * ====================================================================== */
const PAGE_URLS = ["/", "/compare", "/sessions", "/configure"];
const pageProblems = [];
const pageViews = [];
for (const path of PAGE_URLS) {
  const before = logs.length;
  const target = new global.URL(path, URL).toString();
  const res = await fetch(target, { redirect: "follow", signal: AbortSignal.timeout(5000) }).catch(() => null);
  const body = res ? await res.text() : "";
  await send("Page.navigate", { url: target });
  await sleep(2500);
  const view = await send("Runtime.evaluate", {
    expression: `(() => ({
      title: document.title,
      nav: [...document.querySelectorAll('nav.nav a')].map((a) => a.getAttribute('href')),
      h1: (document.querySelector('.brand h1')?.textContent || '').replace(/\\s+/g, ' ').trim(),
      bodyStart: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      wsCount: window.__wsCount ?? null,
      // **条形必须真的有宽度**（2026-12-09 用户审计）：条形是这一轮新增的
      // 读数形式 ⇒ 宽度为 0 的条 = 数据没接上（读者看到一条空轨道）。
      bars: [...document.querySelectorAll('.bar-fill')].filter((b) => b.offsetParent !== null).map((b) => {
        const r = b.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height) };
      }),
      // **一句长话被挤成一行一个词**（2026-12-13 真机审计）：表格被强制成容器宽
      // ⇒ 列宽按内容分 ⇒ 最后一列里的判决句只剩**最长的那个词**那么宽 ⇒
      // 读者看到的是一列单字。⇒ 量「行数 vs 词数」：平均每行不到一个词就是被挤了。
      squeezed: (() => {
        const out = [];
        // **散文**元素（服务端给的成句的话）——表格里一堆小格子不算。
        for (const el of document.querySelectorAll('.vcard-why, .vcard-next, .cmp-ax, .hint, .note')) {
          const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
          const words = text.split(' ').filter(Boolean);
          if (words.length < 6) continue;
          // **行数要按文本节点数**（元素里可能有块级子节点 ⇒ 整元素的 rects
          // 数的是块，不是行 ⇒ 会把正常的表格算成"被挤"）。
          let lines = 0;
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            if (!n.textContent.trim()) continue;
            const r = document.createRange();
            r.selectNodeContents(n);
            lines += Math.max(1, r.getClientRects().length);
          }
          // **平均每行不到两个词** = 被挤了（正常是每行 5~10 个词）。
          if (words.length < lines * 2) {
            out.push({ words: words.length, lines, cls: String(el.className || '').slice(0, 30), sample: text.slice(0, 50) });
          }
        }
        return out.slice(0, 4);
      })(),
    }))()`,
    returnByValue: true,
  });
  const v = view.result?.value || {};
  const here = logs.slice(before);
  const noisy = here.filter((l) => l.level === "error" || l.level === "warning" || l.level === "exception");
  pageViews.push({ path, status: res?.status ?? null, nav: v.nav, h1: v.h1, noisy: noisy.length, wsCount: v.wsCount });
  // **至多一条**连接（2026-12-08）：两条 ⇒ 每个事件帧到两次 ⇒ 事件列表的 key
  // 重复 ⇒ Alpine 每帧整段重建 ⇒ 真机实测 8,205 次 DOM 变更/秒。
  // （只有 Live 页会开连接；其它页是只读的 HTTP 页面 ⇒ 0 条是对的。）
  // A bar that is **zero wide** while the page shows readings ⇒ the bar is
  // not wired to the data. (Zero-width bars are legal for a real zero, so
  // this only fires when *every* bar on the page is empty.)
  const bars = v.bars || [];
  if (bars.length > 0 && bars.every((b) => b.w === 0)) {
    pageProblems.push(`${path}: 所有条形都是 0 宽（条形没有接上数据）`);
  }
  if (Array.isArray(v.squeezed) && v.squeezed.length) {
    pageProblems.push(
      `${path}: 有文字被挤成一行一个词（读者读不到）：` +
        v.squeezed.map((s) => `${s.words} 词 / ${s.lines} 行 (.${s.cls}) —— "${s.sample}"`).join(" | "),
    );
  }
  if ((v.wsCount ?? 0) > 1) {
    pageProblems.push(`${path}: 开了 ${v.wsCount} 条 WebSocket（至多 1 条）—— 事件会到达两次，页面会反复重建`);
  }
  if (!res || res.status !== 200) pageProblems.push(`${path}: HTTP ${res?.status ?? "no response"}`);
  if (/not found/i.test(body) && body.length < 200) pageProblems.push(`${path}: 响应体是 "not found"`);
  if (!Array.isArray(v.nav) || v.nav.length !== 4) pageProblems.push(`${path}: 导航渲染出 ${(v.nav || []).length} 个链接（应为 4）`);
  if (!v.h1) pageProblems.push(`${path}: 没有页头（页面没渲染）`);
  for (const n of noisy) pageProblems.push(`${path}: 控制台 ${n.level}: ${n.text.slice(0, 160)}`);
}
console.log("PAGES:", JSON.stringify(pageViews, null, 2));

/* ======================================================================
 * 窄屏不能出现**整页的横向滚动**（2026-12-12 真机 430px 实测）
 * ----------------------------------------------------------------------
 * 现象：窄屏（430px）下 `/sessions` 与 `/compare` 的整页宽于视口 ⇒ 读者得
 * 左右拖页面才能看完一页内容。根因不止一个：包裹层 `.tbl-wrap` **没有样式**
 * （宽表直接顶到页面上）、grid 的子项默认**不收缩**（`min-width: auto`）、
 * 页头的品牌与导航不换行、长芯片行不换行。
 *
 * 为什么在这里查（而不是写单测）：这是**布局**的事，只有真实浏览器知道
 * 视口宽度与元素的实际宽度 ⇒ 单测永远看不见它。
 * 判定用**页面级**的溢出（`documentElement.scrollWidth`），不是单个元素：
 * 宽表在自己的盒子里滚是**允许的**（`.chart-box`/`.tbl-wrap` 会滚），
 * 页面整体横移才是缺陷。
 * ====================================================================== */
const NARROW_WIDTH = 430;
await send("Emulation.setDeviceMetricsOverride", {
  width: NARROW_WIDTH,
  height: 900,
  deviceScaleFactor: 2,
  mobile: true,
});
const narrowViews = [];
for (const path of PAGE_URLS) {
  await send("Page.navigate", { url: new global.URL(path, URL).toString() });
  await sleep(2500);
  const res = await send("Runtime.evaluate", {
    expression: `(() => {
      // 页面级的横移：**读者得左右拖页面**才能看完。
      const pageOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      // 元素级的溢出：内容从自己的盒子里**溢出来**（表格压到旁边的内容上）。
      // 两种情况不���：**祖先里有滚动容器**（内容被那个容器收着，是允许的），
      // 以及**折叠起来的 details**（里面的东西没排版，宽度是假的）。
      const contained = (el) => {
        for (let p = el.parentElement; p; p = p.parentElement) {
          const cs = getComputedStyle(p);
          if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') return true;
        }
        return false;
      };
      const spill = [];
      for (const el of document.querySelectorAll('body *')) {
        if (el.clientWidth === 0) continue;
        if (el.scrollWidth <= el.clientWidth + 1) continue;
        const cs = getComputedStyle(el);
        if (cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowX === 'hidden') continue;
        const det = el.closest('details');
        if (det && !det.open) continue;
        if (contained(el)) continue;
        spill.push(el.tagName + '.' + (el.className || '') + ' ' + el.scrollWidth + '>' + el.clientWidth);
      }
      return { client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth, pageOverflow, spill: spill.slice(0, 6) };
    })()`,
    returnByValue: true,
  });
  const v = res.result?.value || {};
  const overflow = Number(v.scroll || 0) - Number(v.client || 0);
  narrowViews.push({ path, client: v.client, scroll: v.scroll, overflow, spill: v.spill });
  if (overflow > 1) {
    pageProblems.push(`${path}: 窄屏（${NARROW_WIDTH}px）下整页横向溢出 ${overflow}px（页面被撑宽，读者得左右拖）`);
  }
  if (Array.isArray(v.spill) && v.spill.length) {
    pageProblems.push(`${path}: 窄屏下内容从盒子里溢出来：${v.spill.join(" | ")}`);
  }
}
// 回到桌面尺寸，后面的检查按桌面跑。
await send("Emulation.setDeviceMetricsOverride", {
  width: 1440,
  height: 900,
  deviceScaleFactor: 2,
  mobile: false,
});
console.log("NARROW:", JSON.stringify(narrowViews, null, 2));

/* ======================================================================
 * 语言切换（Issue #88）：中文界面要真的翻，切回英文要真的还原
 * ----------------------------------------------------------------------
 * 为什么单测给不了：翻译发生在**真实 DOM** 上（文本节点被替换），
 * 而前端的单测脚手架（frontend-harness.ts）用的是假 DOM，没有树遍历。
 * 三件事必须成立：
 *   ① 切成中文后，页面上不再有英文的**静态文案**（动态文案另算）；
 *   ② 切回英文后，**不留任何中文**（还原必须逐节点精确，不能只还原一半
 *      —— 曾经把原文写在父元素上，一还原就把父元素里的 <code> 抹掉）；
 *   ③ 全程控制台干净。
 * ====================================================================== */
const I18N_COLLECT = `(() => {
  const SKIP = new Set(['SCRIPT','STYLE','CODE','PRE','TEXTAREA']);
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    let el = node.parentElement, blocked = false;
    for (; el; el = el.parentElement) {
      if (SKIP.has(el.tagName)) { blocked = true; break; }
      if (el.getAttribute && el.getAttribute('data-i18n-keep') !== null) { blocked = true; break; }
    }
    if (blocked) continue;
    const text = (node.nodeValue || '').replace(/\\s+/g, ' ').trim();
    if (!text) continue;
    out.push(text);
  }
  return out;
})()`;

/**
 * The static copy of a page: the text between tags in the page file.
 *
 * 只用于**冒烟检查**（浏览器层面的粗筛）；精确口径在
 * `test/unit/i18n.test.ts`（它用同一个规则的小解析器）。这里的实现故意
 * 简单：多收几条不会让检查失败（收进来的字符串若不在 DOM 里就算「已翻」）。
 */
/**
 * Remove the elements that are marked `data-i18n-keep`.
 *
 * 那些元素里的文字是**故意不翻的**（标识符：`anthropic-messages`、`json`）⇒
 * DOM 那一半的检查已经跳过它们 ⇒ **静态文案那一半也必须跳过** ⇒ 否则同一个
 * 标识符会因为「在页面里出现一次」而被当成「没翻的文案」（真机 2026-12-04：
 * 页面有真数据时，Configure 页的 API 形态取值 `anthropic-messages` 被误报）。
 */
function maskI18nKeep(html) {
  const re = /<(\w+)([^>]*\bdata-i18n-keep\b[^>]*)>([\s\S]*?)<\/\1>/g;
  let out = html;
  let prev;
  do {
    prev = out;
    out = out.replace(re, "");
  } while (out !== prev);
  return out;
}

function staticStringsOf(html) {
  const masked = maskI18nKeep(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const out = new Set();
  const re = />([^<>]+)</g;
  let m;
  while ((m = re.exec(masked))) {
    const t = m[1].replace(/\s+/g, " ").trim();
    // 只留**像文案**的句子：至少三个英文字母。纯符号（"#"、"/"）是属性
    // 碎片，不是界面文案，不必检查。
    if (!/[A-Za-z]{3}/.test(t)) continue;
    out.add(t);
  }
  return [...out];
}

const PAGE_FILES = { "/": "live.html", "/compare": "compare.html", "/sessions": "sessions.html", "/configure": "configure.html" };
const STATIC_STRINGS = {};
for (const [path, file] of Object.entries(PAGE_FILES)) {
  const html = readFileSync(new global.URL(`../src/web/public/pages/${file}`, import.meta.url), "utf8");
  STATIC_STRINGS[path] = staticStringsOf(html);
}

for (const path of PAGE_URLS) {
  await send("Page.navigate", { url: new global.URL(path, URL).toString() });
  await sleep(2000);
  // 中文模式下的静态文案：源码里的英文句子必须已经不在 DOM 里了。
  const zhTexts = await send("Runtime.evaluate", {
    expression: `(async () => { window.I18n && window.I18n.setLocale('zh'); await new Promise(r => setTimeout(r, 600)); return ${I18N_COLLECT}; })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const zhList = zhTexts.result?.value ?? [];
  /* --- CJK 竖排塌陷守卫（P2-5 / E1–E2）-------------------------------
   * 现象：「已被取代」「被排除」这类**中文徽章**被 flex 挤成竖排（每个字一行）。
   * 根因：flex 子项的**最小内容宽度 = 一个汉字** ⇒ 容器一窄就竖排。
   * ⇒ 守卫：**元素自己渲染的中文若高到放不下两行，就是塌陷**。
   *
   * 为什么必须在**中文界面**下查：塌陷只发生在中文徽章上 ⇒ 英文界面永远通过。
   * 为什么必须永久守卫：它是**视觉**缺陷，单测看不见；而且只在**窄容器**里
   * 出现 ⇒ 宽屏通过、真实布局失败（2026-12-04 实测）。
   * ------------------------------------------------------------------ */
  const cjk = await send("Runtime.evaluate", {
    expression: `(() => {
      const CJK = /[\u4e00-\u9fff]/;
      const bad = [];
      for (const el of document.querySelectorAll("body *")) {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        // The text this element renders ITSELF (not its children's).
        const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join("").trim();
        if (!own || !CJK.test(own)) continue;
        const count = (own.match(/[\u4e00-\u9fff]/g) || []).length;
        if (count < 2) continue;
        const fs = parseFloat(cs.fontSize) || 16;
        const lh = parseFloat(cs.lineHeight) || fs * 1.4;
        // 竖排的**签名**有两个条件，缺一不可：
        //   ① 宽度放不下**两个**汉字（⇒ 每行只有一个字）；
        //   ② 高度超过**两行**（⇒ 真的有字被拆成了多行）。
        // 只看高度会把「一段中文换行」误判成竖排（真机 2026-12-06 实测：
        // 七个空态提示全部误报）。
        const fitsTwoGlyphs = rect.width >= fs * 1.9;
        const spansTwoLines = rect.height >= lh * 1.9;
        if (!fitsTwoGlyphs && spansTwoLines) {
          bad.push({ tag: el.tagName, cls: el.className && String(el.className).slice(0, 60), text: own.slice(0, 30), h: Math.round(rect.height), w: Math.round(rect.width) });
        }
      }
      return bad.slice(0, 10);
    })()`,
    returnByValue: true,
  });
  for (const b of cjk.result?.value || []) {
    pageProblems.push(`${path}: <${b.tag} class="${b.cls}"> "${b.text}" 是竖排（${b.w}x${b.h}px）`);
  }
  const enTexts = await send("Runtime.evaluate", {
    expression: `(async () => { window.I18n && window.I18n.setLocale('en'); await new Promise(r => setTimeout(r, 600)); return ${I18N_COLLECT}; })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const enList = enTexts.result?.value ?? [];
  const leaked = enList.filter((t) => /[一-龥]/.test(t));
  const zhSet = new Set(zhList);
  const stillEnglish = STATIC_STRINGS[path].filter((s) => zhSet.has(s));
  if (stillEnglish.length) {
    pageProblems.push(`${path}: ${stillEnglish.length} 条静态文案在中文界面里还是英文（例：${stillEnglish.slice(0, 3).join(" | ")}）`);
  }
  if (leaked.length) {
    pageProblems.push(`${path}: 切回英文后还留着中文（例：${leaked.slice(0, 3).join(" | ")}）`);
  }
}
console.log("I18N: 每个页面都查过「中文界面无英文静态文案」与「切回英文无残留中文」");

/* ======================================================================
 * 中文界面的**闪烁**（D148，真机 2026-12-01）
 * ----------------------------------------------------------------------
 * 用户报告：中文界面下部分标签在英文与中文之间不断切换。
 *
 * 机制：Alpine 的 `x-text` 写进去的是**英文源文** ⇒ 每次重渲染标签先变英文，
 * 再被 i18n 翻回中文 ⇒ 若翻译被排进**宏任务**（setTimeout），浏览器可以在
 * 两者之间绘制 ⇒ 用户看到英文闪一下。
 *
 * 断言方式：**逐帧采样**（rAF）一个被重渲染的标签 —— 采样到的就是会被画出来的
 * 内容 ⇒ 中文界面下**一次英文都不能出现**。
 * （单帧快照对"往复"天然免疫；AGENTS §5.2.6 的同一个教训。）
 * ====================================================================== */
await send("Page.navigate", { url: new global.URL("/", URL).toString() });
await sleep(2000);
const flicker = await send("Runtime.evaluate", {
  expression: `(async () => {
    if (!window.I18n) return { error: 'the i18n runtime is not loaded' };
    window.I18n.setLocale('zh');
    await new Promise(r => setTimeout(r, 400));
    const el = document.querySelector('[x-text="nowSummary().turns"]') || document.querySelector('[x-text]');
    if (!el) return { error: 'no x-text element found' };
    // **DOM 在每次重渲染后的那一刻是什么**（而不是某一帧）。
    // 观察者回调在突变后的微任务检查点里跑 ⇒ 拿到的是"浏览器还没来得及画"
    // 的那个状态 ⇒ 英文一旦出现在这里，就说明它**可能被画出来**（闪烁）。
    // （逐帧采样太粗：英文窗口只有 1ms，16ms 一帧根本抓不到。）
    const seen = [];
    const obs = new MutationObserver(() => { seen.push(el.textContent); });
    obs.observe(el, { childList: true, characterData: true, subtree: true });
    const frames = [];
    let stop = false;
    const tick = () => { frames.push(el.textContent); if (!stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    // Alpine 重渲染时写的就是英文源文；这里模拟它。
    const timer = setInterval(() => { el.textContent = '12 active / 12 total'; }, 50);
    await new Promise(r => setTimeout(r, 400));
    clearInterval(timer);
    stop = true;
    obs.disconnect();
    // **等一帧**：还有一帧 rAF 已经排好了，它会在下一帧再采样一次 ⇒ 必须在
    // 切回英文**之前**让它采完，否则会把"我们自己切回英文"读成一次闪烁。
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const collected = Array.from(new Set(seen));
    const collectedFrames = Array.from(new Set(frames));
    // 回到英文：后面的检查按英文文案找按钮（语言选择是**存着的**，会留给下一页）。
    window.I18n.setLocale('en');
    await new Promise(r => setTimeout(r, 200));
    return { locale: 'zh', samples: collected, frames: collectedFrames };
  })()`,
  awaitPromise: true,
  returnByValue: true,
});
const flickerSamples = flicker.result?.value?.samples;
if (!Array.isArray(flickerSamples)) {
  pageProblems.push(`i18n 闪烁检查没有跑起来（${flicker.result?.value?.error ?? "no samples"}）`);
} else {
  const englishSeen = flickerSamples.filter((s) => /[A-Za-z]{3}/.test(String(s)) && !/[一-龥]/.test(String(s)));
  if (englishSeen.length) {
    pageProblems.push(
      `中文界面下被重渲染的标签闪出了英文（例：${englishSeen.slice(0, 3).map((s) => String(s).slice(0, 40)).join(" | ")}）`,
    );
  }
  const frames = flicker.result?.value?.frames ?? [];
  const englishFrames = frames.filter((s) => /[A-Za-z]{3}/.test(String(s)) && !/[一-龥]/.test(String(s)));
  if (englishFrames.length) {
    pageProblems.push(`中文界面下被重渲染的标签在**画出来的那一帧**是英文（例：${englishFrames[0]}）`);
  }
  console.log(`I18N 闪烁：重渲染后 DOM 里的取值 ${flickerSamples.length} 个、画出来的帧 ${frames.length} 个，英文出现 ${englishSeen.length}/${englishFrames.length} 次`);
}

/* ======================================================================
 * 比较计划（Issue #48）：Compare 页上的计划区必须**存在**且是**诚实的空态**
 * ----------------------------------------------------------------------
 * 这一页的验收不看"有没有数据"（自带的 dashboard 没有局），看的是：
 *   ① 计划区在页面上（有它，"发起比较"才有入口）；
 *   ② 没有模型时，它说的是**下一步**（"至少选一个模型"），不是红色报错；
 *   ③ "Preview the plan" 按钮在（且在没有模型时是禁用的）。
 * ====================================================================== */
await send("Page.navigate", { url: new global.URL("/compare", URL).toString() });
await sleep(3000);
const planPanel = await send("Runtime.evaluate", {
  expression: `(() => {
    const d = window.Alpine && document.querySelector('[x-data]') ? window.Alpine.$data(document.querySelector('[x-data]')) : null;
    const panel = document.querySelector('.cmp-plan');
    const box = (el) => el ? Math.round(el.getBoundingClientRect().height) : 0;
    const previewBtn = [...document.querySelectorAll('.cmp-plan button')].find(b => /Preview the plan/.test(b.textContent));
    const notice = panel ? (panel.innerText || '') : '';
    const whyNot = d && typeof d.planWhyNot === 'function' ? d.planWhyNot() : null;
    return {
      panelVisible: box(panel) > 0,
      previewButton: !!previewBtn,
      previewDisabled: previewBtn ? previewBtn.disabled : null,
      whyNot,
      // "说清下一步"：要么面板自己写着（没有模型可选），要么**服务端**的
      // why-not 说明了还差什么（选了模型之前不能跑计划）。
      saysNextStep: /at least one|pick at least|no models yet/i.test(notice) || /at least one/i.test(whyNot || ''),
      looksLikeError: /unknown_provider|not found|error/i.test(notice),
    };
  })()`,
  returnByValue: true,
});
const planView = planPanel.result?.value || {};
console.log("PLAN PANEL:", JSON.stringify(planView, null, 2));
if (!planView.panelVisible) pageProblems.push("Compare 页没有比较计划区（发起比较没有入口）");
if (!planView.previewButton) pageProblems.push("Compare 页的计划区没有 'Preview the plan' 按钮");
if (planView.whyNot !== "pick at least one model") {
  pageProblems.push(`计划区的空态文案是 "${planView.whyNot}"（应说明下一步：至少选一个模型）`);
}
if (planView.looksLikeError) pageProblems.push("计划区的空态看起来像报错（应是指下一步，不是红灯）");
if (pageProblems.length) {
  console.error("FAIL（页面导航）:");
  for (const p of pageProblems) console.error("  -", p);
}

/* ======================================================================
 * 四轴的模型名**不许被裁掉**（2026-12-13 真机审计）
 * ----------------------------------------------------------------------
 * Compare 页的职责是「比较两个模型」⇒ 每根条必须说清它是**哪个**模型。
 * 原来的样式是 `white-space: nowrap` + ellipsis ⇒ 真模型名
 * （"MiniMax-M3.1-Flash"）显示成 "MiniMax-M3.1-…" ⇒ 两个模型可能显示成
 * **同一个**标签 ⇒ 图上那句话等于没说。
 *
 * 守卫要有内容才有效 ⇒ 合成账本里放的是**真模型名**（上面 seedLedger）。
 * ====================================================================== */
const modelLabels = await send("Runtime.evaluate", {
  expression: `(() => {
    const els = [...document.querySelectorAll('.cmp-bar-model')];
    const clipped = els.filter(el => {
      if (el.scrollWidth > el.clientWidth + 1) return true;
      const cs = getComputedStyle(el);
      return cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap';
    }).map(el => (el.textContent || '').trim());
    return {
      count: els.length,
      models: new Set(els.map((el) => (el.textContent || '').trim())).size,
      clipped: clipped.slice(0, 4),
    };
  })()`,
  returnByValue: true,
});
const labelView = modelLabels.result?.value || {};
console.log("MODEL LABELS:", JSON.stringify(labelView));
if (!labelView.count) {
  pageProblems.push("Compare 页的四轴没有模型名标签（守卫没有内容可看：要么页面变了，要么合成账本没生效）");
} else if (labelView.models < 2) {
  // Compare 页的职责是「比较两个模型」⇒ 合成账本里必须有**两个**模型，
  // 否则这一页最核心的路径（四轴上两根条、计划区能选两个）从没被走過。
  pageProblems.push(`Compare 页的四轴只画了 ${labelView.models} 个模型（这一页要比较两个模型）`);
} else if (labelView.clipped.length) {
  pageProblems.push(`Compare 页四轴的模型名被裁掉了（读者分不清哪根条是哪个模型）：${labelView.clipped.join(" | ")}`);
}

/* Structural table column-count parity guard (#127): prevents misaligned tbody/thead cells. */
const tableCheck = await send("Runtime.evaluate", {
  expression: `(() => {
    const bad = [];
    for (const table of document.querySelectorAll("table")) {
      if (table.closest(".u-legend") || !table.offsetParent) continue;
      const ths = [...table.querySelectorAll("thead tr:last-child > th")];
      if (!ths.length) continue;
      const headCols = ths.reduce((n, th) => n + (Number(th.getAttribute("colspan")) || 1), 0);
      for (const tr of table.querySelectorAll("tbody > tr")) {
        const tds = [...tr.children].filter((c) => c.tagName === "TD" || c.tagName === "TH");
        if (!tds.length) continue;
        const bodyCols = tds.reduce((n, td) => n + (Number(td.getAttribute("colspan")) || 1), 0);
        if (bodyCols !== headCols) {
          bad.push(\`\${table.className || table.id || "table"}: thead=\${headCols} tbody=\${bodyCols}\`);
          break;
        }
      }
    }
    return bad;
  })()`,
  returnByValue: true,
});
for (const m of tableCheck.result?.value || []) {
  pageProblems.push(`TABLE_MISMATCH: ${m}`);
}

const bad = logs.filter((l) => l.level === "error" || l.level === "warning" || l.level === "exception");
console.log("console entries:", logs.length, "| errors/warnings/exceptions:", bad.length);
for (const b of bad.slice(0, 8)) console.log("  !!", b.level, b.text.slice(0, 200));
ws.close();
chrome.kill();
// 冷启动时 action surface 被数据区一起收起（它只在有动作目录时有内容），
// 所以"可见"这一条只对**有数据的页面**成立；冷启动的对应断言是引导可见。
const needsPanels = coldView.cold !== true;
const ok =
  bad.length === 0 &&
  pageProblems.length === 0 &&
  coldProblems.length === 0 &&
  (needsPanels ? probe.result?.value?.visible === true : true) &&
  (needsPanels ? probe.result?.value?.rowCount > 0 : true) &&
  chartProblems.length === 0 &&
  stabilityProblems.length === 0;
if (chartProblems.length) {
  console.error("FAIL（图表健康）:");
  for (const p of chartProblems) console.error("  -", p);
}
if (coldProblems.length) {
  console.error("FAIL（冷启动 / 顶栏）:");
  for (const p of coldProblems) console.error("  -", p);
}
if (stabilityProblems.length) {
  console.error("FAIL（尺寸稳定性 / Retina 条件）:");
  for (const p of stabilityProblems) console.error("  -", p);
}
if (!ok) {
  console.error("FAIL: see PANEL / CHARTS / console output above.");
}
process.exit(ok ? 0 : 1);
