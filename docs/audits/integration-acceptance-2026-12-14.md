# 2026-12-14 整体验收：initialPrompt 重放缺陷与隔离探针证据缺口

## 结论

- **总判定**：PASS（修复后）。发现并修复 **1 个真实产品缺陷**（P0 级跨任务污染）与 **1 个探针证据缺口**；其余全链路 0 失败。
- 触发任务：真实模型 `long-second-task-isolation`（`--mode real`），首跑 FAIL（664s 超时）。
- 修复提交：本报告同批（`fix(renderer): 启动页首句一次性消费` + `fix(evals): 第二轮失败也带出 stages/ui`）。

## 证据链（首跑 FAIL 的归因）

### 1. 产品缺陷 P0：启动页首句（initialPrompt）无一次性语义

`handleNew`（「新问题」按钮，`MainWorkspace.tsx:485`）→ `chatKey+1` → ConversationPanel **重挂载**；其挂载 effect
（`ConversationPanel.tsx:420-428`，deps=[]）再次读到 `props.initialPrompt` 并自动发送。
`App.tsx` 的 `prefillPrompt` 自 2026-08-04 起从未清空 → **新会话首条用户消息 = 上一任务原句**。

真机时间线（`task-run-2026-12-14T07-58-15-056Z-r1`，第二会话 `chat-d485b0f6….jsonl`）：

```
07:59:17.904Z user 「写一个 hello.js（零依赖）…」   ← 重放的启动页首句（第一回合原任务）
07:59:23.762Z assistant [propose_plan]（hello.js 方案）
07:59:24.314Z user 「写一个 world.js（零依赖）…」   ← 真实第二任务，0.42s 后才到
```

后果：① 旧任务在**新会话**里被复跑（`problem.rerun` 标题=hello.js 原文，`timeline-d485….seq 5`）；
② 模型在旧方案与新指令之间横跳（`propose_plan(hello)` 与 `propose_plan(world)` 相隔 7s）；
③ 模型把 `world.js` 写到**项目根外**（`…/NeonForge/world.js`，`card.shown write seq 49` 路径实证）——
写门与 L3 授权卡行为正确，但 `diff:planned-not-produced` 证据门拒绝（计划路径在项目根内），
模型修复路径失败后在强制循环里耗尽 600s 超时。

**修复**：`App.tsx` 增「进入工作区后清空 prefillPrompt」的 effect（父级 effect 晚于子级挂载 effect 运行，
首挂载仍能读到原值；进入启动页再次带首句时重新赋值，语义不变）。
L3 回归 `initialPromptOneShot.interaction.ts`（断言 chatCount/消息内容，非 UI 文案）——
**负对照**：修复前 chatCount=2 红（上一任务原句被重放），修复后绿。

### 2. 探针证据缺口（非产品缺陷）

`driveToResolution` 超时抛出的 `secondError` 携带 `{stages, ui}`，但 runner 的检查项只读 `secondDriven?.stages`
（`task-success.cjs:1420-1421` 原实现）→ 第二回合超时时「重新走合并卡」检查读到 `null` 报假 FAIL。
时间线证明合并卡**确实出现并被确认**：`decision.requested kind=plan since=08:01:06.981Z` +
`card.shown exec-confirm` + `card.resolved card=execution action=confirm`（seq 259/262/266）。
**修复**：`secondUi/secondStages` 改为 `secondDriven ?? secondError` 兜底（与第一回合的 `driven ?? driveError` 同构）。

### 3. 排除项（模型侧、非缺陷）

- `bash` `Cannot find module …/写一个-hello-js-…/world.js`：bash cwd=项目根（`tools.ts:1018` spawn `cwd: ctx.rootPath`），
  与 sysPrompt ②「bash 默认在项目根目录执行」一致；模型相对路径找错是模型行为，产品提示正确。
  模型自己在收尾消息里也写明「shell 工作目录被固定在旧子目录（实为项目根本身）——改用绝对路径正常」。
- 探针用户只「批准」不纠正（脚本化用户），证据门连续拒绝是**产品护栏按设计工作**。

## 修复后全量链路

| 层                                | Linux                                                                          | macOS（同 commit `c5a26ac`/修复提交）               |
| --------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------- |
| build                             | BUILD=0（dist/main/main.js mtime 2026-12-14 18:00）                            | —                                                   |
| 三 tsconfig                       | renderer/main/tests 全 CLEAN                                                   | renderer/main/tests 全 CLEAN                        |
| L1                                | 1305 passed（107 files），0 failed                                             | **1305 passed（107 files），0 failed**              |
| 新增 L3（负对照红→绿）            | initialPromptOneShot 1 passed                                                  | 含在下方全量                                        |
| 邻近 L3（新问题/语义 class/台账） | 5 passed                                                                       | 含在下方全量                                        |
| 全量 L3                           | **146 passed · 3 skipped · 0 failed**（7.9m，静默环境单跑；新增 1 条即负对照） | **146 passed · 3 skipped · 0 failed**（5.4m，同数） |
| mock 探针                         | **28/28 通过**（`task-success-2026-12-14T10-09-16-979Z.jsonl`）                | —                                                   |
| 真实模型                          | **`long-second-task-isolation` PASS 226s，4/4 检查**（复验，修复前 FAIL 664s） | —                                                   |
| CI（commit `c5a26ac`）            | **quality success + perf-gate success**（硬门禁）                              | —                                                   |

### 真机复验证据（`task-success-2026-12-14T10-12-20-050Z.jsonl`）

- 检查 ①：第一回合 hello.js 完好（HELLO-FIRST）；
- 检查 ②：第二回合 world.js 产出正确（WORLD-SECOND）——写出到项目根内（与 12-05 PASS 位置一致）；
- 检查 ③：单项目目录共存（产品语义：换问题不换项目）；
- 检查 ④：第二回合合并卡 97.4s 出现并被确认（`task.plan_confirmed newTask:true`）——确认位未继承。
- **重放消失的直接证据**：第二回合会话（`chat-b2e3156c….jsonl`）**首条用户消息**即 world.js 指令
  （修复前首条是重放的 hello.js 原句）；第二回合无 `problem.rerun` 事件。
- 模型仍延续路径磕绊（首轮把 world.js 写到 `NeonForge/` 根外、`diff:planned-not-produced` 被拒三次）
  但本次自行收敛到根内目录并通过证据门——属模型行为波动，产品门禁按设计工作。

## 未验证项

- ~~真机复验 `long-second-task-isolation`~~ → 已在修复后同机复验通过（见上）。
- 模型写根外文件的行为在本次复验中仍出现（随后自行纠正）——探针修复后第二回合 stages 已能带出，
  未来若再超时可按时间线直接区分「产品卡住」与「模型路径错误耗尽预算」。

## 教训

1. **「一次性语义」的 props 必须有消费点**：`initialPrompt` 从 2026-08-04 起注释写着「只用于启动页首句」，
   但没有任何代码消费掉它——重挂载路径（新问题/面板恢复）与注释对不上，潜伏 4 个月才被隔离探针暴露。
2. **探针失败现场必须完整带出**：任何 `catch (e)` 丢弃 `e.stages/ui` 的 runner 都会把「证据在哪」
   变成第二次调试成本；两回合任务尤其如此。
3. **时间线优先于 UI 快照**：探针 side 报「未走合并卡」而 timeline 报「卡出现过并确认」时，
   先信 timeline（产品事件权威），再去找探针为什么没看到。
