> **冻结归档（2026-12-03）**：本文件是 `MEMORY.md` 里 **D138–D145** 的完整叙述
> （"现象 → 根因 → 规则"三段式），**不是当前权威**、**不再维护**。
>
> **归档理由**：`MEMORY.md` 的行数预算（`AGENTS.md` §9.1b：750 行）是**硬门禁**，
> 而它该装的是**索引 + 近期全文**。D162/D163 两条新教训要进全文，就得让出位置 ⇒
> D138–D145（watch 连接 / Providers 锁死 / 剪枝按条数 / 刷新失败 / 失败运行泄漏 /
> transcript 装什么 / 图例形状签名，2026-11-29～30）的**规则已在代码与测试里**，
> 全文留在这里按 id 查。
>
> **权威位置**：`MEMORY.md`（索引 + 近期全文）；本文件（D138–D145 的完整叙述）。

### D138 —— **回调在 connect 期间就会触发**（2026-11-29，watch 模式真机直接死掉）

**现象**：启动 watch 模式 ⇒ 进程在十几秒后**自己没了**：`admin client error: write EPIPE`
⇒ `fatal: cannot send 3 while status=closed` ⇒ 页面 404。dashboard 的"看真实数据"这件事直接做不了。

**根因（三层叠在一起，前一层掩盖后一层）**：
1. OpenTTD 的 admin 端口在**自举窗口**（地图生成期）就监听 ⇒ 裸 `connect()` 会被 reset
   ⇒ watch 用的是裸 connect（agent 路径用的是 `connectAuthed`）⇒ 观察进程**没等到握手**就断了。
2. 握手一旦真的完成，**第二层露头**：`onEvent`/`onWelcome` 回调**在 `connect` 期间就会触发**
   ⇒ watch 里 `const session` 建在 client **之后** ⇒ TDZ（`Cannot access 'session' before
   initialization`）⇒ 第 1 层的 EPIPE 一直把它盖着，看起来"只是网络抖动"。
3. 回调抛错 ⇒ client 把状态置成 `error` ⇒ 之后每个 poll 都抛 `cannot send … while status=error`
   ⇒ 未捕获异常 ⇒ **进程死**（一次回调的 bug 被放大成整条观测链的中断）。

**规则**：
① 想要**可用**的 admin 会话就走 `connectAuthed`（等 ServerWelcome）；裸 `connect` 只给一次性探针。
② **回调里能碰到的东西，必须在 client 之前建好**（或提前 `let` 声明）——回调不是"以后才跑"。
③ **回调抛错 ≠ 连接坏** ⇒ 上报（`onError("callback", …)`）但**不**把状态判死。
④ 周期 poll 在 socket 不在时**跳过**；一次坏 poll **不掀翻进程**。

**守卫**：`test/unit/admin-connect-and-poll.test.ts`（静态守卫：调用方一律 `connectAuthed`；
SessionStore 必须先于 AdminClient）+ `test/unit/admin-client.test.ts`（回调抛错后连接仍可用）。
**守卫**：`test/unit/admin-connect-and-poll.test.ts`（静态守卫：调用方一律 `connectAuthed`；
SessionStore 必须先于 AdminClient）+ `test/unit/admin-client.test.ts`（回调抛错后连接仍可用）。

### D139 —— **两个动作可以互相把对方锁死**（2026-11-29，用户在 Providers 页撞上）

**现象**：填好 key、选好 `minimax-cn`，点「刷新模型列表」⇒ 报
`The provider did not answer with a model list. / no_credential` ⇒ 页面死路。

**根因（两个拒绝彼此）**：
1. 「保存」会先校验模型 ⇒ 模型不在内置目录里就拒 ⇒ 而 `minimax-cn` 的内置快照只有
   `MiniMax-M2.7` / `MiniMax-M2.7-highspeed` / `MiniMax-M3` ⇒ **`MiniMax-M3.1-Flash` 不在里面**
   （它只能靠**联网刷新**才看得见）。
2. 「刷新」要联网 ⇒ 未认证的刷新被 provider 层跳过 ⇒ **没有存好的 key 就没有刷新** ⇒
   ⇒ 刷新前没有 key，存 key 前没有合法模型 ⇒ 两条路互相锁死。

⇒ ⇒ 关键的一句：**key 是 provider 级事实**（这个 provider 要认证），**模型是选择级事实**
（这一局用哪个）⇒ ⇒ 二者不该被绑在一起校验。

**规则**：
① **key 必须能单独存**（不需要任何模型）⇒ `POST /api/llm/credentials/:id`。
② 保存时**先落 key，再验模型**：模型不认识只该拒「选择」，不该连 key 一起拒。
③ 页面点「刷新」时**先把输入框里的 key 存下来**再联网（否则用户填了 key 也没人用）。
④ 凡是「A 需要 B 的产物，B 需要 A 的产物」，先问「**谁先落盘**」——落盘顺序错了就是死锁。

**守卫**：`test/unit/llm-api.test.ts`（模型不认识时 key 仍然存下来；凭据可单独存）、
`test/unit/web-api.test.ts`（POST /api/llm/credentials/:id）、
`test/unit/providers-save.test.ts`（刷新先落 key）。真机验证：存 key 之后刷新**越过凭据闸**
（换成 401 ⇒ 说明请求真的发出去了）。
**守卫**：`test/unit/llm-api.test.ts`（模型不认识时 key 仍然存下来；凭据可单独存）、
`test/unit/web-api.test.ts`（POST /api/llm/credentials/:id）、
`test/unit/providers-save.test.ts`（刷新先落 key）。真机验证：存 key 之后刷新**越过凭据闸**
（换成 401 ⇒ 说明请求真的发出去了）。

### D140 —— **剪枝按「条数」算，就不是成本上限**（2026-11-29，N1 的账单成因）

**现象**：N1 的一局 250 游戏日烧 **65–83 万 token**（11–17 次决策）⇒ 峰值请求 **87–108k token**
⇒ ⇒ 记忆问题要 ~500 对 ≈ 12.5 亿 token ⇒ **买不起**。

**根因**：上下文剪枝只按**条数**（最近 40 条消息）⇒ 而一条 observe 的载荷是**几千 token 的 JSON**
⇒ ⇒ 每次请求都重发整份 transcript ⇒ ⇒ **成本随决策数近似线性地涨**，而不是有界的。

**规则**：
① 上下文要有 **token 上界**（按 token 剪，不按条数）；窗口按条数只是"留多少历史"，不是成本上限。
② 剪枝的切口**不许留下孤立的 toolResult**（它的 toolCall 已被丢掉 ⇒ provider 会拒绝这个形状）。
③ **当前这次决策必须永远看得见**（哪怕它自己就超预算）——agent 看不见自己这轮在做什么等于瞎了。
④ 改了上下文预算就改了「模型看到的东西」⇒ 必须**进 manifest**（否则两局看起来一样，其实不可比）。
⑤ 默认值**先别翻**：加了旋钮、量过、再翻（默认值一翻，旧数据就是「改前基线」）。

**守卫**：`test/unit/agent-context-audit.test.ts`（预算生效、最近的必须留着、孤立 toolResult 不留、
当前决策可见、成本不随决策数增长）+ `test/unit/scaffold-knobs.test.ts`（旋钮解析与非法值报错）。


### D142 —— **「没问到」不等于「没有」**（2026-11-29，用户 e2e 全面失败的第一环）

**现象**：用户在 Providers 页点「刷新模型列表」⇒ 刷新失败 ⇒ 之后**每一局**都报
`provider "minimax-cn" does not know model "MiniMax-M3.1-Flash" - press "Refresh from provider"`。
那台机器上 `models-cache.json` 里 `minimax-cn.models` 是 **空数组**。

**根因**：`minimax-cn` 的 `/v1/models` **恒 401**（路由存在、凭据被拒；见 SPEC §10.116）
⇒ 刷新函数**返回空数组** ⇒ pi-ai 把它当作「新的完整列表」**持久化**
⇒ 覆盖层里那条唯一能用的模型被**抹掉** ⇒ 目录里再没有它 ⇒ 保存过的选择变成 `unknown model`。
**失败刷新把成功刷新得到的东西删了。**

**规则**：
① **失败不许写成空**——刷新失败时返回**上一次已知的列表**（缓存的写策略是「只有拿到更好的才写」）。
② 「刷新失败」与「这个 provider 没有模型」是**两件事**，不许折叠成一个空列表。
③ 覆盖层的读法：**缓存**（miss 时回落到内置快照），不是**真值**。
④ 守卫要断言**两条**面：持久化文件与内存列表——只测内存会漏掉落盘那一次清空。

**守卫**：`test/unit/overlay-keep-on-failure.test.ts`（失败刷新后，落盘与内存**都**还留着
`MiniMax-M3.1-Flash`；成功刷新仍写入新模型）+ `test/unit/live-catalog.test.ts`。
**真机**：失败刷新（401）后 `models-cache.json` 仍含 `MiniMax-M3.1-Flash`。

### D143 —— **失败的运行必须把机器还回去**（2026-11-29，用户 e2e 全面失败的第二环）

**现象**：用户的 e2e 报 `Could not start: ports: already in use: 3977, 3979`；而那两局
（一次失败、一次没跑起来）的 OpenTTD 进程**还活着**。

**根因**：`runAgent` 先启动游戏（`mgr.start()`），**之后**才在 `buildBrain` 处抛
`unknown model` ⇒ 异常路径**没有走 teardown** ⇒ 游戏进程活着 ⇒ 端口被占 ⇒
下一局只看到一句误导性的「端口被占」，用户以为是自己配错了。

**规则**：
① **谁启动谁结束**：进程管理器归 wrapper 所有（`try/finally`），任何异常路径都必须 `stop()`。
② 幂等标志**不能复用** `stopRequested`（Ctrl-C 也会设它 ⇒ 复用会跳过清理）。
③ 端口冲突**要指名道姓**：pid + 完整命令行。光说「端口被占」等于把排查成本推给用户。
④ **可以自己收掉自己 data dir 的孤儿**（上一局失败留下的游戏）⇒ 用户什么都不用做；
   但**只**收端口持有者且命令行指向**自己 data dir** 的（用户的实例绝不能碰，MEMORY §0.4）。
⑤ **绝不按命令行模式扫进程**：`ps | grep openttd` 会把**提到这条路径的父 shell** 一起匹配
   ⇒ 探针曾**把自己杀掉**（2026-11-29 真机：脚本被 SIGTERM 打断）⇒ 只按**端口持有者**收。

**守卫**：`test/unit/runner-cleanup-on-failure.test.ts`（wrapper 的 `try/finally` + 幂等标志
不复用 `stopRequested`）+ `test/unit/port-conflict-owner.test.ts`（提示里有 pid 与命令行；
只收自己 data dir 的游戏）。
**真机**：失败的一局之后 3991/3993 **已释放**；自己 data dir 的孤儿被自动收掉；
**外来占用者不被杀、但被指名**（pid + 完整命令行）。

### D144 —— **transcript 装的是「模型做了什么」，不是「世界当时是什么样」**（2026-11-30，PR-1 降成本）

**现象**：N1 的一局 250 游戏日烧 **65–83 万 token**（峰值请求 87–108k）⇒ 记忆问题要 ~500 对 ⇒ **买不起**。

**根因（量出来的，不是猜的）**：模型每次决策看到**两份同样的世界** ——
① 决策上下文的规范投影（`worldFacts`，实测 **9.3k 字符**）；
② transcript 里 `observe()` 的结果（实测 **8.9k 字符**）。
而 transcript **永久保留**每一份 ⇒ 每次请求都在重发「十几个决策之前的世界」
⇒ 成本随决策数近似线性地涨。**投影一次（D2）不等于只读一次** —— D2 修的是
「同一份事实有两种形状」，没修「同一份事实在两个地方各存一份」。

**修法（两条，各带测量）**：
① **旧的世界副本收掉**：旧决策提示里的世界字段（城镇/货种/车型/累计）与旧 `observe()`
   结果变成一句话；**行动**（`sinceLastDecision`、模型的话、工具调用）与**当前决策**一个字不动。
   `tool_use` 必须配 `tool_result` ⇒ 结果只能**缩短**，不能删。
② **决策事实用紧凑 JSON**：`JSON.stringify(context, null, 1)` 比紧凑版**大 59%**（同一份事实）。

**实测**（12 次决策的合成 transcript，含每次都付的系统提示 + 工具 schema）：
峰值请求 **56,925 → 7,914 token**、整局 **388,740 → 87,972**（**−77%**）。

**规则**：
① **重复的不是信息，是钱** —— 删掉重复的那份**不丢信息**（当前提示里就有新的）。
② 剪的时候**只删事实，不删行动** ⇒ agent 仍然能复盘自己做过什么。
③ **当前决策一个字不动**（看不见自己这轮在做什么等于瞎了）。
④ **形状不能破**：`tool_use` 必须配 `tool_result` ⇒ 只能缩短，不能删。
⑤ **测量要离线可复现**：用真实载荷尺寸造合成 transcript ⇒ **零 token** 就能量成本
   ⇒ 别等有 key 才量（这次就是零 token 量出来的）。
⑥ **成本是脚手架的属性**（D137 的延伸）⇒ 脚手架一改，**旧数据全部作废**（改前基线）。

**守卫**：`test/unit/scaffold-token-cost.test.ts`（事实块紧凑且信息无损；旧的世界副本被收掉；
当前决策与行动一个字不动；别的工具的结果不动；token 至少省到 1/4）。

### D145 —— **图表的「形状签名」不含关键字段 ⇒ 换意义时图例会撒谎**（2026-11-30，PR-2 的真机验证）

**现象**：给 History 的能力图加第三个分母（每决策）后，真机截图里**数字换了、图例没换**：
曲线已经是 per-decision 的读数，图例仍写着 "Delivered / line"。

**根因**：图表的复用判据是**形状签名**（`shapeSignature`），它**刻意不含**系列显示名
（Live 页的系列名是公司名，每帧都变 ⇒ 含它就每帧重建：40 秒 23 个实例、34 万次 DOM 变更）
⇒ 于是设计上改用调用方给的 `key`（"这张图画的是什么"）——**但 `key` 从来没被传进 opts**
（`lineOpts` / `stackedOpts` / `stackedAreaOpts` 都没写它）⇒ `shapeSignature` 读到的永远是
`undefined` ⇒ **换 key 不重建** ⇒ 图被复用（只 `setData`）⇒ **图例、轴格式都留在旧值**。

**为什么单测没抓住**：那条单测的标题写着"形状变了（高度 / key / 系列数）必须重建"，
但它数到的 3 次重建其实来自**高度**与**系列数**，**key 那一次根本没重建** ⇒ 测试是绿的、
行为是错的 ⇒ ⇒ **单测钉住的是当���的行为，不是它声称的契约**。

**规则**：
① **"换意义"与"换数据"必须分开**：意义变（指标 / 分母 / 单位 / 口径）⇒ 换 `key` ⇒ **重建**；
   数据变 ⇒ 只 `setData`（这样读者刚拖出来的缩放不会丢）。
② **签名里没有的字段 = 复用时不会更新**（图例、轴格式都在 opts 里）⇒ 加新维度时先问
   "它在签名里吗"。
③ 断言要对着**契约**写（"换 key ⇒ 重建"），不要对着**当前计数**写；真机还要**看图**
   （AGENTS §5.2.7：数字探针看不见"标签撒谎"）。
④ **"数字对了"不等于"图对了"**：数字与标签必须**同时**被断言。

**守卫**：`test/unit/ucharts.test.ts`（`key` 进 opts；换 key ⇒ 重建（4 次）；只改数据 ⇒ 不重建）；
真机探针 `.scratch/decision-axis-probe.mjs`（真浏览器：切分母 ⇒ 图例跟着换 + 控制台 0 错）。
