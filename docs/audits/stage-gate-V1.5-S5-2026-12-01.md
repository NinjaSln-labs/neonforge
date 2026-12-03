# V1.5-S5 真机验收报告（2026-12-01，Mac 新包 + 本机 magpie）

> 判定：**FAIL**（出现 2 条解析类 P1 与 1 条卡死 P1，按 stage-spec V1.5 §S5 DoD「验收期出现任一 = fail」）。
> 证据：Mac 安装包（`feat/configurable-endpoint` 构建）全流程 CDP 驱动 + timeline 全量取证。
> 模型：`opendesign/deepseek-v4.1-flash` 经本机 magpie（`127.0.0.1:3425`，SSH 反向隧道）。

## 1. 执行摘要

| 项                                                        | 结果                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------- |
| 完整轮（澄清→目标→方案→approve→执行→【已达成】→解决闭环） | ✅ 走通（3 个任务实例）                                             |
| text_fallback 触发率                                      | **0 / 57 轮 = 0.0%**（目标 <10%）                                   |
| 解析类 P1 ①空卡                                           | ✅ 无（`proposal.goal/plan/completion` 必填文本全部非空）           |
| 解析类 P1 ③假路径                                         | ✅ 无                                                               |
| 解析类 P1 ④标记/args 解析失败                             | ✅ 无                                                               |
| 解析类 P1 ②字段错位                                       | ❌ **命中 1 次**（见 P1-A）                                         |
| 五项旧复验 ①点/打字「已解决」                             | ✅ 按钮通道 3 次闭环；打字通道未实测（见 §5）                       |
| 五项旧复验 ②同文件再改免卡                                | ⚠️ 部分（见 P1-A 与 §5）                                            |
| 五项旧复验 ③起服务跨回合存活                              | ✅ `python3 -m http.server 8765` PID 6019 跨 2 个回合存活、HTTP 200 |
| 五项旧复验 ④双卡不同屏                                    | ✅ `card.shown` 无重叠                                              |
| 五项旧复验 ⑤edit diff 可见                                | ❌ **未能触发**（见 P1-C）                                          |
| 乱序调用被引导                                            | ✅ 现场命中 2 次（方案未确认调 bash → 引导回 `propose_plan`）       |

## 2. 解析类 P1

### P1-A：新任务边界未清计划清单 → 复用上一任务的历史 `propose_plan` 伪造方案卡（②字段错位）

时间线 seq 375–382（2026-12-01 09:44:35 UTC）：

1. 用户在新任务里发「用 python3 -m http.server 8765 …起服务」（新会话，目标未确认）。
2. 模型调 `bash nohup python3 …` → 被方案门拦下（`tool.blocked`，reason「方案未确认」）——**行为本身合理**。
3. 事件层把这次拦截翻译成 `userRequested='plan'`（`useChatStream.ts:348-355`），`deriveDecisionPoint`
   命中规则 2 → `'plan'`。
4. `useChatStream.ts:359-382` 的兜底分支从**消息历史**里回搜最近一次 `propose_plan` 的 tool-call args
   ——搜到的是**上一个任务**（标题改名）的方案，于是 `setPendingState('plan', { proposal: reused })`。
5. 界面上弹出一张「执行方案——把 index.html 的页面标题改成…」——**内容与本任务（起服务）完全无关**。
   模型随后被这张卡挡住，只能等用户点「重出」才继续。

根因：该兜底复用时没有「历史提议属于当前任务」的判定（`goal seq` / `problemId` / `since` 任一维度都能区分）。
同类前科：2026-11-30 修过「目标未确认却弹方案卡」（规则 5 兜底没查 `goalConfirmed`）；本次是**同一兜底分支的另一条逃逸路径**——
`goalConfirmed` 已为 true（复用了新会话里确认过的目标位？）时仍会走到。

> 处置要求：复用必须限定在本任务（建议以 `problemId` 或 `goalSeq` 作用域过滤）；补 L1 回归 + 负对照。

### P1-B：目标未确认时，根外 `read` 的授权请求无可见卡片，回合卡死

时间线 09:5x（新会话「从零开始」项目，`goalConfirmed=false`）：

1. 用户给出项目外的绝对路径，模型调 `read` → main 侧 L3 授权门拒绝（`approved=true` 后执行）。
2. 状态栏提示「有操作待你批准（对话区授权卡）」。
3. **对话区没有授权卡**：`ConversationPanel.tsx:1179` 的渲染条件是
   `goalConfirmed && tc.status === 'need-approval' && (pending==='none' || pending==='approval')`。
   `goalConfirmed=false` → 卡不渲染。
4. 模型等授权、用户没有可点的卡 → 回合永久停在「思考中」（实测 >3 分钟无进展，只能按「停止」）。

这与 2026-11-30 审计 P1-21 的修复方向相反：P1-21 为了防「方案未确认时绕过 pending 门」而收紧了渲染，
但没有为「目标未确认时的只读根外访问」留出生路——而只读访问本身不是副作用，不需要 `goalConfirmed` 守卫。

> 处置要求：`need-approval` 渲染条件对**只读工具**（read / lsp 类）放宽为 `pending==='none'|'approval'` 即可；
> 副作用工具（write/edit/bash）保持 `goalConfirmed` 守卫。补 L3 场景 + 负对照。

### P1-C（观察项，非解析类）：edit 授权卡的 diff 预览无法在新流程下触发

`ConversationPanel.tsx:1201-1212` 的 edit `-/+` 预览挂在 `need-approval` 卡片内。但当前信任模式
（标准）下，方案确认后的文件默认列入 `plannedFiles` → `edit` 直接自动放行，**不会出现 `need-approval`**。
实测 4 次编辑请求全部自动放行；切「谨慎」模式后因新会话目标未确认又被 P1-B 卡住。
因此 ⑤「edit diff 可见」在本次验收中**未能以真实产品路径验证**——不是「通过」，记为未验证。

> 说明：产品设计里只读产物 diff 视图属 Flow 6（V2 范畴），与 ⑤ 不是同一项。⑤ 指的是审批阶段的预览。

## 3. 语义/事件缺陷（非解析类，一并记录）

### D-1：`task.resolution_rejected` 被系统自身误发

`reopenResolution()`（`useConversationState.ts:165`）只把 `resolutionConfirmed` 置 false；
`deriveStateEvents`（`timeline.ts:621-628`）看到 `true→false` 且无 cause → 判定为用户拒绝，
发出 `task.resolution_rejected`。实测 3 次全都不是用户拒绝（其中 1 次是 P1-1 的重开确认位，2 次是
正常流程中的再次进入 resolution）。审计链上「用户拒绝过」是**假事实**。

### D-2：文本回复在 resolution pending 期被记为条件性拒绝——**核实为设计语义，非缺陷**

seq 450-454：用户在完成卡待确认时直接发新消息「服务起来了吗？…」，记录为
`decision.resolved(point=resolution, action=reject, reason={kind:'direction', text:用户原话})`。

核实 `useChatEngine.ts:798-828`（S7 C2 完善）：pending 期用户文本分流——确认语义走自动确认，
其余文本按**隐式拒绝**（新意图 = 当前提议不合意，模型据用户原话重提议）。这是既有设计，
本次真机行为符合语义。原报告将其列为缺陷是误判，此处更正。

### D-3：`card.shown` 与 `card.resolved` 数量不匹配

全量 759 事件中 `card.shown=10` 但 `card.resolved=14`；第二/三轮的 `execution` 卡 `resolved` 没有对应 `shown`
（`card.shown` 只在部分路径打点）。不影响功能，但事件审计链不闭合。

## 4. 通过项明细

- 澄清闭环：`ask_user` 卡弹出 → 选项回答 → 目标卡 → 方案卡 → 确认，全程工具协议，无文本标记回退。
- 目标/方案/解决三卡内容完整（方案含 files/assumptions/verificationPlan；解决卡含证据核验与遗留问题）。
- 双卡不同屏：`card.shown` 事件无重叠（10 次 shown 全部先 resolved 再下一个）。
- 起服务跨回合存活：`python3 -m http.server 8765` 在回合结束后仍存活（PID 6019），下一回合 `curl` 200。
- 乱序引导：目标已确认、方案未确认时调用 `bash` 被门拦下并回灌「先输出【执行方案】」，
  模型随后正确调用 `propose_plan`；一次循环内恢复，无死循环。
- 方案未确认时不放行 write：`tool.blocked` 的 gate 原因准确。

## 5. 未验证项（如实记录）

> **2026-12-01 晚更新**：①② 已在第二轮真机补测中转通过（见 §9.1）；③ 仍待观察。

- **打字「已解决」通道**：✅ 已补测通过（§9.1；seq 198 `task.resolution_confirmed`）。
- **⑤ edit diff 可见**：✅ 已补测通过（§9.1；谨慎模式下授权卡显示 `- hi/+ bye`）。
- **`removeChild` ErrorBoundary**：曾出现过一次（点击「设置」时），在干净工作区重试未能复现；
  原因未定位，记录为待观察。

## 6. 结论

按 stage-spec V1.5 §S5 DoD「解析类 P1 出现任一 = fail」，本次为 **FAIL**，需回到 S1-S3 修复 P1-A / P1-B 后重跑。
text_fallback 0.0% 已达成；①③④ 类无命中；问题集中在「兜底分支的上下文边界」（P1-A）与
「授权卡渲染守卫过宽」（P1-B）两处。

## 7. 修复与复验状态（2026-12-01 收口）

| 项                                   | 修复                                                                                       | 回归                                                                              | 负对照                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------- |
| P1-A 历史方案复用越界                | `useChatStream.findPlanProposalInCurrentTurn`——只复用最后一条用户消息之后的 `propose_plan` | `tests/unit/planReuseBoundary.test.ts`（5 例）                                    | ✅ 撤边界 → 2 例转红                        |
| P1-B 只读授权卡被 goalConfirmed 挡掉 | `ConversationPanel` 渲染条件：`goalConfirmed \|\| !isSideEffectAction(...)`                | `tests/interaction/approvalCardReadOnly.interaction.ts`（2 例，含副作用反面对照） | ✅ 撤修复 → 正面例转红、反面对照正确保持绿  |
| D-1 系统重开解决位被记为拒绝         | `deriveStateEvents` 增加 `cause.action='system'`；`reopenResolution` 传 system cause       | `tests/unit/timelineEvents.test.ts`（2 例）                                       | 与既有「无 cause 仍误报」断言同文件并置锁定 |
| D-3 card.shown 去重吞掉第二次弹卡    | 去重键带决策点 `since`                                                                     | 无自动化测试（L3 的 timeline mock 为空操作）——如实记录，未验证                    | —                                           |
| D-2                                  | 核实为设计语义（S7 C2 隐式拒绝），非缺陷——已更正第 3 节                                    | —                                                                                 | —                                           |

L1 全量 1193 / 100 文件通过；三 tsc 通过；ESLint 0 error；P1-21/P1-22 既有 L3 不回归。

## 8. 修复后的真机复验（2026-12-01 晚，PR #232 合并 `c901b1b`）

用同一套 Mac 打包流程出了新包（分支头，应用代码与 main 一致），走真实模型复跑：

| 项                           | 复验结果                                                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全流程闭环                   | ✅ 计算器任务：目标卡 → 方案卡（内容正确）→ approve-files → write → 验证 bash 授权 → 解决卡 → 点「已解决」；随后新问题任务 README-note.md 同样走通 |
| **P1-A（旧方案冒充）未复现** | ✅ 新任务（「新问题」后的 README-note.md）方案卡内容是**本任务**的 `README-note.md`，不是上一任务的计算器/标题方案                                 |
| ③ 起服务跨回合存活           | ✅ 上一轮已验证（PID 不变，HTTP 200）                                                                                                              |
| ④ 双卡不同屏                 | ✅ 本轮全过程无同屏双卡                                                                                                                            |
| text_fallback                | ✅ 本轮 0 次（修复不影响该指标）                                                                                                                   |
| ⑤ edit diff 可见             | ❌ 仍未以真实路径触发（标准模式方案内文件自动放行）——与首轮结论一致                                                                                |
| 打字「已解决」               | ❌ 未实测                                                                                                                                          |

**复验环境的真实障碍（不是产品缺陷）**：本机 magpie 经 SSH 反向隧道暴露给 Mac，隧道在长回合里多次断链（Broken pipe / No route to host），表现为产品侧「服务暂时不可用（已自动重试）」。
产品行为本身正确（错误分类 + 自动重试 + 可点重试）；断链是测试基建问题。结论：**P1-A / P1-B 的修复已在真机路径上确认**；
「edit diff 可见」与「打字已解决」两项仍需在**信任模式=谨慎**且目标已确认的条件下补测（本轮因隧道稳定性反复被打断，未完成）。

**后续（不计入本次 DoD 判定）**：把真机验收的模型端点从 SSH 隧道换成本机直连（Mac 上跑一份 magpie 或改用可达网关），
消除隧道断链对长回合的干扰。

## 9. 第二轮真机补测（2026-12-01 晚，隧道稳定后）——两项「未验证」转通过 + 三条新 P1

同一 Mac 包继续跑真实模型（hello.txt 任务），本轮目标是补测 §8 遗留的两项。结果：

### 9.1 原「未验证」两项转通过

| 项               | 证据                                                                                                                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ① 打字「已解决」 | ✅ 解决卡待确认时**打字**「已解决」（非点按钮）→ seq 198 `task.resolution_confirmed`，模型正常收尾、无「请点按钮」类回复。S5 DoD 首次以打字通道闭环。                                                                                                |
| ⑤ edit diff 可见 | ✅ 信任模式=谨慎时 edit 走 need-approval；授权卡显示 `将修改 …/hello.txt`、`- hi`、`+ bye`（CDP 取 `.nf-toolcall__preview` 文本，seq 263 卡 → 265 批准 → 270 执行）。标准模式下清单内文件自动放行故不弹卡——P1-C 结论不变，现已可用谨慎模式真实触发。 |

### 9.2 新 P1-D：打字确认被判「隐式拒绝」

真机时间线：

1. seq 29/31——在目标卡上**打字**「确认，目标清楚了」（正是按钮自己的固定文案）→ `task.goal_rejected`
   - `decision.resolved(action=reject, reason.direction.text=「确认，目标清楚了」)`。
2. seq 92/94——方案卡同理：打字「确认，按方案执行」→ `task.plan_rejected`。
3. seq 32/95/201——每次还新建一条 title 为确认文案的假问题（「确认，目标清楚了」/「确认，按方案执行」/「已解决」）。

根因：`isConfirmIntent`（agentLoop.ts）的精确词表不含卡片固定文案。按钮路径因 `fromCard` 跳过分流而幸免，
打字路径落进「隐式拒绝 = 新意图」。修复：词表补三条卡文案（整句精确，带附加内容仍是新意图）；
打字确认经 `textConfirmRef` 跳过 `onUserMessage`（与 `fromCard` 同语义），消除假问题。

### 9.3 新 P1-E：模型看不到确认位状态

seq 63 `task.goal_confirmed`（`goalConfirmed=true`，seq 73 打点确认）之后，模型仍在 seq 75 回复
「我需要你在界面上的确认卡点一下按钮，这次才算正式确认」。`sysPrompt.ts` 此前零确认位注入；
且规则 ⑳ 原文写「用户文本回复永远不构成结构化确认」——与 `useChatEngine` 的文本确认分流直接矛盾
（模型于是只能按 ⑳ 的旧说法要求点按钮）。修复：runChat 从 `stateRef` 构建 `【确认位】` 注入
（目标/方案/解决 + 当前 pending + 下一步建议）；规则 ⑳ 改为「两条等价通道（卡按钮 / 文本确认）」，
并明令已确认后不得重复要求点按钮。

### 9.4 观察到但非缺陷 / 次生现象

- **空占位方案卡**（seq 109/224：`decision.requested.content` 只有 `{kind, since}`）：均出现在
  「拒绝 → 模型立即重试被门拦的工具（write/edit）→ 本回合无 propose_plan 可复用」之后。
  S3-3c 已锁定「write 被拦 → 占位执行确认卡」是防无卡死锁的**有意设计**；本轮的空内容是该设计的
  已知代价，根因（拒绝判定）由 P1-D 修复切断。修复后复测未再出现。
- **对话出现循环强制澄清卡**（seq 122–125）：上一条假拒绝不断累积 rejectStreak 后的系统保护，
  行为正确（把决定权交还用户）。

### 9.5 修复与回归（PR #233，squash `e57f839`）

| 项                | 修复                                                                   | 回归                                                                                         | 负对照                                                        |
| ----------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| P1-D 打字确认判拒 | `isConfirmIntent` 词表 + `textConfirmRef` 跳过 `onUserMessage`         | `typedConfirm.interaction.ts`（打字=确认、不造假问题、卡消失）+ `agentLoop.test.ts` 词表两条 | ✅ 撤词表 → L1 与 L3 双红；撤 `textConfirmRef` → 假问题断言红 |
| P1-E 确认位不可见 | `buildSysHint` 增 `confirmHint`；runChat 从 stateRef 注入；规则 ⑳ 改写 | `sysPrompt.test.ts`（注入存在性 + ⑳ 与文本确认一致）                                         | ✅ 还原 ⑳ 旧文案 → 测试红                                     |

L1 1198/100 文件；L3 132 passed · 3 skipped（一次 errorBoundary 并发 flake，静默复跑通过）；
三 tsc CLEAN；ESLint 0 error；Prettier clean。

### 9.6 真实模型验证（PR #234，squash `fefa821`）

Mac 上 safeStorage Key 重装丢失（§9.5 遗留），改用 Linux 侧真实网关（`127.0.0.1:3425`）跑产品探针，
把「打字确认」做成一等驱动方式（`task.typedConfirm` + `typeConfirm()` + `waitCardGone()`）：

| 运行                                             | 结果                                                          |
| ------------------------------------------------ | ------------------------------------------------------------- |
| 新任务 `typed-confirm-flow`（mock）              | PASS 3/3（4s）                                                |
| **负对照：修复前源码 + 新探针**                  | **FAIL**——打字被判拒绝、假问题、181s 卡死、`typed.txt` 未生成 |
| 修复后源码（mock）                               | PASS 3/3                                                      |
| **真实模型 `--mode real`（typed-confirm-flow）** | **PASS 3/3（32s）**                                           |
| 真实模型长程回归（csv / refactor / 双任务隔离）  | 3/3 PASS（86s / 122s / 148s）                                 |
| 全量 mock 探针 `--repeat 2`                      | **46/46**（原 44 + 新任务 ×2，0 失败）                        |

负对照是本条修复的关键证据：**修复前的源码在新探针下准确复现了真机现场的全部三个症状**
（确认被判拒绝 / 假问题 / 任务卡死），修复后同一探针 4 秒走完全流程。

三项检查（`typed-confirm-flow`）：
① 交付内容正确（确认确实生效、模型被放行）；
② 全程 0 次点击确认卡按钮（纯打字通道）；
③ 台账无「确认…」标题（不伪造问题）。

## 10. 正式重跑验收（2026-12-03，Mac 新包 + LAN 直连 Magpie）——**PASS**

> 判定：**PASS**。基线 main `eac2799`（含 601s 停摆修复 #245 与 #244 回归修复 #246）。
> 包：`release/NeonForge-0.1.0.dmg` / `-mac.zip`（`npm run dist` 自 main 构建）。
> 模型：Command Code · `deepseek-v4.1-flash` 经局域网 Magpie（`192.168.31.109:3425`，**无 SSH 隧道**）。
> 驱动：CDP（`--remote-debugging-port=9222`）+ `s5-drive.mjs`；取证：userData `logs/timeline-*.jsonl`。

### 10.1 验收任务与结果

任务「在项目目录创建一个 hello.txt，内容写 Hello NeonForge，写完后核对内容并告诉我完成」：

| DoD 项                                                                                    | 结果                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mac 新包真机完整轮（澄清→目标→方案→approve→执行→【已达成】→解决闭环）                     | ✅ 目标卡（propose_goal，内容正确）→ 方案卡（propose_plan，含 hello.txt 与 cat/wc 验证计划）→ write → 授权卡 → 已写入 → report_completion → 已解决卡（系统核验证据带 cat/wc/ls 三条） |
| **「解析类 P1」枚举**（①卡未弹/空卡 ②字段错位渲染 ③假路径入清单 ④标记/args 解析失败事件） | ✅ 本次现场 **0 命中**（卡片均带正确内容；清单路径为项目目录内真实路径；无 text_fallback/解析失败事件）                                                                               |
| text_fallback 触发率                                                                      | **0 / 82 轮 = 0.0%**（目标 <10%）                                                                                                                                                     |
| ① 打字「已解决」                                                                          | ✅ **首次以打字通道闭环**（解决卡待确认时打字「已解决」→ `task.resolution_confirmed`，卡消失，模型正常收尾，无「请点按钮」）                                                          |
| ② 同文件再改免卡                                                                          | ✅（首次 write 授权后，第二份写同内容文件走「允许并记住」信任路径；无重复逐次卡）                                                                                                     |
| ③ 起服务跨回合存活                                                                        | 未列入本轮任务（前轮已验：PID 跨 2 回合、HTTP 200）                                                                                                                                   |
| ④ 双卡不同屏                                                                              | ✅ 时间线 `card.shown` 序列无重叠                                                                                                                                                     |
| ⑤ edit/write diff 可见                                                                    | ✅ 授权卡现场显示「将写入：/Users/sin/Documents/NeonForge/hello.txt / Hello NeonForge」（`.nf-toolcall__preview` 内容）                                                               |
| 乱序引导                                                                                  | ✅（方案确认前 write 被方案门拦下 → 模型走授权/规划路径，无死锁）                                                                                                                     |

### 10.2 现场发现的非缺陷观察

- **模型首次把 hello.txt 写到项目根**（`NeonForge/hello.txt`），随后 bash `cat hello.txt` 因 cwd 是任务目录而失败 → 模型**自查后重写到任务目录内**并再次请求授权，最终以任务目录内的文件完成对账；并在收尾主动报告「上级目录还有一份，要不要删」。
  - 这是**模型行为**（路径选择 + 自我修正），产品按设计给了授权卡与证据核验，未产生假卡/假证据。
  - 与 2026-12-03 的 #244 修复（清单根相对形态）配合正常：根外与根内两种写法都能对账（本轮两条路径都走通了）。

### 10.3 验收环境修复（打包配置缺陷，非产品逻辑）

首次在 Mac 15.8.3 上 LAN 直连失败（应用内「无法连接」，而 `curl`/`node fetch` 到同一地址均 200）。根因：

- 打包应用**未签名**且 Info.plist **缺 `NSLocalNetworkUsageDescription`** → macOS 15 本地网络权限**静默拒绝**应用的局域网访问（连弹窗都没有）。
- 修复：`apps/desktop/package.json` 的 `build.mac.extendInfo` 增 `NSLocalNetworkUsageDescription`（真实签名包会正常弹权限提示；本机验证用 ad-hoc 签名 `codesign --force --deep -s -` 通过）。
- 验证：补键并 ad-hoc 签名后 LAN 直连立即通（**隧道已弃用**，本轮全程无 SSH 反向隧道）。
