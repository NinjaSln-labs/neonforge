# 决策日志（Architecture Decision Records）

> 规则：阶段内任何**语义裁定/拍板/设计裁决** → 当阶段写 ADR（Nygard 模板：context/decision/consequences + status 状态机）。
> 状态：`proposed` → `accepted` | `superseded` | `rejected`。
> 防双源：HANDOFF/设计文档只引用 ADR 编号，不复制内容；superseded 不删除（历史链保留）。
> 消费方：`decision-log`（SKILL-3，skill 库）；`project-handoff`（HANDOFF §5 引用）。

## 索引

| #   | 标题                                                                                                         | 状态     | 日期       |
| --- | ------------------------------------------------------------------------------------------------------------ | -------- | ---------- |
| 001 | rejectStreak 计数语义（§4.1 C8——重提议延续，不重置）                                                         | accepted | 2026-08-16 |
| 002 | 网络只读 S1 过渡语义（外网 curl 双门放行——S6 变更点）                                                        | accepted | 2026-08-16 |
| 003 | Inv4 单源（evidenceVerifiable 公共谓词）                                                                     | accepted | 2026-08-16 |
| 004 | verifyCompletion 领域层消费系统核验同步快照（V1a/V1b——IO 归应用层）                                          | accepted | 2026-08-16 |
| 005 | PlannedFiles 权威下沉 main + 批准事实跨重启（D3——IPlannedFilesRepository）                                   | accepted | 2026-08-16 |
| 006 | 换目标重新确认（#7——goal 已确认后的新目标提议=新任务提议；拒绝=回澄清）                                      | accepted | 2026-08-16 |
| 007 | provider 切换——DeepSeek 官方 → Command Code（模型仍 DeepSeek V4 系列；接入方可切）                           | accepted | 2026-08-21 |
| 008 | 遗留问题不阻塞完成对账（S4 证据语义修订）                                                                    | accepted | 2026-08-30 |
| 009 | 确认协议工具化（V1.5——文本标记 → schema 工具调用）                                                           | accepted | 2026-08-31 |
| 010 | 多源 Provider 注册表 + DeepSeek 模型 Catalog（Zen/Go/官方/Command Code）                                     | accepted | 2026-09-28 |
| 011 | 成功＝领域命题成立（非外壳返回）                                                                             | accepted | 2026-09-29 |
| 012 | 测完再修（测试轮禁止临修 · 硬闸）                                                                            | accepted | 2026-09-30 |
| 013 | 任务状态机跨重启（Task 快照完整化——renderer ITaskRepository 语义）                                           | accepted | 2026-11-15 |
| 014 | 结构化澄清与假设来源（AskToAct 式目标假设采集——ask_user 假设清单）                                           | accepted | 2026-11-16 |
| 015 | 信任模式预设与低危委托边界（三档模式，main 持久化 + 执行边界二次校验）                                       | accepted | 2026-11-16 |
| 016 | 机制拒绝事件 gate.denied（canExecute 结构化拒绝来源 + timeline 领域事件）                                    | accepted | 2026-11-17 |
| 017 | 多模型网关与扩展能力治理（显式模型选择 + ModelProfile 扩展 + 能力指纹信任重审）                              | accepted | 2026-11-17 |
| 018 | 问题台账 local-first 同步（main 权威 + 加密快照 + 多设备确定性合并）                                         | accepted | 2026-11-17 |
| 019 | 死事件登记清理（删 3 个被取代事件；保留 2 个预留登记）                                                       | accepted | 2026-11-28 |
| 020 | 陈旧分支处置（归档标签化 + 删远端分支；可抢救能力登记 V2）                                                   | accepted | 2026-12-03 |
| 021 | 长程任务去掉回合数硬闸（三处深度闸删除；进展语义 detectChainStall 替代）                                     | accepted | 2026-12-04 |
| 022 | 对话压缩重构（token 预算触发 / 输入裁剪 / 结构化摘要 / 回合边界保留 / UI 存档分离）                          | accepted | 2026-12-04 |
| 023 | 按任务大小分流执行与确认粒度（轻任务零卡快速路径 / 危险单一源 / 三档粒度）                                   | accepted | 2026-12-05 |
| 024 | 大任务双卡合并单卡（目标折入方案卡）+ 目标卡与 propose_goal 退场（取代 ADR-006）                             | accepted | 2026-12-06 |
| 025 | 队列自动推进与审核暂停（Flow 7 串行语义——收口瞬间 pending 快照驱动）                                         | accepted | 2026-12-15 |
| 026 | Flow 6 真实 diff 供给 + strict 档写后确认（`pending` 首个生产者；D10 一体式不动）                            | accepted | 2026-12-15 |
| 027 | Flow 8 应用生命周期（上次项目/崩溃标记自动恢复；退出未决改动确认；正常退出记 clean）                         | accepted | 2026-12-16 |
| 028 | Flow 4 S9/S11/S12：S9 并入既有流程；交付包完成态「一键安装并预览」+ 失败三分支（预览走系统浏览器，CSP 不改） | accepted | 2026-12-16 |
| 029 | 非技术视图：工程 Tab 内 Switch（代码/页面视图）；PageCard 由 HTML 页面派生 + 变更集蓝点；§3.8 人话摘要留 V2  | accepted | 2026-12-16 |
| 030 | 问题台账 7 态全部赋值（真实流程事实派生）+ 指标改按 JSONL 实际口径（新增 `task.started`/`task.written`）     | accepted | 2026-12-17 |
| 031 | 启动页「<5 字 / 未识别意图 → 二选一芯片」（确定性分类 `startIntent.ts`；回车路径消歧，常驻按钮不变）         | accepted | 2026-12-17 |
| 032 | `usage.period_closed` 周期结算：已结束自然月各关账一次（幂等持久化；启动/入账两触发点）                      | accepted | 2026-12-17 |
| 033 | 授权票据 args 指纹（canonical JSON + djb2）：流式 tool-call 签票、`approved=true` 核销，防「批 A 跑 B」      | accepted | 2026-12-17 |
| 034 | 入库前脱敏闸：`tools/desens-scan.py` 扫暂存新增行的凭据值/私钥块（白名单压误报），接 lefthook + CI selftest  | accepted | 2026-12-17 |
| 035 | V2 收尾：CI darwin 冒烟（macos-latest 三 tsconfig + L1）；第二台物理 Mac 不可得；代码签名 #17 阻塞发布闸     | accepted | 2026-12-17 |
