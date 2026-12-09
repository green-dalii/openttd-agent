/**
 * 批量实验的端口与**交互式 Dashboard** 的端口不是同一组。
 *
 * 背景（2026-12-09 真机）：Dashboard 的「开始」按钮起游戏时用默认端口
 * 3977/3979，而批量实验 runner **也**用默认端口（它没设这两个环境变量）
 * ⇒ 只要有一个批次在跑，Dashboard 就**必然**起不了游戏 ⇒ 报错点名了占用者
 * （`/tmp/n1pb/pair-1-seed11/openttd`）⇒ 人以为自己撞上了别人的东西，
 * 其实撞上的是**同一台机器上的另一个使用者**。
 *
 * ⇒ 规则：**两个使用者各占一段端口**。Dashboard 的默认（3977/3979）不动
 * （那是操作者脚本里写着的地址），实验 runner 默认用自己的段（4977/4979）；
 * 操作者显式设了环境变量就尊重它（那是他的选择）。
 *
 * 这条守卫锁住「默认不撞」：以后有人改了任一侧的默认值而忘了另一侧，
 * 测试会红。
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { experimentPorts } from "../../scripts/lib/experiment-ports.js";

describe("批量实验的端口", () => {
	it("默认**不与** Dashboard 的默认端口相同（否则实验会挡住「开始」）", () => {
		const dashboard = loadConfig({} as NodeJS.ProcessEnv);
		const ports = experimentPorts({} as NodeJS.ProcessEnv);
		expect(ports.adminPort, "实验的 admin 端口不能等于 Dashboard 的默认").not.toBe(dashboard.adminPort);
		expect(ports.gamePort, "实验的 game 端口不能等于 Dashboard 的默认").not.toBe(dashboard.gamePort);
	});

	it("admin 与 game 端口必须不同（游戏自己的校验也会拒绝）", () => {
		const ports = experimentPorts({} as NodeJS.ProcessEnv);
		expect(ports.adminPort).not.toBe(ports.gamePort);
	});

	it("操作者显式设了环境变量就**尊重它**（那是他自己的选择）", () => {
		const ports = experimentPorts({
			OPENTTD_ADMIN_PORT: "5101",
			OPENTTD_GAME_PORT: "5103",
		} as NodeJS.ProcessEnv);
		expect(ports.adminPort).toBe(5101);
		expect(ports.gamePort).toBe(5103);
	});
});
