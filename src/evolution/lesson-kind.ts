/**
 * What a lesson is **about** — two kinds, decided by the server.
 *
 * 职责: 把一条 lesson 归到**闭集**的两个类别之一，并给每个类别一句服务端措辞。
 * 禁止: 在这里写判断逻辑以外的东西（不读盘、不改 lesson）。
 *
 * 为什么需要这个分类（DASHBOARD-VISUALIZATION-PLAN P2-4 / E4）：
 * 页面原来把两类东西混在一张列表里 ——
 *   - 「关于**动作**」：agent 自己做了什么，做完发生了什么
 *     （"Route jobs 101, 102 … were each reported built by the executor"）
 *   - 「关于**结果**」：这一局结束时的读数
 *     （"The run finished with 20 stations."）
 * 结果是读者在一堵字墙里找不到「上一局到底做了什么、做完有没有用」。
 *
 * 为什么分界线是 `construction` 这个**实测读数**：
 * 本仓库的经验是**观测**，不是指令（R2，`kind: "do"|"dont"` 已退役）—— 所以
 * 「行动指南」不能变成「该做什么」。真正的分界是**这条观测量的是动作还是结果**：
 *   - `construction` 量的是**引擎报告完成了哪些施工** ⇒ 讲的是 agent 做过什么；
 *   - 其它量（交付 / 钱 / 车辆 / 站点 / 收入 / 每游戏日交付）量的是**这一局的
 *     结果读数** ⇒ 讲的是世界变成了什么样。
 * 分类**只读服务端自己的字段**（`outcome.metric`）⇒ 页面不需要、也不允许自己判断。
 *
 * 措辞由服务端给（英文），页面按 id 本地化（D104）⇒ 中文界面不会出现英文句子。
 */

/** The closed set of lesson kinds. The page may not invent a third. */
export const LESSON_KIND_IDS = ["action", "result"] as const;

export type LessonKindId = (typeof LESSON_KIND_IDS)[number];

/** The server's wording for one kind (the page localizes by id). */
export interface LessonKind {
	id: LessonKindId;
	/** Short label for the badge. */
	label: string;
	/** One sentence saying what this kind of observation is about. */
	hint: string;
}

const KINDS: Record<LessonKindId, LessonKind> = {
	action: {
		id: "action",
		label: "what was done",
		hint: "what the agent did, and what the engine reported afterwards",
	},
	result: {
		id: "result",
		label: "how it ended",
		hint: "a reading of how the game ended",
	},
};

/** The server's wording for a kind id. Never a raw id on screen. */
export function describeLessonKind(id: LessonKindId): LessonKind {
	return KINDS[id];
}

/**
 * The kind of one lesson, decided by its measured quantity.
 *
 * `construction` is the only metric that measures **the agent's own building**
 * (the executor's reported completions); every other metric measures how the
 * game ended.
 */
export function lessonKindId(outcome: { metric?: string } | undefined): LessonKindId {
	return outcome?.metric === "construction" ? "action" : "result";
}
