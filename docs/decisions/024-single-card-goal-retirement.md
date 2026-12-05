# ADR-024：大任务双卡合并单卡（目标折入方案卡）与目标卡退场

- 状态: accepted
- 日期: 2026-12-06
- 相关: ADR-006（换目标重新确认——被本 ADR 取代）、ADR-009（协议工具——propose_goal 退场）、ADR-023（按任务大小分流——:16 预告「大任务合并单卡见 P3 后续批次」、:128 预告「完整边界语义迁移在 P3 批次」）；`src/domain/conversationState.ts`、`src/domain/protocolTools.ts`、`src/renderer/DecisionCards.tsx`、`src/renderer/ConversationPanel.tsx`

## Context

ADR-023 引入快速路径时明写：轻任务零卡直执行；重任务仍是「目标卡 → 方案卡」两张卡，合并单卡留给 P3 批次（`docs/decisions/023-task-size-routing.md:16`、`:128`）。本批执行该预告。

**为什么重任务的两张卡是负担**：目标卡只承载一句目标文本 + 假设清单；方案卡承载 summary/files/assumptions/verification_plan，且内容本就以目标为前提。同一件事让用户点两次「确认」，第二次的信息增量常常为零——用户在真机验收（2026-12-01 S5、2026-12-05 ADR-023）里表现为：目标卡快速点过、方案卡仔细看，前者退化为形式步骤。竞品共识（Cursor/Claude/Aider）同样是「一次对齐一个方案」。

**合并所需领域语义已经现成**：单次方案确认**已经**同时置 `goalConfirmed+planConfirmed`、派生 `plannedFiles`、写 `confirmedGoalText`（`conversationState.ts` 的 `userConfirmed('plan')` 既有实现）。缺的不是转换，是允许「首次确认前 goalConfirmed 为 false 时提议与渲染」——三个硬点：

1. `propose_plan` 硬序门要求 `goalConfirmed`（`protocolTools.ts`）+ sysPrompt ⑬「澄清收敛后必须调 propose_goal」——模型被结构性地逼着先走目标卡；
2. 方案卡渲染守卫要求镜像 `goalConfirmed`（`ConversationPanel.tsx`）——合并卡永不渲染；
3. `MainWorkspace.handlePlanConfirmed` 在镜像 goal 未真时反向调 `handleGoalConfirmed` → `goalSeq+1` → `clearTrust` + `planned-files:reset`——把刚 `addPlan` 的清单清掉而 `planConfirmedRef` 仍 true，造成 main 清单与镜像不一致态。

**设计期发现的真缺陷（一并修）**：`autoConfirmPlanQuick`（快速路径自动确认）只做镜像同步与验收回调，新任务自动确认不重置 main 清单/信任——上一任务的 `plannedFiles` 与 `taskTrust` 跨任务残留。P3a（PR #260）已用原子 IPC 修复；本批人工确认路径接入同一 helper。

## Decision

**重任务不再「目标卡 → 方案卡」，改为一张合并方案卡：顶部目标文本 + 方案三要素，一次确认 = 目标与方案同时确认。`propose_goal` 工具与目标卡整体退场。**

### 1. 唯一提议入口 = `propose_plan`

- `propose_goal` 工具定义/schema/校验/pending 分支全部删除；`PROTOCOL_TOOL_NAMES` 收为 3 个（`propose_plan` / `report_completion` / `ask_user`）。
- `propose_plan` 的 `goal` 对 `intent:'plan'` 也**必填**（`required: ['summary','files','goal']`，无条件非空校验）——它就是合并卡的标题。
- 旧模型残留调用 `propose_goal` → `LEGACY_PROTOCOL_TOOL_NAMES` 前置拦截：回引导文本（改用 `propose_plan`），**不置 pending、不执行、不挂起**（fail-closed），打 `protocol.text_fallback` marker `goal-tool-retired`。
- 硬序门替换为唯一守卫：`pending==='resolution'` 时 `propose_plan` → reject（完成对账期间不得换卡）。
- `report_completion` 删 `!goalConfirmed` 分支（只留 plan 门）。

### 2. 合并卡（UI）

- `GoalConfirmCard` 删除。`PlanConfirmCard` 顶部渲染目标文本（复用 `.nf-confirmcard__goal` 样式），卡头「目标与执行方案——确认后开始动手」。
- `aria-label="确认执行方案"` 保留；按钮「确认执行 / 修改方案 / 重出」名字不变（保住大量 L3 选择器与探针）。
- 渲染守卫彻底去 `goalConfirmed` 前置：`(dcKind==='plan' || (execSignal && !planConfirmed)) && pending==='plan' && 定位条件 && 拒绝抑制`。授权卡与方案卡不同屏由 `pending` 值域互斥继续保证（P1-21）。

### 3. 一次确认 = 双确认位 + 任务边界（`applyPlanConfirmation`）

一次确认置 `goalConfirmed=true + planConfirmed=true + plannedFiles=derivePlannedFiles + confirmedGoalText=proposal.goal`（不变量 6 不变——清单只由已确认方案派生）。

**任务边界只在新任务时发生**：

```
isNewTask = resolutionConfirmed                                  // 上一任务已解决
         || (!goalConfirmed && !confirmedGoalText.trim())        // 本任务首个方案
         || (p.goal && confirmedGoalText && p.goal !== confirmedGoalText)  // 合并卡目标变化
```

- `isNewTask` 为真 → `beginNewTask`（清进度/清单/filesApproved/deniedApprovals/resolutionConfirmed）+ main 侧原子 `planned-files:reset-task-plan`（一次落盘：清单替换 + 确认位 + 信任重置 + 快照清理）+ `onTaskBoundary`。
- 同任务修订（已确认、目标文本相同）→ 只 `addPlan` 追加清单，**不**重置信任/产物/filesApproved。

`goalConfirmed` 字段保留（resolution 确认后会回到「目标真/方案假」中间态；旧快照兼容），但它不再是任何门/守卫的前置。

### 4. 方案拒绝 = 清双确认位（`confirmedGoalText` 保留）

plan 拒绝清 `goalConfirmed + planConfirmed`（对齐 ADR-006 追记的拒绝语义——不留 `goal=false/plan=true` 畸形态）；`confirmedGoalText` **保留**——「修改方案 → 重提议 → 再确认」仍是同一任务，不误触任务边界。`shouldNudgeProposeAfterPlanReject` 的 `!goalConfirmed` 条件删除（否则 plan 拒绝后重提引导永不触发）。

### 5. 派生与门控的 goal 退场

- `deriveDecisionPoint`：规则 1 改为 `!planConfirmed && (proposals.plan || userRequested==='plan') → 'plan'`（无 goalConfirmed 前提）；goal 提议永不派生；`userRequested==='goal' → 'none'`（旧信号不重开决策点）。
- `sessionGate`：删 `!goalConfirmed` 门，唯一前置 = `planConfirmed`；拒绝文案改 propose_plan 口径；空清单/清单外分支不动。
- `forcedClarifyUnderlying` 值域收为 `plan|resolution`（goal 卡退场后「继续/调整」的唯一有内容门槛是方案）。
- `decideProgressGuarantee` 的 `!goalConfirmed||!planConfirmed` → `!planConfirmed`。

### 6. 快照不升版（v3，SUPPORTED [1,2,3]）

恢复侧静默归一（旧存档仍可读，不 emit 事件）：旧 `pending:'goal'` → `'none'` 且丢弃其 `decisionContent`；`system_clarify.underlying:'goal'` 整点丢弃；`kind==='goal'` 的不一致快照丢弃；中间态 `goalConfirmed=true/planConfirmed=false` 合法保留。

### 7. 提示层与 nudge

- sysPrompt ①「依据够后调用 propose_plan（goal 必填）」；⑬ 重任务段改「澄清收敛后必须调 propose_plan（goal + summary + files + assumptions + verification_plan）——用户确认这一张卡即同时确认目标与方案」；⑭ 合并语义。长度硬断言 ≤2,800 继续。
- `agentLoop.shouldNudgeProposeAfterResearch` 改 planConfirmed 口径；`chainEndGuard` 删 goalConfirmed 前置（pending 门足够）；自动续跑条件改 planConfirmed。

### 8. 快速路径（ADR-023）语义不变

`intent:'quick'`、`canAutoConfirmPlan`、危险单一源都不动；`autoConfirmPlan` 与人工确认共用 `applyPlanConfirmation`（任务边界/清单/目标文本同源，差别只有授权一次性标记）。P3a 的原子边界 IPC 覆盖快速路径的跨任务残留。

## 被否决的备选

1. **保留双卡、仅优化视觉**（目标卡缩成一行贴纸）：否决——信息增量为零，两次点击的摩擦是真实成本；且「目标卡退场」后 goalConfirmed 的校验门与守卫需要整体梳理，留半套只会延续门语义混乱。
2. **goal 非必填、缺省取 summary**：否决——合并卡标题就是目标；缺失时只能伪造（正是「空清单方案卡」类死锁的来源）。必填 + 旧 args 宽松归一（`normalizePlanArgsLoose`，仅用于历史占位卡复用）分开处理。
3. **方案拒绝只清 planConfirmed、保留 goalConfirmed**（取消双清）：否决——形成无合法转换能再产生的 `goal=false/plan=true` 畸形态（ADR-006 追记已裁定），且会让 sessionGate 在「目标未确认」门上停住却仍压制 plan 决策点派生。
4. **拒绝后自动重提议（不向模型放行）**：否决——拒绝语义必须回到模型（用户反馈吸收 → `propose_plan` 修订），系统代拟方案违反「提议只能来自模型」。

## 残余风险

1. **模型跳过提议直接执行**：写/编辑工具被 `sessionGate` 拦 → 渲染层「被拦副作用 → plan 占位」路径；**无可复用方案时不造空卡**，改为一次性 silent 催 `propose_plan`（`plan-placeholder-missing`）——空清单确认入空清单写门必死的死锁由此消除。占位卡历史 args 无 `goal` 时用 `normalizePlanArgsLoose` 宽松归一（fallback=上一条用户消息），实时通道仍是 goal 必填。
2. **旧快照归一的一致性**：恢复后 `planConfirmed` 镜像与 main store 可能不一致（旧存档在 `pending:'goal'` 时 main 可能存有未确认清单）——恢复侧静默归一改善渲染可信度；main 侧一致性由「确认/拒绝都走原子 IPC」保证（遗留旧快照需现场核对，见验证节）。
3. **测试面巨大**（63 例 L3 双卡流程重写 + ~30 例 L1）：按文件分批迁移、每批跑全量 L3（沿用 coverage-matrix 的裁定）；主锁 `cards-from-decision-content` 机械迁移后逐例补语义断言。

## 验证

- L1：`conversationState.test.ts`（合并确认/任务边界/拒绝双清/deriveDecisionPoint goal 不可达/sessionGate 单前置/forcedClarifyUnderlying 值域）、`protocolTools.test.ts`（goal 必填/旧工具拦截/resolution 互斥）、`taskSnapshot.test.ts`（旧 `pending:'goal'` 归一）、`timelineEvents.test.ts`（plan 拒绝不发 `goal_rejected`）、`sysPrompt.test.ts`（不含 propose_goal 字样）、`agentLoop.test.ts`（plan 拒绝后重提引导可达）。
- 负对照（每个新机制一个能红方式）：守卫还原 goalConfirmed → 首个合并卡 count=0 红；`goal_rejected` 撤 `!rejectCause` → 假事件红；旧快照撤归一 → `pending:'goal'` 红；`resetTaskPlan` 撤 → 旧文件残留红；plan-reject nudge 恢复 goalConfirmed 条件 → 不触发红；`normalizePlanArgsLoose` 撤 → 占位卡复用红。
- L3：主锁 `cards-from-decision-content`（38 例，含 P3b 单卡不变量用例）、`core`（34 例）、`quickPath`、`taskBoundary`、`typedConfirm`、`structuredClarify`、`forcedClarify`、`stallChainEnd` 等全量迁移；全量 `--project=interaction` 静默环境单跑——**145 passed · 3 skipped · 0 failed**（2026-12-06，lint/prettier 修复前后各跑一次同结果）。
- L1 全量：**1305 passed / 107 files**；三 tsconfig（空输出判据）全 CLEAN；ESLint 0 error；Prettier（CI 同命令含 docs）全通过。
- 探针（P3c）：`task-suite.cjs` 的 `heavy-two-card` → `heavy-single-card`（单卡 + 无目标卡 + 已解决卡）；`plan-first-override` 单卡断言；`reject-goal` 迁移为合并卡拒绝路径；`direct-write-after-goal` 改为 P3b 形态（未提议直写 → 门控拦截 → 催 propose_plan → 合并卡确认 → 重放写轮）；`typed-confirm-flow` 一次打字双确认；`task-suite-long.cjs` 第二任务改 `mergedCardMs` 证据。**全量 mock 28/28 通过**（2026-12-06；修复两个探针自身缺陷：typed 阶段字段未初始化、missequence 剧本仍按旧顺序门设计）。
- 真实模型 Linux（2026-12-06，本机 magpie 真实网关 `--mode real`）：**4/4 PASS**
  - `write-single`（轻任务零卡语义不回归）31s；
  - `plan-first-override`（「先给我方案」覆盖 → 合并卡）23s；
  - `long-refactor-module`（重任务合并单卡全链路）80s；
  - `long-second-task-isolation` 226s——第一回合合并卡 69s / 已解决卡 93s；第二回合合并卡 111s（**确认位未从上一任务继承**——任务边界清零语义在真实路径成立），两任务产物共存。
- 真实模型 Mac（2026-12-06，LAN 直连 magpie `http://192.168.31.109:3425/v1`，lanKey 只从本机凭据文件读取不落盘）：**4/4 PASS**
  - `write-single` 28s / `plan-first-override` 46s / `long-refactor-module`（合并卡）161s；
  - `long-second-task-isolation` 317s——两回合各自的合并卡确认完整出现（确认位未继承、边界清零成立）。
- Mac 夹具：L1 **1305 passed / 107 files**；L3 全量 **145 passed · 3 skipped**（0 失败）；L5 **35/35** 并已刷新合并卡相关基线（`toolcall-bash-approval` / `toolcall-read` / `toolcall-write-revert` 三张，macOS `--update-snapshots`）。
- CI（PR #261 最终头）：quality ×2 + perf-gate ×2 全绿（perf-gate 一次 251ms `tools.bash.p95` 单点红经重跑转绿——抖动类，见 [[perf-gate 记忆]]）。

## 修订注记（对既有 ADR）

- **ADR-006**（换目标重新确认）：目标卡退场——「换目标」语义并入合并卡：目标文本变化的新 `propose_plan` 即新任务提议，确认即任务边界；plan 拒绝清双位（追记 2026-12-01 D-6 的裁定方向保留，实现面收窄为「拒绝即回方案协商」）。
- **ADR-009**（协议工具）：`propose_goal` 删除；`propose_plan` goal 无条件必填；协议工具 3 个。旧工具名拦截走 `LEGACY_PROTOCOL_TOOL_NAMES`。
- **ADR-023**（任务大小分流）：:16/:30/:31/:38/:107/:128 的单卡预告落地；重任务「两卡」表述以本 ADR 为准；快速路径语义不变。
