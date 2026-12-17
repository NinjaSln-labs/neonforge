# ADR-032：`usage.period_closed` 周期结算（V2）

- 状态：已采纳（2026-12-17）
- 关联：ADR-019（清理死事件时保留登记：「预算按自然月累计但无周期关闭动作」）、ADR-022（aux 用量同台账）、`src/domain/usagePeriod.ts`、`src/main/usagePeriodStore.ts`、`src/main/usagePeriodClose.ts`、`src/domain/timeline.ts`
- 范围：P4 V2 第二项

## 背景

`usage.period_closed` 是 ADR-019 清理后保留的零发射点预留事件（`detailKeys: ['period', 'total']`，`emitter: 'main'`）。预算按自然月累计（`currentPeriodKey()` = UTC `YYYY-MM`），但周期结束没有任何「关账」动作——上月用量不会留下结算记录，时间线上也查不到哪个周期何时结算、合计多少。`changeset.reviewed` 已于 2026-11-29 接线，本事件是最后一个预留登记。

## 决策

1. **周期键 = UTC 自然月 `YYYY-MM`**，与预算周期（`currentPeriodKey`）及 `usage.jsonl` 的 `at`（ISO UTC）同口径，不引入时区设置。
2. **关账规则**（`domain/usagePeriod.ts::planPeriodCloses`，纯函数）：
   - 只有**严格早于当前周期**的周期可关账（当月仍在累计，不结算）；
   - 该周期有至少一条用量条目才关账（不为空月份造 0 用量事件）；
   - 已关账周期不重复结算（幂等）；多个待关账周期按 `period` 升序；
   - `total` = `summarizeUsage(该周期全部条目)`（`UsageSummary`：entries / tokens / cost / unknownCostEntries / usageUnknownEntries / cacheHitRate）——计量/成本未知照实计数，不伪造 0；非法 `at` 条目忽略。
3. **事件与载荷**：`usage.period_closed` `{ role: 'system', detail: { period, total } }`，无会话 → main `logTimeline` 落日期时间线（`timeline-YYYY-MM-DD.jsonl`）。
4. **幂等持久化**：`UsagePeriodStore`（`userData/config/usage-periods.json`，`{ closed: string[] }`，原子写 0600，损坏容忍 → `[]`）；`markClosed` 去重。**先 emit 成功再 markClosed**——时间线不可用（`logTimeline` 返回 false）时本轮不关账，下次重试，结算事件不丢；代价是两者之间崩溃的窄窗口内重启会再发一次同周期事件（消费方可按 `period` 去重；相比「先记账后发事件」丢结算，选择不丢）。
5. **触发点**（两处，幂等）：
   - 应用启动：`main.ts` whenReady → `registerIpc()` 之后 `runUsagePeriodClose()`——覆盖「应用关着时跨月」；
   - 每次用量入账：`ipc.ts recordUsage` 末尾 `runUsagePeriodClose()`——覆盖「应用开着跨月，新月份首条用量入账」。
     失败只记日志/静默，不阻断启动与入账。
6. **范围边界**：不改 IPC 契约、不改 UI、不动 `usage.jsonl` / `budget.json`（关账状态独立文件）；不删除/归档台账；不引入定时器（只在启动与入账两个自然检查点）。

## 后果

- 积极：周期有明确关账记录（时间线可审计）；跨重启幂等不刷屏；预算/结算口径统一为 UTC 自然月。
- 代价：每次用量入账多一次 `usage.jsonl` 读取 + 关账计划（本地小文件，可接受）；首次运行会把历史上所有未关账且有记录的月份按升序各补一条事件。
- 边界：`usage.period_closed` 不再是零发射点预留事件（ADR-019 的两个保留登记全部接线）；注册表事件数仍为 96；历史 JSONL 不迁移。
- 复核方式：
  - L1 `usagePeriodClose.test.ts`（16 例）：周期键 / 当月不结算 / 上月汇总 total / 幂等 / 多周期升序与跨年 / 空月份不结算 / 未来与非法 at 忽略 / total 诚实（unknown 成本与 unknown 计量）/ runner 升序与先 emit 后 markClosed / emit 失败重试 / 事件载荷键与注册表 detailKeys 一致 / 真实 `logTimeline` 落盘不重复 / `UsagePeriodStore` 持久化与损坏容忍。
  - L1 `usagePeriodCloseWiring.test.ts`（2 例）：默认 `runUsagePeriodClose` 接线（隔离 userData：`usage.jsonl` → `usage-periods.json` + 时间线事件；再跑幂等；跨月后下周期关账）。
  - 负对照（均已恢复）：删 `key >= current` 守卫 → 3 例红（当月被结算）；忽略 `closedPeriods` → 4 例红；runner 先 `markClosed` 再 `emit` → emit 失败用例红。
