# ADR-033：授权票据 args 指纹——防「批 A 跑 B」TOCTOU（V2）

- 状态：已采纳（2026-12-17）
- 关联：ADR-015（三档信任）、ADR-023（快速路径授权）、ADR-028（安装预览经 tools.execute）、ADR-013（跨重启恢复待授权卡）、`docs/decisions/020-stale-branch-disposition.md`（V2 候选：授权票据 args 指纹）；`src/domain/approvalTicket.ts`、`src/main/approvalTicketStore.ts`、`src/main/ipc.ts`、`src/preload/preload.ts`、`src/renderer/PreviewPanel.tsx`
- 范围：P4 V2 第三项

## 背景

`tools:execute` IPC 的 `approved` 布尔由 renderer 提供，main 原样透传给 ToolRegistry。用户点授权卡时 renderer 用卡片上的 `tc.args` 调 `tools:execute(approved:true)`；若从「审批卡展示 A」到「执行」之间 args 被替换为 B（状态竞态 / 陈旧闭包 / 绕过 UI 的调用），main 无从发现——「批 A 跑 B」TOCTOU。2026-12-03 审计确认：main 现无批准票据 / 参数指纹核验，属纵深防御缺口，实现要动 IPC 契约。

## 决策

### 1. args 指纹：canonical JSON + djb2

`src/domain/approvalTicket.ts`（纯函数）：

- `canonicalJson(value)`：对象键升序递归、数组保序、对象 undefined 字段省略、数组 undefined → null（与 JSON.stringify 同语义）。
- `djb2Hash(text)`：无符号 32 位 djb2（5381 起始）。
- `argsFingerprint(name, args)` = `djb2(name + '\n' + canonicalJson(args))` 十六进制 + `_` + 串长十六进制。键序无关；工具名 / 参数任一变化即不同指纹。非加密散列——防的是参数替换与误配，不是抗恶意碰撞（票据只存在本机 main 侧）。

### 2. 票据 = (sessionId, name, args 指纹) 的一次未消费许可

`ApprovalTicketStore`（main，`userData/workspace/approval-tickets.json`，原子写 0600，只存指纹与计数、不存 args 内容；损坏容忍 → 空 = fail-closed；同键重复签发累加 count；未消费条目上限 200，超出丢最旧）：

- **签发**两处：
  - **模型流式 tool-call**：`gateway:stream-chat` 的 onDelta 在转发 `tool-call` 之前，若工具 `requiresApproval`（read/write/edit/bash/mcp 等），签发一张绑定此刻 name+args 的票据——这是审批卡展示给用户的参数在 main 侧的事实源；
  - **UI 明示动作**：`approval:request-ticket` IPC（`{name, args, sessionId?}`，schema 校验）——安装预览（PreviewPanel 的 `bash npm install`，ADR-028）等不经模型流的 approved=true 执行先申请票据；基准脚本同。
- **核销**：`tools:execute` 收到 `approved === true` 且工具 `requiresApproval` 时，必须先 `consume` 一张同 (sessionId, name, 本次 args 指纹) 的未消费票据；成功计数 -1，否则拒绝：
  `{ ok:false, error:'授权票据核验失败：…（args 指纹不匹配）——未执行，请重新发起' }`（不置 needApproval），并落 `security.approval_ticket_denied` 时间线事件（`{name, fingerprint, reason:'no-matching-approval-ticket'}`）。
- 不匹配的核销**不消费**原票据（参数被换的尝试不影响用户真正批准的那张）；approved=false / 非 requiresApproval 工具不走票据；票据核验只在 IPC 边界（main 内部 ToolRegistry 调用不经过票据）。

### 3. 跨重启与恢复

票据持久化 → ADR-013 恢复的待授权卡在重启后批准仍能匹配原流签发的票据（同 sessionId/name/args 指纹）。局限：升级前旧存档的待授权卡没有票据 → 批准被拒（重新发起即可）；票据可能因上限淘汰 / 文件损坏缺失（fail-closed 拒绝）。

### 4. 威胁模型与边界（如实）

- 防的是**参数替换**：展示/申请的 args A 与执行的 args B 不一致（状态竞态、陈旧闭包、绕过审批卡的 approved=true 调用）。
- 不防「恶意 renderer」：renderer 仍可对任意参数调用 `approval:request-ticket` 再执行——主进程无从证明「用户真的点了按钮」。本机制把 main 的放行条件从「renderer 说 approved」收紧为「main 自己见过（流式 tool-call）或收到过（UI 申请）同指纹的签发」。
- 拒绝/忽略的卡片不撤销已签发未消费的票据（安全属性不受影响：票据只绑定同 args，不接受新参数）。
- `delivery:apply-diff` 仍有独立 approved=true 通道（用户审核的 diff 由 main 变更集提供）——不在本 ADR 范围。

## 后果

- 新增 IPC 通道 `approval:request-ticket`（preload `window.neonforge.approval.requestTicket` + schema `approvalTicketRequest` + mockBridge mock）；`tools:execute` 载荷字段不变（approved=true 语义收紧）。
- 新增 timeline 事件 `security.approval_ticket_denied`（事件数 96→97）；mainEmitters 既有 tools:execute 测试先签票（直接调 handler 时模拟流签发）。
- PreviewPanel 安装前申请票据（旧 bridge 无 approval 通道时降级，仅视觉/旧 mock 场景）；`evals/perf/tool-ipc-execution.cjs` 每次执行前申请票据。
- 每次流式 requiresApproval tool-call 触发一次票据文件读写（小 JSON；200 条上限；未消费 read 票据会被后续签发自然淘汰）。
- 复核方式：
  - L1 `approvalTicket.test.ts`（16 例）：canonicalJson 键序/嵌套/数组/undefined、djb2 已知向量、argsFingerprint 键序无关/名称与参数敏感/格式、store 签发核销/单次/重复计数/参数替换不消费原票/会话与工具隔离/null 会话/跨实例持久化/损坏 fail-closed/上限淘汰/validate、schema、timeline 注册与 detailKeys。
  - L1 `mainEmitters.test.ts` 新增 ADR-033 用例：真实 registerIpc + 回环 mock SSE 流式 tool-call → 票据签发 → tools:execute approved=true 同参数放行一次、重放被拒、参数被替换被拒且原票仍可用、两条 `security.approval_ticket_denied` 载荷含指纹。
  - L3 `installPreview.interaction.ts`：安装前调用 `approval.requestTicket('bash', {command:'npm install'})`。
  - 负对照（均已恢复）：跳过 `tools:execute` 票据核验 → 集成用例红（重放仍成功）；去掉流式签发 → 集成用例红（同参数也被拒）；指纹改常量 → 指纹单测红 + 替换用例红（参数被替换仍放行）；PreviewPanel 不申请票据 → L3 安装用例红（ticketCalls undefined）。
