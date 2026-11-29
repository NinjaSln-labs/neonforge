# 设计↔实现一致性审计（2026-11-29）

> **范围**：`docs/ddd-rebuild/09-openspec/specs/` 全部 14 个 bounded context、69 Requirement、268 Scenario
> **方法**：7 个只读审计代理按 BC 逐 Scenario 取证 + 本人对 10 条高价值结论回读源码/实测复现
> **约束**：本轮**只审计、不修复**（ADR-012「测完再修」）；每条结论必须有实现侧 `path:line`
> **人类研究边界**：脚本与静态审计，非真人可用性研究；不产生 SUS/HEART 数据，不构成用户验收

## 0. 结论摘要

spec 与实现的裂口不是零散的 bug，而是**三类系统性模式**：

1. **「有领域实现、无生产消费方」**（最高频）——`TimelineLogger.query`、`InvocationDecision.requiresApproval`、`createChangeSet` 的 `pending` 分支、`reviewItem`、`failTask`、`applyChangeSet`、`summarizeUsage` 的 `taskId`。测试全绿，生产不可达。
2. **「UI 显示了系统不知道的事」**——写死的「待审核变更：无」、与真实请求无关的「前缀缓存 87% 命中」、「本轮用量」（实为全会话累计且不刷新）、「已达阈值」（事件无人消费）。
3. **「安全不变量写成了已完成」**——只读判定 fail-open（P0）、拒绝记忆对文件失效、日志无脱敏、验收门禁只在前端。

**最严重的一条（P0，已实测复现）**：bash 的只读判定对链式命令 fail-open，`cd x && ./gradlew build`、`ls | sh` 被判为「只读、无副作用」，从而**免授权执行**。

## 1. 判定词表

| 判定       | 含义                                                      |
| ---------- | --------------------------------------------------------- |
| 一致       | 生产路径行为与 Scenario 相符                              |
| 部分       | 主体成立但有明确缺口                                      |
| 偏离       | 实现了，但语义与 Scenario 不符                            |
| 未实现     | 生产路径不存在该行为（测试/mock 存在不算）                |
| 已裁定延后 | 在 `00-product-design.md`「V1.5 明确延后」表或 ADR-019 中 |
| 设计问题   | 实现暴露 spec 的假设不成立（非实现没跟上）                |

## 2. P0

### P0-1 bash 只读判定 fail-open，任意脚本免授权执行【已实测复现】

- **spec**：`execution-trust` R1「高危命令 → 逐次授权」；R3「只读命令链 → 整条视为高危」；R3「未知形态 → 按高危处理（fail-closed）」
- **实测**（直接调用 `classifyReadonly('bash', cmd)`）：

  | 命令                      | 判定      | 副作用  |
  | ------------------------- | --------- | ------- |
  | `cd x && ./gradlew build` | readonly  | false   |
  | `ls \| sh`                | readonly  | false   |
  | `cat x \| xargs rm -rf`   | readonly  | false   |
  | `ls; ./evil.sh`           | readonly  | false   |
  | `ls; make evil`           | readonly  | false   |
  | `echo x \| tee /etc/y`    | readonly  | false   |
  | `rm -rf /tmp/x`           | hazardous | true ✅ |
  | `make`（单条）            | hazardous | true ✅ |

- **根因（两处叠加）**：`conversationState.ts:575-580` 链式判定只查 `BASH_SEGMENT_DANGEROUS_HEAD` 这份**有限危险词清单**（`:399-404`，不含 `sh`/`bash`/`make`/`docker`/`perl`/`xargs`/`tee`）；`:581-583` 最终 `return BASH_READONLY_HEADS.has(head)`，`head` 只取**首段**——首段只读即整体只读。
- **影响面（双端同源）**：main `tools.ts:1001` `preApproval → auto:true` 免卡执行；renderer `useChatStream.ts:713` `isSideEffectAction` 判无副作用 → 不进拦截分支。
- **后果**：`cd <proj> && ./setup.sh`、`cd app && ./gradlew build` 这类 0-1 交付中最常见的形态，在零授权下被真执行。代码注释 `conversationState.ts:518-584` 自称 fail-closed，**与事实相反**。
- **修复方向（未实施）**：按白名单重建链式判定——链中**每一段**的头都必须在 `BASH_READONLY_HEADS` 内才算只读；`|` 右端只允许过滤类消费者（`grep`/`head`/`tail`/`wc`/`sort`/`uniq`/`less`）；`./x.sh` 形式一律 hazardous。负控：上表 6 个误判必须全部 hazardous，3 个纯只读（`ls -la`/`cat pkg.json`/`grep -rn`）仍 readonly。

### P0-2 默认生产通道下用量台账恒空【已复核】

- **spec**：`usage-cost`「记录真实 usage」+「缺少 usage → 标记 unknown」
- **事实**：`providers/types.ts:34` `streamUsage?: boolean`；`gateway.ts:756` 仅其为真时发 `stream_options.include_usage`；四个 descriptor **只有 `deepseek` 置 true**（`descriptors/deepseek.ts:13`），而默认接入方是 `commandcode`（`providers/registry.ts:8`）。`gateway.ts:793` 仅在响应带 `usage` 时赋值，`:861-862` 为 null 时**直接跳过** `onUsage`——`ipc.ts:327` 是 `createUsageEntry` 唯一调用点。
- **后果**：默认配置零台账条目 → 用量面板空、成本恒未知、`usage.budget_threshold_reached` 永不发射。且 spec 要求的「unknown 条目」**在代码里没有任何落点**（不是记 unknown，是整条不记）。

## 3. P1（功能承诺不成立）

> 2026-11-30 收口：18 项已全部处置——16 项修复（#186–#204），2 项经复核**不是缺陷**：
> 3-6（取消请求）两个 spec 均无此要求 → 待产品裁定（归入 D 系列）；3-13（时间线无读侧）是 ADR-019
> 的有意选择 → 归入 D6。下面逐行保留原审计证据。

| ID   | 问题                                                                                                                                  | 证据                                                                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3-1  | 验收门禁拒绝**只靠 UI 按钮 disabled**；`problems:save` 不校验门禁，可写 closed                                                        | `ipc.ts:241-245`；`DeliveryPanel.tsx:722-741` ✅ #186                                                                                                                                                                 |
| 3-2  | **队列取消运行中任务不触发停止**——只翻状态，聊天侧继续执行（孤儿）                                                                    | `MainWorkspace.tsx:281-285`（全文无 `stop*` 调用） ✅ #197                                                                                                                                                            |
| 3-3  | 拒绝记忆对 write/edit **失效**（调用方传 `command: ''`，匹配不到 path）                                                               | `useChatStream.ts:674-684` vs `conversationState.ts:794-803` ✅ #187                                                                                                                                                  |
| 3-4  | 文本「确认」不触发任务边界重置（不清 taskTrust、不 reset 计划清单）                                                                   | `useChatEngine.ts:641-647` ✅ #203                                                                                                                                                                                    |
| 3-5  | 时间线/日志**无脱敏**，bash 命令全文原样落盘                                                                                          | `timelineLogger.ts:141-179`；全库 `redact` 0 命中 ✅ #188                                                                                                                                                             |
| 3-6  | 用户取消无 `AbortController`——请求照跑、仍计费；消息卡在 streaming                                                                    | `src/main` 全库 0 命中。**复核：两个 spec 均无「取消请求」要求**——这是竞品对比得出的改进建议，不是已承诺能力；新增取消通道需产品裁定（是否为已发出的请求增加 abort 生命周期） **→ 待产品裁定**（归入 D 系列，非缺陷） |
| 3-7  | 预算硬限制只在手动新回合检查，**自动续聊绕过**                                                                                        | `useChatEngine.ts:597-607` ✅ #194                                                                                                                                                                                    |
| 3-8  | 阈值去重按「进程+限值」——跨月永不提醒、重启重复提醒                                                                                   | `ipc.ts:68,360` ✅ #195                                                                                                                                                                                               |
| 3-9  | **停用扩展只对 git/mcp 生效**——`search` 与 6 个 LSP 工具不查注册表（I20 名存实亡）                                                    | `canInvoke` 仅 `tools.ts:1151,1185,1190` ✅ #193                                                                                                                                                                      |
| 3-10 | 未注册事件不被拒绝，写侧无注册表校验                                                                                                  | `timelineLogger.ts:293-328` ✅ #196                                                                                                                                                                                   |
| 3-11 | **单文件回滚绕过基线校验却仍标记 reverted**（与整集回滚语义矛盾）                                                                     | `applyDiff.ts:123-132` vs `changeSetService.ts:307-312` ✅ #192                                                                                                                                                       |
| 3-12 | 决策点 some→some 不派生事件（强制澄清/重提议导致审计链断裂）                                                                          | `timeline.ts:525-536` ✅ #204                                                                                                                                                                                         |
| 3-13 | 时间线无读侧——`TimelineLogger.query` 零生产调用方                                                                                     | 仅测试引用 **→ 归入 D6**（ADR-019 有意选择，非缺陷）                                                                                                                                                                  |
| 3-14 | 重试耗尽用错误文案**整体覆写**已推送的半截回答                                                                                        | `useChatEngine.ts:842-847` ✅ #198                                                                                                                                                                                    |
| 3-15 | 429 不重试且归为「服务故障」                                                                                                          | `gateway.ts:111,120` ✅ #199                                                                                                                                                                                          |
| 3-16 | `failed` 验收项生产不可达（UI 只有通过/豁免）                                                                                         | `DeliveryPanel.tsx:142-186` ✅ #201                                                                                                                                                                                   |
| 3-17 | 关闭问题时**不记录门禁结论**（#186 部分：`problem.closed` 已移到 main 且过门禁后发；仍未记录 verdict 明细）                           | `onConfirmed?: () => void`；`timeline.ts:241` ✅ #202                                                                                                                                                                 |
| 3-18 | 写死的「待审核变更：无」                                                                                                              | `MainWorkspace.tsx:349` ✅ #186                                                                                                                                                                                       |
| 3-19 | 「本轮用量」标签与数据不符（实为**会话累计**）；「只在切会话时取一次」经复核**不成立**——TaskPanel 仅在任务 Tab 挂载，切走再回来会重取 | `MainWorkspace.tsx:112-115` ✅ #189（**审计原文后半句已更正**）                                                                                                                                                       |
| 3-20 | `/models` 网络失败被吞成空列表 → 引导去填模型 ID、刷新清空下拉                                                                        | `gateway.ts:530-535,567,625-631` ✅ #200                                                                                                                                                                              |

## 4. 设计本身的问题（需产品裁定，不是修代码能解决）

> 2026-11-30 收口：13 条全部处置完毕。
>
> - **改实现**：D1（#186 门禁落 main）、D5（#206 改述）、D9（#211 inputSchema 落地）
> - **改 spec / 标目标态**：D2 #207、D3 #208、D4 #209、D6 #213、D7 #216、D8 #214、D10 #215、D11 #210、D12 #212
> - **已裁定非缺陷**：D13（#191 更正——两路都有守卫，先到者胜）
>
> 每条末尾标了去向；原文保留，不重写判定。

| ID  | 设计问题                                                                               | 说明                                                                                                                                                                                                                                                                            |
| --- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | 验收门禁的服务端假设                                                                   | spec 写「系统拒绝关闭」，实现是纯前端 disabled；`problems:save` 无门禁 ✅ #186（门禁已落 main：`problems:save` 校验，越权直接拒绝）                                                                                                                                             |
| D2  | 价格表无来源                                                                           | spec 隐含「有可用价格表」，实现 `EMPTY_PRICE_TABLE`，唯一供给是用户手工粘贴 JSON。**2026-11-30 裁定：不内置价格（会过期）——设置页补「去哪查+格式样例」，spec 现状注改正** ✅ #207                                                                                               |
| D3  | 接入方 CRUD 属臆造                                                                     | spec 写新增/删除接入方，产品明确「不是多模型客户端」且固定 4 个。**2026-11-30 裁定：spec 标目标态（4 个内置 descriptor，无运行时 CRUD）；实现不改** ✅ #208                                                                                                                     |
| D4  | 「检索索引」不存在                                                                     | `codeRag.ts:1-3` 明写不建索引，是纯关键词子串扫描；spec 按「已建索引+相关度排序」写。**2026-11-30 裁定：V1 是关键词子串检索（无索引），spec 标目标态；不实现向量索引** ✅ #209                                                                                                  |
| D5  | 预热前缀从未进入真实请求                                                               | UI 显示的「前缀缓存 X% 命中」与真实对话无关。**2026-11-30 裁定：保留预热机制（真实最小请求已存在），但 UI 不得把它叫「命中率」** ✅ #206                                                                                                                                        |
| D6  | 时间线「只写审计」与「可查询/可回放」不可兼得                                          | spec、ADR-019（已删 `timeline:query`）、`design.md:170-175` 三者互相矛盾。**2026-11-30 裁定：保留只写（ADR-019 不变），spec 写明查询是领域能力、生产无调用方，「可回放」= 直接读 JSONL** ✅ #213                                                                                |
| D7  | MCP stdio 沙箱前提不成立                                                               | 用户配置的任意外部进程；BC-02 只管「是否发起调用」，不是进程隔离。**2026-11-30 裁定：BC-02 管「是否发起调用」+ envFrom 白名单，不是进程隔离；spec 如实标注** ✅ #216                                                                                                            |
| D8  | 「只根据前后差异派生事件」前提是错的                                                   | 需要 `cause` 才能区分「确认导致的重置」与「用户拒绝」；实现已为正确性偏离纯 diff 模型。**2026-11-30 裁定：实现（diff+cause）是对的，spec 前提句改述** ✅ #214                                                                                                                   |
| D9  | 能力描述被要求承担参数契约，但值对象里没有该位置                                       | `CapabilityDescriptor` 无 `inputSchema` 字段。**2026-11-30：`CapabilityDescriptor.inputSchema` 已落地**（MCP 注册时保存、canInvoke 校验 type/required/additionalProperties，schema 参与 capabilityDigest）✅ #211                                                               |
| D10 | 变更集「propose→review→apply」两段式 vs 实现的「authorize→write→record applied」一体式 | 两套语义并存未裁清；`pending` 无生产生产者。**2026-11-30 裁定：V1 一体式（授权→写→applied）是正确语义；`pending`/`reviewItem` 保留为 V1.5 Flow 6 接入点，spec 注明** ✅ #215                                                                                                    |
| D11 | 大文件快照上限：spec 假设存在，`design.md` 从未定义                                    | 不可验证的 Scenario。**2026-11-30 裁定：V1 无上限（基线照存、回滚恒可用），spec 标目标态；是否加上限属产品裁定**                                                                                                                                                                | ✅ #210         |
| D12 | 插件 manifest 层不存在                                                                 | 「插件损坏/清单解析」无实现基础，内置注册表 + MCP 配置容错是实际形态。**2026-11-30 裁定：V1 无清单层（内置注册表 + MCP 配置/连接容错行为等价）；spec 标目标态**                                                                                                                 | ✅ #212         |
| D13 | 决策点优先级在双路径下不成立                                                           | `deriveDecisionPoint` 生产不产生 approval；approval 由另一路 effect 置位。**已裁定**（`00-domain-authority.md:181` 2026-11-24 双路径说明）：「先到决策点优先」是有意选择。本行原文的「后到者覆盖」表述有误——两路都有 `pending === 'none'` 守卫，实际是**先到者胜**（#191 更正） | ✅ #191（更正） |

## 5. 文档层面的系统性缺陷

1. ~~**8/14 个 spec 完全没有「目标态/延后」标注**（configuration-secrets、context-retrieval、conversation-task、delivery-ledger、execution-trust、platform-runtime、provider-gateway、session-timeline、workspace-environment），读起来像 V1 已承诺能力。~~ ✅ #218（14/14 补齐现状注；顺带更正被证伪的两条）
2. ~~**头注「现状」过期且方向相反的失真都有**~~ ✅ #218（`acceptance-quality`/`usage-cost`/`task-orchestration` 三处现状注已按实现改正）
3. ~~`design.md:170-175` 仍把**已删除**的 `timeline:query` 写成主链。~~ ✅ #190 已修（同时清理 05-context-map / 10-code-evidence 的同类过期引用）

## 6. 已裁定延后（不计新缺陷）

`Flow 6 真实 diff 供给`（`00-product-design.md:514`）、`DoD 对齐`（V2）、`队列自动推进/review 暂停/7 态`（`:513`）、`指标埋点 SQLite→JSONL`（`:518`）、`usage.period_closed`（V2）、`changeset.reviewed` 已接线但生产不可达（ADR-019）。

## 7. 各 BC 可信度

| BC                    | 可信度           | 一句话                                       |
| --------------------- | ---------------- | -------------------------------------------- |
| conversation-task     | 高               | 确认/证据/恢复主链扎实                       |
| workspace-environment | 高（~80%）       | 主干在生产，四个细节偏差                     |
| provider-gateway      | 较高             | 主路径可信，失败路径需收紧                   |
| platform-runtime      | 较高             | 生命周期/隔离/清理；插件 manifest 假设不成立 |
| session-timeline      | 中（~65%）       | 写侧超出 spec，读侧缺失                      |
| acceptance-quality    | 中等偏低         | 门禁计算忠实，来源/failed/关闭记录不符       |
| configuration-secrets | 中等偏低（~55%） | 固定 4 接入方，CRUD 是臆造                   |
| usage-cost            | 中等偏低         | 领域层好，生产接线结构性缺失                 |
| extension-integration | 偏低（~50%）     | 注册表是描述性的，非执行边界                 |
| task-orchestration    | **低**           | spec 描述的调度器实为手动按钮镜像            |
| change-version        | **低（~40%）**   | 只有回滚与记录已发生变更接了生产             |
| context-retrieval     | **低（~40%）**   | 索引/预热前缀/目录引用无支撑                 |
| execution-trust       | 需分层           | 主路径扎实；**只读判定 fail-open（P0）**     |
| delivery-ledger       | 需分层           | 生产/台账好；diff 整节不可达（已裁延后）     |

> **2026-11-30 收口后的变化**（上表是审计当时（11-29）的评估，未回写；此处列出已不成立的描述）：
>
> - `execution-trust`：**只读判定 fail-open（P0）已修**（#182 逐段白名单），不再是风险项。
> - `acceptance-quality`：来源（#186 派生接生产）、`failed` 可达（#201）、关闭记录（#202 verdict）三项已修；
>   剩余缺口是 DoD 面板（演示）与「边界只清不重派生」。
> - `usage-cost`：无 usage 请求记 `usageUnknown`（#183）、阈值按计费周期并持久化（#195）、
>   `/models` 失败显式暴露（#200）已修；价格表「不内置」为裁定形态（#207）。
> - `extension-integration`：**注册表已是执行边界**——git/search/LSP/MCP 全部过 `canInvoke`
>   （#193），MCP 参数契约落地（#211）；仍成立的是「MCP 不是沙箱」（D7）。
> - `session-timeline`：读侧缺失改为**有意的只写审计**（D6 / ADR-019），不是缺口。
> - `task-orchestration`：spec 已按实现改正——队列聚合 + UI 在生产，缺的是自动推进/暂停/7 态。
> - `context-retrieval`：「索引」改为目标态（D4）；**「预热前缀无支撑」这条要减半**——预热请求真实存在，
>   但设置页那个百分比曾被叫成「缓存命中率」（#206 已改述）。
> - `provider-gateway`：失败路径已收紧——429 长退避（#199）、`/models` 错误透出（#200）。

## 8. 建议的处置顺序

1. **P0-1 只读判定**——安全边界，应最先修，范围只碰 `conversationState.ts` 判定 + 负控单测。
2. **P0-2 用量台账**——给 `commandcode` 补 `streamUsage`，或为「无 usage」实现 unknown 条目路径。
3. **P1 中的安全类**：3-1（门禁移到 main）、3-3（拒绝记忆）、3-5（日志脱敏）、3-11（回滚基线校验）。
4. **P1 中的「假状态」类**：3-18/3-19（UI 显示不真实数据）——改动小、用户可见收益大。
5. ~~**D 系列设计问题**——需产品裁定，逐条决定「改 spec」还是「改实现」。~~ ✅ 已全部处置（见第 4 节收口注）

> 复核记录：`.scratch/neonforge-v1/audit-items/2026-11-29-design-implementation-consistency.md`（含 7 批代理原始输出与本人复核轨迹）
