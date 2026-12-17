# ADR-030：问题台账 7 态全部赋值 + 指标 JSONL 口径

- 状态：已采纳（2026-12-17）
- 关联：`docs/product/00-product-design.md` V1.5 延后表（问题台账 7 态 / 指标埋点两行）、`docs/product/07-success-metrics.md` §2/§6、`docs/domain/06-domain-events.md` §1.1、`docs/ddd-rebuild/09-openspec/specs/delivery-ledger/spec.md`
- 范围：P3 第四项

## 背景

1. **台账 7 态**：`docs/domain/02-domain-model.md` §4.13 / `04-tactical-design.md` §1.5 声明 7 态
   （`understanding / awaiting-plan / executing / awaiting-input / delivered / closed / failed-recoverable`），
   但 2026-12-01 全量审计 D-9 发现只有 `executing`（创建）/ `closed`（关闭）有写入方，
   其余 5 态在 UI 上永远不出现 → 当时把类型与 UI 收窄到 2 态，并留下条件：
   「若将来接入流程态，必须同时给出写入方与测试，而不是只扩类型」。
2. **指标口径**：`07-success-metrics.md` 列出的 `task.started` / `task.written` / `diff.accepted` /
   `preheat.hit` / `project.created_nondev` / `project.preview_started` / `diff.accepted_summary`
   在源码中 0 命中（2026-11-24 审计核实）；文档仍保留「SQLite events 表」的旧规划表述，
   而实际实现是两份本地 JSONL（`timeline-<session>.jsonl` + `usage.jsonl`）。

## 决策

### 1. 台账 7 态由真实流程事实派生（纯函数 + 单一写入方）

新增纯函数 `problemStore.deriveProblemStatus(flow: ProblemFlowFacts): ProblemStatus`——
输入全是当前会话可核实的流程事实（无猜测）：

| 输入            | 来源（真实生产者）                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `closed`        | 问题当前 status === 'closed'（终态；仅 `handleConfirmClosed` 写入，复跑经 `reopenProblemForRerun` 重开）                                   |
| `failed`        | `ConversationPanel` 上报：最后一条 assistant 消息 `status==='error'` 且 `error !== 'cancelled'`（与失败包 `buildFailurePackage` 同一口径） |
| `pending`       | 领域权威 `stateRef.current.pending`（`ConversationPanel.onFlowChange` 上报；每次状态转换/恢复后更新）                                      |
| `planConfirmed` | 领域权威 `stateRef.current.planConfirmed`（同上——卡片/文本/快速路径三通道同源）                                                            |
| `working`       | `MainWorkspace` 的 working（`onWorkingChange` 同步，回合运行中）                                                                           |
| `delivered`     | `deliveryPkg?.status === 'delivered'`（交付包就绪——真实写入产出后生成）                                                                    |

派生优先级与 7 态映射：

1. `closed` → `closed`
2. `failed` → `failed-recoverable`（失败包出现；重试/新回合替换错误消息后自动回落）
3. `pending === 'plan'` → `awaiting-plan`（方案卡待确认）
4. `pending ∈ {approval, goal, system_clarify}` → `awaiting-input`（待你操作：授权卡/强制澄清/旧目标卡）
5. `pending === 'resolution'` → `delivered`（解决确认卡待确认——交付包已就绪）
6. `working` → `planConfirmed ? executing : understanding`
7. `delivered` → `delivered`
8. `planConfirmed` → `executing`（方案已确认、尚无交付）
9. 兜底 → `understanding`（刚创建/被拒后重拟，方案未确认）

**写入方**：`MainWorkspace` 的派生 effect——只改 `activeProblemRef` 指向的活动问题
（切换选中不重算/不改写历史问题）；`closed` 是终态，派生永不覆盖（复开只由用户新消息触发
`reopenProblemForRerun`，其初始态同为 `understanding`）；status 相同返回原数组避免保存空转。
创建/复跑初始态从 `executing` 改为 `understanding`（`createProblem` / `reopenProblemForRerun`）。
UI 恢复 7 态标签与圆点（`SessionPanel`；`.nf-ledger__dot--<status>` CSS 早已存在）。
main 侧 `problemLedgerStore` 的白名单本来就接受全部 7 态（`PROBLEM_STATUSES`），同步/合并逻辑不变。

### 2. 指标口径统一为本地 JSONL 实际口径（不引入 SQLite events 表）

- 数据源只有两份本地 JSONL：时间线 `timeline-<session>.jsonl`（`src/domain/timeline.ts` 注册表，
  `src/main/timelineLogger.ts` 落盘）与用量 `usage.jsonl`（`src/main/usageStore.ts`）。
  **不做 SQLite `events` 表**——「SQLite events 表」是 V1 前的规划描述，现已过期。
- 新增两条**推导事件**（注册表 + 生产者 + 测试）：
  - `task.started`：用户消息创建/复跑问题实例时与 `problem.created`/`problem.rerun` 同点发出
    （`MainWorkspace.handleUserMessage`；载荷 `{problemId, ?rerun}`）。
  - `task.written`：同一任务实例第一次 write/edit 成功时发一次
    （`MainWorkspace.handleToolResult`；载荷 `{problemId, file}`；`currentTaskRef.written` 保证每任务一次）。
    与 `task.files_produced`（按新增文件增量的状态机事件）语义不同，不合并。
- `07-success-metrics.md` §2/§6 改写为**逐指标 JSONL 推导口径表**：
  - 可直接推导：北极星（每周 `task.written` 数）、任务完成率、执行转化率、任务平均耗时、
    写入采用率（`changeset.applied` / `changeset.reverted` / `changeset.reviewed`）、解决确认率、
    授权卡滞留率（`decision.requested(kind=approval)` → `decision.resolved(point=approval)`）、
    方案修改率（`decision.resolved(point=plan, action=reject)`）、证据核验通过率
    （`proposal.completion` vs `completion.evidence_missing`）。
  - 已采集：缓存命中率（`usage.jsonl` 的 `prompt_cache_hit_tokens`）。
  - 探针基线（运行时不做）：首字延迟。
  - **未采集并如实标注**：非技术用户两项细分（需要「用户自报不会写代码」的 segment 字段，当前无）；
    激活率的安装日期（用首个 timeline 文件创建时间近似）。
  - 旧事件名映射：`diff.accepted`/`diff.accepted_summary` 并入 `changeset.reviewed`/`changeset.applied`；
    `preheat.hit` 无独立事件（本地前缀复用 ≠ Provider 缓存命中）；`project.created_nondev` /
    `project.preview_started` 归未采集；`approval.requested` 别名不存在
    （= `decision.requested(kind=approval)`）。

## 后果

- 台账首次如实显示问题所处的流程阶段（理解中/方案待确认/执行中/待你操作/已交付/已关闭/失败可恢复），
  每个状态都有真实生产者与回归测试；D-9 的创建/合并规则（每用户消息一个实例、同标题复跑合并、
  卡片/系统文案不建问题）不变。
- 状态派生只读真实流程事实（领域 stateRef / 消息流 / 交付包），不新增模型调用或 IPC；
  持久化走既有 `saveProblems`/`saveProblemsMain`（main 权威 + 验收门禁不变）。
- 指标首次有了可执行的 JSONL 口径与两条专用推导事件；未采集项保持「未采集」标注，
  对外不得宣称已有指标证据（对齐 2026-12-04 发布素材事实审计纪律）。
- 不做指标仪表 UI（V1 裁定不变）。

## 验证

- L1 `problemStore.test.ts`：`deriveProblemStatus` 派生矩阵（7 态逐一 + 优先级：failed 盖过执行中/待决策/交付、
  closed 盖过一切、运行中优先于交付包、7 态穷举可达）+ `createProblem`/`reopenProblemForRerun` 初始态 `understanding`。
- L1 `timelineEvents.test.ts`：`task.started` / `task.written` 登记、detailKeys、缺必选字段告警。
- L3 `ledgerStates.interaction.ts`：
  1. 7 态全流程（手动推流）：理解中 → 方案待确认 → 执行中 → 待你操作 → 执行中 → 已交付 → 已关闭；
     同时断言 `task.started` 1 次 / `task.written` 1 次（载荷 problemId 同一、file 正确）。
  2. 失败可恢复：服务错误 → 失败可恢复；点失败包「重试」成功 → 回到理解中。
- 负对照（均已恢复）：
  - A：撤掉 MainWorkspace 派生 effect → 全流程用例在「方案待确认」转红（收到「理解中」）。
  - B：删 `deriveProblemStatus` 的 failed 分支 → L1 2 例红、L3 失败可恢复用例红（收到「理解中」）。
  - C：删 `task.written` 发射 → 全流程用例在 task.written 计数断言转红（收到 0）。
