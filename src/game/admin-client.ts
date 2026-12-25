/**
 * AdminClient — full-featured client over the OpenTTD Admin Port.
 *
 * 职责: 管理 TCP 连接生命周期 + Admin 协议收发: connect/join/subscribe/poll/
 *   rcon/gamescript, 把收到的包交给 observer 规范化为 GameEvent 并回调。
 * 事实来源: SPEC §2/§10 + admin-protocol.ts 帧布局; 断线重连按应用层需求。
 * 禁止: 在本模块内做游戏语义决策; 不吞掉网络错误 (暴露 statusChange)。
 */

import net from "node:net";
import type { Config } from "../config.js";
import {
	AdminPacketType,
	AdminUpdateFrequency,
	AdminUpdateType,
	ALL_COMPANIES,
	ByteReader,
	FrameWriter,
	FrameStreamParser,
	type RawPacket,
} from "./admin-protocol.js";
import {
	handleServerPacket,
	decodeServerRconResponse,
	decodeWelcome,
	type WelcomeInfo,
} from "./observer.js";
import type { GameEvent } from "../types.js";

export type ClientStatus = "idle" | "connecting" | "connected" | "closed" | "error";

export interface ClientCallbacks {
	/** Normalized game event (date/economy/company/stats/console/gamescript...). */
	onEvent?: (ev: GameEvent) => void;
	/** RCON command response (full text incl. echoed command + result). */
	/** Successful admin join: welcome info. */
	onWelcome?: (info: WelcomeInfo) => void;
	/** Connection/status transition. */
	onStatusChange?: (status: ClientStatus, detail?: string) => void;
	/** Fatal protocol/server response (banned/full/error/auth). */
	onError?: (kind: string, message: string) => void;
}

export interface AdminClientOptions {
	cfg: Config;
	callbacks?: ClientCallbacks;
	/** Injectable socket factory (tests). Default net.connect. */
	socketFactory?: () => net.Socket;
	/** Auto-join + default subscriptions after TCP connect. Default true. */
	autoBoot?: boolean;
	/** Reconnect attempts; -1 = forever (only if autoReconnect enabled). */
	autoReconnect?: boolean;
	/** Base backoff ms. */
	reconnectBaseMs?: number;
}

const DEFAULT_SUBSCRIBE: Array<[AdminUpdateType, AdminUpdateFrequency]> = [
	[AdminUpdateType.Date, AdminUpdateFrequency.Monthly],
	[AdminUpdateType.CompanyInfo, AdminUpdateFrequency.Automatic],
	[AdminUpdateType.CompanyEconomy, AdminUpdateFrequency.Quarterly],
	[AdminUpdateType.CompanyStats, AdminUpdateFrequency.Quarterly],
	[AdminUpdateType.Console, AdminUpdateFrequency.Automatic],
	// Bridge GS 双向通道: GS 的 GSAdmin.Send 状态推送。
	[AdminUpdateType.Gamescript, AdminUpdateFrequency.Automatic],
];

const MIN_AUTO_POLL_INTERVAL = 2_000; // don't hammer poll faster than this
const MAX_RECONNECT_MS = 30_000;

export class AdminClient {
	readonly cfg: Config;

	private callbacks: ClientCallbacks;
	private autoBoot: boolean;
	private autoReconnect: boolean;
	private reconnectBaseMs: number;
	private socketFactory: () => net.Socket;

	private sock: net.Socket | null = null;
	private parser = new FrameStreamParser();
	private status: ClientStatus = "idle";
	private joined = false;
	/** 收到 ServerProtocol 后才允许 JOIN（协议顺序：服务端先行，SPEC §2）。 */
	private protocolSeen = false;
	private joinSent = false;
	private seq = 0;
	private reconnectAttempts = 0;
	private reconnectTimer: NodeJS.Timeout | null = null;
	private closing = false;
	/** Company id → last poll time (to throttle auto-poll). */
	private lastPollAt = new Map<number, number>();

	constructor(opts: AdminClientOptions) {
		this.cfg = opts.cfg;
		this.callbacks = opts.callbacks ?? {};
		this.autoBoot = opts.autoBoot ?? true;
		this.autoReconnect = opts.autoReconnect ?? false;
		this.reconnectBaseMs = opts.reconnectBaseMs ?? 1_000;
		this.socketFactory = opts.socketFactory ?? (() => net.connect({ host: this.cfg.adminHost, port: this.cfg.adminPort }));
	}

	getStatus(): ClientStatus {
		return this.status;
	}

	/** True when TCP connected AND admin join accepted (Welcome received). */
	isAuthed(): boolean {
		return this.status === "connected" && this.joined;
	}

	async connect(timeoutMs = 10_000): Promise<void> {
		if (this.status === "connecting" || this.status === "connected") return;
		this.protocolSeen = false;
		this.joinSent = false;
		this.parser.reset();
		this.rconLines = [];
		this.setStatus("connecting");
		const sock = this.socketFactory();
		this.sock = sock;
		sock.setNoDelay(true);

		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				cleanup();
				reject(new Error(`admin connect timeout after ${timeoutMs}ms`));
			}, timeoutMs);
			const cleanup = () => {
				clearTimeout(timer);
				sock.removeListener("connect", onConnect);
				sock.removeListener("error", onError);
			};
			const onConnect = () => {
				cleanup();
				resolve();
			};
			const onError = (e: Error) => {
				cleanup();
				reject(e);
			};
			sock.once("connect", onConnect);
			sock.once("error", onError);
		});

		sock.on("data", (chunk) => this.onData(new Uint8Array(chunk)));
		sock.on("error", (e) => this.handleError(e));
		sock.on("close", () => this.handleClose());
		this.setStatus("connected");

		// 实测（2026-10-07，裸 socket 对真机）：OpenTTD 15.3 的 admin 端口
		// **先收后说**——客户端不先发字节，ServerProtocol 永远不来（3s 零字节）。
		// 所以 JOIN 立即发；ServerProtocol 到达只是兜底（joinSent 幂等）。
		if (this.autoBoot && !this.joinSent) this.boot();
	}

	/**
	 * 连接并**完成握手**（收到 ServerWelcome 才算数），带界重试。
	 *
	 * 为什么需要：OpenTTD 的 admin 端口在游戏就绪前就监听（地图生成期间）。
	 * 一次性 connect/boot 会在自举窗口里被踢（`'' has disconnected`）或被 reset
	 * （2026-10-07 真机：ECONNRESET / write EPIPE 交替出现）。
	 * 探针口径：attempts 计数进了回调（`onStatusChange` 的 detail），失败可查。
	 */
	async connectAuthed(timeoutMs = 30_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		let attempt = 0;
		let lastErr: Error | null = null;
		while (Date.now() < deadline) {
			attempt++;
			try {
				await this.connect(Math.max(1, Math.min(4_000, deadline - Date.now())));
				// 等 Welcome（= 握手完成）。半开连接在这里被丢弃并重试。
				const authDeadline = Math.min(4_000, Math.max(1, deadline - Date.now()));
				const t0 = Date.now();
				// socket 被踢（close → sock=null）就立刻结束等待进下一轮，不空转 4 s。
				while (!this.isAuthed() && this.sock !== null && Date.now() - t0 < authDeadline) {
					await new Promise((r) => setTimeout(r, 100));
				}
				if (this.isAuthed()) return;
				lastErr = new Error(`admin handshake not completed (attempt ${attempt})`);
			} catch (e) {
				lastErr = e instanceof Error ? e : new Error(String(e));
			}
			// 丢弃半开 socket，允许下一轮 connect()
			this.dropSocket();
			this.setStatus("closed", `handshake retry ${attempt}`);
			await new Promise((r) => setTimeout(r, Math.min(500 * attempt, 2_000)));
		}
		throw lastErr ?? new Error(`admin connect timed out after ${timeoutMs}ms (${attempt} attempts)`);
	}

	/** 只丢连接，不动 autoReconnect/closing（供握手重试内部用）。 */
	private dropSocket(): void {
		const sock = this.sock;
		this.sock = null;
		this.joined = false;
		if (sock) {
			sock.removeAllListeners();
			sock.destroy();
		}
	}

	/** Join + default subscriptions + initial polls. */
	boot(): void {
		this.joinSent = true;
		this.send(AdminPacketType.AdminJoin, (w) =>
			w.str(this.cfg.adminPassword).str("openttd-agent").str("0.1.0"),
		);
		for (const [type, freq] of DEFAULT_SUBSCRIBE) {
			this.send(AdminPacketType.AdminUpdateFrequency, (w) => w.uint16(type).uint16(freq));
		}
	}

	subscribe(type: AdminUpdateType, freq: AdminUpdateFrequency): void {
		this.send(AdminPacketType.AdminUpdateFrequency, (w) => w.uint16(type).uint16(freq));
	}

	poll(type: AdminUpdateType, companyOrAll = 0): void {
		this.send(AdminPacketType.AdminPoll, (w) => w.uint8(type).uint32(companyOrAll));
	}

	/** Poll date + all companies' info/economy/stats (throttled per company). */
	pollAll(): void {
		this.poll(AdminUpdateType.Date, 0);
		this.poll(AdminUpdateType.CompanyInfo, ALL_COMPANIES);
		this.poll(AdminUpdateType.CompanyEconomy, ALL_COMPANIES);
		this.poll(AdminUpdateType.CompanyStats, ALL_COMPANIES);
	}

	/** Auto-poll company economy (throttled to MIN_AUTO_POLL_INTERVAL). */
	pollCompanyEconomy(id: number): void {
		const now = Date.now();
		const last = this.lastPollAt.get(id) ?? 0;
		if (now - last < MIN_AUTO_POLL_INTERVAL) return;
		this.lastPollAt.set(id, now);
		this.poll(AdminUpdateType.CompanyEconomy, id);
	}

	rcon(command: string): void {
		this.send(AdminPacketType.AdminRemoteConsoleCommand, (w) => w.str(command));
	}

	/**
	 * Send an rcon command and wait for OpenTTD's reply (2026-09-17).
	 *
	 * Before this, every rcon was fire-and-forget (the reply packets were
	 * dropped), so a tool could not tell "the game paused" from "the command
	 * vanished" - the silent-failure class this repo keeps paying for.
	 *
	 * Completion is ADMIN_PACKET_ADMIN_RCON_END, not the first reply packet:
	 * one command legitimately yields many SERVER_RCON packets (admin_network.md
	 * :190-191). Resolves with the joined reply text, or null on timeout
	 * (timeout = "no answer", never a fabricated success).
	 */
	async rconAwait(command: string, timeoutMs = 5_000): Promise<string | null> {
		if (!this.sock) return null;
		return new Promise<string | null>((resolve) => {
			const timer = setTimeout(() => {
				const i = this.rconWaiters.findIndex((w) => w.timer === timer);
				if (i >= 0) this.rconWaiters.splice(i, 1);
				resolve(null);
			}, timeoutMs);
			this.rconWaiters.push({ resolve, timer });
			this.rcon(command);
		});
	}

	gameScript(json: string): void {
		this.send(AdminPacketType.AdminGameScript, (w) => w.str(json));
	}

	/**
	 * Send a game-script command and **await its answer** (Issue #13: the L2
	 * query tools).
	 *
	 * Why this exists: the action tools are fire-and-forget (a route takes
	 * minutes to build), but a **question** needs an answer inside the tool
	 * result - otherwise the model would have to guess and ask again. The
	 * client injects a unique `id` into the command; the GS answers with the
	 * same id (`{kind:"answer", id, ok, data}`), and the answer is matched
	 * here.
	 *
	 * A timeout resolves with **null** - the tool then says it could not
	 * confirm the answer (observe-or-refuse), never that the answer was "no".
	 */
	async gameScriptAwait(json: string, timeoutMs = 5000): Promise<Record<string, unknown> | null> {
		let payload: Record<string, unknown>;
		try {
			payload = JSON.parse(json) as Record<string, unknown>;
		} catch {
			return null;
		}
		const id = ++this.scriptAnswerSeq;
		payload.id = id;
		return new Promise<Record<string, unknown> | null>((resolve) => {
			const timer = setTimeout(() => {
				this.scriptWaiters.delete(id);
				resolve(null);
			}, timeoutMs);
			this.scriptWaiters.set(id, { resolve, timer });
			try {
				this.gameScript(JSON.stringify(payload));
			} catch {
				clearTimeout(timer);
				this.scriptWaiters.delete(id);
				resolve(null);
			}
		});
	}

	chat(message: string): void {
		this.send(AdminPacketType.AdminChat, (w) => w.uint32(0).uint8(0).str(message));
	}

	ping(): void {
		this.send(AdminPacketType.AdminPing, () => {});
	}

	quit(): void {
		try {
			this.send(AdminPacketType.AdminQuit, () => {});
		} catch {
			/* ignore */
		}
	}

	/** Graceful teardown: destroy socket + disable reconnect.
	 *
	 * NOTE: we deliberately do NOT send AdminQuit. Empirically (OpenTTD 15.0,
	 * SPEC §10.8) sending AdminQuit then destroying triggers an abort in
	 * the server's ServerNetworkAdminSocketHandler::OTTD_CloseConnection path
	 * (use-after-free in the admin receive loop). The server detects the TCP EOF
	 * from socket destroy and cleans up cleanly. */
	close(): void {
		this.closing = true;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		this.clearPendingWaiters();
		this.parser.reset();
		this.sock?.destroy();
		this.sock = null;
		this.setStatus("closed");
	}

	// -- internals -------------------------------------------------------

	private setStatus(s: ClientStatus, detail?: string): void {
		this.status = s;
		this.callbacks.onStatusChange?.(s, detail);
	}

	private send(type: number, fill: (w: FrameWriter) => void): void {
		if (!this.sock || this.status !== "connected") {
			throw new Error(`cannot send ${type} while status=${this.status}`);
		}
		const w = new FrameWriter();
		fill(w);
		this.sock.write(Buffer.from(w.build(type)));
	}

	private onData(chunk: Uint8Array): void {
		let packets: RawPacket[];
		try {
			packets = this.parser.push(chunk);
		} catch (e) {
			this.handleError(e instanceof Error ? e : new Error(String(e)));
			this.sock?.destroy();
			return;
		}
		for (const pkt of packets) {
			this.dispatch(pkt);
		}
	}

	private dispatch(pkt: RawPacket): void {
		switch (pkt.type) {
			case AdminPacketType.ServerProtocol: {
				this.protocolSeen = true;
				if (this.autoBoot && !this.joinSent) this.boot();
				return;
			}
			case AdminPacketType.ServerPong:
				return; // ignored (ping reply)
			case AdminPacketType.ServerWelcome: {
				const info = decodeWelcome(pkt.payload);
				this.joined = true;
				this.reconnectAttempts = 0;
				if (info) this.callbacks.onWelcome?.(info);
				// initial snapshot
				this.pollAll();
				return;
			}
			case AdminPacketType.ServerRconEnd: {
				// The command finished: hand the collected reply lines to the OLDEST
				// pending awaiter. Replies are serialized on the wire, so FIFO is
				// exact - and it has to be FIFO because OpenTTD does not echo the
				// command text (measured 2026-09-17).
				const w = this.rconWaiters.shift();
				if (w) {
					clearTimeout(w.timer);
					w.resolve(this.rconLines.join("\n"));
				}
				this.rconLines = [];
				return;
			}
			case AdminPacketType.ServerRcon: {
				// One line of a command's reply. Collected for rconAwait AND emitted
				// as a normal event so the run log shows what the game answered.
				const r = decodeServerRconResponse(pkt.payload);
				this.rconLines.push(r.message);
				this.emit(handleServerPacket(pkt, this.seq++, Date.now()));
				return;
			}
			case AdminPacketType.ServerCompanyNew: {
				// remember company id for later polling
				const id = pkt.payload[0] ?? 0;
				this.pollCompanyEconomy(id);
				this.emit(handleServerPacket(pkt, this.seq++, Date.now()));
				return;
			}
			case AdminPacketType.ServerFull:
			case AdminPacketType.ServerBanned:
			case AdminPacketType.ServerError: {
				const msg = decodeErrorText(pkt);
				this.callbacks.onError?.(`server:${pkt.type}`, msg);
				return;
			}
			default: {
				this.emit(handleServerPacket(pkt, this.seq++, Date.now()));
			}
		}
	}

	/**
	 * Pending rconAwait calls (FIFO).
	 *
	 * FIFO, not keyed by command: OpenTTD does NOT echo the command in its
	 * SERVER_RCON replies (measured 2026-09-17: the command field came back
	 * empty), and one command produces MANY reply packets followed by a single
	 * ADMIN_PACKET_ADMIN_RCON_END (Resources/docs/admin_network.md:190-191).
	 * Matching by command text therefore cannot work; matching by arrival order
	 * can, because replies are serialized on the wire.
	 */
	private rconWaiters: { resolve: (m: string | null) => void; timer: NodeJS.Timeout }[] = [];
	private rconLines: string[] = [];

	/** Pending game-script answers, keyed by the id we injected. */
	private scriptWaiters = new Map<number, { resolve: (p: Record<string, unknown> | null) => void; timer: NodeJS.Timeout }>();
	/** The id counter for `gameScriptAwait`. */
	private scriptAnswerSeq = 0;

	private emit(ev: GameEvent | null): void {
		try {
			if (ev) {
				this.resolveScriptAnswer(ev);
				this.callbacks.onEvent?.(ev);
			}
		} catch (e) {
			// 回调坏了 ≠ 连接坏了：报错上报，但**不**把状态置为 error
			// （2026-11-29 真机：TDZ 的 ReferenceError 把连接判死 ⇒ 观察进程崩掉）。
			const err = e instanceof Error ? e : new Error(String(e));
			this.callbacks.onError?.("callback", err.message);
		}
	}

	/** Match a GS answer (`{kind:"answer", id, …}`) to the waiting call. */
	private resolveScriptAnswer(ev: GameEvent): void {
		if (ev.kind !== "gamescript") return;
		const payload = ev.payload as Record<string, unknown> | undefined;
		if (!payload || payload.kind !== "answer") return;
		const id = Number(payload.id);
		if (!Number.isInteger(id)) return;
		const waiter = this.scriptWaiters.get(id);
		if (!waiter) return;
		this.scriptWaiters.delete(id);
		clearTimeout(waiter.timer);
		waiter.resolve(payload);
	}

	private handleError(e: Error): void {
		this.setStatus("error", e.message);
		this.callbacks.onError?.("socket", e.message);
	}

	private clearPendingWaiters(): void {
		for (const w of this.rconWaiters.splice(0)) {
			clearTimeout(w.timer);
			w.resolve(null);
		}
		this.rconLines = [];
		for (const [, w] of this.scriptWaiters) {
			clearTimeout(w.timer);
			w.resolve(null);
		}
		this.scriptWaiters.clear();
	}

	private handleClose(): void {
		this.sock = null;
		this.joined = false;
		this.parser.reset();
		this.clearPendingWaiters();
		if (this.closing) return;
		this.setStatus("closed");
		if (this.autoReconnect) this.scheduleReconnect();
	}

	private scheduleReconnect(): void {
		if (this.reconnectTimer) return;
		const delay = Math.min(this.reconnectBaseMs * 2 ** this.reconnectAttempts, MAX_RECONNECT_MS);
		this.reconnectAttempts++;
		this.setStatus("connecting", `reconnect in ${delay}ms`);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			if (this.closing) return;
			this.connect()
				.catch(() => this.handleClose()); // will re-schedule（JOIN 由 ServerProtocol 驱动）
		}, delay);
	}
}

function decodeErrorText(pkt: RawPacket): string {
	// ServerFull/Banned/Error carry a single NUL-terminated error string
	// (network_admin.cpp SendError: Send_string(GetNetworkErrorMsg(error))).
	try {
		const r = new ByteReader(pkt.payload);
		return r.cstr() || "(no detail)";
	} catch {
		return "(no detail)";
	}
}
