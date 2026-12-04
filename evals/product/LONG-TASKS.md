# 长程任务集（真实模型多步任务）

`task-suite-long.cjs` —— 与 `task-suite.cjs` 平行的一套任务，目标是**测产品能否承载长程任务**，不是给模型打分。

## 与主任务集的区别

|           | `task-suite.cjs`                                       | `task-suite-long.cjs`                         |
| --------- | ------------------------------------------------------ | --------------------------------------------- |
| 步骤      | 单文件写入，1 轮完成（记录里 write-single 全程 ~2.7s） | 多文件、多步骤，轮次由模型决定                |
| mock 剧本 | 有 `rounds` 固定剧本                                   | 无剧本（真实模型自主决策）                    |
| 运行模式  | mock + real 都跑                                       | **仅 real**（mock 模式自动 SKIP）             |
| 超时      | 180s 默认                                              | 10 分钟下限，可用任务 `timeoutMs` 覆盖        |
| 预置输入  | 无                                                     | `seed` 字段（项目目录创建后、模型动手前写入） |

## 设计约束

1. **验收全部读文件 / 可复跑命令**——不评判模型说了什么。每个任务的 `checks` 都能被独立执行。
2. **不依赖网络与 npm install**——沙箱无外网，任务里明确要求零依赖。
3. **prompt 只给目标与硬约束，不给步骤**——测的是产品编排能力，不是提示工程。

## 现有任务

| id                           | 考察点                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `long-csv-report`            | 读输入 → 写脚本 → 跑 → 产出结构化汇总；缺失值处理与排序                                                                                                           |
| `long-refactor-module`       | 拆分单文件为多模块且对外行为不变（回归意识）                                                                                                                      |
| `long-fix-bug-suite`         | 读失败测试 → 定位缺陷 → 改源码 → 全绿；不得改测试                                                                                                                 |
| `long-second-task-isolation` | 交付后点「新问题」再交付；压确认位归零与旧产物留存（唯一多回合任务）                                                                                              |
| `long-deep-iteration`        | **压力探针**：预置 12 条断言的 `verify.js`（不得改），要求实现 `tasklib.js` 迭代到 ALL-PASS；压深度与 100 条消息压缩线（**回合数已不再是闸门**——见下）            |
| `long-compaction-trigger`    | **压缩线真实触发探针**：逐文件读入 42 个纯中文密集文档建索引，请求量跨 1M 窗口 60%（600K）→ 断言 `conversation.compacted ≥ 1`（唯一能到达触发线的任务形态——见下） |

### `long-deep-iteration`（2026-12-04，唯一压力探针）

前四个长任务实测最深 ~20 回合、153 s，离压缩线 `history.length > 100` 尚远
（每次带工具回合产生 3+ 条 history，约 30+ 回合跨线）。本任务用 12 条断言迫使模型进入
「跑 → 看 FAIL → 改 → 再跑」循环，回合数自然顶到 30–40。

**2026-12-04 语义变更**：回合数已不再是终止条件（`depth >= 40` 硬闸与 T4 回合数分支已删除，
用户裁定「任务的目的就是完成，或证明推进不下去，不是限制回合」）。推进不下去现在由
`detectChainStall` 判定：连续 8 轮无副作用产出 → 补催（silent），升级 2 次仍无产出 → 转人工。
本探针仍有效——它是「深迭代是否会被新停滞判定误伤」的压力源，而不是「撑到回合上限」。

判定器自检已做（本仓库纪律）：正解 `ALL-PASS`，错解 7/12 FAIL——验收器有区分能力。
`timeoutMs` 设 1500 s（25 分钟）——这是模型自主迭代的真实耗时，不是基础设施慢。

`long-second-task-isolation` 用 `secondTask` 字段描述第二回合，harness 会在第一回合收口后点「新问题」再驱动一遍。它同时锁住两条**产品语义**（实测确认，非缺陷）：

1. 「新问题」不切回启动页，而是在工作区对话区显示启动卡片（`.nf-chat__input` 可用，不在 `.nf-start__input`）。
2. 「新问题」只换会话不换项目目录——`handleUserMessage` 的条件是 `!rootPath && onProjectCreated`，`rootPath` 仍在。同项目多个问题共享产物目录是有意设计（检查改为「恰好 1 个项目目录」，而不是凭空假设的「两个独立目录」）。

### `long-compaction-trigger`（2026-12-05，压缩线真实触发判据）

**为什么需要它**：ADR-022 的触发线是「估算 ≥ 上下文窗口 60%」（DeepSeek 系 1M → 600K token）。
真实任务工具结果被产品截断（read 16,000 字符/条、bash 2,000），正常 20–40 回合只有十几年万
token——**永远够不到 600K**，压缩路径此前只有 mock 存档的 L3 承载。本任务把「读入体量」本身
做成任务要求：`seed` 预置 42 个**纯中文密集**文档（汉字与中文标点 ≈1 token/字，每文件 16,053
字符 ≈15.2K token；首版语料混有大量数字/空格按 ASCII 1/4 计，实测每文件只 12K token、42 文件
≈50.7 万，三轮真实跑都没跨线——**语料密度必须按产品估算器实算，不能凭字符数直觉**），
逐文件 `read` 回填进入下轮请求 → 估算在第 40 个文件后越过 600K。

**任务设计**：模型被要求「逐个处理——读一个写一行索引」，因为压缩后早先文件内容不在上下文里，
进度必须落盘（这也顺带验证了压缩后任务仍可持续推进）。判定 5 项全部客观：交付文件存在、
index 覆盖 42 且摘要 40–80 汉字、校验脚本可复跑打印 INDEX-OK、**`conversation.compacted ≥ 1`**
（main 发的权威事件）、摘要不重复。检查 ctx 还带 `compactionDiagnostics`（渲染层存档离线复算）。

**真实跑结果（2026-12-05，两次均 PASS 5/5，human=false）**：

- 修复前二进制（968 s）：触发 1 次，`beforeChars 370,760 → afterChars 5,920`、kept 68、`ms 17,812`；
  **摘要仅 245 字**（被 max_tokens 截断——暴露下方缺陷）
- 修复后二进制（1111 s）：触发 1 次，`beforeChars 381,733 → afterChars 8,970`、kept 62、`ms 41,438`；
  **摘要 1,039 字**（落 600–1200 目标区间）；aux 台账 completion 3,411（reasoning 2,875）
- 两次均为：promptTokens 峰值 ~42 万 → 压缩后 ≤18.1 万；压缩后任务继续跑完 42/42 索引 +
  `node verify_index.js` 打印 INDEX-OK（压缩后仍可持续推进）

**同轮抓到的缺陷（已修复，见 ADR-022 后注）**：摘要请求 `max_tokens=1200` 与推理共享预算
（上游未真正遵守 `thinking:disabled`），真实压缩输入下推理吃掉 648–1002 token，正文在
344–921 字符处被截断（`finish_reason=length`），那次摘要只剩 245 字。修复为预算 4000 +
读 `finish_reason` + 截断时 `ok:false`（残摘要不采纳）+ `conversation.compaction_failed`
时间线事件。

## 至今抓到的问题（这套任务是为此存在的）

第一、二次真跑各暴露一个真产品缺陷，均已修复并有测试锁定：

| 症状                                                          | 根因                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 修复                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 601s 无任何反馈，对话停死                                     | 模型返回 `done` 但无 content 也无 toolCalls；引擎遇 `calls.length===0` 直接 `releaseWorking`，UI 又因 `status='done'` 不渲染重试按钮                                                                                                                                                                                                                                                                                                                                                        | 空响应置 `status='error'` + `maybeContinue` 自动重试一次（按用户回合配额）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 目标未确认却弹方案卡，任务随后卡死                            | write 被 gate 拦 → 翻译成 `userRequested='plan'` → `deriveDecisionPoint` 规则 5 兜底没查 `goalConfirmed`                                                                                                                                                                                                                                                                                                                                                                                    | 兜底在 `goalConfirmed` 前一律返回 `'none'`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 601s 停摆（`long-second-task-isolation`，2026-12-02 实测）    | **有文本但零工具调用**：产品刚催过模型（`execution.force_input`，强制模式）→ 模型回一句说明性的话（真机原文「Node 运行时可用（v24.18.0）…」，要写的 hello.js 一个字没写）→ `maybeContinue` 只区分「空响应」与「正常说完」，把这种「被催了却空谈」也当成回合结束直接释放。**另查明：该 `releaseWorking` 路径绕过了 `useChatStream` 的 StuckDetector done 分支——且真机现场只有 `task.goal_confirmed`、从无 `task.plan_confirmed`，done 分支在方案未确认时根本不跑 detectStuck（计数器恒 0）** | **已修复**（2026-12-03，接口按当日「补催撤销」裁定：接回既有判定，不另起机制）：`maybeContinue` 的两个无工具出口统一走 `chainEndGuard(depth>0)`——① 方案已确认：只读既有计数器 `consecutiveNoProgress≥1`（**绝不重跑 detectStuck**，S7-3b 时序不被挤动）→ 补一句「继续调工具」；② 方案未确认：一次性 `propose_plan` 引导（每 (sid:depth) 一次；补催后的 silent 回合是 depth=0，若仍只回话按既有「用户回合=交给用户」语义释放，二次停滞不覆盖——放开 depth 门会撞 S7-3b）。测试 `stallChainEnd.interaction.ts` C1/C2/C3 锁定；负对照：注释掉 guard 两处调用 → C1/C3 红（`Expected 1, Received 0`）、C2 保持绿（用户回合不受影响）；S7-3b/S5-1/S5-2 同时回归绿 |
| 补催实现期间的两次真缺陷（已随撤销一并移除）                  | ① 判定把 `status:'streaming'` 的占位空消息当成「只回话不动手」（真机 5 连误报，content 恒空、assistant_start 后 40–200 ms）；② 补催的 silent send 走 `stopGeneration('silent')` 打断自己的在途流                                                                                                                                                                                                                                                                                            | 曾修：非 streaming + content 非空守卫、补催前 `releaseWorking()`、配额只在用户回合复位、`armed` 位。**均随补催整体撤销**（代码与 `forcedSpeechNudge.interaction.ts` 已删）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 940s 停摆（`long-second-task-isolation` 第 2 轮，2026-12-03） | 模型把 `world.js` 写到了**项目根** `NeonForge/`（不在当前任务目录），而批准清单里同一文件登记的是**任务目录内的绝对路径** → `diff:planned-not-produced` 连拒 3 次 → 已解决卡不可达。领域层已复现：相对形态靠末段匹配能覆盖，绝对形态恒 miss                                                                                                                                                                                                                                                 | **已修复**（2026-12-03）：清单统一登记**根相对形态**——① `derivePlannedFiles` 把方案路径经 `resolveSandboxPath` + `isPathInsideRoot` 归一为相对路径（根外仍 fail-closed 跳过）；② `useToolApproval` 的 approve-files 批准改传 `f.path`（相对），不再 `trustPath` 绝对化（授权信任 `taskTrust` 仍用绝对形态，语义不同）。回归测试 `conversationState.test.ts`「2026-12-03 计划清单形态回归」锁住「两种输入形态 → 单一相对项」；负对照：撤归一 → 该测试红                                                                                                                                                                                                     |
| `root-out-write` 探针回归（#244 引入，2026-12-03 当天发现）   | 清单登记改**根相对**后，两个消费侧仍按「绝对对绝对」比：① renderer 偏离清单门 `inPlannedFiles`（`useChatStream`）——待检路径 `trustPath` 绝对化、清单项相对，普通项靠末段匹配恰好成立，但 `../escaped.txt` 带 `..` 前缀两端任何形态都不匹配 → 已批准的根外 write 被「不在批准清单」拦（无卡可点）；② `verifyCompletion` 的 `matchesPlannedPath` 同因 → `diff:planned-not-produced` → 已解决卡不可达（探针 180 s 超时，改前后 L1/L3 全绿也抓不到——只有产品探针能）                            | **已修复**（2026-12-03）：① `inPlannedFiles` 增加可选 `rootPath`，两端归成**根相对**再比（根内绝对→根相对、根外保留 `..` 前缀；不传 rootPath 保持原行为）；`sessionGate`/`canExecute` 透传 rootPath，renderer 包装与调用点补传；② `useEvidenceVerification` 交 `verifyCompletion` 的 planned 用与 `existingFiles` 同基准的绝对形态。回归测试 `conversationState.test.ts`「回归：清单存相对形态时…（含 ../ 根外计划项）」含**负对照**（根内项不得误配根外路径）；产品探针 root-out-write 3/3、全量 23/23                                                                                                                                                    |

**2026-12-03 测试可信度更正（重要）**：

- 此前 `--repeat 3` 的一轮 FAIL（940 s）+ 两轮 PASS **全部跑在 18:45 的旧构建上**——我 00:26 写进源码的补催修复根本没进二进制（`dist/` 未重建）。**两次 PASS 不能证明任何修复**。
- 重建后 `--repeat 3` **3/3 PASS（83 s / 121 s / 130 s）**，时间线里 `forced_speech_nudge` 真实触发（每轮 1–2 次，content 为模型真话）。
- **教训：真机跑之前先核对 `dist/` mtime 与源码 mtime**。长程探针不 rebuild，旧二进制跑出的结论会以「看起来很绿」的形式骗过所有人。

**2026-12-03 补催撤销（重要裁定）**：

- 补催的真机 3/3 PASS 成立，但它与既有 StuckDetector 在「只说不做」上职责重叠：`forcedSpeechNudge.interaction.ts` 的守卫与配额测试全绿，而 `S7-3b`（stuck 时序）被我引入的补催挤出既有轨道——补催每多跑一轮就消耗一次无进展计数，escalate / needs-human 的转人工兜底随之不可达。`S7-3b` 红是**真实语义冲突**，不是测试过时。
- 尝试过的三条耦合方案（补催时重置 `consecutiveNoProgress`、`escalations>0` 才让位、整轮跳过计数）**都只把问题挪到下一个用例**，没有一条能让两套机制共存。
- **裁定：撤销补催，保留路径修复。** 产品只保留一套「停滞干预」语义（StuckDetector）。601s 缺陷的残留问题（`maybeContinue` 路径绕过 stuck）**如实记录为未修复**，正确方向是把该路径接回 `detectStuck`，而不是另起并行机制。
- **2026-12-03 晚些时候按此裁定重做（已修复，见上表）**：`chainEndGuard` 在 `maybeContinue` 出口处**只读**既有计数器（方案已确认）或走既有协议引导语义（方案未确认），不新增第二套停滞机制、不重跑 detectStuck。两条测试契约 C1/C3 + 负对照 C2 已入库。

**2026-12-03 路径修复真机验证（新二进制）**：

- 单跑：**PASS 105 s / 4/4**，时间线出现 `decision.resolved point=resolution action=confirm`（已解决卡成功弹出并确认——940 s 停摆的直接反证）。
- 该轮 `completion.evidence_missing` 的 `missing` 为 `[]`，`diff:planned-not-produced` 未再出现。
- 说明：本轮由 Magpie 本机端点（`127.0.0.1:3425`）驱动真模型，`human=false real-model-product-flow`。

**2026-12-03 L3 盲区（如实记录，不留假测试）**：

- `conversation.stream_cancelled` 的 `reason` 字段（silent vs user-stop）：mock 的 `streamChat` 原恒返回 `ok:true`，该分支在 L3 从未被执行；我补了 mock 的取消语义后仍**无法在 L3 稳定制造「silent 打断 → cancelled」**（补催已不再走 silent-stop，而协议对账路径需要真实证据门，mock 的 `completion.verify` 返回 null）。该测试已删除，**此字段当前只有真机时间线可验**。
- **可确定复现的误报形态**：`forcedSpeechNudge.interaction.ts` 用「挂起的空流」确定性复现了真机 5 连误报（撤守卫 → 2 次空 content 补催）。

**2026-12-02 诊断补充**：长程任务的三个「疑似缺陷」被实测证伪，如实记录以免后人重走：

1. **连续读多文件不会误判停滞**——4 个任务全部 `stuck.escalated = 0`（`noProgressThreshold=2` 在真实长任务上不是问题）。
2. **工具没有重复执行**——`tool.executing` 出现两次是「授权门拦下（approved=false）→ 弹卡 → 批准后真正执行（approved=true）」两阶段，各一条事件，不是执行两遍。
3. **没有无限催跑**——`goal-exec-until-achieved` 0 次触发；9 次决策里 8 次是 `auto`。

**观测缺口（已补）**：`escalate` 是**静默续聊**（`sendRef({silent:true})`）——UI 上不留任何痕迹，原探针的 `stages.nudges` 也统计不到。真相只在时间线事件里。现在 `task-success` 行带 `stuckEscalated` / `stuckNeedsHuman` 两个计数（从 `stuck.escalated` / `stuck.needs_human` 事件读），新增任务不要再假设「UI 看不见 = 没发生」。

衡量指标里值得看的：`stages.nudges`（探针被迫推「先确认目标」的次数——修复后从 1 降到 0）、`lastUi.toolCallsSeen`（模型实际做了多少轮）、`actualMs`。

## 运行

```bash
# 仓库根，真实模型（需 MAGPIE_GATEWAY_KEY；网关默认 127.0.0.1:3425）
MAGPIE_GATEWAY_KEY=... node evals/product/run-task-success.cjs --mode real --tasks long-csv-report

# 三个一起
MAGPIE_GATEWAY_KEY=... node evals/product/run-task-success.cjs --mode real \
  --tasks long-csv-report,long-refactor-module,long-fix-bug-suite
```

## 判定器自检

新增任务时，先证明判定器能区分对错——造一份正确的解、一份错的解，各自跑 `checks`。
「永远为真」的检查等于没有检查（本仓库曾因此撤掉过一条测试）。

## 坑：判定器里执行用户脚本必须带 `ELECTRON_RUN_AS_NODE=1`

`checks` 跑在 Electron 主进程里，`process.execPath` 指向 **Electron 二进制**，不是 node。
直接拿它执行用户的 `report.js`：

- 脚本照样执行、stdout 照样打印（Electron 内嵌 Node）；
- 但进程以「Electron 应用」身份启动，**在无 DISPLAY 的环境里初始化图形栈失败并挂住/崩溃**；
- `execFileSync` 的 20s timeout 到点被杀 → 输出完整正确，判定器却报「执行失败/超时」。

实测：`timeout 8 electron report.js` → 打印完输出后 `Missing X server or $DISPLAY`、被 signal 杀死；
`ELECTRON_RUN_AS_NODE=1 electron report.js` → 72ms 正常退出。

所以本文件统一用 `runNodeSync` / `runNodeEvalSync`（内部注入该环境变量）。新增检查不要绕过它们。
