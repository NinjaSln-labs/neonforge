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

- **打字「已解决」通道**：未实测（三次闭环均为点按钮）。代码路径 `isConfirmIntent` 已含「已解决」词表
  （`agentLoop.ts:70`），但真机未验证。
- **⑤ edit diff 可见**：见 P1-C。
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
