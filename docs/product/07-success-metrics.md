# 07 — 产品成功指标（Success Metrics）

> version: v1.4 · 2026-12-17（v1.3 · 2026-11-24；v1.2 · 2026-08-16；v1.1 · 2026-08-16；v1 · 2026-07-31）
> 修订（v1.4）：2026-12-17 ADR-030——指标口径统一为**本地 JSONL 实际口径**（时间线 + usage 两份 JSONL；无 SQLite events 表）；新增推导事件 `task.started` / `task.written`；§6 逐指标给出事件推导口径与采集现状（未采集项如实标注）。
> 修订（v1.3）：2026-11-24 审计批次 4——数据来源改为**实际实现**（JSONL 时间线 + usage 记账）；逐项埋点现状标注（多数指标事件未接线，V1.5 延后，见 `00-product-design.md`「V1.5 明确延后」）。
> 修订（v1.1）：意图确认重设计落地同步（第 5 轮产品文档审计 #1-#3）——补「确认交互质量」指标组（授权卡滞留率/方案修改率/证据核验通过率）+ 解决确认率（北极星口径对齐解决语义）+ 反指标澄清
> 来源：write-spec 技能方法（leading/lagging）+ `.agents/product-marketing.md` 目标
> 用途：0-1 验证的量化标尺；各阶段（Alpha/Beta/Full Launch）评估用。

---

## 1. 产品北极星

**北极星指标：每周完成写入的任务数（Weekly Completed Writes）**

理由：它同时捕捉「用户在用」（发起任务）、「价值交付」（改完写进文件）、「产品可用」（链路走通）。比安装量/Star 更能反映真实价值。

---

## 2. Leading Indicators（快变量，天–周）

| 指标                                                                                        | 定义                                                                                                                                                                        | 成功阈值            | 评估时点                                                                                                       |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------- |
| 激活率                                                                                      | 安装后 7 天内发起首个任务                                                                                                                                                   | ≥ 60%               | Alpha 起每周                                                                                                   |
| 任务完成率                                                                                  | 发起任务 → 写入文件的完成比例                                                                                                                                               | ≥ 70%               | Alpha 起每周                                                                                                   |
| **执行转化率**（2026-08-16 补——第 16 轮审计 #3）                                            | 方案批准后首次写入产出的任务占比（确认后是否真正动手——03 §2「方案批准到产出率」落地）                                                                                       | **≥ 80%**           | Beta 起（decision.resolved(kind=plan)→首次 write 埋点）                                                        |
| 缓存命中率                                                                                  | PrefixCache 命中率（技术指标，直通体验）                                                                                                                                    | ≥ 90%               | 持续（内部）                                                                                                   |
| 首字延迟                                                                                    | 预热命中后的首 token 延迟                                                                                                                                                   | ≤ 0.5s（目标 0.3s） | Alpha 起（内部采集）                                                                                           |
| 任务平均耗时                                                                                | 从发起任务到写入文件的时长                                                                                                                                                  | ≤ 10 min            | Alpha 起                                                                                                       |
| 写入采用率                                                                                  | 生成的改动被用户接受的占比                                                                                                                                                  | ≥ 80%               | Beta 起                                                                                                        |
| **解决确认率**（2026-08-16 补——北极星口径对齐领域「交付≠解决」：完成=证据对账确认，非写入） | 完成任务中「证据对账通过并确认解决」的占比（vs 未解决/放弃）                                                                                                                | ≥ 70%               | Beta 起（decision.resolved + verifyCompletion 埋点）                                                           |
| **非技术用户新建成功率**（细分用户指标，D0 §1.4）                                           | **不会写代码的用户从「从零开始」→ 一键安装预览 的独立完成比例（无需开发者介入）**                                                                                           | **≥ 50%**           | Beta 起（问卷+埋点）                                                                                           |
| **非技术用户任务完成率**（细分）                                                            | 非技术用户发起的任务中「接受全部并写入」占比（走改动说明主路径）                                                                                                            | **≥ 60%**           | Beta 起                                                                                                        |
| **授权卡滞留率**（确认交互质量——2026-08-16 补，第 5 轮审计 #1）                             | 授权请求 → 用户决策时长 >30s 的占比（疲劳/悬挂代理——问题 A「卡悬挂模型乱动」复发监测）                                                                                      | **< 20%**           | Beta 起（decision.requested(kind=approval)→decision.resolved 时长埋点——2026-08-16 第 14 轮审计 #4 事件名对齐） |
| **方案修改率**（确认交互质量——#1）                                                          | 方案卡被修改/重出（拒绝 kind=modify）的占比（意图对齐质量：过低=橡皮图章化、过高=方案质量差）                                                                               | **15-40%**（区间）  | Beta 起（decision.resolved 带 RejectReason.kind 埋点）                                                         |
| **证据核验通过率**（确认交互质量——#1）                                                      | 完成声明中系统核验（verifyCompletion——只读命令代跑/diff 派生）通过占比；未通过 = `ok=false` / `evidence_missing`；混有 unverifiable 但已有一条 V1a 过 **算通过**（ADR-011） | **≥ 70%**           | Beta 起（verifyCompletion 埋点——含 completion.evidence_missing）                                               |

**测量方法**：本地 JSONL 事件（不上传；**无 SQLite events 表**）——时间线 `timeline-<session>.jsonl`（事件注册表 `src/domain/timeline.ts`，落盘 `src/main/timelineLogger.ts`）+ 用量 `usage.jsonl`（`src/main/usageStore.ts`）。逐指标的推导口径与采集现状见 §6。关键事件：`task.started`（任务开始——用户消息创建/复跑问题实例，ADR-030 新增）、`task.written`（同一任务实例首次 write/edit 成功，每任务一次，ADR-030 新增）、`task.plan_confirmed` / `plan.auto_confirmed`、`changeset.applied` / `changeset.reverted` / `changeset.reviewed`、`decision.requested` / `decision.resolved`、`proposal.completion` / `completion.evidence_missing`、`task.resolution_confirmed` / `completion.quick_resolved`。确认交互指标（v1.1 新增）：授权卡滞留率 = `decision.requested(kind=approval)` → `decision.resolved(point=approval)` 的 `ts` 差（2026-08-16 第 14 轮审计 #4：`approval.requested` 不是独立事件——事件名以 `docs/domain/06-domain-events.md` 与注册表为准）；方案修改率 = `decision.resolved(point=plan, action=reject)` 占比（`reason` 带 RejectReason）；证据核验通过率 = `proposal.completion` 与 `completion.evidence_missing` 的比值（未通过打 `completion.evidence_missing`）。

**阈值依据说明（专家评审补强）**：非技术用户两阈值（≥50% 新建成功率 / ≥60% 任务完成率）为**经验初值**（类比低代码工具非技术用户独立完成基线），无竞品实测支撑——**Beta 期前 30 天校准**：若实际完成率 <30% 或 >85%，回查产品阻塞点（安装分支/改动说明可理解性）后重设阈值，并记录校准依据于本节。

---

## 3. Lagging Indicators（慢变量，周–月）

| 指标            | 定义                                        | 成功阈值                              | 评估时点      |
| --------------- | ------------------------------------------- | ------------------------------------- | ------------- |
| 周留存（W1/W4） | 首用后第 1/4 周仍活跃（≥1 任务/周）         | W1 ≥ 40%、W4 ≥ 20%                    | Full 后每月   |
| NPS             | 内测/发布后用户净推荐值                     | > 0（Beta 期），> 30（Full 后 90 天） | Beta 起每阶段 |
| 口碑传播        | GitHub Star 增速 + 主动推荐数               | Full 后 90 天 ≥ 2000 Star             | Full 后       |
| 使用深度        | 周均活跃任务数（人均）                      | ≥ 3                                   | Full 后每月   |
| 竞品迁移        | 自述来自 Cursor/Reasonix/其他工具的用户占比 | ≥ 40%（问卷）                         | Beta 起       |
| 上下文事故率    | 用户报告「上下文丢失/截断重来」占比         | < 5%                                  | 持续          |

---

## 4. 分阶段验证（0-1 落地检查点）

| 阶段                       | 核心验证问题            | 通过标准                                | 未通过动作             |
| -------------------------- | ----------------------- | --------------------------------------- | ---------------------- |
| **Alpha**（切片 5-6 完成） | 链路能走通 + 有人愿意用 | 激活 ≥60%、任务完成 ≥70%、waitlist ≥300 | 修阻塞体验，不扩量     |
| **Beta**                   | 用户主动留存 + 推荐     | W1 ≥40%、NPS>0、waitlist ≥1000          | 聚焦留存问题，延后全量 |
| **Early Access**           | PMF 信号                | W4 ≥20%、NPS>20、写入采用 ≥80%          | 迭代定位/体验，再评估  |
| **Full Launch**            | 口碑自传播 + 规模化     | 90 天 ≥2000 Star、W4 ≥20%、NPS>30       | 复盘定位，调渠道       |

---

## 5. 反指标（防止做坏）

- **不回测数据**：不以「token 消耗/费用」为成功指标（省 token 是手段不是目标）；
- **不刷活跃**：不以「安装量/下载量」为北极星（无真实使用的安装无意义）；
- **不牺牲可控性**：任何为提升任务完成率而「自动写入不审核」的改动，违反产品核心原则（D0 §1.2），禁止。（2026-08-16 口径澄清：审核在**方案层**（方案卡——文件+假设+验证计划）完成后的**清单内自动放行**（actionGate in-plan 自动）不违反本反指标——审核点前置到方案确认，非取消审核。）
- **不以机械确认速度为成功指标**（2026-08-16 补）：确认决策时长的缩短必须以「决策内容被审阅」为前提——「点得快」若伴随方案修改率趋零/授权卡滞留消失，是橡皮图章化的信号而非改进（对齐方案修改率/滞留率指标区间）。

---

## 6. 数据来源与工具

**数据源（实际实现；2026-12-17 ADR-030 核准）**：

- 时间线 JSONL：`timeline-<session>.jsonl`（`src/domain/timeline.ts` 注册表，`src/main/timelineLogger.ts` 落盘；每条带 `ts` ISO 时间戳、`session`、`type`、`role`、`detail`）。
- 用量 JSONL：`usage.jsonl`（`src/main/usageStore.ts`——tokens / cost / `prompt_cache_hit_tokens`）。
- **没有 SQLite `events` 表**（旧版「对话/任务/用量已存 → 增加 events 表」是实现前的规划描述，已过期）。指标仪表 V1 不做 UI——开发期用脚本读上述 JSONL 导出；V1.1 视需要扩展「用量」视图。

**逐指标 JSONL 推导口径**：

| 指标                                        | JSONL 推导口径                                                                                                                                                                | 现状                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 北极星·每周完成写入的任务数                 | 按自然周统计 `task.written` 事件数（同一任务实例只发一次——ADR-030）                                                                                                           | ✅ 已接线（`MainWorkspace.handleToolResult`）                         |
| 激活率                                      | 安装后 7 天内出现首个任务开始的会话占比：最早 `task.started`（或 `problem.created`/`problem.rerun`）`ts` − 安装日期（无安装事件，用首个 `timeline-*.jsonl` 文件创建时间近似） | ⚠️ 近似口径（无安装埋点）                                             |
| 任务完成率                                  | 同一会话内 `task.started` 之后出现 `task.written` 的任务数 ÷ `task.started` 数（按会话内时序归属：`task.started` 后首个 `task.written` 归该任务）                             | ✅ 可推导                                                             |
| 执行转化率                                  | 同一任务 `task.started` → `task.plan_confirmed`（含 `?via=quick`）或 `plan.auto_confirmed` → 随后出现 `task.written` 的占比                                                   | ✅ 可推导                                                             |
| 缓存命中率                                  | `usage.jsonl` 的 `prompt_cache_hit_tokens` ÷ `prompt_tokens` 汇总（同 `usageStore.summary` 的 `cacheHitRate`）                                                                | ✅ 已采集                                                             |
| 首字延迟                                    | 产品运行时不测——独立探针基线（`docs/evals/baselines/2026-11-22-product-first-token-baseline.md` 等）                                                                          | ⚠️ 探针基线（非运行时指标）                                           |
| 任务平均耗时                                | 同一任务 `task.written.ts` − `task.started.ts` 的均值                                                                                                                         | ✅ 可推导                                                             |
| 写入采用率                                  | `changeset.applied` 的 files 数 ÷（`changeset.applied` + `changeset.reverted` 的 files 数）；strict 档写后确认的拒绝另见 `changeset.reviewed(decision=rejected)`              | ✅ 可推导（标准档一体式写入直接 applied——无拒绝样本时按实际分布解读） |
| 解决确认率                                  | （`task.resolution_confirmed` + `completion.quick_resolved`）数 ÷ `task.written` 数（完成任务中确认解决的占比）                                                               | ✅ 事件已接线（状态机派生 / 快速路径）                                |
| 非技术用户新建成功率 / 非技术用户任务完成率 | 需 segment 标记（用户自报「不会写代码」）——当前**无 segment 字段**                                                                                                            | ❌ 未采集（无 segment）                                               |
| 授权卡滞留率                                | 配对的 `decision.requested(kind=approval)` → `decision.resolved(point=approval)` 时长 >30s 的占比（按 `ts` 差）                                                               | ✅ 事件已接线                                                         |
| 方案修改率                                  | `decision.resolved(point=plan, action=reject)` 数 ÷ `decision.resolved(point=plan)` 总数（`reason.kind` 区分原因）                                                            | ✅ 事件已接线                                                         |
| 证据核验通过率                              | 1 − `completion.evidence_missing` 次数 ÷ `proposal.completion(ok=true)` 次数（完成声明未被打回的比例；同一声明被多次打回会多次计数）                                          | ✅ 可推导                                                             |

**旧事件名处置（2026-11-24 审计列出的 0 命中项）**：

- `task.started` / `task.written`：**已补**为指标推导事件（ADR-030，见上表）。
- `diff.accepted` / `diff.accepted_summary`：不单列——口径并入 `changeset.reviewed(decision=approved)` 与 `changeset.applied`（标准档「全部接受并写入」= 一体式写入 → `changeset.applied`）。
- `preheat.hit`：无独立事件——本地前缀复用只是 TaskPanel 展示（≠ Provider 缓存命中）；缓存命中率看 `usage.jsonl`。
- `project.created_nondev` / `project.preview_started`：无 segment 且项目创建/预览无独立时间线事件 → 归入「未采集」（非技术细分）。
- `approval.requested`：不存在该别名——授权请求出现 = `decision.requested(kind=approval)`。

**纪律**：标 ❌/⚠️ 的指标不得对外宣称已有采集证据；问卷仍为 Beta 期 PMF 问卷（NPS + 竞品迁移 + 推荐理由）；指标仪表 V1 不做 UI，开发期用脚本导出（基于上述 JSONL）；V1.1 视需要加「用量」视图扩展。
