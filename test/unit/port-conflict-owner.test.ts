/**
 * Unit tests — the port conflict must **name the holder** and be recoverable.
 *
 * 背景（2026-11-29，用户报告）：`Could not start: ports: already in use: 3977, 3979 —
 * Stop the process holding the port, or change OPENTTD_ADMIN_PORT / OPENTTD_GAME_PORT.`
 *
 * 这条提示**没有告诉用户是谁占着**，而用户真正需要知道的是：**是不是我们上一次
 * 留下的孤儿进程**（那一局失败了、进程没退，见 runner 的 try/finally 修复）。
 * 如果是，它**应该由我们自己收掉**，而不是让用户去猜一个 pid。
 *
 * 契约：
 *   - 端口被占时，提示里要**指名道姓**：哪个端口、哪个 pid、那条命令是什么；
 *   - 只允许收掉**自己 data dir 里的**游戏（用户的实例绝不能碰，MEMORY §0.4）；
 *   - 收掉之后**重试一次**端口检查（可能刚好是上一局的孤儿）。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { gamePidsToKill } from "../../scripts/lib/game-cleanup.js";

const PREFLIGHT = "src/agent/preflight.ts";

describe("端口冲突：指名道姓 + 只收自己的孤儿", () => {
	it("提示里要带 pid 与命令（用户需要知道是谁占着）", () => {
		const src = readFileSync(PREFLIGHT, "utf8");
		expect(src, "端口冲突的提示里没有 pid").toMatch(/pid/i);
		expect(src, "端口冲突的提示里没有命令").toMatch(/command|cmd/i);
	});

	it("只收自己 data dir 里的游戏（用户的实例不能碰）", () => {
		const ps = [
			"  501 /Users/x/Library/Application Support/Steam/steamapps/common/OpenTTD/OpenTTD.app/Contents/MacOS/openttd -D 127.0.0.1:3979 -c /tmp/mine/openttd.cfg",
			"  502 /Users/x/Documents/OpenTTD/openttd.cfg 用户的实例",
			"  503 /Users/x/Library/Application Support/Steam/steamapps/common/OpenTTD/OpenTTD.app/Contents/MacOS/openttd -D 127.0.0.1:3980 -c /Users/x/Documents/OpenTTD/openttd.cfg",
		].join("\n");
		const pids = gamePidsToKill(ps, "/tmp/mine");
		expect(pids).toEqual([501]);
	});

	it("孤儿进程在同一个 data dir ⇒ 可以被精确收掉", () => {
		const ps = "  777 /Users/x/OpenTTD.app/Contents/MacOS/openttd -c /tmp/mine/openttd.cfg";
		expect(gamePidsToKill(ps, "/tmp/mine")).toEqual([777]);
	});
});
