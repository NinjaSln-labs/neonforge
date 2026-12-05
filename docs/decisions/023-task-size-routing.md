# ADR-023：按任务大小分流执行与确认粒度

- 状态: accepted
- 日期: 2026-12-05
- 相关: ADR-006（卡片与决策点）、ADR-009（协议工具）、ADR-015（信任模式）；2026-08-06 `02fb394` 需求分流 A/B（历史前身，已退役）；`docs/domain/01-reference-analysis.md:141`（Aider 缺轻量模式的批评——本 ADR 闭合该缺口）

## Context

**现状没有分流。** 所有任务——包括最小的「创建 result.txt，内容必须是 TASK-ALPHA-OK」——都走同一条流水线：目标确认卡 → 方案确认卡 →（approve-files）→ 完成确认卡。竞品分析批评 Aider「简单任务也要走完整流水线，缺少轻量模式」，而 NeonForge 自身同样落入该形态。

**为什么不能只改提示层。** `sessionGate`（`conversationState.ts` 的 `evaluateSessionGate`）是硬代码门：`write/edit` 被判 hazardous 时要求 `goalConfirmed && planConfirmed && 文件在 plannedFiles 内`；`userDecided` 是确认位的唯一写入口。因此「小任务直接执行」必须配套最小的领域改动：自动完成**与人工确认等价的确认位转换**，门自然放行。

**真实用户立场（设计约束，2026-12-05 与用户对齐）：**

1. 小且明确的任务 → 直接执行，零确认卡；完成后自动收口（不再弹「已解决」卡），显示「改了什么 + 验证证据 + 一键撤销」完成条。
2. 大/多文件/新项目/有选型分歧/意图不清 → 需要时先 ask_user 澄清，然后仍走目标卡 → 方案卡两卡（合并单卡见 P3 后续批次）。
3. 危险动作（删除类 bash、根外写、外网写、全局安装、发布等）→ **无论任务大小、无论粒度档，永远逐次确认**。
4. 确认粒度作为用户偏好持久化（设置三档：谨慎 / 标准 / 自动，默认标准），沿用 ADR-015 trustMode 价值链。
5. 轻/重由模型按提示层标准自判 + 用户可自然语言覆盖（「先给我方案」/「直接改」）。
6. 安全网 = 写前快照 + 可见 diff + 一键回滚 + 审计事件；不靠事前审批。
7. **设计目标：把决策点还给用户真正在意的事。** 小任务上用户不想点卡，但想看得见改了什么、能撤销；大任务上用户愿意先对齐方案，但不喜欢被逐条工具打断。

## Decision

**引入「快速路径」：轻任务零确认卡直执行 + 自动收口 + 执行条撤销；危险动作单一判定源；确认粒度三档映射。**

### 1. 三分流（模型声明 + 机械门）

- 轻任务：模型调 `propose_plan` 时带 `intent:'quick'` 与 `goal`。若当前会话存在**快速授权**（见 §2）且机械门（`canAutoConfirmPlan`）通过 → 直接自动确认：`goalConfirmed=true, planConfirmed=true`，`plannedFiles=derivePlannedFiles(...)`（**不变量 6 无旁路**）→ 模型同轮后续工具直接执行（write/edit 以 `approvalSource:'quick'` 放行）；完成声明证据核验通过 → 自动收口（不弹「已解决」卡）。
- 重任务：`propose_plan` 不带 `intent`（缺省 `'plan'`）→ 同今日卡流程（目标卡 + 方案卡 + 已解决卡）。
- 目标无法陈述：`propose_goal`（残余路径，硬序门仍在——有授权时 `intent:'quick'` 免 goalConfirmed）。

**机械门 `canAutoConfirmPlan(s, p, {rootPath, policy})` 的拒绝原因（全部 fail-closed）：**

| reason     | 条件                                                                     |
| ---------- | ------------------------------------------------------------------------ |
| `no-auth`  | 会话中没有快速授权（模型不能自我授权）                                   |
| `cautious` | 当前粒度 = 谨慎（strict）——即使轻任务也走两卡                            |
| `used`     | 授权已被消耗（一次性）                                                   |
| `no-root`  | 项目根未知（从零开始首条消息时目录未建——授权可创建，但确认时必须根已知） |
| `empty`    | 方案清单为空或含空路径                                                   |
| `root-out` | 任一文件解析后不在项目根内                                               |

任一拒绝 → 回退为方案确认卡（`plan.quick_fallback` 记录原因——误判可复盘）。

### 2. quickAuthorization：授权只能来自用户动作（不变量 1 的防线）

```ts
quickAuthorization?: {
  instruction: string   // 用户原始指令（审计链起点）
  policy: 'standard' | 'auto'
  since: string
  rootPath: string      // 创建时可为 ''（从零开始）；确认时以实际 root 为准
  autoConfirmed: boolean
}
```

- **创建（应用层）**：用户真实发送消息时（`useChatEngine.send()` 非 silent/fromCard）创建——`policy` 映射自 trustMode（`strict`→不创建；`standard`→`'standard'`；`delegated`→`'auto'`）。模型工具路径**不可达**创建入口（协议工具 schema 无此参数）。
- **消耗（一次性）**：`autoConfirmPlan` 置 `autoConfirmed=true`；同任务后续修订不再自动确认。
- **作废**：卡片确认（via='card'）、新任务边界（goal 确认）、用户说「先给我方案」→ `clearQuickAuthorization`。
- **自然语言覆盖**：消息含「先给我方案/给我方案/先看方案/先出方案/先规划」→ 本回合不创建授权（`quick.authorization_skipped`）；含「直接改/直接做/直接上手/按这个做/直接执行」→ 即使 strict 也创建（policy='auto'）——用户显式指令即决策。
- **审计链**：一次轻任务可仅从 timeline 还原「用户指令（`conversation.message_sent`）→ 授权（`task.quick_authorized`）→ 自动确认（`task.plan_confirmed via='quick'` + `plan.auto_confirmed`）→ 每次工具执行（`tool.executing approvalSource='quick'`）→ 自动收口（`task.resolution_confirmed via='quick'` + `completion.quick_resolved`）→（若有）撤销（既有 changeset 事件）」。

### 3. 危险动作单一判定源（`src/domain/dangerousAction.ts`）

**危险 = 后果不可逆/越界**，只有一处定义，三个消费方：

- 渲染层授权判定（`authModel` quick/delegate 路径先问危险；命中的 file 工具不走自动放行）；
- 主进程 `tools.decide`（`approvalSource !== 'user'` 时危险命中即 `needApproval`——renderer 被绕过也拦得住）；
- `classifyReadonly` 的 hazardous 语义（超集关系：hazardous ⊋ dangerous——常规安装/构建/跑脚本是 hazardous 但非 dangerous，由粒度档治理）。

危险清单：删除类 bash（rm/rmdir/unlink/shred/truncate/dd，含链式命令段扫描）、项目根外写入、全局安装（npm/pnpm/yarn/bun -g/--global/global）、发布/推送（npm publish/cargo publish/gh release/docker push/git push）、外网写（curl/wget 到非 localhost）、非 localhost 网络写。

`approvalSource:'user'`（用户亲手点了授权卡）是危险判定的出口——那是用户显式决策，不是自动放行。

### 4. 三档粒度映射（展示层改，值链不动）

| 展示标签     | trustMode（持久化值） | 语义                                                                                                     |
| ------------ | --------------------- | -------------------------------------------------------------------------------------------------------- |
| 谨慎         | `strict`              | 每步确认——小任务也先给方案；写入/修改逐次授权；不创建快速授权                                            |
| 标准（默认） | `standard`            | 小任务直接执行（可一键撤销）；大任务先方案确认；执行命令与危险动作单独授权；方案内 write 自动、edit 逐次 |
| 自动         | `delegated`           | 小任务直接执行；清单内 write/edit 都自动放行；执行命令与危险动作仍单独授权                               |

ADR-015 的值链与持久化不变（`trust:get/set`、三档枚举、main 二次校验）；本 ADR 只增语义与文案。`approvalSource` 增 `'quick'`（ADR-015 的 delegate 边界校验复用为 quick 边界：根内 + 镜像 + 清单命中）。

### 5. 自动收口与执行条（UI）

- 条件：`quickAuthorization.autoConfirmed === true` 且证据核验通过（`useEvidenceVerification`）→ `autoResolveQuick()`，`task.resolution_confirmed via='quick'` + `completion.quick_resolved`；**不置 resolution 决策点**。大任务完成卡不变。
- `QuickTaskBar`（输入区上方）：显示 `autoConfirmed` 后的改动文件清单 + 验证证据数 + 「一键撤销」（复用 `changeset:revert` 整集回滚，含 afterHash 冲突检测）；撤销后收起为「已撤销」；`pending==='approval'` 时不显示撤销按钮。
- 快照 v3：`TASK_SNAPSHOT_VERSION=3`，SUPPORTED [1,2,3]；新增 `confirmedGoalText` + 可选 `quickAuthorization`；v1/v2 恢复时 quickAuthorization=undefined（旧会话永不自动确认）。

### 6. 事件注册（timeline）

新增 5 条（注册表 94 条）：`task.quick_authorized`（授权起点）、`plan.auto_confirmed`（自动确认成功）、`plan.quick_fallback`（回退原因）、`quick.authorization_skipped`（用户覆盖）、`completion.quick_resolved`（自动收口）。`task.plan_confirmed` / `task.resolution_confirmed` 的 `?via` 增 `'quick'`。类级防线：L1 扫描 renderer 源码全部 `tlog('类型')` 字面量必须已登记（新增事件忘登记 → 测试红）。

## 被否决的备选

1. **非阻塞单行确认（inline confirm banner）**：不占 PENDING，模型继续跑。否决——破坏单一 PENDING 决策点模型（不变量 2），同一时刻可能出现两个「待确认」语义，且卡片消失的竞态窗口会放大（S7-1 已实测 300ms 窗口）。
2. **首写自动登记 plannedFiles（「写了就算计划」）**：否决——破坏不变量 6（plannedFiles 只由已确认方案派生）。快速路径必须与人工确认走同一个 `derivePlannedFiles`。
3. **仅提示层分流（模型自述轻/重，不做机械门）**：否决——模型误判轻任务时无防线；授权必须可追溯到用户动作，机械门 `canAutoConfirmPlan` 是 fail-closed 的最后一道。
4. **关键词匹配任务类型（历史 `02fb394` 形态）**：否决——自然任务理解优于文本匹配（历史教训：关键词表永远漏；豁免必须 main 侧同效）。

## 残余风险

1. **模型误判轻任务**（把多文件任务声明为 quick）：兜底 = 危险动作永远单独确认、执行条可见改动、一键撤销、谨慎档全卡。误判为重任务的另一方向也有引导（「直接改」覆盖 / 卡上确认）。
2. **授权一次性带来「同任务第二问」的摩擦**：模型完成后再提新方案不再自动确认（`used` 拒绝）——这是有意的（一次性授权不该跨任务复用），用户可用「直接改」重新授权。
3. **自动收口与手动「已解决」卡并存**：大任务卡不动；快速任务不产生决策点，`secondResolution`/`sessionRestore` 等既有路径不受影响。

## 验证

- L1：`quickAuthorization.test.ts`（10 例：授权创建矩阵/空指令 fail-closed/无根创建但确认 no-root/cautious/used/empty/root-out/autoConfirm 首任务/一次性/同任务修订追加/clear 幂等），`dangerousAction.test.ts`（6 例：链式扫描/localhost/hazardous ⊋ dangerous），`tools.test.ts` +3（main decide 危险判定锁定），`timelineEventRegistry.test.ts` +1（源码 tlog 字面量扫描——负对照撤登记即红）。
- L3：`quickPath.interaction.ts` 5 例（零卡自动执行 via=quick + approvalSource quick；自动收口零「已解决」卡 + 执行条撤销 → changeset.revert；危险 rm -rf 仍弹卡；「先给我方案」覆盖；strict 两卡）。负对照：`canAutoConfirmPlan` 恒 true → 2 例转红。
- mock 探针（`evals/product`）：`write-single` 改快速剧本（零卡 + 自动收口 + quick 来源），新增 `quick-undo`（撤销后文件被删除）、`dangerous-bash-card`（rm -rf 授权卡）、`heavy-two-card`（重任务三卡回归）。
- 真实模型双机验证（2026-12-05，Linux 本机 magpie + Mac 局域网直连 magpie，均真实网关）：
  - 轻任务 `write-single`（真实模型自主判轻）：Linux **PASS 21s** / Mac **PASS 21s**——零确认卡、约 20s 自动收口（`completion.quick_resolved`）、write 以 `approvalSource='quick'` 放行、write/edit 零授权卡。
  - 重任务 `long-refactor-module`（多文件拆分）：Linux **PASS 90s** / Mac **PASS 189s**——目标卡 → 方案卡两卡，方案含多文件清单。
  - 用户覆盖 `plan-first-override`（prompt 含「先给我方案」）：Linux **PASS 35s** / Mac **PASS 52s**——两卡（goal≈16s plan≈22s），quick 来源执行 0 次（覆盖生效）。
  - 观察：真实模型对「创建单个小文件」一律正确判为轻任务（剧本回归 `heavy-two-card` 因此标 mockOnly）；真实模型会用 bash（ls/od）做附加验证——「零授权卡」断言只应锁 write/edit（bash 恒需逐次授权是设计）。

### 实施期实抓缺陷（mock 探针发现，2026-12-05）

`dangerous-bash-card` 探针首跑 181s 超时，timeline 显示授权卡已出现（`card.shown approval`）而探针扫描不到「允许执行」按钮。根因是**渲染守卫读错了权威源**：授权卡/方案卡的渲染条件读 `MainWorkspace` 的镜像 prop `goalConfirmed`，而快速路径自动确认只推进领域状态（`stateRef.current.goalConfirmed`）——镜像 prop 只在「点目标卡」回调里置位。后果：轻任务里危险 bash 的授权卡**有卡无按钮**——用户看到「需要你批准」却点不了，回合冻结。同类第二处：`execSignal` 在 `pending='approval'` 期间把协议 propose_plan 消息误判为占位方案卡信号，方案卡与授权卡同屏。

修复：三处渲染守卫（need-approval 卡 / file-approval 卡 / 方案卡）读 `stateRef.current.goalConfirmed`；方案卡触发判定从 `pending !== 'none'` 收严为 `pending === 'plan'`（A-004 语义：pending + 快照才是弹卡依据）。**L3 原断言 `'.nf-toolcall--need-approval, .nf-toolcall__approve'`（逗号=或）是弱断言，放过了该缺陷**——已改为「卡 + 按钮都在」+「方案卡不与授权卡同屏」。教训：卡片渲染条件不得读镜像 prop（镜像只用于 UI 状态栏等非权威展示）；渲染断言禁止用「或」匹配复合选择器。

## 修订注记（对既有 ADR）

- **ADR-006**（卡片与决策点）：轻路径不产生目标决策点；任务边界由方案自动确认的 `beginNewTask`（清 plannedFiles/producedFiles/filesApproved/deniedApprovals/resolutionConfirmed）承载——完整边界语义迁移在 P3 批次（**已落地，见 ADR-024，2026-12-06**）。
- **ADR-009**（协议工具）：`propose_plan` 扩展 `intent`（`'quick'|'plan'`，缺省 `'plan'`）与 `goal`（quick 时必填）；`propose_goal` 降级为残余路径（目标无法陈述时才用，**ADR-024 已整体删除**）。
- **ADR-015**（信任模式）：`approvalSource:'quick'` 新增；三档展示语义更新；值链/持久化/main 二次校验不变。

## 修订注记 r2（2026-12-06，ADR-024 落地）

- :16「合并单卡见 P3 后续批次」、:30「重任务 → 同今日卡流程（目标卡 + 方案卡 + 已解决卡）」、:128「完整边界语义迁移在 P3 批次」——**均已落地**：重任务改为单张合并卡（目标文本折入方案卡），`propose_goal` 与目标卡整体退场，任务边界 = 新任务的方案确认（`isNewTask` 判定 + 原子 `reset-task-plan` IPC）。本文其余语义（三分流、`canAutoConfirmPlan` 机械门、quickAuthorization、危险单一源、三档映射）**不变**——快速路径自动确认与人工确认共用 `applyPlanConfirmation`。
