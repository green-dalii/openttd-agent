/**
 * 定期把公司经济拉进曲线（让两次采样之间的曲线是新的）。
 *
 * 职责: 只做「周期 poll」这一件事，且**在 socket 断开时不抛异常**。
 * 禁止: 把一次断线变成进程死亡 —— 2026-11-29 真机：watch 模式的裸 connect 被
 * OpenTTD 的自举窗口 reset，随后 poll 抛 `cannot send 3 while status=closed`
 * ⇒ 未捕获异常 ⇒ 整条观测链死掉。断线时**跳过**这一轮即可（客户端自己会重连）。
 */

import { AdminUpdateType } from "./admin-protocol.js";

/** 需要的那一小部分 AdminClient（便于单测用假实现）。 */
export interface EconomyPollClient {
	/** 握手完成且 socket 仍在？ */
	isAuthed(): boolean;
	pollCompanyEconomy(companyId: number): void;
	poll(updateType: number, id: number): void;
}

/** 需要的那一小部分 WorldState（公司列表的来源）。 */
export interface EconomyPollWorld {
	snapshot(): { companies: Map<number, unknown> };
}

export interface EconomyPoll {
	stop(): void;
}

/**
 * 起一个周期 poll；返回的 `stop()` 必须被调用（否则定时器泄漏）。
 *
 * @param client  admin 客户端（断开时本函数**不**发任何包）
 * @param world   世界状态（公司列表）
 * @param intervalMs 轮询间隔
 */
export function startEconomyPoll(
	client: EconomyPollClient,
	world: EconomyPollWorld,
	intervalMs: number,
): EconomyPoll {
	const timer = setInterval(() => {
		// socket 不在 ⇒ 这一轮跳过（客户端自己会重连，重连后继续 poll）。
		if (!client.isAuthed()) return;
		try {
			const snap = world.snapshot();
			for (const [id] of snap.companies) {
				client.pollCompanyEconomy(id);
			}
			// 也 poll 一下日期，好让「今天」保持新鲜。
			client.poll(AdminUpdateType.Date, 0);
		} catch {
			// 一次坏 poll 不该把观察进程带走。
		}
	}, intervalMs);
	timer.unref?.();
	return {
		stop: () => {
			clearInterval(timer);
		},
	};
}
