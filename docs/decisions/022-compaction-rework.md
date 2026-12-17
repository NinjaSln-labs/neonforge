# ADR-022：对话压缩重构——token 预算触发、压缩输入裁剪、结构化摘要、回合边界保留

- 状态: accepted
- 日期: 2026-12-04
- 相关: ADR-007（reasoning_content 回放）、ADR-013（压缩只改请求历史不改消息存档）、ADR-021（回合上限撤销后压缩覆盖进工具链）；`src/main/compact.ts`；`src/domain/compactionPolicy.ts`；`src/renderer/conversationHistory.ts`；`src/renderer/useChatEngine.ts`；`src/main/providers/*`

## Context

用户追问两件事：① 100 条触发是不是太频繁；② 压缩输入里是否有根本无用、不该参与压缩的信息。

代码核对后，现实现的六个问题：

1. **条数是事实上的触发条件**。`shouldCompact` = `history.length > 100 || estimateTokens > 200K`（`src/main/compact.ts:47`）。100 条平均消息 ≈ 数万 token——对 DeepSeek 1M 窗口是 5% 就压；200K 字符 ≈ 窗口的 20%。两条线都远低于「上下文真的将满」，压缩几乎总是被条数触发。
2. **尾部保留按条数切**（`slice(-20)`），可能切在工具轮中间——打头若是 tool 消息，孤立的 `tool_call_id` 没有前置 `tool_calls`，OpenAI 兼容接口直接 400。
3. **压缩输入包含大量对摘要无价值的信息**：read 的完整文件内容（rawResult 数千字）、`check-capability` 能力快照 JSON、连续只读排查流水、反复失败重试的完整报错。它们既抬高摘要请求成本，又挤占摘要模型的注意力。
4. **摘要上限 200 字**，放不下长任务的「目标演化 + 决策 + 失败尝试 + 用户偏好」——这是丢关键信息的主因。
5. **摘要以 user 角色注入**，模型可能把它当成用户的新指令回应。
6. **压缩改写 UI 消息存档**：压缩后 `setMessages` 把 kept 区间重写成无 `toolCalls` 的纯文本消息并持久化。用户回看历史时工具卡消失——与 ADR-013「compaction 只改变发送给模型的请求历史，不改变消息存档」相悖；也是「每轮重压」的根源（存档拍平后无法还原）。UI 提示阈值 24 条与实际 100 条触发不一致，属虚假提示。

## Decision

**压缩判定从「条数」改为「token 预算」；压缩输入先裁剪、摘要结构化、保留按回合边界；UI 存档与请求历史分离。**

### A. token 预算制触发

- `ModelProfile` 声明 `contextWindowTokens`（DeepSeek V4 系 = 1,000,000；generic-openai = 128,000）。
- 新增纯函数 `estimateHistoryTokens`（domain 层，renderer/main 共用）：CJK 按 1 token/字，ASCII 按 1 token/4 字符，每消息固定开销 + 工具调用参数/结果的估算。
- **触发线 = 估算 ≥ 60% 窗口**（1M → 600K；128K → 77K），为输出与工具结果留余量。
- 消息条数仅保留 800 条纯防呆上限（不是语义触发）。
- 真实用量校准：main 侧每会话记录最近一次真实 `promptTokens`（`onUsage` 已有），估算作为兜底；两者取大。

### B. 压缩输入裁剪（`scrubForCompaction`，纯函数）

- **压成一句**：read 的文件内容（留路径 + 成功/失败）、bash 长输出（留命令 + 输出前 200 字）、check-capability 能力快照（留「齐备/缺失 X」）、连续只读排查（合并「进行了 N 轮只读排查」）、重复失败重试（只留最后一次错误首行）。
- **完整保留**：用户消息（澄清回答 = 用户偏好来源）、`propose_goal` / `propose_plan` / `report_completion` / `ask_user` 的调用与参数（决策点，体量小且关键）、write/edit 的文件路径与结果。
- 目标：压缩输入体积降到原文的约 5–15%。

### C. 结构化摘要

- system 角色注入：`对话早期摘要（压缩）：…`。
- 五节固定骨架（缺节写「无」）：① 用户目标与演化；② 已达成的关键决策（含被拒绝/要求调整的内容）；③ 重要尝试与失败原因（防重复踩坑）；④ 用户偏好与约束；⑤ 当前进展与下一步。
- 明令禁止复述：文件内容、工具调用流水、系统提示每轮已权威注入的确认位与计划清单（摘要再写只会与权威状态漂移）。
- 长度 600–1200 字（`max_tokens: 1200`）。

### D. 保留尾部按「预算 + 回合边界」

- 从尾部向前累计至「保留预算 = 25% 窗口」（1M → 250K）。
- 切割点**向上对齐到 user 消息边界**——`assistant(tool_calls)` ↔ `tool` 组永远完整；最小保留 1 个完整用户回合。
- 顺带消除「切破工具组 → 400」的现存隐患。

### E. UI 存档与请求历史分离（修 ADR-013 违背）

- UI 消息存档**永远完整**（工具卡都在，持久化不拍平）。
- 取舍：不维护第二份「请求历史缓存」数组（双状态易漂移），而是在**单一存档上**记一个
  **压缩标记** `CompactionMarker { summary, atMsgId, at }`——`atMsgId` 表示「该消息及其之前
  已被摘要覆盖」；`null` 表示「覆盖范围延伸到存档窗口之前」（`SESSION_MAX` 截断后重锚）。
- 请求历史 = `system(对话早期摘要（压缩）：+ summary)` + `buildHistory(存档 atMsgId 之后的消息)`。
  标记随会话存档持久化；有标记后每轮只压「边界之后的增量」（旧摘要并入新摘要的输入）。
- 边界映射：main 返回 kept 后 `cutIndex = 候选长度 − kept 长度`，把 cutIndex 之前的 user 数
  （请求历史 user 与存档 user 按顺序一一对应）映射回存档消息 id（`boundaryAfterCut`）；
  映射不到（本轮无新存档消息被覆盖）则不采纳本轮摘要、下次再试。
- 标记失效条件（`isMarkerUsable`：边界消息已不在存档 / 边界之后无消息）→ 丢弃标记、按全量历史发送。
- 模型见压缩版，用户见原始版。

### F. 可观测与提示

- 新登记 timeline 事件 `conversation.compacted`（`beforeTokens` / `afterTokens` / `keptTurns` / `summaryChars`；ADR-019 纪律——先登记再发）。
- `compactHint` 改为按 token 计量（「上下文已用约 X%」）；删除 24 条的虚假提示。

## Consequences

- 积极：压缩从「条数到点」回归「上下文真的将满」——1M 窗口下 600K 才压，前缀缓存（DeepSeek 前缀命中省钱机制）不被频繁压缩重置；压缩输入瘦身后请求更便宜、摘要更聚焦；结构化摘要保住「决策 / 失败 / 偏好」这三类真正会丢的信息；UI 历史不再被改写。
- 代价 / 风险：
  - token 估算终究是近似（中英混排、JSON、工具输出长度差异）；靠 60% 触发线与真实 `promptTokens` 校准兜底。
  - 摘要仍是 LLM 产出，信息损失无法为零——五节骨架是把「丢什么」变得可预期，不是消除。
  - 接入方实际窗口若小于声明值，仍可能 400；现有「压缩失败 → 全量发送」降级保留。「硬截断」安全网列为低优先级（1M 声明下不紧急）。
  - E 块改动面最大（请求历史缓存要随会话存档迁移旧数据）。
- 边界：压缩只影响请求历史，不影响 `problem` 台账 / 任务快照 / UI 存档（与 ADR-013 一致，本次修复的是它此前被违背后的一致性）。
- 复核方式：
  - L1：`estimateHistoryTokens`（中/英/混排/JSON）、`scrubForCompaction` 各规则、尾部切割（不孤立 tool / 对齐 user / 最小一回合）、`shouldCompact`「千条小消息 vs 百条大消息」不再由条数主导。
  - L3：种 200 条历史 → 压缩发生、摘要以 system 出现、kept 首条非 tool、**UI 仍显示工具卡**。
  - 负对照：去掉 user 边界对齐 → 孤立 tool 用例红；去掉 scrub → 体积断言红。
  - 真机缺口如实记录：现有长任务探针 10–20 回合触发不了新阈值（1M 下 600K token 需要极长会话）；压缩行为用 mock 注入超长历史验证，另建 50+ 回合真机任务作为后续补证。

## 后注

- 阈值（60% 触发 / 25% 保留）为实现起点，非拍板常量——未来按真实长会话数据调整，调整时改本 ADR 的后注而非新增 ADR。
- 本 ADR 不改变「压缩失败降级全量发送」与「存在未决授权卡时延后压缩」（D-23）两条既有护栏。
- 2026-12-04 落地后注（E 块实现形态与草案不同）：原草案写「新增独立请求历史缓存」，实现改为
  **单一存档 + 压缩标记**（见 §E 正文）——理由：两份数组状态在恢复/截断/新问题时极易漂移，
  标记方案让存档继续是唯一事实源，请求历史随时可从「摘要 + 尾部」重建。
  实现落位：`domain/conversationArchive.ts`（纯函数，L1 全覆盖）、`renderer/useMessageStore.ts`
  （标记随存档持久化、SESSION_MAX 截断时 `prepareMarkerForSave` 重锚为 null）、
  `renderer/useChatEngine.compactIfNeeded`（增量压缩 + 边界映射）。
  提示（§F）实现为「50% 预警 / 60% 触发同坐标系」的 token 百分比（`domain/compactionPolicy.ts`），
  并保留 `demo.compactUsagePct` 演示注入位（L5 像素基线用）。
- `conversation.compacted` 载荷最终为 `beforeChars / afterChars / keptCount / summaryChars / ms`
  （字符与条数比 token 估算更可验证；token 估算值不落账，避免把近似值当计量）。
- 2026-12-05 真实长任务实测后注（**压缩线首次在真实模型长任务中触发**）：
  - 修复前 `planCompaction` 把切割点对齐到 **user 消息**，真实长任务「1 条 user + 几十轮工具链」
    链中间没有 user → 只能回退到 index 0 → 永远不压缩。改为对齐**非 tool 消息**，
    `boundaryAfterCut` 改为按展开条数（与 buildHistory 同构）映射存档边界。
  - 探针 `long-compaction-trigger`（evals/product）：42 个纯中文密集文档（≈15.8K token/文件，
    实测总量 641,845）经 `read` 逐文件读入，估算在第 40 个文件后越过 600K 触发线。
    真实模型跑 **PASS 5/5（968 s）**：`conversation.compacted` 1 次，
    `beforeChars 370,760 → afterChars 5,920`、kept 68 条、`ms 17,812`；真实 promptTokens
    峰值 400,843（压缩前）→ 压缩后 196,914；首条 `kind:"aux"` 台账（prompt 2,441 /
    completion 1,200）。压缩后任务继续完成收尾（42/42 索引 + 校验 INDEX-OK 全过）。
  - **同轮暴露的缺陷（已修复）**：摘要 `max_tokens=1200` 与推理**共享输出预算**——
    上游对 `thinking:{type:'disabled'}` 并未真正禁用推理（直连网关探针 6/6 均产生
    reasoning），真实压缩输入下推理吃掉 648–1002 token → 正文在 344–921 字符处被
    拦腰截断（`finish_reason=length`），真实跑那次摘要只剩 245 字（设计要求 600–1200 字）。
    修复：预算 1200→4000（探针 4000 三次全 `finish=stop`、正文 1029–1239 字符）、
    超时 30s→60s、**读 `finish_reason`**——仍截断则返回 `ok:false`（残摘要绝不被
    采纳为标记，调用方本轮不压缩下次重试），失败落 `conversation.compaction_failed`
    时间线事件（此前失败在时间线上完全无痕）。L1 `tests/unit/gatewaySummarize.test.ts`
    锁住（负对照：去掉 finish 检查 → 红）。
- 2026-12-17 V2-4 基准一致性断言补齐（`docs/design/session-snapshot-v2-research.md` 收口）：
  L3 `compactionRework.interaction.ts` 新增 2 例——① **恢复逐字复用固化摘要、恢复路径不重压**：
  压缩当轮请求摘要行 = 前缀 + 固化摘要；reload 恢复本身与下一轮发送后 `__nfCompactCalls`
  均为 0；下一轮摘要行与压缩当轮逐字相同；存档中的标记摘要未被改写、UI 工具卡完整。
  桩摘要带**每次页面加载唯一 nonce**——恢复路径若重压会生成新 nonce（负对照：恢复不载入
  存档标记 → 全量 20 轮重压 → `__nfCompactCalls` 1 → 红）。② **降级路径**：存档标记边界
  失效（旧数据/存档被换）→ 丢弃标记、全量发送、不注入「假摘要」（负对照：跳过
  `isMarkerUsable` 边界校验 → 假摘要被注入 → 红）。
