# ADR-025：队列自动推进与审核暂停（Flow 7 串行语义）

- 状态: accepted
- 日期: 2026-12-15
- 相关: `docs/product/00-product-design.md`「V1.5 明确延后」表 Flow 7 行；`docs/product/01-user-flows.md:214-230` Flow 7；`src/domain/taskQueue.ts`、`src/renderer/MainWorkspace.tsx`、`src/renderer/useChatEngine.ts`

## Context

Flow 7 设计口径（`01-user-flows.md:214`）：

```
├─→ 当前执行中 ● → 分析 → 修改 → 完成 → 用户审核时队列暂停
├─→ 排队中 ○ → 等待前一个任务审核完成
├─→ 待审核 ◉ → 审核完成后 → 写入 → 标记 ✓ → 下一个开始
```

实现现状（2026-12-15 探查）：

- `taskQueue.ts:9` 已有 7 态（`queued/running/blocked/paused/completed/failed/cancelled`），start/block/resume/pause/complete 都已接线。
- 但**推进是纯手动的**：唯一入口是任务面板的「开始」按钮（`MainWorkspace.tsx:158-164`）→ `externalRequest` 自动发送任务标题。
- 2026-11-30 审计（P1-20）已补「回合收口 → `queue.finish(completed|failed)`」（`queueTaskSettles.interaction.ts` 锁定），但没有「收口后自动开下一条」。
- 授权等待已有阻塞语义（`MainWorkspace.tsx:622-637` block / `:804-820` 批准后 resume），但没有「确认卡待决策 = 审核暂停」——若直接按收口推进，会在方案未确认时把下一条任务塞进同一回合。

**「审核暂停」的设计语义**：设计稿里「用户审核时队列暂停」不是给队列打一个 paused 状态（那会让用户以为要手动恢复），而是**推进不动**——等用户处理完决策点，再自然接上下一条。用户不感知队列状态变化。

## Decision

**回合收口时按三条规则决定是否自动推进队列；「审核暂停」以收口瞬间的领域 `pending` 为准，不做队列状态变体。**

### 1. 推进判定（`handleTurnSettled`）

```
本回合是队列任务（startedQueueEntryRef 有值）：
  失败           → 收口 failed，清挂起态，不推进（余项保持 queued 等手动）
  成功 + 有决策点 → 记挂起态（queueReviewPendingRef = sid），不推进（审核暂停）
  成功 + 无决策点 → 清挂起态，自动推进队首 queued（跳过 paused/blocked）
本回合不是队列任务但存在挂起态：
  失败           → 清挂起态，不推进
  成功 + 有决策点 → 保持挂起
  成功 + 无决策点 → 清挂起态，自动推进（用户解决决策点后的收口 = 暂停期结束）
```

- `pendingDecision` 在**收口瞬间**取快照（`useChatEngine.emitTurnSettled`：`stateRef.current.pending !== 'none'`）。
  不能在推进回调里实时再读——send 的 finally 先 `flushPendingSend` 再回调，排队的后继回合已把 pending 改写成 'none'，待决策事实会丢失。
- 挂起态是 `queueReviewPendingRef`（`useRef<string | null>`），不是队列的 paused 状态：队列条目保持 `queued`，UI 无状态变化。任务边界（新问题）时清空。
- 推进动作 = 既有 `queue.start` + `externalRequest` 通道，不自造发送路径；推进前检查「对话回合已接管」（`workingRefForQueue` 同步镜像）——用户排队的消息优先，不抢。

### 2. 自动推进的边界

- **只推队首 queued**（跳过 paused 与 blocked）；空队列 → 什么都不做。
- 手动对话回合（不来自队列）不推进——除非存在挂起态（即刚发生过队列任务的审核暂停）。用户发起新对话 ≠ 替用户开队列任务。
- 队列任务失败后停下：余项保持 queued，用户可手动再开始（不自动重试——失败原因未解决前重试只会放大）。
- 取消运行中任务（既有 `queueCancelStops`）：收口 failed → 不推进（既有语义 + 本节规则叠加）。
- 拖拽/自动 7 态流转 UI 不在本 ADR 范围（保持上移/下移按钮）。

### 3. 与授权阻塞的叠加

授权等待时 `pending='approval'`——本规则把它视为「有决策点」→ 审核暂停。批准授权触发的续招待收口时 pending 已清 → 推进恢复。与既有 block/resume 不冲突：blocked 条目不在推进候选内。

## Consequences

**正向**：

- 串行队列「设了就走」：用户可一次排多条，产品在每条收口后自动接续；遇到确认卡/授权卡自动暂停，处理完自然恢复。
- 收口语义单一：`onTurnSettled(failed, ctx)` 一个出口，send/retry/stop 三条路径都经 `emitTurnSettled`，失败标记每个回合重置（顺带修了 retry 路径的失败标记继承）。

**负向 / 风险**：

- 自动推进放大失败面：一条任务的产出入错会带到下一条（任务间共享目录，产物不隔离）。失败即停是唯一护栏；用户需接受「失败任务后的队列停在 queued 等手动」。
- 队列任务收口后自动开下一条会让对话区出现「第二条任务的用户消息」——不是用户打的；`onUserMessage` 经 externalRequest 通道仍是 user 角色（与既有「开始」按钮行为一致）。
- `pendingDecision` 只覆盖领域 pending 与授权卡（本 ADR 的判定面）。其它「等用户」形态（如候选按钮等待）不触发暂停——它们在收口前已由 `shouldStopContinuation` 语义冻结回合，不会走到推进点。

## 被否决的备选

- **队列条目自动 paused 状态**：用户会看到「暂停」需要手动 resume，与设计「不打扰、自然接续」相反；且 paused 与审核暂停混淆后，手动暂停与系统暂停无法区分。
- **在 MainWorkspace 回调里实时读 pending**：flushPendingSend 顺序导致快照丢失（见 Decision §1）；L3 用例 2 的负对照（撤 pendingDecision 门）验证了该缺陷形态。
- **推进加「全部任务完成后自动收口」**：超出 Flow 7 语义（设计只到「下一个开始」）。

## 验证

- `tests/interaction/queueAutoAdvance.interaction.ts`（5 例）：成功无决策→推进；成功有决策→暂停→用户确认后再推进；失败→不推进；paused 跳过；手动回合不推进。
- 负对照（红→绿各证一次）：撤 `autoAdvanceQueue` → 用例 1 红；撤 `pendingDecision` 门 → 用例 2 红。
- 回归：`queueTaskSettles` / `queueCancelStops` 全绿（收口语义不变式）。

## 同批（V1.5 Flow 5③）：失败包与 ErrorBanner

本 ADR 同批落地 `docs/product/02-components.md §12` 的 ErrorBanner：

- `src/renderer/failurePackage.ts` 是纯映射：`input {errorType, partial, producedFiles} → FailurePackage | null`。
  四段 = 发生了什么（人话标题）/ 影响（只陈述可核实事实：写入过 N 个 → 有回滚点；否则「无需回滚」）/ 回滚点 / 下一步。
- `cancelled` **不是失败**（与 `finishError` 语义对齐）→ 返回 null，不产包。
- `key-invalid` → error 档 + 更新 Key 动作（走既有 `onKeyExpired`）；其余 → warning 档 + 重试（复用 `retryFailedTurn`）。
- 渲染组件 `FailureBanner.tsx` 由 `ConversationPanel` 在消息流顶部渲染；数据取**最后一条** error 消息 + 领域权威
  `stateRef.current.producedFiles`；关闭是本地 dismissedId（同一错误的新消息重新展示）。
- 测试：L1 `failurePackage.test.ts`（8 例，含 cancelled/空类型/负值防御）；L3 `failureBanner.interaction.ts`（4 例）。
  负对照：撤渲染 → L3 三例红；撤 cancelled 门 → L1 用例红（L3 用例 2 在该缺陷下仍绿——无活跃流时消息未挂 error；
  L1 纯函数层覆盖了该分支）。
