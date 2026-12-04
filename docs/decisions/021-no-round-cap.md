# ADR-021：长程任务去掉回合数硬闸——以进展语义代替轮次交卷

- 状态: accepted
- 日期: 2026-12-04
- 相关: ADR-010（强制澄清卡与拒绝循环拦截——T1/T2 协商循环语义保留，T4 回合分支撤销）；`apps/desktop/src/domain/agentLoop.ts`（detectChainStall 新判定）；`apps/desktop/src/renderer/useChatEngine.ts`（三处删闸与接线）；`evals/product/LONG-TASKS.md`；探针 `long-mock-no-round-cap` / `long-deep-iteration`

## Context

长任务链一直有三处**按回合数**的终止机制：

1. `useChatEngine.maybeContinue` 的 `depth >= 40`：第 40 个工具回合后停止自动续跑，静默释放 working；
2. `useChatEngine.runChat` 的 `depth > 40` 兜底块：同样静默停摆；
3. `conversationState.detectUnproductiveDialogue` 的 T4 分支（`turnCount >= 40` → `forced-clarify`）：
   第 40 回合弹强制澄清卡，把决定权交还用户（2026-12-01 审计 D-12 曾把它接进真实回合数）。

2026-12-04 41 轮 mock 深度探针实跑后，用户裁定：

> 「长程任务不应该限制回合吧？产品得目的是完成任务，或者任务本身就不可能完成，不是限制回合。」

工程上这三处的问题是：**它们不区分「模型在产出」与「模型在空转」**。一条每轮都在写文件的
工具链到第 40 轮一样被掐断——那不是「防死循环」，是「按轮次交卷」。而真正需要刹车的形态
（连续多轮只读文件、反复检查同一个东西却没有任何改动）反而没有专门的判定：旧 StuckDetector
只覆盖「只说不做」（纯文本轮），不覆盖「做了但白做」（工具链轮）。

## Decision

**删除三处回合数终止机制；「推进不下去」改由进展语义判定（`detectChainStall`，纯函数）。**

1. **删除**：
   - `maybeContinue` 的 `depth >= 40`；
   - `runChat` 的 `depth > 40` 静默停摆块；
   - `detectUnproductiveDialogue` 的 `turnCount >= 40 → forced-clarify` 分支（签名去掉 `turnCount` 参数）。
   - T1/T2（同决策点重复/文本拒绝循环 → loop-guard/forced-clarify）**保持不变**——那是协商循环
     语义，不是回合数。
2. **新判定 `detectChainStall`**（与 StuckDetector 同源的进展定义）：
   - 一轮**有进展** = 任一侧副作用动作成功（`isSideEffectAction` 同源：write/edit 成功、
     bash 安装/验证成功；只读 read/search/ls 不算）；
   - 连续 `noProgressEscalate`（默认 **8**）轮无进展 → `escalate`：silent 补催（指出没动手，要求直接改文件）；
   - 升级 `escalationLimit`（默认 **2**）次仍无进展（即第 **24** 轮）→ `needs-human`：状态栏提示、链停等用户；
   - 任一轮有进展 → 计数与升级次数**全部重置**（恢复即重置）。
   - 边界：纯文本轮的停滞仍由既有 StuckDetector 承担（阈值 2 轮）；本判定只作用于工具链轮。
3. **`chainStallRef` 的重置边界**：只在**真实用户侧回合**（`!silent && !fromCard`）清零。
   silent 是系统引导（escalate 补催本身走 silent send）——若无条件清零，补催一发出就丢升级计数，
   `needs-human` 永远不可达（升级无界）。
4. **连带修复压缩覆盖**：抽出 `compactIfNeeded`，`send()`（用户回合）与 `runChat`（工具链续跑轮，
   `depth > 0`——用户回合在 send() 已压过，两处同压会让同一回合对 compaction 后端发两次请求）
   双路径调用。删除回合闸后长链可跑任意多轮，原先「只有用户回合检查压缩」会让超长工具链
   永不压缩（`history > 100`）——这是放宽回合上限必然暴露的既有缺口（2026-12-04 探针时间线
   无 compaction 事件即为该路径的表现）。
   注：深度门是在全量 L3 抓到「每回合压缩两次」（D-23 正对照 Expected 1/Received 2）后补的，
   不是防御性设计。

## Consequences

- 积极：终止条件回到产品语义——**任务完成**（完成声明 → 已解决卡）或**证明推进不下去**
  （连续无产出升级 → 转人工）。一条 100 轮仍在产出改动的任务不会再被任意掐断；
  「空转」有了针对性的判定（8 轮/2 次升级的尺度按工具链放大，不会像 2 轮那样误伤正常排查）。
- 代价：**无上限意味着真死循环只能靠进展判定与同工具重复检测**（write/edit/error/bash 类
  同参连续 3 次仍会停）——只读空转在极端情形下可跑 24 轮才转人工（不是无限，但比旧 40 轮长
  的观察窗口内可能出现「看起来没动静」）；缓解是 `escalate` 每 8 轮给一次可见补催。
  needs-human 之后链完全停住，直到用户发言——这是刻意的「交还控制权」，不是死锁（用户
  任意输入都会开新链并清零计数器）。
- 边界：T1/T2 协商循环语义不受影响（拒绝循环的 forced-clarify 仍按 2/3 次阈值）；
  T4 撤销不删 `forcedClarifyUnderlying`（协商型 forced-clarify 仍用它包装）。
- 复核方式：
  - L1：`agentLoop.test.ts` detectChainStall 6 用例；`conversationState.test.ts`「T4 已撤销」用例；
  - L3：`chainStall.interaction.ts`（24 轮只读 → 2 次补催 → needs-human；负对照：silent 清零 →
    needs-human 等不到转红）、`roundCapForcedClarify.interaction.ts`（42 轮持续产出 → 已解决卡；
    负对照：临时恢复 depth>=40 → 超时转红）；
  - 产品探针：`long-mock-no-round-cap`（42 轮 write → 已解决卡，强制卡 0 次；PASS 40 s）。

## 后注

- 本 ADR 撤销的是**回合数**闸门，不是「强制澄清」本身——协商型强制澄清（拒绝循环）与
  证据不足回填引导均不受影响。
- `long-mock-depth-41` 探针（2026-12-04 上午建立、曾抓到 T4 forcedClarifyUnderlying 缺陷）
  的断言对象（第 40 回合弹卡）已不存在，探针改写为 `long-mock-no-round-cap`；旧剧本用只读
  echo 凑轮数，在新语义下会触发链停滞判定——**只读动作不再能作为「跑了很多轮」的合法剧本**。
